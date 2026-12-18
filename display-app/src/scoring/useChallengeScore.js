import { useCallback, useEffect, useRef, useState } from "react";

const SCORING_API_URL = import.meta.env.VITE_SCORING_API_URL || "http://localhost:8010";
const MAX_WAIT_MS = 650;
const SCORE_VISIBLE_MS = 5_000;
const LIVE_POLL_MS = 500;
const FETCH_TIMEOUT_MS = 500;

function originalScore(actualScore) {
  const bounded = Math.max(0, Math.min(100, actualScore));
  return Math.round(bounded * 10) / 10;
}

export default function useChallengeScore(roomId) {
  const [score, setScore] = useState(null);
  const requestTokenRef = useRef(0);
  const pollTimerRef = useRef(null);
  const hideTimerRef = useRef(null);
  const liveTimerRef = useRef(null);
  const cachedScoreRef = useRef(null);

  const clearTimers = useCallback(() => {
    window.clearTimeout(pollTimerRef.current);
    window.clearTimeout(hideTimerRef.current);
    window.clearTimeout(liveTimerRef.current);
  }, []);

  const fetchScore = useCallback(async (songId, notBefore = 0) => {
    let timeoutId;
    try {
      const response = await Promise.race([
        fetch(
          `${SCORING_API_URL}/api/v1/rooms/${encodeURIComponent(roomId)}/latest-score`,
          { cache: "no-store" }
        ),
        new Promise((_, reject) => {
          timeoutId = window.setTimeout(() => reject(new Error("Scoring request timed out")), FETCH_TIMEOUT_MS);
        }),
      ]);
      window.clearTimeout(timeoutId);
      if (!response.ok) return null;
      const state = await response.json();
      const sameSong = String(state?.song_id) === String(songId);
      const freshResult = Date.parse(state?.updated_at || 0) >= notBefore - 5_000;
      const overall = Number(state?.result?.overall_score);
      const usableResult = state?.result?.provisional === true || state?.status === "completed";
      if (!sameSong || !freshResult || !usableResult || !Number.isFinite(overall)) return null;
      return originalScore(overall);
    } catch {
      window.clearTimeout(timeoutId);
      return null;
    }
  }, [roomId]);

  const prepareScore = useCallback((songId) => {
    const token = ++requestTokenRef.current;
    window.clearTimeout(liveTimerRef.current);
    cachedScoreRef.current = null;
    if (!roomId || !songId) return;
    const startedAt = Date.now();

    const pollLive = async () => {
      const nextScore = await fetchScore(songId, startedAt);
      if (token !== requestTokenRef.current) return;
      if (Number.isFinite(nextScore)) cachedScoreRef.current = { songId: String(songId), score: nextScore };
      liveTimerRef.current = window.setTimeout(pollLive, LIVE_POLL_MS);
    };

    void pollLive();
  }, [fetchScore, roomId]);

  const waitForScore = useCallback((songId) => {
    if (!roomId || !songId) return Promise.resolve(null);
    const token = ++requestTokenRef.current;
    const requestedAt = Date.now();
    window.clearTimeout(pollTimerRef.current);
    window.clearTimeout(liveTimerRef.current);
    window.clearTimeout(hideTimerRef.current);

    return new Promise((resolve) => {
      const publish = (nextScore) => {
        setScore(nextScore);
        hideTimerRef.current = window.setTimeout(() => setScore(null), SCORE_VISIBLE_MS);
        resolve(nextScore);
      };
      const cached = cachedScoreRef.current;
      if (cached?.songId === String(songId) && Number.isFinite(cached.score)) {
        publish(cached.score);
        return;
      }

      const poll = async () => {
        if (token !== requestTokenRef.current || Date.now() - requestedAt > MAX_WAIT_MS) {
          resolve(null);
          return;
        }
        const nextScore = await fetchScore(songId, requestedAt);
        if (Number.isFinite(nextScore)) {
          publish(nextScore);
          return;
        }
        pollTimerRef.current = window.setTimeout(poll, 100);
      };
      void poll();
    });
  }, [fetchScore, roomId]);

  useEffect(() => () => {
    requestTokenRef.current += 1;
    clearTimers();
  }, [clearTimers]);

  return { score, prepareScore, waitForScore };
}
