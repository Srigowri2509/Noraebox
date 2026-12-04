from __future__ import annotations

import base64
import io
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

import numpy as np

from app.config import Settings
from app.database import graph_preview
from app.processor import PitchRuntime


SETTINGS = Settings()
PITCH = PitchRuntime(SETTINGS)
MAX_SEGMENT_BYTES = SETTINGS.max_segment_bytes
ALLOWED_URL_SCHEMES = {"https"}


def _read_limited(response, limit: int) -> bytes:
    buffer = io.BytesIO()
    while True:
        chunk = response.read(min(1024 * 1024, limit + 1 - buffer.tell()))
        if not chunk:
            return buffer.getvalue()
        buffer.write(chunk)
        if buffer.tell() > limit:
            raise ValueError(f"Audio segment exceeds {limit} bytes")


def _download_audio(url: str) -> bytes:
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme not in ALLOWED_URL_SCHEMES:
        raise ValueError("audio_url must use HTTPS")
    request = urllib.request.Request(url, headers={"User-Agent": "noraebox-runpod-worker/1.0"})
    with urllib.request.urlopen(request, timeout=45) as response:
        content_length = response.headers.get("Content-Length")
        if content_length and int(content_length) > MAX_SEGMENT_BYTES:
            raise ValueError(f"Audio segment exceeds {MAX_SEGMENT_BYTES} bytes")
        return _read_limited(response, MAX_SEGMENT_BYTES)


def _audio_bytes(payload: dict[str, Any]) -> bytes:
    if payload.get("audio_url"):
        return _download_audio(str(payload["audio_url"]))
    encoded = payload.get("audio_base64")
    if not encoded:
        raise ValueError("Provide audio_url or audio_base64")
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError) as exc:
        raise ValueError("audio_base64 is not valid base64") from exc
    if not data:
        raise ValueError("Audio segment is empty")
    if len(data) > MAX_SEGMENT_BYTES:
        raise ValueError(f"Audio segment exceeds {MAX_SEGMENT_BYTES} bytes")
    return data


def _extension(content_type: str) -> str:
    value = content_type.lower()
    if "mp4" in value or "m4a" in value or "aac" in value:
        return ".m4a"
    if "wav" in value:
        return ".wav"
    if "mpeg" in value or "mp3" in value:
        return ".mp3"
    return ".webm"


def _encode_track(track: dict[str, Any]) -> str:
    buffer = io.BytesIO()
    np.savez_compressed(
        buffer,
        f0=np.asarray(track["f0"], dtype=np.float32),
        voiced=np.asarray(track["voiced"], dtype=bool),
        reliable=np.asarray(track.get("reliable", track["voiced"]), dtype=bool),
    )
    return base64.b64encode(buffer.getvalue()).decode("ascii")


def _device() -> str:
    if SETTINGS.device != "auto":
        return SETTINGS.device
    import torch

    return "cuda" if torch.cuda.is_available() else "cpu"


def process_segment(payload: dict[str, Any]) -> dict[str, Any]:
    sequence = int(payload.get("sequence", 0))
    started_offset_ms = max(0, int(payload.get("started_offset_ms", 0)))
    content_type = str(payload.get("content_type") or "audio/webm")
    audio = _audio_bytes(payload)
    started = time.perf_counter()

    work = Path(tempfile.mkdtemp(prefix="noraebox-segment-"))
    try:
        source = work / f"segment{_extension(content_type)}"
        source.write_bytes(audio)
        decoded = work / "segment.wav"
        subprocess.run(
            ["ffmpeg", "-y", "-v", "error", "-i", str(source), "-ac", "1", "-ar", "44100", str(decoded)],
            check=True,
            timeout=45,
        )
        demucs_out = work / "demucs"
        device = _device()
        subprocess.run(
            [
                os.sys.executable,
                "-m",
                "demucs",
                "--two-stems=vocals",
                "-n",
                "htdemucs",
                "-d",
                device,
                "-o",
                str(demucs_out),
                str(decoded),
            ],
            check=True,
            timeout=120,
        )
        vocals = demucs_out / "htdemucs" / decoded.stem / "vocals.wav"
        if not vocals.exists():
            raise RuntimeError("Demucs did not produce vocals.wav")
        track = PITCH.extract(vocals)
        edge = min(20, len(track["f0"]) // 4)
        if edge:
            track["f0"][:edge] = np.nan
            track["f0"][-edge:] = np.nan
            track["voiced"][:edge] = False
            track["voiced"][-edge:] = False
        track["reliable"] = track["voiced"].copy()

        elapsed_ms = round((time.perf_counter() - started) * 1000)
        return {
            "status": "processed",
            "recording_id": payload.get("recording_id"),
            "song_id": payload.get("song_id"),
            "sequence": sequence,
            "started_offset_ms": started_offset_ms,
            "duration_ms": max(0, int(payload.get("duration_ms", 0))),
            "hop_seconds": 0.01,
            "frame_count": int(len(track["f0"])),
            "voiced_frame_count": int(np.count_nonzero(track["voiced"])),
            "pitch_npz_base64": _encode_track(track),
            "preview": graph_preview(track, step=10),
            "processing_ms": elapsed_ms,
            "device": device,
        }
    finally:
        shutil.rmtree(work, ignore_errors=True)


def health() -> dict[str, Any]:
    import torch

    return {
        "status": "ok",
        "service": "noraebox-scoring-runpod",
        "cuda_available": bool(torch.cuda.is_available()),
        "device": _device(),
        "gpu": torch.cuda.get_device_name(0) if torch.cuda.is_available() else None,
        "max_segment_bytes": MAX_SEGMENT_BYTES,
    }


def handler(job: dict[str, Any]) -> dict[str, Any]:
    payload = job.get("input")
    if not isinstance(payload, dict):
        raise ValueError("job.input must be an object")
    action = str(payload.get("action") or "process_segment")
    if action == "health":
        return health()
    if action == "process_segment":
        return process_segment(payload)
    raise ValueError(f"Unsupported action: {action}")


if __name__ == "__main__":
    import runpod

    print(json.dumps({"service": "noraebox-scoring-runpod", "status": "starting"}), flush=True)
    runpod.serverless.start({"handler": handler})
