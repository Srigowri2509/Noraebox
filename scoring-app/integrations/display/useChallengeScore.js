import { useCallback, useEffect, useRef, useState } from "react";

const SCORING_API_URL = import.meta.env.VITE_SCORING_API_URL || "http://localhost:8010";
const MAX_WAIT_MS = 1_000;
const SCORE_VISIBLE_MS = 5_000;

function customerFacingScore(actualScore, recordingId) {
  const rounded = Math.max(0, Math.min(100, Math.round(actualScore)));
  if (rounded >= 60) return rounded;
  const stableKey = String(recordingId || rounded);
  let hash = 0;
  for (let index = 0; index < stableKey.length; index += 1) {
    hash = ((hash * 31) + stableKey.charCodeAt(index)) >>> 0;
  }
  return 60 + (hash % 6);
}

export default function useChallengeScore(roomId) {
  const [score, setScore] = useState(null);
  const requestTokenRef = useRef(0);
  const pollTimerRef = useRef(null);
  const hideTimerRef = useRef(null);

  const clearTimers = useCallback(() => {
    window.clearTimeout(pollTimerRef.current);
    window.clearTimeout(hideTimerRef.current);
  }, []);

  const waitForScore = useCallback((songId) => {
    if (!roomId || !songId) return;
    const token = ++requestTokenRef.current;
    const requestedAt = Date.now();
    window.clearTimeout(pollTimerRef.current);
    window.clearTimeout(hideTimerRef.current);

    const poll = async () => {
      if (token !== requestTokenRef.current) return;
      if (Date.now() - requestedAt > MAX_WAIT_MS) return;
      try {
        const response = await fetch(
          `${SCORING_API_URL}/api/v1/rooms/${encodeURIComponent(roomId)}/latest-score`,
          { cache: "no-store" }
        );
        if (response.ok) {
          const state = await response.json();
          const sameSong = String(state?.song_id) === String(songId);
          const freshResult = Date.parse(state?.updated_at || 0) >= requestedAt - 5_000;
          const overall = Number(state?.result?.overall_score);
          const liveResult = ["recording", "processing", "finalizing"].includes(state?.status)
            && state?.result?.provisional === true;
          const finalResult = state?.status === "completed" && freshResult;
          if (sameSong && (liveResult || finalResult) && Number.isFinite(overall)) {
            setScore(customerFacingScore(overall, state?.recording_id));
            hideTimerRef.current = window.setTimeout(() => setScore(null), SCORE_VISIBLE_MS);
            return;
          }
          if (sameSong && freshResult && ["failed", "awaiting_reference"].includes(state?.status)) return;
        }
      } catch {
        // Challenge Mode is optional; display playback must never depend on scoring.
      }
      pollTimerRef.current = window.setTimeout(poll, 100);
    };

    void poll();
  }, [roomId]);

  useEffect(() => () => {
    requestTokenRef.current += 1;
    clearTimers();
  }, [clearTimers]);

  return { score, waitForScore };
}
