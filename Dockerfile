FROM pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    TORCH_HOME=/opt/noraebox-models/torch \
    SCORING_MODEL_DIR=/opt/noraebox-models/rmvpe \
    SCORING_DEVICE=cuda \
    SCORING_MAX_SEGMENT_BYTES=26214400

RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg git libsndfile1 ca-certificates && \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY scoring-app/requirements-runpod.txt ./
RUN python -m pip install --no-cache-dir -r requirements-runpod.txt

COPY scoring-app/app ./app
COPY scoring-app/runpod_worker.py ./

RUN mkdir -p "$TORCH_HOME" "$SCORING_MODEL_DIR" && \
    python -c "from demucs.pretrained import get_model; get_model('htdemucs')"

CMD ["python", "-u", "runpod_worker.py"]
