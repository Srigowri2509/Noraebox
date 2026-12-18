# Integration with the current Norebox repository

Inspected repository: `C:\Users\chava\React_Projects\Norebox`.

## Existing signals reused

- Tablet room identity: `localStorage.room_id`, exposed by
  `tablet-app/src/context/RoomContext.jsx`.
- Current playback: `GET /rooms/{room_id}/session`, already polled by
  `tablet-app/src/screens/Home.jsx`.
- Song identity: `session.current_song_id`.
- Display confirmation: `display-app/src/screens/Display.jsx` already calls
  `/rooms/{room_id}/playback/started` and `/playback/ended`.

No second room/session authority is introduced.

## Tablet changes

1. Copy `integrations/tablet/useKaraokeScoring.js` and
   `integrations/tablet/ScoringPanel.jsx` into `tablet-app/src/scoring/`.
2. Render `<ScoringPanel roomId={currentRoomId} />` once in `Home.jsx`.
3. Set `VITE_SCORING_API_URL` to the scoring-service URL.
4. On Android, add microphone permission to the generated application:

```xml
<uses-permission android:name="android.permission.RECORD_AUDIO" />
```

The guest must press **Enable scoring microphone** once. Browsers and Android
WebView do not allow a background page to grant microphone permission itself.

## Optional display events

Copy `integrations/display/scoringReporter.js` to `display-app/src/scoring/`.
Create a reporter with `roomId`. Call `started(songId, currentTime)` only after
the video `play()` succeeds, and call `ended(songId, currentTime)` before the
existing `/playback/ended` call. These events improve diagnostics but are not
required for the first working tablet recorder.

## Score display

`ScoringPanel` shows the completed score on the tablet. The same result is
available from:

```text
GET /api/v1/rooms/{room_id}/latest-score
GET /api/v1/recordings/{recording_id}
```

## Operational constraints

- One active recording per room/song is enforced by the tablet hook.
- Uploads are idempotent by `(recording_id, sequence)`.
- GPU processing is FIFO to avoid 8 GB VRAM contention.
- A missing reference produces `awaiting_reference`, never a fake score.
- Pauses and seeks are recorded as events; the first scoring implementation
  uses melodic alignment rather than assuming wall-clock-perfect playback.
