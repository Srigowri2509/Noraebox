const SCORING_URL = import.meta.env.VITE_SCORING_API_URL || "http://localhost:8010";

export function createScoringReporter(roomId, baseUrl = SCORING_URL) {
  const report = async (eventType, songId, positionSeconds = null) => {
    try {
      await fetch(`${baseUrl}/api/v1/display/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          room_id: String(roomId),
          song_id: Number(songId),
          event_type: eventType,
          position_seconds: positionSeconds == null ? null : Math.max(0, Number(positionSeconds)),
        }),
      });
    } catch (error) {
      console.warn("[SCORING] display event failed", eventType, error);
    }
  };

  return {
    started: (songId, positionSeconds) => report("started", songId, positionSeconds),
    paused: (songId, positionSeconds) => report("paused", songId, positionSeconds),
    resumed: (songId, positionSeconds) => report("resumed", songId, positionSeconds),
    seeked: (songId, positionSeconds) => report("seeked", songId, positionSeconds),
    ended: (songId, positionSeconds) => report("ended", songId, positionSeconds),
  };
}
