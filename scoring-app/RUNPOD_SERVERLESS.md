# Noraebox scoring on RunPod Serverless

This image is a queue worker. It is not a Whisper, TTS, LLM, or ComfyUI image.

## Build and publish

From the `noraebox_scoring` directory:

```bash
docker build -f Dockerfile.runpod -t YOUR_REGISTRY/noraebox-scoring-runpod:latest .
docker push YOUR_REGISTRY/noraebox-scoring-runpod:latest
```

Use that full image name in RunPod's **Deploy from a Docker image** screen.

## Endpoint configuration

- Endpoint type: Queue
- Active workers: 0
- Maximum workers: 1 initially
- Idle timeout: 60-120 seconds
- Execution timeout: 180 seconds during benchmarking
- GPU group: A4000, A4500, RTX 4000, or RTX 2000 with 16 GB VRAM
- Start command: leave empty
- Persistent volume: not required when results and references are kept in AWS

The image caches Demucs weights. RMVPE uses `SCORING_MODEL_DIR` inside the
container. Benchmark cold-start behavior before production.

## Job input

Send audio through a short-lived HTTPS URL whenever possible. Do not expose the
RunPod API key in the tablet application; the existing Noraebox backend should
submit jobs.

```json
{
  "input": {
    "action": "process_segment",
    "recording_id": "4ed8d37e-2fca-4c17-a329-589c72bd61ef",
    "song_id": 1560,
    "sequence": 0,
    "started_offset_ms": 0,
    "duration_ms": 15000,
    "content_type": "audio/mp4",
    "audio_url": "https://example.invalid/short-lived-presigned-url"
  }
}
```

The result contains a compressed pitch track, a small preview, timing metadata,
and processing duration. The AWS backend should persist the track, assemble the
full performance, calculate the live/final score, and delete raw audio.

## Health job

```json
{"input": {"action": "health"}}
```
