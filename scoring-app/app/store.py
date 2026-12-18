from __future__ import annotations

import json
import threading
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat()


class RecordingStore:
    def __init__(self, root: Path):
        self.root = root
        self.root.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()

    def directory(self, recording_id: str) -> Path:
        return self.root / recording_id

    def _state_path(self, recording_id: str) -> Path:
        return self.directory(recording_id) / "state.json"

    def create(self, payload: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            recording_id = str(uuid.uuid4())
            directory = self.directory(recording_id)
            (directory / "segments").mkdir(parents=True)
            (directory / "pitch").mkdir(parents=True)
            state = {
                "recording_id": recording_id,
                "room_id": str(payload["room_id"]),
                "song_id": int(payload["song_id"]),
                "noraebox_session_id": payload.get("noraebox_session_id"),
                "mime_type": payload.get("mime_type"),
                "tablet_started_at": payload.get("tablet_started_at"),
                "created_at": utc_now(),
                "updated_at": utc_now(),
                "status": "recording",
                "segments": [],
                "display_events": [],
                "result": None,
                "error": None,
            }
            self._write(state)
            return state

    def get(self, recording_id: str) -> dict[str, Any]:
        with self._lock:
            path = self._state_path(recording_id)
            if not path.exists():
                raise KeyError(recording_id)
            return json.loads(path.read_text(encoding="utf-8"))

    def update(self, recording_id: str, **changes: Any) -> dict[str, Any]:
        with self._lock:
            state = self.get(recording_id)
            state.update(changes)
            state["updated_at"] = utc_now()
            self._write(state)
            return state

    def update_result_if_active(self, recording_id: str, result: dict[str, Any]) -> bool:
        """Publish a live score without overwriting a final result."""
        with self._lock:
            state = self.get(recording_id)
            if state.get("status") not in {"recording", "processing"}:
                return False
            state["result"] = result
            state["updated_at"] = utc_now()
            self._write(state)
            return True

    def upsert_segment(self, recording_id: str, segment: dict[str, Any]) -> dict[str, Any]:
        with self._lock:
            state = self.get(recording_id)
            segments = [item for item in state["segments"] if item["sequence"] != segment["sequence"]]
            segments.append(segment)
            state["segments"] = sorted(segments, key=lambda item: item["sequence"])
            state["updated_at"] = utc_now()
            self._write(state)
            return state

    def add_display_event(self, recording_id: str, event: dict[str, Any]) -> None:
        with self._lock:
            state = self.get(recording_id)
            state["display_events"].append(event)
            state["updated_at"] = utc_now()
            self._write(state)

    def find_active(self, room_id: str, song_id: int | None = None) -> dict[str, Any] | None:
        with self._lock:
            candidates = []
            for state_path in self.root.glob("*/state.json"):
                try:
                    state = json.loads(state_path.read_text(encoding="utf-8"))
                except (OSError, json.JSONDecodeError):
                    continue
                if state.get("room_id") != str(room_id):
                    continue
                if song_id is not None and state.get("song_id") != int(song_id):
                    continue
                if state.get("status") in {"recording", "processing", "finalizing"}:
                    candidates.append(state)
            return max(candidates, key=lambda item: item["created_at"]) if candidates else None

    def latest_score(self, room_id: str) -> dict[str, Any] | None:
        completed = []
        for state_path in self.root.glob("*/state.json"):
            try:
                state = json.loads(state_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError):
                continue
            if state.get("room_id") == str(room_id) and state.get("result"):
                completed.append(state)
        return max(completed, key=lambda item: item["updated_at"]) if completed else None

    def _write(self, state: dict[str, Any]) -> None:
        path = self._state_path(state["recording_id"])
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".tmp")
        temporary.write_text(json.dumps(state, indent=2), encoding="utf-8")
        temporary.replace(path)
