from __future__ import annotations

import json
import os
import subprocess
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
import soundfile as sf

from .config import Settings
from .database import graph_preview
from .reference import ReferenceCatalog
from .scoring import HOP_SECONDS, calculate_score
from .store import RecordingStore, utc_now


os.environ.setdefault("NUMBA_CACHE_DIR", str(Path(__file__).resolve().parents[1] / ".numba_cache"))


class PitchRuntime:
    def __init__(self, settings: Settings):
        self.settings = settings
        self._session = None
        self._lock = threading.Lock()

    def extract(self, wav_path: Path) -> dict:
        with self._lock:
            if self._session is None:
                import torch
                from rmvpe_infer import RMVPESession

                device = self.settings.device
                if device == "auto":
                    device = "cuda" if torch.cuda.is_available() else "cpu"
                self._session = RMVPESession(
                    device=device,
                    hop_length=160,
                    cache_dir=self.settings.model_dir,
                ).load()
            audio, sample_rate = sf.read(wav_path, dtype="float32", always_2d=True)
            mono = np.mean(audio, axis=1, dtype=np.float32)
            f0 = np.asarray(
                self._session.infer(mono, sample_rate=sample_rate, thred=0.03, use_viterbi=False),
                dtype=np.float64,
            ).reshape(-1)
            voiced = np.isfinite(f0) & (f0 > 0)
            f0[~voiced] = np.nan
            return {"f0": f0, "voiced": voiced, "reliable": voiced.copy()}


