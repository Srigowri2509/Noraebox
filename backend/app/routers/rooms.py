from collections import defaultdict

from fastapi import APIRouter, HTTPException, Depends, Body
from sqlalchemy.orm import Session
from sqlalchemy import func, text
from typing import List
from datetime import datetime, timezone, timedelta
from app.db import get_db
from app.models import Room, RoomSession, QueueItem, Song, SongArtist, Artist, Device, PlaybackEvent
from app.schemas import RoomResponse
from app.services.display_ws import display_ws_manager
from app.services.admin_ws import admin_ws_manager

router = APIRouter()

# Default duration (in minutes) for sessions created automatically when playback starts
DEFAULT_SESSION_MINUTES = 15
MIN_COUNTED_PLAY_SECONDS = 3
# Two display clients can observe the same backend song occurrence and report
# that it started a few seconds apart. Allow for that device/startup skew while
# keeping a later intentional replay of the same song as a separate play.
START_EVENT_DEDUP_SECONDS = 20


def _start_session_timer_if_needed(session: RoomSession, now: datetime) -> None:
    """Start the session countdown when the first song plays."""
    if session.session_start_time:
        return
    session.session_start_time = now
    if not session.total_minutes or session.total_minutes <= 0:
        print(f"⚠️ WARNING: Session has no total_minutes set, using default {DEFAULT_SESSION_MINUTES}")
        session.total_minutes = DEFAULT_SESSION_MINUTES
    session.session_end_time = session.session_start_time + timedelta(minutes=session.total_minutes)
    print(
        f"Session timer started: {session.total_minutes} minutes "
        f"(ends at {session.session_end_time.isoformat()})"
    )


def _session_remaining_seconds(session: RoomSession):
    """Seconds left on the session timer, or None if the timer has not started."""
    if not session.session_end_time:
        return None
    remaining = int((session.session_end_time - datetime.now(timezone.utc)).total_seconds())
    return max(0, remaining)


def _record_song_started(db: Session, room_id: str, song_id: int) -> None:
    """Record that a song actually started playing."""
    updated = db.query(Song).filter(Song.id == song_id).update(
        {Song.play_count: func.coalesce(Song.play_count, 0) + 1},
        synchronize_session=False,
    )
    if updated != 1:
        raise HTTPException(status_code=404, detail="Song not found")
    db.add(PlaybackEvent(room_id=room_id, song_id=song_id, event_type="started"))


@router.get("/{room_id}/session/history")
def get_current_session_history(room_id: str, db: Session = Depends(get_db)):
    """Return songs that actually started in this session, including skipped songs."""
    session = db.query(RoomSession).filter(
        RoomSession.room_id == room_id,
        RoomSession.status == "active",
    ).order_by(RoomSession.session_created_at.desc()).first()

    if not session:
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status.in_(["completed", "ended", "finished"]),
        ).order_by(RoomSession.session_created_at.desc()).first()

    if not session:
        return {"session_id": None, "history_type": "started", "songs": []}

    # A "started" event is written as soon as a song becomes current. This
    # includes a song that was subsequently skipped, but excludes songs that
    # remained waiting in the queue when the session ended.
    query = db.query(PlaybackEvent, Song).join(
        Song, Song.id == PlaybackEvent.song_id
    ).filter(
        PlaybackEvent.room_id == room_id,
        PlaybackEvent.event_type == "started",
    )
    history_start = session.session_start_time or session.session_created_at
    if history_start:
        query = query.filter(PlaybackEvent.timestamp >= history_start)

    rows = query.order_by(PlaybackEvent.timestamp.asc()).all()
    # Older app versions could submit the same occurrence from two displays.
    # Hide only rapid, adjacent duplicates; a later replay remains in history.
    deduped_rows = []
    for event, song in rows:
        if deduped_rows:
            previous_event, previous_song = deduped_rows[-1]
            gap_seconds = None
            if event.timestamp and previous_event.timestamp:
                gap_seconds = (event.timestamp - previous_event.timestamp).total_seconds()
            if (
                previous_song.id == song.id
                and gap_seconds is not None
                and 0 <= gap_seconds <= START_EVENT_DEDUP_SECONDS
            ):
                continue
        deduped_rows.append((event, song))

    rows = deduped_rows
    song_ids = {song.id for _, song in rows}
    artists_by_song = defaultdict(list)
    if song_ids:
        artist_rows = db.query(SongArtist.song_id, Artist.name).join(
            Artist, Artist.id == SongArtist.artist_id
        ).filter(SongArtist.song_id.in_(song_ids)).all()
        for song_id, artist_name in artist_rows:
            if artist_name not in artists_by_song[song_id]:
                artists_by_song[song_id].append(artist_name)

    return {
        "session_id": str(session.id),
        "history_type": "started",
        "songs": [
            {
                "event_id": str(event.id),
                "song_id": song.id,
                "title": song.title,
                "album": song.album,
                "artists": artists_by_song.get(song.id, []),
                "played_at": event.timestamp.isoformat() if event.timestamp else None,
            }
            for event, song in rows
        ],
    }


