# AWS deployment

## Recommended first production layout

- Keep the existing Noraebox backend and PostgreSQL/RDS.
- Run `scoring-app` on one Ubuntu EC2 GPU host. `g4dn.xlarge` is a practical
  starting point.
- Put the scoring host in the same VPC as RDS.
- Keep it warm so Demucs and RMVPE remain loaded.

## 1. Prepare the GPU host

Install the NVIDIA driver, Docker, and NVIDIA Container Toolkit. Verify:

```bash
nvidia-smi
docker run --rm --gpus all nvidia/cuda:12.4.1-base-ubuntu22.04 nvidia-smi
```

## 2. Copy and configure

```bash
sudo mkdir -p /opt/norebox/scoring-data
sudo chown -R $USER:$USER /opt/norebox
cd /opt/norebox/scoring-app
cp .env.example .env
```

Set production values in `.env`:

```dotenv
SCORING_DATABASE_URL=postgresql+psycopg2://USER:PASSWORD@RDS_HOST:5432/norebox
SCORING_DATA_DIR=/app/data
SCORING_DEVICE=cuda
SCORING_ENABLE_GPU_PROCESSING=true
SCORING_KEEP_CUSTOMER_AUDIO=false
SCORING_CORS_ORIGINS=https://YOUR_TABLET_ORIGIN
```

Only two namespaced tables are created: `scoring_reference_song_graphs` and
`scoring_customer_performances`.

## 3. Build and start

```bash
docker build -t noraebox-scoring:latest .
docker run -d --restart unless-stopped --name noraebox-scoring --gpus all \
  --env-file .env -p 8010:8010 \
  -v /opt/norebox/scoring-data:/app/data \
  noraebox-scoring:latest
curl http://127.0.0.1:8010/health
```

For automatic boot, copy `noraebox-scoring.service` to `/etc/systemd/system/`,
then run `sudo systemctl enable --now noraebox-scoring`.

## 4. Configure the tablet

Put an Application Load Balancer or nginx with TLS in front of port 8010. Set
the reachable HTTPS URL before building the tablet:

```dotenv
VITE_SCORING_API_URL=https://scoring.example.com
```

## 5. Load singer reference graphs

Run once per Noraebox song ID from a host that can reach RDS:

```bash
python3 register_reference.py --song-id 123 --title "Song title" --pitch-json /data/123/pitch.json
```

Verify with `GET /api/v1/references/123`. Customer results are available from
`GET /api/v1/performances/{recording_id}`.

## 6. Capacity test

Test the maximum expected number of simultaneous Challenge Mode rooms. This
version deliberately uses one GPU job at a time to avoid 8 GB VRAM exhaustion.
Add a durable queue and more GPU workers when concurrent-room finalization
exceeds the 20-second target. The customer-facing number is precomputed during
the song and should appear within one second.