class ProcessingQueue:
    def __init__(self, settings: Settings, store: RecordingStore, references: ReferenceCatalog, repository):
        self.settings = settings
        self.store = store
        self.references = references
        self.repository = repository
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="scoring-gpu")
        self.score_executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="scoring-live-score")
        self._score_requests: dict[str, int] = {}
        self._score_request_lock = threading.Lock()
        self.pitch = PitchRuntime(settings)
        if settings.device == "auto":
            import torch

            self.device = "cuda" if torch.cuda.is_available() else "cpu"
        else:
            self.device = settings.device

    def submit_segment(self, recording_id: str, sequence: int) -> None:
        if self.settings.enable_gpu_processing:
            self.executor.submit(self._process_segment, recording_id, sequence)

    def submit_finalize(self, recording_id: str) -> None:
        self.executor.submit(self._finalize, recording_id)

    def _process_segment(self, recording_id: str, sequence: int) -> None:
        try:
            state = self.store.get(recording_id)
            segment = next(item for item in state["segments"] if item["sequence"] == sequence)
            input_path = Path(segment["path"])
            work = self.store.directory(recording_id) / "work" / f"segment_{sequence:05d}"
            work.mkdir(parents=True, exist_ok=True)
            decoded = work / f"segment_{sequence:05d}.wav"
            subprocess.run(
                ["ffmpeg", "-y", "-v", "error", "-i", str(input_path), "-ac", "1", "-ar", "44100", str(decoded)],
                check=True,
            )
            demucs_out = work / "demucs"
            subprocess.run(
                [
                    os.sys.executable, "-m", "demucs", "--two-stems=vocals", "-n", "htdemucs",
                    "-d", self.device, "-o", str(demucs_out), str(decoded),
                ],
                check=True,
            )
            vocals = demucs_out / "htdemucs" / decoded.stem / "vocals.wav"
            track = self.pitch.extract(vocals)
            # Independent Demucs segments are least reliable at their edges.
            edge = min(20, len(track["f0"]) // 4)
            track["f0"][:edge] = np.nan
            track["f0"][-edge:] = np.nan
            track["voiced"][:edge] = False
            track["voiced"][-edge:] = False
            track["reliable"] = track["voiced"].copy()
            pitch_path = self.store.directory(recording_id) / "pitch" / f"{sequence:05d}.npz"
            np.savez_compressed(pitch_path, **track)
            segment.update({"status": "processed", "pitch_path": str(pitch_path), "processed_at": utc_now()})
            self.store.upsert_segment(recording_id, segment)
            self._request_live_score(recording_id, sequence)
        except Exception as exc:
            state = self.store.get(recording_id)
            for segment in state["segments"]:
                if segment["sequence"] == sequence:
                    segment.update({"status": "failed", "error": f"{type(exc).__name__}: {exc}"})
                    self.store.upsert_segment(recording_id, segment)
                    break

    def _request_live_score(self, recording_id: str, sequence: int) -> None:
        with self._score_request_lock:
            already_running = recording_id in self._score_requests
            self._score_requests[recording_id] = sequence
        if not already_running:
            self.score_executor.submit(self._refresh_live_score, recording_id)

    def _refresh_live_score(self, recording_id: str) -> None:
        while True:
            with self._score_request_lock:
                requested_sequence = self._score_requests.get(recording_id)
            if requested_sequence is None:
                return
            try:
                state = self.store.get(recording_id)
                if state.get("status") not in {"recording", "processing"}:
                    with self._score_request_lock:
                        self._score_requests.pop(recording_id, None)
                    return
                reference = self.references.load_track(state["song_id"])
                if reference is not None:
                    customer = self._assemble_customer(state)
                    result = calculate_score(customer, reference)
                    result.update({
                        "song_id": state["song_id"],
                        "reference_title": reference.get("title"),
                        "provisional": True,
                        "segments_processed": len([
                            item for item in state["segments"] if item.get("status") == "processed"
                        ]),
                        "processed_through_seconds": round(
                            max(
                                (
                                    item["started_offset_ms"] + item.get("duration_ms", 0)
                                    for item in state["segments"]
                                    if item.get("status") == "processed"
                                ),
                                default=0,
                            ) / 1000,
                            2,
                        ),
                    })
                    self.store.update_result_if_active(recording_id, result)
            except Exception:
                # A live preview is best-effort; finalization remains authoritative.
                pass
            with self._score_request_lock:
                if self._score_requests.get(recording_id) == requested_sequence:
                    self._score_requests.pop(recording_id, None)
                    return

    def _assemble_customer(self, state: dict) -> dict:
        processed = [segment for segment in state["segments"] if segment.get("status") == "processed"]
        if not processed:
            raise RuntimeError("No audio segments were processed")
        end_ms = max(segment["started_offset_ms"] + segment.get("duration_ms", 0) for segment in processed)
        frame_count = max(1, int(np.ceil(end_ms / (HOP_SECONDS * 1000))) + 1)
        f0 = np.full(frame_count, np.nan)
        voiced = np.zeros(frame_count, dtype=bool)
        for segment in sorted(processed, key=lambda item: item["sequence"]):
            saved = np.load(segment["pitch_path"], allow_pickle=False)
            start = int(round(segment["started_offset_ms"] / (HOP_SECONDS * 1000)))
            stop = min(frame_count, start + len(saved["f0"]))
            length = stop - start
            if length <= 0:
                continue
            f0[start:stop] = saved["f0"][:length]
            voiced[start:stop] = saved["voiced"][:length]
        return {"f0": f0, "voiced": voiced, "reliable": voiced.copy()}

    def _finalize(self, recording_id: str) -> None:
        try:
            state = self.store.update(recording_id, status="finalizing")
            failed = [item for item in state["segments"] if item.get("status") == "failed"]
            if failed:
                raise RuntimeError(f"{len(failed)} segment(s) failed processing")
            reference = self.references.load_track(state["song_id"])
            customer = self._assemble_customer(state)
            if reference is None:
                result = {
                    "song_id": state["song_id"],
                    "message": "Recording processed; reference pitch is not registered for this song.",
                    "graph": {"customer": graph_preview(customer)},
                }
                self.repository.save_performance(state, customer, result, "awaiting_reference")
                self.store.update(
                    recording_id,
                    status="awaiting_reference",
                    result=result,
                )
                return
            result = calculate_score(customer, reference)
            result.update({
                "song_id": state["song_id"],
                "reference_title": reference.get("title"),
                "segments_received": len(state["segments"]),
                "segments_processed": len([item for item in state["segments"] if item.get("status") == "processed"]),
            })
            self.repository.save_performance(state, customer, result, "completed")
            self.store.update(recording_id, status="completed", result=result)
        except Exception as exc:
            self.store.update(recording_id, status="failed", error=f"{type(exc).__name__}: {exc}")
        finally:
            if not self.settings.keep_customer_audio:
                try:
                    final_state = self.store.get(recording_id)
                    # Successful performances can discard raw customer audio.
                    # Keep failed recordings so a transient GPU/codec problem
                    # can be retried instead of permanently losing the take.
                    if final_state.get("status") in {"completed", "awaiting_reference"}:
                        for segment in final_state["segments"]:
                            Path(segment["path"]).unlink(missing_ok=True)
                except (KeyError, OSError):
                    pass