@router.post("/{room_id}/extension-prompt")
async def request_session_extension(
    room_id: str,
    payload: dict = Body(default=None),
    db: Session = Depends(get_db),
):
    """Schedule a guest extension choice for the display's final five minutes."""
    prompt_type = (payload or {}).get("prompt_type", "normal")
    options_by_type = {
        "normal": [30, 60],
        "free_trial": [60, 90],
    }
    if prompt_type not in options_by_type:
        raise HTTPException(status_code=400, detail="Unknown extension prompt type")

    session = db.query(RoomSession).filter(
        RoomSession.room_id == room_id,
        RoomSession.status == "active",
    ).order_by(RoomSession.session_created_at.desc()).first()
    if not session:
        raise HTTPException(status_code=404, detail="No active session for this room")

    remaining_seconds = _session_remaining_seconds(session)
    if remaining_seconds is None or remaining_seconds <= 0:
        raise HTTPException(
            status_code=409,
            detail="The active session timer is not running",
        )

    delivered = await display_ws_manager.broadcast(room_id, {
        "type": "extension_prompt",
        "roomId": str(room_id),
        "sessionId": str(session.id),
        "remainingSeconds": remaining_seconds,
        "promptType": prompt_type,
        "options": options_by_type[prompt_type],
    })
    if delivered == 0:
        raise HTTPException(status_code=409, detail="The room display is not connected")
    return {
        "status": "scheduled",
        "prompt_type": prompt_type,
        "options": options_by_type[prompt_type],
        "displays_notified": delivered,
    }


@router.get("/", response_model=List[RoomResponse])
def list_rooms(db: Session = Depends(get_db)):
    """List all rooms"""
    try:
        print("GET /rooms called")
        rooms = db.query(Room).all()
        print(f"GET /rooms: Returning {len(rooms)} rooms")
        return rooms
    except Exception as e:
        error_str = str(e)
        print(f"Error listing rooms: {error_str}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/available")
def list_rooms_with_availability(device_uuid: str = None, db: Session = Depends(get_db)):
    """List all rooms with device assignment info (which rooms are taken)"""
    try:
        rooms = db.query(Room).order_by(Room.name).all()
        devices = db.query(Device).filter(Device.room_id.isnot(None)).all()

        # Build lookup: room_id → list of device_types assigned
        room_devices = {}
        for d in devices:
            rid = str(d.room_id)
            if rid not in room_devices:
                room_devices[rid] = []
            room_devices[rid].append({
                "device_uuid": d.device_uuid,
                "device_type": d.device_type,
            })

        result = []
        for room in rooms:
            rid = str(room.id)
            assigned = room_devices.get(rid, [])
            has_tablet = any(d["device_type"] == "tablet" for d in assigned)
            has_display = any(d["device_type"] == "display" for d in assigned)
            # A room is "taken by me" if the requesting device is one of the assigned ones
            my_room = any(d["device_uuid"] == device_uuid for d in assigned) if device_uuid else False

            result.append({
                "id": rid,
                "name": room.name,
                "has_tablet": has_tablet,
                "has_display": has_display,
                "my_room": my_room,
                "devices": assigned,
            })

        return result
    except Exception as e:
        print(f"Error listing rooms with availability: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{room_id}/session")
def get_room_session(room_id: str, db: Session = Depends(get_db)):
    """Get room session data - backward compatibility endpoint"""
    try:
        # An active row is authoritative even if a newer completed row exists.
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).order_by(RoomSession.session_created_at.desc()).first()
        
        # If no active session, get the most recent session of any status
        if not session:
            session = db.query(RoomSession).filter(
                RoomSession.room_id == room_id
            ).order_by(RoomSession.session_created_at.desc()).first()

        if not session:
            return {"session": None, "queue": []}
        

        # Get queue
        queue_items = db.query(QueueItem, Song).join(
            Song, Song.id == QueueItem.song_id
        ).filter(
            QueueItem.room_id == room_id
        ).order_by(QueueItem.position).all()

        queue = [
            {
                "id": str(qi.id),
                "song_id": qi.song_id,
                "title": song.title,
                "position": qi.position
            }
            for qi, song in queue_items
        ]

        session_response = {
            "id": str(session.id),
            "room_id": str(session.room_id),
            "status": session.status,
            "total_minutes": session.total_minutes,
            "session_created_at": session.session_created_at.isoformat() if session.session_created_at else None,
            "session_start_time": session.session_start_time.isoformat() if session.session_start_time else None,
            "session_end_time": session.session_end_time.isoformat() if session.session_end_time else None,
            "remaining_seconds": _session_remaining_seconds(session),
            "current_song_id": session.current_song_id,
            "current_song_start_time": session.current_song_start_time.isoformat() if session.current_song_start_time else None
        }
        return {
            "session": session_response,
            "queue": queue
        }
    except Exception as e:
        print(f"Error getting room session: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{room_id}/status")
