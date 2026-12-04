# Noraebox scoring-app

`scoring-app` lives beside `tablet-app`, `display-app`, and `backend` in the
Noraebox repository. It records the tablet microphone only when the customer
selects Challenge Mode.

The tablet uploads independent 15-second segments while the song plays. The
GPU service uses Demucs to reduce the instruments and RMVPE to extract the
customer pitch. Most work therefore happens during the performance; after the
service refreshes a live score after each processed segment. When the song
ends, the display reads the already-prepared score within one second and shows
the number for five seconds. Final graph persistence continues in the background.

Raw customer audio is deleted after successful processing by default. The
derived customer graph and scoring details are stored in the database.

## Run locally

```powershell
cd "C:\Users\chava\React_Projects\Norebox\scoring-app"
python -m pip install -r requirements.txt
Copy-Item .env.example .env
python -m uvicorn app.main:app --host 0.0.0.0 --port 8010
```

Open `http://localhost:8010/docs` for the API. Set
`VITE_SCORING_API_URL=http://YOUR_SCORING_HOST:8010` when building the tablet.

## Store an original-singer graph

Precompute the original song's Phase-1 `pitch.json`, then associate it with the
numeric Noraebox song ID:

```powershell
python register_reference.py --song-id 123 --title "Example song" --pitch-json "C:\reference_pitch\123\pitch.json"
```

The compressed full-resolution reference and a preview are stored in
`scoring_reference_song_graphs`. Challenge performances are stored in
`scoring_customer_performances`. Unregistered songs become
`awaiting_reference`; the service never invents a score.

## Challenge Mode flow

1. Customer taps **Challenge Mode** on the tablet and approves the microphone.
2. The scoring pop-up says it is ready and then runs in the background.
3. When the display starts the queued song, recording starts automatically.
4. When playback ends, the final score pop-up shows the score and a line graph:
   green is the original singer, blue is the customer.
5. Closing Challenge Mode prevents ordinary karaoke sessions from recording.

The database always keeps the actual engineering score. On the display only,
actual scores through 60 are mapped to a stable value from 61 through 64,
scores from 61 through 80 are mapped proportionally into 70 through 80, and
scores from 80 through 100 are shown unchanged.

## Data policy

Only room ID, Noraebox session ID, song ID, the derived customer pitch graph,
and score details are durable. Set `SCORING_KEEP_CUSTOMER_AUDIO=true` only when
the business has a clear consent and retention policy for raw recordings.

See `AWS_DEPLOYMENT.md` for production deployment.
