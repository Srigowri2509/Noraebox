from __future__ import annotations

import json
from pathlib import Path

import numpy as np


class ReferenceCatalog:
    def __init__(self, catalog_path: Path, repository=None):
        self.catalog_path = catalog_path
        self.repository = repository

    def entry(self, song_id: int) -> dict | None:
        if not self.catalog_path.exists():
            return None
        data = json.loads(self.catalog_path.read_text(encoding="utf-8"))
        return data.get(str(song_id))

    def load_track(self, song_id: int) -> dict | None:
        if self.repository:
            database_track = self.repository.load_reference(song_id)
            if database_track is not None:
                return database_track
        entry = self.entry(song_id)
        if not entry:
            return None
        pitch_path = Path(entry["pitch_json"])
        if not pitch_path.is_absolute():
            pitch_path = (self.catalog_path.parent / pitch_path).resolve()
        payload = json.loads(pitch_path.read_text(encoding="utf-8"))
        frames = payload["frames"]
        f0 = np.array([frame.get("f0_hz", np.nan) or np.nan for frame in frames], dtype=np.float64)
        voiced = np.array([bool(frame.get("voiced")) and np.isfinite(value) for frame, value in zip(frames, f0)])
        reliable = np.array([
            bool(frame.get("reliable", frame.get("voiced", False))) and voiced[index]
            for index, frame in enumerate(frames)
        ])
        return {
            "title": entry.get("title"),
            "f0": f0,
            "voiced": voiced,
            "reliable": reliable,
            "hop_seconds": float(payload.get("configuration", {}).get("frame_period_seconds", 0.01)),
        }
