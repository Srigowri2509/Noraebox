from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np

from app.config import settings
from app.database import ScoringRepository


PROJECT = Path(__file__).resolve().parent


def main() -> None:
    parser = argparse.ArgumentParser(description="Register precomputed reference pitch for a Noraebox song")
    parser.add_argument("--song-id", type=int, required=True)
    parser.add_argument("--title", required=True)
    pitch_source = parser.add_mutually_exclusive_group(required=True)
    pitch_source.add_argument("--pitch-json", type=Path)
    pitch_source.add_argument("--pitch-npz", type=Path)
    parser.add_argument("--source-audio", type=Path)
    args = parser.parse_args()
    pitch_path = (args.pitch_json or args.pitch_npz).resolve()
    if args.pitch_npz:
        with np.load(pitch_path, allow_pickle=False) as saved:
            f0 = saved["f0"].astype(np.float64)
            voiced = saved["voiced"].astype(bool)
            reliable = saved.get("reliable", saved["voiced"]).astype(bool)
        frame_period_seconds = 0.01
    else:
        payload = json.loads(pitch_path.read_text(encoding="utf-8"))
        if not isinstance(payload.get("frames"), list) or not payload["frames"]:
            raise ValueError(f"{pitch_path} does not contain frame-level pitch data")
        frames = payload["frames"]
        f0 = np.array([frame.get("f0_hz", np.nan) or np.nan for frame in frames], dtype=np.float64)
        voiced = np.array([bool(frame.get("voiced")) and np.isfinite(value) for frame, value in zip(frames, f0)])
        reliable = np.array([
            bool(frame.get("reliable", frame.get("voiced", False))) and voiced[index]
            for index, frame in enumerate(frames)
        ])
        frame_period_seconds = payload.get("configuration", {}).get("frame_period_seconds", 0.01)
    repository = ScoringRepository(settings.database_url)
    repository.create_tables()
    repository.upsert_reference(
        args.song_id,
        args.title,
        {"f0": f0, "voiced": voiced, "reliable": reliable},
        {
            "source": str(pitch_path),
            "source_audio": str(args.source_audio.resolve()) if args.source_audio else None,
            "frame_period_seconds": frame_period_seconds,
            "frame_count": len(f0),
        },
    )
    print(f"Stored reference graph for song {args.song_id}: {args.title}")


if __name__ == "__main__":
    main()
