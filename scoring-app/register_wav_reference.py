from __future__ import annotations

import argparse
from pathlib import Path

from app.config import settings
from app.database import ScoringRepository
from app.processor import PitchRuntime


def main() -> None:
    parser = argparse.ArgumentParser(description="Register a reference graph from an isolated vocal WAV")
    parser.add_argument("--song-id", type=int, required=True)
    parser.add_argument("--title", required=True)
    parser.add_argument("--vocals-wav", type=Path, required=True)
    args = parser.parse_args()

    vocals_path = args.vocals_wav.resolve()
    if not vocals_path.is_file():
        raise FileNotFoundError(vocals_path)

    track = PitchRuntime(settings).extract(vocals_path)
    repository = ScoringRepository(settings.database_url)
    repository.create_tables()
    repository.upsert_reference(
        args.song_id,
        args.title,
        track,
        {
            "source": str(vocals_path),
            "frame_period_seconds": 0.01,
            "frame_count": len(track["f0"]),
        },
    )
    print(f"Stored reference graph for song {args.song_id}: {args.title}")


if __name__ == "__main__":
    main()
