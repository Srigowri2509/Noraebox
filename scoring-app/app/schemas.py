from __future__ import annotations

from datetime import datetime
from typing import Literal

from pydantic import BaseModel, Field


class RecordingCreate(BaseModel):
    room_id: str = Field(min_length=1, max_length=128)
    song_id: int
    noraebox_session_id: str | None = None
    mime_type: str = "audio/webm;codecs=opus"
    tablet_started_at: datetime | None = None


class RecordingFinalize(BaseModel):
    reason: Literal["ended", "skipped", "song_changed", "session_ended", "manual"] = "ended"
    tablet_ended_at: datetime | None = None


class DisplayEvent(BaseModel):
    room_id: str
    song_id: int
    event_type: Literal["started", "paused", "resumed", "seeked", "ended"]
    position_seconds: float | None = Field(default=None, ge=0)
    event_at: datetime | None = None


class RecordingCreated(BaseModel):
    recording_id: str
    status: str
    segment_seconds: int
    next_sequence: int = 0
    resume_offset_ms: int = 0
