from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException, Query, Request, Response, status
from fastapi.middleware.cors import CORSMiddleware

from .config import settings
from .database import ScoringRepository
from .processor import ProcessingQueue
from .reference import ReferenceCatalog
from .scoring import score_title
from .schemas import DisplayEvent, RecordingCreate, RecordingCreated, RecordingFinalize
from .store import RecordingStore, utc_now


app = FastAPI(title="Noraebox Scoring Service", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=list(settings.cors_origins),
    allow_credentials="*" not in settings.cors_origins,
    allow_methods=["*"],
    allow_headers=["*"],
)

store = RecordingStore(settings.data_dir / "recordings")
repository = ScoringRepository(settings.database_url)
repository.create_tables()
references = ReferenceCatalog(settings.reference_catalog, repository)
processor = ProcessingQueue(settings, store, references, repository)


@app.get("/health")
def health() -> dict:
    return {
        "status": "ok",
        "gpu_processing": settings.enable_gpu_processing,
        "segment_seconds": settings.segment_seconds,
        "database": "connected",
    }


@app.post("/api/v1/recordings", response_model=RecordingCreated, status_code=status.HTTP_201_CREATED)
def create_recording(payload: RecordingCreate) -> RecordingCreated:
    existing = store.find_active(payload.room_id, payload.song_id)
    if existing:
        created_at = datetime.fromisoformat(existing["created_at"])
        resume_offset_ms = max(0, int((datetime.now(timezone.utc) - created_at).total_seconds() * 1000))
        next_sequence = max((item["sequence"] for item in existing["segments"]), default=-1) + 1
        return RecordingCreated(
            recording_id=existing["recording_id"],
            status=existing["status"],
            segment_seconds=settings.segment_seconds,
            next_sequence=next_sequence,
            resume_offset_ms=resume_offset_ms,
        )
    state = store.create({
        **payload.model_dump(mode="json"),
        "tablet_started_at": payload.tablet_started_at.isoformat() if payload.tablet_started_at else None,
    })
    return RecordingCreated(
        recording_id=state["recording_id"],
        status=state["status"],
        segment_seconds=settings.segment_seconds,
        next_sequence=0,
        resume_offset_ms=0,
    )


@app.put("/api/v1/recordings/{recording_id}/segments/{sequence}", status_code=status.HTTP_202_ACCEPTED)
async def upload_segment(
    recording_id: str,
    sequence: int,
    request: Request,
    started_offset_ms: int = Query(ge=0),
    duration_ms: int = Query(ge=0),
) -> dict:
    try:
        state = store.get(recording_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Recording not found")
    if state["status"] not in {"recording", "processing"}:
        raise HTTPException(status_code=409, detail=f"Recording is {state['status']}")
    body = await request.body()
    if not body:
        raise HTTPException(status_code=400, detail="Empty audio segment")
    if len(body) > settings.max_segment_bytes:
        raise HTTPException(status_code=413, detail="Audio segment exceeds configured limit")
    content_type = request.headers.get("content-type", state.get("mime_type") or "audio/webm")
    extension = ".m4a" if "mp4" in content_type or "m4a" in content_type else ".webm"
    segment_path = store.directory(recording_id) / "segments" / f"{sequence:05d}{extension}"
    segment_path.write_bytes(body)
    segment = {
        "sequence": sequence,
        "path": str(segment_path),
        "content_type": content_type,
        "bytes": len(body),
        "started_offset_ms": started_offset_ms,
        "duration_ms": duration_ms,
        "status": "queued" if settings.enable_gpu_processing else "received",
        "received_at": utc_now(),
    }
    store.upsert_segment(recording_id, segment)
    store.update(recording_id, status="processing" if settings.enable_gpu_processing else "recording")
    processor.submit_segment(recording_id, sequence)
    return {"status": segment["status"], "sequence": sequence}


@app.post("/api/v1/recordings/{recording_id}/finalize", status_code=status.HTTP_202_ACCEPTED)
def finalize_recording(recording_id: str, payload: RecordingFinalize) -> dict:
    try:
        state = store.get(recording_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Recording not found")
    if state["status"] in {"completed", "awaiting_reference", "failed"}:
        return state
    store.update(
        recording_id,
        status="finalizing",
        finalized_reason=payload.reason,
        tablet_ended_at=payload.tablet_ended_at.isoformat() if payload.tablet_ended_at else None,
    )
    processor.submit_finalize(recording_id)
    return {"recording_id": recording_id, "status": "finalizing"}


@app.get("/api/v1/recordings/{recording_id}")
def get_recording(recording_id: str) -> dict:
    try:
        return store.get(recording_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Recording not found")


@app.post("/api/v1/recordings/{recording_id}/rescore", status_code=status.HTTP_202_ACCEPTED)
def rescore_recording(recording_id: str) -> dict:
    """Retry a processed performance after its reference graph is registered."""
    try:
        state = store.get(recording_id)
    except KeyError:
        raise HTTPException(status_code=404, detail="Recording not found")
    if state["status"] not in {"awaiting_reference", "failed", "completed"}:
        raise HTTPException(status_code=409, detail=f"Recording is currently {state['status']}")
    store.update(recording_id, status="processing", error=None)
    processor.submit_finalize(recording_id)
    return {"recording_id": recording_id, "status": "processing"}


@app.get("/api/v1/performances/{recording_id}")
def get_performance(recording_id: str) -> dict:
    item = repository.performance_details(recording_id)
    if not item:
        raise HTTPException(status_code=404, detail="Performance not found")
    return item


@app.get("/api/v1/references/{song_id}")
def get_reference(song_id: int) -> dict:
    item = repository.reference_details(song_id)
    if not item:
        raise HTTPException(status_code=404, detail="Reference graph not found")
    return item


@app.get("/api/v1/rooms/{room_id}/latest-score")
def latest_score(room_id: str) -> dict:
    state = store.latest_score(room_id)
    if not state:
        raise HTTPException(status_code=404, detail="No score available for this room")
    return state


@app.get("/api/v1/sessions/{session_id}/summary")
def session_score_summary(session_id: str) -> dict:
    summary = repository.session_summary(session_id)
    average = summary.get("average_score")
    summary["title"] = score_title(average) if average is not None else None
    return summary


@app.post("/api/v1/display/events", status_code=status.HTTP_202_ACCEPTED)
def display_event(payload: DisplayEvent) -> dict:
    active = store.find_active(payload.room_id, payload.song_id)
    if not active:
        return {"status": "ignored", "reason": "no active recording"}
    store.add_display_event(active["recording_id"], {
        **payload.model_dump(mode="json"),
        "event_at": payload.event_at.isoformat() if payload.event_at else utc_now(),
    })
    return {"status": "recorded", "recording_id": active["recording_id"]}