def get_room_status(room_id: str, db: Session = Depends(get_db)):
    """Get room status for polling - returns room_status, session info, current song, and queue"""
    try:
        # Get active session
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).first()

        if not session:
            return {
                "room_status": "available",
                "current_song": None,
                "queue": []
            }

        # Remaining time
        if session.session_end_time:
            remaining_seconds = int((session.session_end_time - datetime.now(timezone.utc)).total_seconds())
            remaining_seconds = max(0, remaining_seconds)
        else:
            remaining_seconds = 0

        # Get current song
        current_song = None
        if session.current_song_id:
            song = db.query(Song).filter(Song.id == session.current_song_id).first()
            if song:
                current_song = {
                    "id": song.id,
                    "title": song.title,
                    "file_url": song.file_url
                }

        # Get queue
        queue_items = db.query(QueueItem, Song).join(
            Song, Song.id == QueueItem.song_id
        ).filter(
            QueueItem.room_id == room_id
        ).order_by(QueueItem.position).all()

        queue = [
            {
                "queue_id": str(qi.id),
                "song_id": qi.song_id,
                "title": song.title
            }
            for qi, song in queue_items
        ]

        return {
            "room_status": "active",
            "session_end_time": session.session_end_time.isoformat() if session.session_end_time else None,
            "remaining_seconds": remaining_seconds,
            "current_song": current_song,
            "queue": queue
        }
    except Exception as e:
        print(f"Error getting room status: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{room_id}", response_model=RoomResponse)
