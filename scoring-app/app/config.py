from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv


PROJECT_DIR = Path(__file__).resolve().parents[1]
load_dotenv(PROJECT_DIR / ".env")


def _path(name: str, default: Path) -> Path:
    raw = os.getenv(name)
    path = Path(raw) if raw else default
    if not path.is_absolute():
        path = (PROJECT_DIR / path).resolve()
    return path


def _bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() in {"1", "true", "yes", "on"}


@dataclass(frozen=True)
class Settings:
    data_dir: Path = _path("SCORING_DATA_DIR", PROJECT_DIR / "data")
    reference_catalog: Path = _path(
        "SCORING_REFERENCE_CATALOG", PROJECT_DIR / "config" / "references.json"
    )
    model_dir: Path = _path("SCORING_MODEL_DIR", PROJECT_DIR.parent / "pitch_models")
    device: str = os.getenv("SCORING_DEVICE", "auto")
    segment_seconds: int = int(os.getenv("SCORING_SEGMENT_SECONDS", "15"))
    max_segment_bytes: int = int(os.getenv("SCORING_MAX_SEGMENT_BYTES", str(25 * 1024 * 1024)))
    cors_origins: tuple[str, ...] = tuple(
        item.strip() for item in os.getenv("SCORING_CORS_ORIGINS", "*").split(",") if item.strip()
    )
    enable_gpu_processing: bool = _bool("SCORING_ENABLE_GPU_PROCESSING", True)
    database_url: str = os.getenv(
        "SCORING_DATABASE_URL",
        os.getenv("DATABASE_URL", f"sqlite:///{(PROJECT_DIR / 'data' / 'scoring.db').as_posix()}"),
    )
    keep_customer_audio: bool = _bool("SCORING_KEEP_CUSTOMER_AUDIO", False)


settings = Settings()