def get_room(room_id: str, db: Session = Depends(get_db)):
    """Get room status"""
    try:
        print(f"GET /rooms/{room_id} called")
        room = db.query(Room).filter(Room.id == room_id).first()
        
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        print(f"GET /rooms/{room_id}: is_active={room.is_active}, status={room.status}")
        return room
    except HTTPException:
        raise
    except Exception as e:
        print(f"Error getting room: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.get("/{room_id}/queue")
def get_queue(room_id: str, db: Session = Depends(get_db)):
    """Get queue for a room - queue is based on song_id only, independent of artists"""
    try:
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Get queue items with song data + artist credits (for tablet subtitle parity with search)
        queue_items = db.query(QueueItem, Song).outerjoin(
            Song, Song.id == QueueItem.song_id
        ).filter(
            QueueItem.room_id == room_id
        ).order_by(QueueItem.position).all()

        song_ids = [song.id for _, song in queue_items if song]
        artists_by_song = defaultdict(list)
        if song_ids:
            artist_rows = db.execute(
                text("""
                    SELECT sa.song_id, a.id, a.name, sa.role
                    FROM song_artists sa
                    JOIN artist a ON sa.artist_id = a.id
                    WHERE sa.song_id = ANY(:song_ids)
                """),
                {"song_ids": song_ids},
            ).fetchall()
            for row in artist_rows:
                artists_by_song[row.song_id].append({
                    "id": str(row.id),
                    "name": row.name,
                    "role": row.role or "",
                    "image_url": None,
                })

        queue = []
        for qi, song in queue_items:
            if not song:
                continue

            queue.append({
                "id": str(qi.id),
                "song_id": qi.song_id,
                "title": song.title,
                "album": song.album,
                "language": song.language,
                "position": qi.position,
                "added_by": qi.added_by,
                "artists": artists_by_song.get(song.id, []),
            })

        return queue
    except HTTPException:
        raise
    except Exception as e:
        print(f"Error getting queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/queue/add")
def add_to_queue(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Add a song to the queue"""
    try:
        song_id = payload.get("song_id")
        added_by = payload.get("added_by", "tablet")
        
        if not song_id:
            raise HTTPException(status_code=400, detail="song_id is required")
        
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Verify song exists
        song = db.query(Song).filter(Song.id == song_id).first()
        if not song:
            raise HTTPException(status_code=404, detail="Song not found")
        
        # Check if this song is already in the queue (prevent duplicates by song_id only)
        # Once a song is played and removed, it can be added again
        existing_item = db.query(QueueItem).filter(
            QueueItem.room_id == room_id,
            QueueItem.song_id == song_id
        ).first()
        
        if existing_item:
            # Song already in queue - return existing position instead of adding duplicate
            print(f"POST /rooms/{room_id}/queue/add: Song {song_id} already in queue at position {existing_item.position}, skipping duplicate")
            return {"status": "already_exists", "queue_id": str(existing_item.id), "position": existing_item.position, "message": "Song already in queue"}
        
        # Get max position for this room
        max_position = db.query(func.max(QueueItem.position)).filter(
            QueueItem.room_id == room_id
        ).scalar() or 0
        
        # Create new queue item
        new_item = QueueItem(
            room_id=room_id,
            song_id=song_id,
            position=max_position + 1,
            added_by=added_by
        )
        db.add(new_item)
        db.add(PlaybackEvent(room_id=room_id, song_id=song_id, event_type="queued"))
        db.commit()
        db.refresh(new_item)
        
        print(f"POST /rooms/{room_id}/queue/add: Added song {song_id} at position {max_position + 1}")
        return {"status": "added", "queue_id": str(new_item.id), "position": new_item.position}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error adding to queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/queue/remove")
def remove_from_queue(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Remove a song from the queue by position"""
    try:
        position = payload.get("position")
        
        if position is None:
            raise HTTPException(status_code=400, detail="position is required")
        
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Find queue item by position
        queue_item = db.query(QueueItem).filter(
            QueueItem.room_id == room_id,
            QueueItem.position == position
        ).first()
        
        if not queue_item:
            raise HTTPException(status_code=404, detail="Queue item not found")
        
        # Remove item
        db.delete(queue_item)
        
        # Reorder remaining items
        remaining_items = db.query(QueueItem).filter(
            QueueItem.room_id == room_id,
            QueueItem.position > position
        ).all()
        
        for item in remaining_items:
            item.position -= 1
        
        db.commit()
        
        print(f"POST /rooms/{room_id}/queue/remove: Removed item at position {position}")
        return {"status": "removed"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error removing from queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/queue/reorder")
def reorder_queue(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Reorder the queue – move a song from one position to another"""
    try:
        from_position = payload.get("from_position")
        to_position = payload.get("to_position")

        if from_position is None or to_position is None:
            raise HTTPException(status_code=400, detail="from_position and to_position are required")

        if from_position == to_position:
            return {"status": "no_change"}

        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")

        # Get all queue items ordered by position
        items = db.query(QueueItem).filter(
            QueueItem.room_id == room_id
        ).order_by(QueueItem.position).all()

        if not items:
            raise HTTPException(status_code=404, detail="Queue is empty")

        # Convert 1-based positions to 0-based indices for list manipulation
        from_idx = from_position - 1
        to_idx = to_position - 1

        if from_idx < 0 or from_idx >= len(items) or to_idx < 0 or to_idx >= len(items):
            raise HTTPException(status_code=400, detail="Invalid positions")

        # Remove item from old position and insert at new position
        moved_item = items.pop(from_idx)
        items.insert(to_idx, moved_item)

        # Reassign all positions (1-based)
        for idx, item in enumerate(items):
            item.position = idx + 1

        db.commit()

        print(f"POST /rooms/{room_id}/queue/reorder: Moved position {from_position} → {to_position}")
        return {"status": "reordered"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error reordering queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/queue/clear")
def clear_queue(room_id: str, db: Session = Depends(get_db)):
    """Remove all songs from the room queue (does not end the session)."""
    try:
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")

        queue_items = db.query(QueueItem).filter(QueueItem.room_id == room_id).all()
        queue_count = len(queue_items)
        for item in queue_items:
            db.delete(item)

        db.commit()
        print(f"POST /rooms/{room_id}/queue/clear: Cleared {queue_count} queue items")
        return {"status": "cleared", "queue_cleared": queue_count}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error clearing queue: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.put("/{room_id}/current")
def set_current_song(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Set the current song for a room"""
    try:
        current_song_id = payload.get("current_song_id")
        
        if current_song_id is None:
            raise HTTPException(status_code=400, detail="current_song_id is required")
        
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Verify song exists
        song = db.query(Song).filter(Song.id == current_song_id).first()
        if not song:
            raise HTTPException(status_code=404, detail="Song not found")
        
        # Require an active session (admin must start it)
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).first()
        
        if not session:
            raise HTTPException(
                status_code=400,
                detail="No active session. Admin must start a session for this room first."
            )
        
        now = datetime.now(timezone.utc)
        _start_session_timer_if_needed(session, now)

        # Update existing session
        session.current_song_id = current_song_id
        session.current_song_start_time = now
        db.commit()
        db.refresh(session)
        
        print(f"PUT /rooms/{room_id}/current: Set current song to {current_song_id}")
        return {"status": "updated", "current_song_id": current_song_id}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error setting current song: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/playback/started")
def playback_started(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Increment play_count after the display confirms three seconds of playback."""
    try:
        try:
            song_id = int(payload.get("song_id"))
        except (TypeError, ValueError):
            raise HTTPException(status_code=400, detail="song_id is required")

        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == "active",
        ).order_by(RoomSession.session_created_at.desc()).with_for_update().first()
        if not session:
            raise HTTPException(status_code=400, detail="No active session for this room")
        if session.current_song_id != song_id:
            raise HTTPException(status_code=409, detail="Song is not the session's current song")
        if not session.current_song_start_time:
            raise HTTPException(status_code=409, detail="Current song has no playback start time")

        elapsed_seconds = (
            datetime.now(timezone.utc) - session.current_song_start_time
        ).total_seconds()
        if elapsed_seconds < MIN_COUNTED_PLAY_SECONDS:
            raise HTTPException(
                status_code=409,
                detail=f"Song must play for at least {MIN_COUNTED_PLAY_SECONDS} seconds",
            )

        # The display may retry this notification, and more than one assigned
        # display can report the same occurrence. Include a small tolerance
        # before current_song_start_time because another client can refresh that
        # timestamp while the first client's start event is already committed.
        dedupe_boundary = session.current_song_start_time - timedelta(
            seconds=START_EVENT_DEDUP_SECONDS
        )
        existing_started = db.query(PlaybackEvent.id).filter(
            PlaybackEvent.room_id == room_id,
            PlaybackEvent.song_id == song_id,
            PlaybackEvent.event_type == "started",
            PlaybackEvent.timestamp >= dedupe_boundary,
        )
        if existing_started.first():
            return {"status": "already_recorded", "song_id": song_id}

        _record_song_started(db, room_id, song_id)
        db.commit()
        return {"status": "recorded", "song_id": song_id}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error recording playback start: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/playback/start_next")
def start_next_song(room_id: str, db: Session = Depends(get_db)):
    """Start playing the next song from the queue"""
    try:
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Get next item in queue (lowest position)
        next_item = db.query(QueueItem).filter(
            QueueItem.room_id == room_id
        ).order_by(QueueItem.position).first()
        
        if not next_item:
            print(f"POST /rooms/{room_id}/playback/start_next: No songs in queue")
            return {"status": "no_songs", "message": "Queue is empty"}
        
        # Require an active session (must be started by admin)
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).first()
        
        now = datetime.now(timezone.utc)
        
        if not session:
            # No active session — admin must start one first
            print(f"POST /rooms/{room_id}/playback/start_next: No active session — admin must start session first")
            return {
                "status": "no_session",
                "message": "No active session. Admin must start a session for this room first."
            }
        else:
            _start_session_timer_if_needed(session, now)
            # Update existing session with next song
            # DO NOT reset session_start_time if it already exists - timer should continue
            session.current_song_id = next_item.song_id
            session.current_song_start_time = now  # Only update current song start time
            print(f"POST /rooms/{room_id}/playback/start_next: Continuing session, timer NOT restarted")
        
        # Remove the song from queue
        db.delete(next_item)
        
        # Reorder remaining items
        remaining_items = db.query(QueueItem).filter(
            QueueItem.room_id == room_id,
            QueueItem.position > next_item.position
        ).all()
        
        for item in remaining_items:
            item.position -= 1
        
        # Commit all changes together (session creation/update, queue removal, room status)
        db.commit()
        db.refresh(session)
        
        # Get song details
        song = db.query(Song).filter(Song.id == next_item.song_id).first()
        
        print(f"POST /rooms/{room_id}/playback/start_next: Started playing song {next_item.song_id} ({song.title if song else 'unknown'})")
        return {
            "status": "playing",
            "song_id": next_item.song_id,
            "song_title": song.title if song else None,
            "file_url": song.file_url if song else None
        }
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error starting next song: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/playback/ended")
def playback_ended(room_id: str, db: Session = Depends(get_db)):
    """Handle playback ended - auto-start next song from queue if available"""
    try:
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Get active session
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).first()
        
        if session:
            # Clear current song
            session.current_song_id = None
            session.current_song_start_time = None
            db.commit()
        
        # Check if there's a next song in queue
        next_item = db.query(QueueItem).filter(
            QueueItem.room_id == room_id
        ).order_by(QueueItem.position).first()
        
        if next_item:
            # Auto-start next song (only if session exists — admin must have started it)
            now = datetime.now(timezone.utc)
            
            if not session:
                # No active session — cannot auto-play next song
                print(f"POST /rooms/{room_id}/playback/ended: No active session, cannot auto-play next song")
                return {"status": "no_session", "message": "No active session. Admin must start a session for this room first."}
            else:
                _start_session_timer_if_needed(session, now)
                # Update existing session with next song
                # DO NOT reset session_start_time if it already exists - timer should continue
                session.current_song_id = next_item.song_id
                session.current_song_start_time = now  # Only update current song start time
                print(f"POST /rooms/{room_id}/playback/ended: Continuing session, timer NOT restarted")
            
            # Remove from queue
            db.delete(next_item)
            
            # Reorder remaining items
            remaining_items = db.query(QueueItem).filter(
                QueueItem.room_id == room_id,
                QueueItem.position > next_item.position
            ).all()
            
            for item in remaining_items:
                item.position -= 1
            
            db.commit()
            db.refresh(session)
            
            song = db.query(Song).filter(Song.id == next_item.song_id).first()
            print(f"POST /rooms/{room_id}/playback/ended: Auto-started next song {next_item.song_id} ({song.title if song else 'unknown'})")
            
            # Return song details for immediate playback
            return {
                "status": "next_started",
                "song_id": next_item.song_id,
                "song_title": song.title if song else None,
                "song": {
                    "id": song.id,
                    "title": song.title,
                    "album": song.album,
                    "language": song.language,
                    "file_url": song.file_url,  # Frontend will need to get signed URL
                    "s3_key": song.file_url
                } if song else None
            }
        else:
            print(f"POST /rooms/{room_id}/playback/ended: No more songs in queue")
            return {"status": "ended", "message": "No more songs in queue"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error handling playback ended: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/start")
def start_room_session_short(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Start a session for a room - short endpoint /rooms/{room_id}/start"""
    try:
        # Support both "minutes" and "total_minutes" in payload
        # Only use default if neither is provided
        minutes = None
        if "total_minutes" in payload:
            minutes = payload.get("total_minutes")
        elif "minutes" in payload:
            minutes = payload.get("minutes")
        else:
            minutes = DEFAULT_SESSION_MINUTES
        
        if not minutes or minutes <= 0:
            raise HTTPException(status_code=400, detail="minutes must be a positive integer")
        
        print(f"📝 POST /rooms/{room_id}/start: Starting session with {minutes} minutes (from payload: {payload})")
        
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Check if there's already an active session (due to unique constraint)
        existing_session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).order_by(RoomSession.session_created_at.desc()).first()

        if not existing_session:
            existing_session = db.query(RoomSession).filter(
                RoomSession.room_id == room_id,
                RoomSession.status == 'completed'
            ).order_by(RoomSession.session_created_at.desc()).first()
        
        if existing_session:
            # Update existing session instead of creating new one
            print(f"POST /rooms/{room_id}/start: Updating existing session {existing_session.id}")
            print(f"📝 POST /rooms/{room_id}/start: Updating existing session - setting total_minutes to {minutes}")
            now = datetime.now(timezone.utc)
            existing_session.total_minutes = minutes
            existing_session.status = "active"
            # The countdown begins when the admin clicks Start Session.
            existing_session.session_start_time = now
            existing_session.session_end_time = now + timedelta(minutes=minutes)
            existing_session.current_song_id = None
            existing_session.current_song_start_time = None
            db.commit()
            db.refresh(existing_session)
            print(f"✅ POST /rooms/{room_id}/start: Session updated - total_minutes is now {existing_session.total_minutes}")
            
            # Update room status
            room.status = 'active'
            room.is_active = True
            db.commit()
            
            print(f"POST /rooms/{room_id}/start: Session updated with id {existing_session.id}")
            return {"status": "started", "session_id": str(existing_session.id), "updated": True}
        else:
            # Create new session
            now = datetime.now(timezone.utc)
            print(f"📝 POST /rooms/{room_id}/start: Creating new session with total_minutes={minutes}")
            new_session = RoomSession(
                room_id=room_id,
                status="active",
                total_minutes=minutes,
                session_created_at=now,
                session_start_time=now,
                session_end_time=now + timedelta(minutes=minutes),
                current_song_id=None,
                current_song_start_time=None
            )
            db.add(new_session)
            db.commit()
            db.refresh(new_session)
            print(f"✅ POST /rooms/{room_id}/start: Session created - total_minutes is {new_session.total_minutes}")
            
            # Update room status
            room.status = 'active'
            room.is_active = True
            db.commit()
            
            print(f"POST /rooms/{room_id}/start: Session created with id {new_session.id}")
            return {"status": "started", "session_id": str(new_session.id), "updated": False}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        error_str = str(e)
        print(f"Error starting session: {error_str}")
        raise HTTPException(status_code=500, detail=f"Error starting session: {error_str}")


@router.post("/{room_id}/sessions/start")
def start_room_session(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Start a session for a room - alternative endpoint under /rooms"""
    try:
        # Support both "minutes" and "total_minutes" in payload
        # Only use default if neither is provided
        minutes = None
        if "total_minutes" in payload:
            minutes = payload.get("total_minutes")
        elif "minutes" in payload:
            minutes = payload.get("minutes")
        else:
            minutes = DEFAULT_SESSION_MINUTES
        
        if not minutes or minutes <= 0:
            raise HTTPException(status_code=400, detail="minutes must be a positive integer")
        
        print(f"📝 POST /rooms/{room_id}/sessions/start: Starting session with {minutes} minutes (from payload: {payload})")
        
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Check if there's already an active session (due to unique constraint)
        existing_session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).order_by(RoomSession.session_created_at.desc()).first()

        if not existing_session:
            existing_session = db.query(RoomSession).filter(
                RoomSession.room_id == room_id,
                RoomSession.status == 'completed'
            ).order_by(RoomSession.session_created_at.desc()).first()
        
        if existing_session:
            # Update existing session instead of creating new one
            print(f"POST /rooms/{room_id}/sessions/start: Updating existing session {existing_session.id}")
            now = datetime.now(timezone.utc)
            existing_session.total_minutes = minutes
            existing_session.status = "active"
            # The countdown begins when the admin clicks Start Session.
            existing_session.session_start_time = now
            existing_session.session_end_time = now + timedelta(minutes=minutes)
            existing_session.current_song_id = None
            existing_session.current_song_start_time = None
            db.commit()
            db.refresh(existing_session)
            
            # Update room status
            room.status = 'active'
            room.is_active = True
            db.commit()
            
            print(f"POST /rooms/{room_id}/sessions/start: Session updated with id {existing_session.id}")
            return {"status": "started", "session_id": str(existing_session.id), "updated": True}
        else:
            # Create new session
            now = datetime.now(timezone.utc)
            new_session = RoomSession(
                room_id=room_id,
                status="active",
                total_minutes=minutes,
                session_created_at=now,
                session_start_time=now,
                session_end_time=now + timedelta(minutes=minutes),
                current_song_id=None,
                current_song_start_time=None
            )
            db.add(new_session)
            db.commit()
            db.refresh(new_session)
            
            # Update room status
            room.status = 'active'
            room.is_active = True
            db.commit()
            
            print(f"POST /rooms/{room_id}/sessions/start: Session created with id {new_session.id}")
            return {"status": "started", "session_id": str(new_session.id), "updated": False}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        error_str = str(e)
        print(f"Error starting session: {error_str}")
        raise HTTPException(status_code=500, detail=f"Error starting session: {error_str}")


@router.put("/{room_id}/status")
def update_room_status(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Update room status - used for extending sessions"""
    try:
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Get active session
        # Always extend the current active row first. The old combined query
        # could return an older completed row and then violate the database's
        # one-active-session-per-room constraint when reactivating it.
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).order_by(RoomSession.session_created_at.desc()).first()

        if not session:
            session = db.query(RoomSession).filter(
                RoomSession.room_id == room_id,
                RoomSession.status == 'completed'
            ).order_by(RoomSession.session_created_at.desc()).first()
        
        # Update total_minutes if provided
        if "total_minutes" in payload:
            total_minutes = payload["total_minutes"]
            if total_minutes and total_minutes > 0:
                if session:
                    # Update existing session
                    session.total_minutes = total_minutes
                    if session.session_start_time:
                        # Recalculate session_end_time
                        session.session_end_time = session.session_start_time + timedelta(minutes=total_minutes)
                    else:
                        # Session not started yet, just update total_minutes
                        now = datetime.now(timezone.utc)
                        session.session_end_time = now + timedelta(minutes=total_minutes)
                    db.commit()
                    print(f"PUT /rooms/{room_id}/status: Updated session total_minutes to {total_minutes}")
                else:
                    # No active session, create one
                    now = datetime.now(timezone.utc)
                    new_session = RoomSession(
                        room_id=room_id,
                        status="active",
                        total_minutes=total_minutes,
                        session_created_at=now,
                        session_start_time=None,
                        session_end_time=None,
                        current_song_id=None,
                        current_song_start_time=None
                    )
                    db.add(new_session)
                    db.commit()
                    print(f"PUT /rooms/{room_id}/status: Created new session with {total_minutes} minutes")
        
        return {"status": "updated"}
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error updating room status: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/end")
def end_room_session(room_id: str, db: Session = Depends(get_db)):
    """End a room session - stops playback, clears queue, and resets everything"""
    try:
        # Verify room exists
        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")
        
        # Get active session
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).first()
        
        # Clear current song and stop playback
        if session:
            session.current_song_id = None
            session.current_song_start_time = None
            session.status = 'ended'
            print(f"POST /rooms/{room_id}/end: Cleared current song and ended session")
        
        # Clear ALL queue items for this room
        queue_items = db.query(QueueItem).filter(
            QueueItem.room_id == room_id
        ).all()
        
        queue_count = len(queue_items)
        for item in queue_items:
            db.delete(item)
        
        print(f"POST /rooms/{room_id}/end: Cleared {queue_count} queue items")
        
        # Update room status
        room.status = 'available'
        room.is_active = False
        
        db.commit()
        
        print(f"POST /rooms/{room_id}/end: Session ended successfully - queue cleared, playback stopped")
        return {
            "status": "ended", 
            "message": "Session ended successfully",
            "queue_cleared": queue_count
        }
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error ending session: {e}")
        raise HTTPException(status_code=500, detail=str(e))


@router.post("/{room_id}/extend")
async def extend_room_session(room_id: str, payload: dict = Body(...), db: Session = Depends(get_db)):
    """Add minutes to the current session (extends remaining time, never shortens)."""
    try:
        add_minutes = payload.get("add_minutes") or payload.get("minutes") or payload.get("total_minutes")
        if not add_minutes or add_minutes <= 0:
            raise HTTPException(status_code=400, detail="add_minutes must be a positive integer")

        add_minutes = int(add_minutes)
        source = payload.get("source") or "admin"

        room = db.query(Room).filter(Room.id == room_id).first()
        if not room:
            raise HTTPException(status_code=404, detail="Room not found")

        # Prefer the current active session. Without an explicit preference,
        # PostgreSQL may return an older completed row first and reactivating it
        # violates the one-active-session-per-room unique constraint.
        session = db.query(RoomSession).filter(
            RoomSession.room_id == room_id,
            RoomSession.status == 'active'
        ).order_by(RoomSession.session_created_at.desc()).first()

        if not session:
            session = db.query(RoomSession).filter(
                RoomSession.room_id == room_id,
                RoomSession.status == 'completed'
            ).order_by(RoomSession.session_created_at.desc()).first()

        if not session:
            raise HTTPException(status_code=404, detail="No active session found for this room")

        now = datetime.now(timezone.utc)
        old_total = session.total_minutes or 0
        was_completed = session.status == 'completed'

        # ADD to total session length — never replace with a smaller value.
        session.total_minutes = old_total + add_minutes

        if was_completed:
            session.status = 'active'
            room.status = 'active'
            room.is_active = True
            session.session_start_time = now
            session.session_end_time = now + timedelta(minutes=add_minutes)
            session.total_minutes = add_minutes
            print(f"POST /rooms/{room_id}/extend: Restarted completed session with {add_minutes} min")
        elif session.session_start_time:
            session.session_end_time = session.session_start_time + timedelta(minutes=session.total_minutes)
            elapsed_minutes = (now - session.session_start_time).total_seconds() / 60
            remaining_minutes = max(0, session.total_minutes - elapsed_minutes)
            print(f"📝 POST /rooms/{room_id}/extend: Added {add_minutes} min — total now {session.total_minutes} min, ~{remaining_minutes:.1f} min remaining")
        else:
            session.session_end_time = now + timedelta(minutes=session.total_minutes)
            print(f"📝 POST /rooms/{room_id}/extend: Timer not started — added {add_minutes} min, total now {session.total_minutes} min")

        db.commit()
        db.refresh(session)

        await admin_ws_manager.broadcast({
            "type": "session_extended",
            "sessionId": str(session.id),
            "roomId": str(room.id),
            "roomName": room.name or "Room",
            "addedMinutes": add_minutes,
            "totalMinutes": session.total_minutes,
            "sessionEndTime": session.session_end_time.isoformat() if session.session_end_time else None,
            "source": source,
        })

        print(f"✅ POST /rooms/{room_id}/extend: +{add_minutes} min (was {old_total}, now {session.total_minutes})")
        return {
            "status": "extended",
            "added_minutes": add_minutes,
            "total_minutes": session.total_minutes,
            "session_end_time": session.session_end_time.isoformat() if session.session_end_time else None
        }
    except HTTPException:
        raise
    except Exception as e:
        db.rollback()
        print(f"Error extending session: {e}")
        raise HTTPException(
            status_code=409,
            detail="The session changed while adding time. Please try again.",
        )
