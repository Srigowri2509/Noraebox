import React, { useEffect, useMemo, useState, useRef, useCallback } from "react";
import Navbar from "../components/Navbar";
import VideoPlayer from "../components/VideoPlayer";
import PlaybackControls from "../components/PlaybackControls";
import SessionHistoryModal from "../components/SessionHistoryModal";
import ExtensionPrompt from "../components/ExtensionPrompt";
import ScoreOverlay from "../scoring/ScoreOverlay";
import useChallengeScore from "../scoring/useChallengeScore";
import { SCORE_TIERS, getScoreTier } from "../scoring/scoreTiers";
import { api, API_BASE } from "../api";
import { safeGet, safeSet, safeSessionGet, safeSessionSet } from "../utils/safeStorage";
import { unlockAudio } from "../utils/audioUnlock";
import {
  isLowPowerDevice,
  isTelevisionDisplay,
  isSamsungTizenDisplay,
  isCacheEnabled,
} from "../utils/device";
import { fetchSongWithUrl } from "../utils/fetchSongWithUrl";
import { resolvePlayableUrl } from "../cache/resolvePlayableUrl";
import { warmMediaUrl } from "../cache/mediaWarmup";
import {
  initNextSongCache,
  ensureNext,
  getLocalUrl,
  onSongStarted,
  clear as clearNextSongCache,
  logReadyBeforeSongEnd,
} from "../cache/nextSongCache";

// Transition clips bundled with the app (public/transcitions/*.mp4).
const TRANSITION_IDS = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"];
const TRANSCITIONS_FOLDER = "transcitions";
const SCORE_VIDEO_IDS = SCORE_TIERS.map((tier) => tier.id);
const SCORING_FOLDER = "scoring";
// TVs poll less aggressively — 8 rooms × 1 req/s starves the WebView network
// stack during video playback; backend itself handles load fine at ~3s intervals.
const POLL_INTERVAL_MS = isTelevisionDisplay() ? 3000 : 1000;
const FINAL_SUMMARY_DURATION_MS = 10 * 1000;
const COUNTED_PLAY_SECONDS = 3;
const EXTENSION_PROMPT_THRESHOLD_MS = 5 * 60 * 1000;

// Acer/Android TV APKs: transitions stay on, but we avoid preloading extra
// decoders during a song. VITE_LOW_POWER=true disables transitions entirely.
const NATIVE_TV = isTelevisionDisplay();
const SAMSUNG_TV = isSamsungTizenDisplay();
const LOW_POWER = isLowPowerDevice();

function buildTransitionVideoUrls() {
  return TRANSITION_IDS.map((id) => {
    const relativePath = `${TRANSCITIONS_FOLDER}/${id}.mp4`;
    if (typeof window !== "undefined") {
      try {
        return new URL(relativePath, window.location.href).href;
      } catch {
        /* fall through */
      }
    }
    return `/${relativePath}`;
  });
}

function buildScoringVideoUrls() {
  return Object.fromEntries(SCORE_VIDEO_IDS.map((id) => {
    const relativePath = `${SCORING_FOLDER}/${id}.mp4`;
    if (typeof window !== "undefined") {
      try {
        return [id, new URL(relativePath, window.location.href).href];
      } catch {
        /* fall through */
      }
    }
    return [id, `/${relativePath}`];
  }));
}

function scoringVideoFor(score, urls) {
  if (!Number.isFinite(score)) return "";
  return urls[getScoreTier(score).id] || "";
}

function pickRandom(list, avoid) {
  if (!list?.length) return "";
  const pool = avoid ? list.filter((u) => u !== avoid) : list;
  const from = pool.length ? pool : list;
  return from[Math.floor(Math.random() * from.length)] || "";
}

function queueHeadId(queue) {
  const head = queue?.[0];
  if (!head) return null;
  return head.song_id || head.id || (head.song && head.song.id) || null;
}

function sid(id) {
  if (id == null || id === "") return null;
  return String(id);
}

/** Milliseconds until session end from API fields (works without remaining_seconds). */
function remainingMsFromSession(session) {
  if (!session) return null;
  if (session.remaining_seconds != null) {
    return Math.max(0, session.remaining_seconds) * 1000;
  }
  if (session.session_end_time) {
    const endMs = Date.parse(session.session_end_time);
    if (!Number.isNaN(endMs)) return Math.max(0, endMs - Date.now());
  }
  return null;
}

function isArmedLocal(armed) {
  return armed?.source === "local" || String(armed?.url || "").includes("_capacitor_file_");
}

/** Swap a remote armed URL for a local file when the cache download finishes. */
async function tryUpgradeArmedToLocal(songId, armed) {
  const id = sid(songId);
  if (!id) {
    console.log("[CACHE] armed_upgrade_skip", { reason: "no_song_id" });
    return null;
  }
  if (!isCacheEnabled()) {
    console.log("[CACHE] armed_upgrade_skip", { reason: "cache_disabled", songId: id });
    return null;
  }
  if (!armed?.url) {
    console.log("[CACHE] armed_upgrade_skip", { reason: "no_armed_url", songId: id });
    return null;
  }
  if (sid(armed.id) !== id) {
    console.log("[CACHE] armed_upgrade_skip", {
      reason: "id_mismatch",
      songId: id,
      armedId: armed.id ?? null,
    });
    return null;
  }
  if (isArmedLocal(armed)) {
    return null;
  }

  console.log("[CACHE] armed_upgrade_start", { songId: id });
  const localUrl = await getLocalUrl(id);
  if (!localUrl) {
    console.log("[CACHE] armed_upgrade_skip", { reason: "local_unavailable", songId: id });
    return null;
  }

  console.log("[CACHE] armed_upgrade_success", { songId: id });
  console.log("[CACHE] armed_source remote->local", id);
  return { id, url: localUrl, source: "local" };
}

/** Resolve the next song after /playback/ended — backend queue is authoritative. */
async function resolveNextAfterEnded(endedRes, armedFallback) {
  if (endedRes?.status === "next_started" && endedRes.song_id) {
    const id = sid(endedRes.song_id);
    // The queue head is resolved and cached while the current song is still
    // playing. Reuse it when the backend confirms the same song instead of
    // doing another cache/network lookup after the final frame has frozen.
    if (
      sid(armedFallback?.id) === id &&
      armedFallback?.url
    ) {
      return armedFallback;
    }
    const loaded = await resolvePlayableUrl(id);
    if (loaded?.videoUrl) {
      return { id, url: loaded.videoUrl, source: loaded.source || "remote" };
    }
  }
  if (endedRes?.status === "ended") {
    return null;
  }
  if (armedFallback?.id && armedFallback?.url) {
    return armedFallback;
  }
  return null;
}

/*
 * Display controller — explicit state machine.
 *
 * States: LOGO | SONG | TRANSITION | EXTENSION_PROMPT | ENDING
 *   - NEXT_SONG is not a visible state; it is the "armed" next song that is
 *     fully preloaded into a hidden element while the current SONG plays.
 *
 * The 4 scenarios:
 *   1. Song ends, queue has songs : SONG -> TRANSITION -> next SONG
 *   2. Skip                       : SONG -> next SONG (instant, no transition)
 *   3. Song ends, queue empty     : SONG -> TRANSITION -> LOGO
 *   4. Timer expires (any time)   : -> LOGO (hard cut, cancels everything)
 *
 * Preloading: the moment a SONG begins we arm both the transition clip and the
 * next song into hidden elements. State changes are then pure visibility
 * toggles handled by VideoPlayer — never a fetch or load at transition time.
 */
export default function Display({ roomId }) {
  const videoRef = useRef(null);
  const transitionUrls = useMemo(() => buildTransitionVideoUrls(), []);
  const scoringVideoUrls = useMemo(() => buildScoringVideoUrls(), []);

  // The seven local score clips total less than 1 MB. Warm them into the web
  // cache once so selecting a tier at song end does not add a network delay.
  useEffect(() => {
    Object.values(scoringVideoUrls).forEach((url) => {
      void fetch(url, { cache: "force-cache" }).catch(() => {});
    });
  }, [scoringVideoUrls]);

  // UI state (Navbar only).
  const [timeLeft, setTimeLeft] = useState(null);
  const [nextSongBanner, setNextSongBanner] = useState(null);
  const [playedSongs, setPlayedSongs] = useState([]);
  const [finalSummaryVisible, setFinalSummaryVisible] = useState(false);
  const [finalSummarySessionId, setFinalSummarySessionId] = useState(null);
  const [extensionPrompt, setExtensionPrompt] = useState(null);
  const [scoreRevealScore, setScoreRevealScore] = useState(null);
  const { prepareScore, waitForScore } = useChallengeScore(roomId);

  // Interaction gate: the browser blocks all autoplay until the user performs
  // a gesture. We show a fullscreen overlay on mount; a single click/tap/key
  // satisfies the autoplay requirement for the whole page session. No song,
  // transition, or logo video is driven until interactedRef is true.
  const [needsInteraction, setNeedsInteraction] = useState(true);
  const [startupSongReady, setStartupSongReady] = useState(false);
  const interactedRef = useRef(false);
  const startupSongRef = useRef(null);
  const startupPrimeIdRef = useRef(null);

  // ---- State machine refs --------------------------------------------------
  const stageRef = useRef("LOGO"); // LOGO | SONG | TRANSITION | EXTENSION_PROMPT | ENDING
  const currentSongIdRef = useRef(null); // id the controller believes is current
  const hasPlayedRef = useRef(false);

  // Armed (preloaded) assets for the current song.
  const armedNextRef = useRef(null); // { id, url } | null
  const armedTransitionRef = useRef(""); // transition url armed for this song
  // After a natural song end we remember what the transition should resolve to.
  const transitionTargetRef = useRef(null); // { type: 'song', id, url } | { type: 'logo' }
  const transitionResolutionRef = useRef(null); // backend next-song work running behind the score reveal

  // Session / timer coordination.
  const lastSessionIdRef = useRef(null);
  const activeSessionIdRef = useRef(null);
  const recordedPlaybackKeyRef = useRef(null);
  const playedSongSequenceRef = useRef(0);
  const playedHistoryStorageKeyRef = useRef(null);
  const summaryHideTimerRef = useRef(null);
  const extensionNotificationRegistrationRef = useRef(null);
  const scheduledExtensionRef = useRef(null);
  const extensionResumeTargetRef = useRef(null);
  const extensionResumeBusyRef = useRef(false);
  const resumeAfterExtensionPromptRef = useRef(null);
  const sessionEndMsRef = useRef(null); // absolute deadline synced from backend each poll
  const finalizedRef = useRef(false); // hard-cut lock until backend confirms session ended
  const queueAdvancingRef = useRef(false);
  const queueAdvancingAtRef = useRef(0);
  const sessionActiveRef = useRef(false);
  const queueLenRef = useRef(0);
  const lastLogoNudgeAtRef = useRef(0);
  const lastLogoPlayAttemptAtRef = useRef(0);

  // Guards.
  const busyRef = useRef(false); // a swap/transition op is in flight
  const songEndLockRef = useRef(false);
  const transitionStartedAtRef = useRef(0);
  const bannerKeyRef = useRef(""); // avoids re-rendering the banner every poll
  // Poll-exclusive playback drive: ensures only one cold-start/skip op runs at
  // a time WITHOUT ever blocking the poll loop itself (ops are fire-and-forget).
  const driveLockRef = useRef(false);
  const driveLockAtRef = useRef(0);
  const driveWatchdogRef = useRef(null);
  const driveSeqRef = useRef(0);
  const backendSongIdRef = useRef(null);
  const armingRef = useRef(false); // prevents overlapping armAssets() runs
  const skipTargetRef = useRef(null); // skip in-flight target — stops poll re-preempt loop
  const transitionEndLockRef = useRef(false);
  const queueHeadRef = useRef(null); // invalidate armed next when queue head changes (reorder)
  const playCountQualificationRef = useRef({ token: 0, timer: null });

  // ---- On-screen debug overlay (Android TV has no visible console) ----------
  const [showDebug, setShowDebug] = useState(false);
  const [, setDebugTick] = useState(0);
  const dbg = useRef({
    poll: "—",
    backendSong: "—",
    sessionStatus: "—",
    queueLen: 0,
    lastEvent: "—",
    lastError: "—",
  });

  const recordPlayedSong = useCallback((songId, playbackKey) => {
    if (!songId || !playbackKey || recordedPlaybackKeyRef.current === playbackKey) return;
    recordedPlaybackKeyRef.current = playbackKey;
    const sequence = ++playedSongSequenceRef.current;
    const localKey = `${playbackKey}:${sequence}`;

    setPlayedSongs((current) => {
      const next = [
        ...current,
        { event_id: localKey, playback_key: playbackKey, song_id: songId, title: `Song ${songId}`, artists: [] },
      ];
      if (playedHistoryStorageKeyRef.current) {
        safeSet(playedHistoryStorageKeyRef.current, JSON.stringify(next));
      }
      return next;
    });

    void fetchSongWithUrl(songId).then((song) => {
      if (!song) return;
      setPlayedSongs((current) => {
        const next = current.map((entry) =>
          entry.event_id === localKey
            ? {
                ...entry,
                title: song.title || entry.title,
                album: song.album || null,
                artists: Array.isArray(song.artists) ? song.artists : [],
              }
            : entry
        );
        if (playedHistoryStorageKeyRef.current) {
          safeSet(playedHistoryStorageKeyRef.current, JSON.stringify(next));
        }
        return next;
      });
    });
  }, []);

  // Register a notification worker so the extension offer can appear above
  // YouTube/other browser tabs when this display page is in the background.
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return undefined;
    let cancelled = false;
    const workerUrl = new URL("session-extension-sw.js", window.location.href).href;
    navigator.serviceWorker.register(workerUrl).then((registration) => {
      if (!cancelled) extensionNotificationRegistrationRef.current = registration;
    }).catch((error) => console.warn("Extension notification worker unavailable", error));

    const onWorkerMessage = (event) => {
      if (event.data?.type === "session_extended") {
        const minutes = Number(event.data.minutes || 0);
        if (minutes > 0 && sessionEndMsRef.current != null) {
          sessionEndMsRef.current += minutes * 60 * 1000;
          setTimeLeft(Math.max(0, sessionEndMsRef.current - Date.now()));
        }
        void resumeAfterExtensionPromptRef.current?.();
      }
    };
    navigator.serviceWorker.addEventListener("message", onWorkerMessage);
    return () => {
      cancelled = true;
      navigator.serviceWorker.removeEventListener("message", onWorkerMessage);
    };
  }, []);

  const showExtensionNotification = useCallback((options, promptType = "normal") => {
    if (document.visibilityState === "visible") return;
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const show = (registration) => registration?.showNotification?.("Seems like you are having fun!", {
      body: promptType === "free_trial"
        ? "Choose a 1 hour or 1.5 hour free trial extension."
        : "Would you like to extend your Noraebox session?",
      tag: `noraebox-extension-${roomId}`,
      renotify: true,
      requireInteraction: true,
      actions: options.map((minutes) => ({
        action: `extend-${minutes}`,
        title: minutes === 60 ? "1 hour" : minutes === 90 ? "1.5 hours" : `${minutes} minutes`,
      })),
      data: {
        roomId,
        apiBase: API_BASE.replace(/\/$/, ""),
        displayUrl: window.location.href,
      },
    });
    const registration = extensionNotificationRegistrationRef.current;
    if (registration) void show(registration);
    else void navigator.serviceWorker?.ready.then(show).catch(() => {});
  }, [roomId]);

  const showScheduledExtensionIfDue = useCallback((remainingOverride = null) => {
    const scheduled = scheduledExtensionRef.current;
    if (!scheduled) return false;

    const remainingMs = Number.isFinite(remainingOverride)
      ? remainingOverride
      : sessionEndMsRef.current == null
        ? null
        : Math.max(0, sessionEndMsRef.current - Date.now());
    if (
      remainingMs == null ||
      remainingMs <= 0 ||
      remainingMs > EXTENSION_PROMPT_THRESHOLD_MS
    ) return false;

    if (
      scheduled.sessionId &&
      activeSessionIdRef.current &&
      sid(scheduled.sessionId) !== sid(activeSessionIdRef.current)
    ) return false;

    const options = Array.isArray(scheduled.options) ? scheduled.options : [30, 60];
    const promptType = scheduled.promptType || "normal";
    scheduledExtensionRef.current = null;
    safeSessionSet(`extension_prompt_pending:${roomId}`, "");
    setExtensionPrompt({
      sessionId: scheduled.sessionId,
      options,
      promptType,
      resumePlayback: false,
    });
    showExtensionNotification(options, promptType);
    dbg.current.lastEvent = `extension prompt shown at five minutes (${promptType})`;
    return true;
  }, [roomId, showExtensionNotification]);

  useEffect(() => {
    showScheduledExtensionIfDue(timeLeft);
  }, [showScheduledExtensionIfDue, timeLeft]);

  useEffect(() => {
    if (!roomId) return;
    try {
      const saved = JSON.parse(safeSessionGet(`extension_prompt_pending:${roomId}`) || "null");
      scheduledExtensionRef.current = saved?.sessionId ? saved : null;
    } catch {
      scheduledExtensionRef.current = null;
    }
  }, [roomId]);

  // Room-targeted admin messages. This keeps extension prompts private to the
  // display assigned to the selected room and reconnects after network drops.
  useEffect(() => {
    if (!roomId) return undefined;
    let socket;
    let reconnectTimer;
    let stopped = false;

    const connect = () => {
      const wsBase = API_BASE.replace(/^http/i, "ws").replace(/\/$/, "");
      socket = new WebSocket(`${wsBase}/ws/display/${encodeURIComponent(roomId)}`);
      socket.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type === "extension_prompt") {
            const options = Array.isArray(message.options) ? message.options : [30, 60];
            const promptType = message.promptType || "normal";
            const scheduled = {
              sessionId: message.sessionId,
              options,
              promptType,
            };
            scheduledExtensionRef.current = scheduled;
            safeSessionSet(`extension_prompt_pending:${roomId}`, JSON.stringify(scheduled));
            const remainingMs = Number(message.remainingSeconds) * 1000;
            showScheduledExtensionIfDue(Number.isFinite(remainingMs) ? remainingMs : null);
            dbg.current.lastEvent = `extension prompt scheduled (${promptType})`;
          }
        } catch (error) {
          console.warn("Invalid display message", error);
        }
      };
      socket.onclose = () => {
        if (!stopped) reconnectTimer = window.setTimeout(connect, 2500);
      };
      socket.onerror = () => socket.close();
    };

    connect();
    return () => {
      stopped = true;
      window.clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [roomId, showScheduledExtensionIfDue]);

  // Run a playback operation in the background, never awaited by the poll loop.
  // A single in-flight op at a time; a stalled video call can therefore never
  // freeze backend-state polling (skip / session-stop / queue detection).
  const forceUnlockDrive = useCallback(() => {
    if (driveWatchdogRef.current) {
      clearTimeout(driveWatchdogRef.current);
      driveWatchdogRef.current = null;
    }
    if (!driveLockRef.current) return;
    console.warn("[WATCHDOG] driveLock stuck >20s, force unlock");
    driveLockRef.current = false;
    driveLockAtRef.current = 0;
    driveSeqRef.current += 1;
  }, []);

  const drive = useCallback(
    (fn, { preempt = false } = {}) => {
      if (!preempt && driveLockRef.current) {
        if (driveLockAtRef.current && Date.now() - driveLockAtRef.current > 20000) {
          forceUnlockDrive();
        } else {
          return;
        }
      }
      const seq = ++driveSeqRef.current;
      driveLockRef.current = true;
      driveLockAtRef.current = Date.now();
      if (driveWatchdogRef.current) clearTimeout(driveWatchdogRef.current);
      driveWatchdogRef.current = setTimeout(forceUnlockDrive, 20000);
      Promise.resolve()
        .then(() => fn(seq))
        .catch((err) => console.error("[DRIVE] error:", err))
        .finally(() => {
          if (driveWatchdogRef.current) {
            clearTimeout(driveWatchdogRef.current);
            driveWatchdogRef.current = null;
          }
          if (seq === driveSeqRef.current) {
            driveLockRef.current = false;
            driveLockAtRef.current = 0;
          }
        });
    },
    [forceUnlockDrive]
  );

  // ---- Backend helpers -----------------------------------------------------

  const postEnded = useCallback(async () => {
    try {
      return await api(`/rooms/${roomId}/playback/ended`, { method: "POST" });
    } catch (err) {
      console.warn("[QUEUE] /playback/ended failed:", err);
      return null;
    }
  }, [roomId]);

  const reportSongStarted = useCallback(async (songId) => {
    try {
      await api(`/rooms/${roomId}/playback/started`, {
        method: "POST",
        body: JSON.stringify({ song_id: Number(songId) }),
      });
    } catch (err) {
      // Playback must continue even if analytics reporting temporarily fails.
      console.warn("[PLAYBACK] failed to record song start:", err);
    }
  }, [roomId]);

  const cancelPlayCountQualification = useCallback(() => {
    const qualification = playCountQualificationRef.current;
    qualification.token += 1;
    if (qualification.timer != null) {
      window.clearTimeout(qualification.timer);
      qualification.timer = null;
    }
  }, []);

  const qualifySongAfterThreeSeconds = useCallback((songId) => {
    cancelPlayCountQualification();
    const qualification = playCountQualificationRef.current;
    const token = qualification.token;
    const expectedSongId = sid(songId);
    const initialVideo = videoRef.current?.getActiveVideo?.();
    const initialTime = Number(initialVideo?.currentTime || 0);

    const checkPlayback = () => {
      if (
        qualification.token !== token ||
        stageRef.current !== "SONG" ||
        sid(currentSongIdRef.current) !== expectedSongId
      ) {
        return;
      }

      const video = videoRef.current?.getActiveVideo?.();
      const playedSeconds = Number(video?.currentTime || 0) - initialTime;
      if (video && !video.paused && playedSeconds >= COUNTED_PLAY_SECONDS) {
        qualification.timer = null;
        void reportSongStarted(songId);
        return;
      }

      qualification.timer = window.setTimeout(checkPlayback, 250);
    };

    qualification.timer = window.setTimeout(checkPlayback, 250);
  }, [cancelPlayCountQualification, reportSongStarted]);

  useEffect(() => () => cancelPlayCountQualification(), [cancelPlayCountQualification]);

  const nudgeAdvance = useCallback(async () => {
    if (queueAdvancingRef.current) return;
    queueAdvancingRef.current = true;
    queueAdvancingAtRef.current = Date.now();
    try {
      // Promote queue head when idle on logo (same as tablet "Ready to Sing").
      await api(`/rooms/${roomId}/playback/start_next`, { method: "POST" });
    } catch (err) {
      console.warn("[QUEUE] idle nudge failed:", err);
    } finally {
      queueAdvancingRef.current = false;
      queueAdvancingAtRef.current = 0;
    }
  }, [roomId]);

  // ---- State transitions ---------------------------------------------------

  const goToLogo = useCallback((reason = "goToLogo") => {
    cancelPlayCountQualification();
    setScoreRevealScore(null);
    const wasLogo = stageRef.current === "LOGO";
    stageRef.current = "LOGO";
    currentSongIdRef.current = null;
    armedNextRef.current = null;
    armedTransitionRef.current = "";
    transitionTargetRef.current = null;
    transitionResolutionRef.current = null;
    songEndLockRef.current = false;
    setNextSongBanner(null);
    if (!wasLogo) {
      void clearNextSongCache(reason);
    }
    videoRef.current?.cutToLogo();
  }, [cancelPlayCountQualification]);

  // HARD cut to logo when the backend reports session ended. Cancels everything
  // and locks until a new session starts or the backend session becomes active again.
  const hardCutToLogo = useCallback(() => {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    cancelPlayCountQualification();
    console.log("[STATE] hard cut -> LOGO");
    driveSeqRef.current += 1;
    driveLockRef.current = false;
    stageRef.current = "ENDING";
    currentSongIdRef.current = null;
    armedNextRef.current = null;
    armedTransitionRef.current = "";
    transitionTargetRef.current = null;
    transitionResolutionRef.current = null;
    extensionResumeTargetRef.current = null;
    extensionResumeBusyRef.current = false;
    scheduledExtensionRef.current = null;
    safeSessionSet(`extension_prompt_pending:${roomId}`, "");
    transitionStartedAtRef.current = 0;
    busyRef.current = false;
    songEndLockRef.current = false;
    hasPlayedRef.current = false;
    sessionEndMsRef.current = null;
    setTimeLeft(null);
    setNextSongBanner(null);
    setExtensionPrompt(null);
    setScoreRevealScore(null);
    setFinalSummarySessionId(activeSessionIdRef.current);
    setFinalSummaryVisible(true);
    if (summaryHideTimerRef.current) window.clearTimeout(summaryHideTimerRef.current);
    summaryHideTimerRef.current = window.setTimeout(() => {
      setFinalSummaryVisible(false);
      summaryHideTimerRef.current = null;
    }, FINAL_SUMMARY_DURATION_MS);
    void clearNextSongCache("hardCutToLogo");
    void videoRef.current?.prepareForNextSong?.();
    videoRef.current?.cutToLogo();
    stageRef.current = "LOGO";
  }, [cancelPlayCountQualification, roomId]);

  // Begin playing a song NOW (cold start from logo, or instant skip target).
  const enterSong = useCallback(async (
    songId,
    url,
    { urgent = false, coldStart = false, afterTransition = false, gestureStart = false, seq } = {}
  ) => {
    if (!url) return false;
    const stale = () => seq !== undefined && seq !== driveSeqRef.current;
    if (stale()) return false;
    busyRef.current = true;
    try {
      const ok = await videoRef.current?.playSong(url, {
        urgent,
        coldStart,
        afterTransition,
        gestureStart,
      });
      if (stale()) return false;
      if (!ok) return false;
      // Session may have been stopped while the song was loading.
      if (finalizedRef.current) {
        videoRef.current?.cutToLogo();
        return false;
      }
      stageRef.current = "SONG";
      currentSongIdRef.current = sid(songId);
      hasPlayedRef.current = true;
      songEndLockRef.current = false;
      // Force fresh assets to be armed for this song on the next poll tick.
      armedNextRef.current = null;
      armedTransitionRef.current = "";
      transitionTargetRef.current = null;
      transitionResolutionRef.current = null;
      safeSet("lastVideo", url);
      dbg.current.lastEvent = `enterSong ${songId}`;
      qualifySongAfterThreeSeconds(songId);
      void onSongStarted(songId);
      prepareScore(songId);
      return true;
    } finally {
      busyRef.current = false;
    }
  }, [prepareScore, qualifySongAfterThreeSeconds]);

  const resumeAfterExtensionPrompt = useCallback(async () => {
    if (extensionResumeBusyRef.current) return;
    extensionResumeBusyRef.current = true;
    const target = extensionResumeTargetRef.current;
    extensionResumeTargetRef.current = null;
    setExtensionPrompt(null);

    try {
      if (finalizedRef.current) {
        goToLogo("extension_prompt_session_ended");
        return;
      }

      stageRef.current = "ENDING";
      await videoRef.current?.prepareForNextSong?.();
      songEndLockRef.current = false;
      transitionStartedAtRef.current = 0;

      if (target?.type === "song" && target.url) {
        let ok = await enterSong(target.id, target.url, { coldStart: true, urgent: true });
        if (!ok) {
          const loaded = await fetchSongWithUrl(target.id);
          if (loaded?.videoUrl) {
            ok = await enterSong(target.id, loaded.videoUrl, { coldStart: true, urgent: true });
          }
        }
        if (!ok) goToLogo("extension_prompt_next_failed");
      } else {
        goToLogo("extension_prompt_no_next_song");
      }
    } finally {
      extensionResumeBusyRef.current = false;
    }
  }, [enterSong, goToLogo]);

  resumeAfterExtensionPromptRef.current = resumeAfterExtensionPrompt;

  const tryStartFromLogo = useCallback(
    (songId, { coldStart = true } = {}) => {
      if (!songId) return;
      drive(async (seq) => {
        if (stageRef.current !== "LOGO" || finalizedRef.current) return;
        if (sid(backendSongIdRef.current) !== sid(songId)) return;
        const loaded = await fetchSongWithUrl(songId);
        if (!loaded?.videoUrl || stageRef.current !== "LOGO" || finalizedRef.current) return;
        if (sid(backendSongIdRef.current) !== sid(songId)) return;
        await enterSong(songId, loaded.videoUrl, { seq, coldStart });
      });
    },
    [drive, enterSong]
  );

  /** Instant cut to a new song (skip from tablet). Works during SONG or TRANSITION. */
  const performSkipTo = useCallback(
    async (backendSongId, seq) => {
      const stale = () => seq !== driveSeqRef.current;
      console.log("[STATE] skip detected -> instant next", backendSongId);
      cancelPlayCountQualification();
      setScoreRevealScore(null);
      transitionStartedAtRef.current = 0;
      transitionTargetRef.current = null;
      songEndLockRef.current = false;
      armedTransitionRef.current = "";

      // Light interrupt — do NOT call prepareForNextSong here; it bumps playSeq
      // and silences all decoders, and repeated poll preemption left the screen
      // blank forever while each new skip aborted the previous load.
      if (stageRef.current === "TRANSITION") {
        await videoRef.current?.abortTransition?.();
      }
      if (stale()) return false;

      let armed = armedNextRef.current;
      if (armed?.id === backendSongId && armed.url && !isArmedLocal(armed)) {
        const upgraded = await tryUpgradeArmedToLocal(backendSongId, armed);
        if (stale()) return false;
        if (upgraded) {
          armed = upgraded;
          armedNextRef.current = upgraded;
        }
      }
      let ok = false;
      if (armed?.id === backendSongId && armed.url) {
        console.log("[CACHE] skip_path", {
          songId: backendSongId,
          via: "armedNextRef",
          source: armed.source || "unknown",
          urlKind: armed.url.includes("_capacitor_file_") ? "local" : "remote",
        });
        ok = await enterSong(backendSongId, armed.url, { urgent: true, seq });
      } else {
        console.log("[CACHE] skip_path", {
          songId: backendSongId,
          via: "fetchSongWithUrl",
          armedId: armed?.id ?? null,
        });
        const loaded = await fetchSongWithUrl(backendSongId);
        if (stale()) return false;
        if (loaded?.videoUrl) {
          ok = await enterSong(backendSongId, loaded.videoUrl, { urgent: true, seq });
        }
      }

      if (stale()) return false;
      if (ok) {
        console.log("[STATE] skip OK ->", backendSongId);
        return true;
      }

      console.warn("[STATE] skip FAIL ->", backendSongId);
      // Recover: retry playback from backend state instead of leaving a black screen.
      if (backendSongIdRef.current === backendSongId) {
        tryStartFromLogo(backendSongId, { coldStart: true });
      } else {
        videoRef.current?.retryActive?.();
      }
      return false;
    },
    [cancelPlayCountQualification, enterSong, tryStartFromLogo]
  );

  // Arm transition + next song while the current song plays.
  const armAssets = useCallback(
    async (queue) => {
      if (stageRef.current !== "SONG") return;
      if (armingRef.current) return; // a previous arm is still running
      armingRef.current = true;
      try {
        // Samsung TVs reliably expose only one active HTML5 video decoder.
        // Loading the transition into the second element while a song is
        // playing steals that decoder and blanks/mutes the song. Let
        // handleSongEnded load the transition after playback has stopped.
        if (!armedTransitionRef.current && !SAMSUNG_TV) {
          const url = pickRandom(transitionUrls);
          if (url) {
            armedTransitionRef.current = url;
            if (NATIVE_TV) {
              void videoRef.current?.armTransition(url);
            } else {
              await videoRef.current?.armTransition(url);
            }
          }
        }

        const headId = queueHeadId(queue);
        if (!headId) {
          armedNextRef.current = null;
          return;
        }
        if (armedNextRef.current?.id === sid(headId)) {
          if (isCacheEnabled() && !isArmedLocal(armedNextRef.current)) {
            void ensureNext(headId);
            const upgraded = await tryUpgradeArmedToLocal(headId, armedNextRef.current);
            if (upgraded && stageRef.current === "SONG") {
              armedNextRef.current = upgraded;
            }
          }
          return;
        }
        // Queue head must differ from what's currently playing (it's the *next* song).
        if (headId === sid(currentSongIdRef.current)) return;
        if (isCacheEnabled()) {
          void ensureNext(headId);
        }
        // After a reorder/shuffle the head changes — always re-resolve even if we had a stale arm.
        const loaded = isCacheEnabled()
          ? await resolvePlayableUrl(headId)
          : await fetchSongWithUrl(headId);
        if (!loaded?.videoUrl) return;
        if (stageRef.current !== "SONG") return;
        armedNextRef.current = {
          id: sid(headId),
          url: loaded.videoUrl,
          source: loaded.source || "remote",
        };
        // Samsung exposes one dependable media decoder, so a hidden second
        // <video> is unsafe. Warm its network path and first chunk instead;
        // this reduces the wait after a transition without disturbing the
        // song that is currently playing.
        if (SAMSUNG_TV) {
          void warmMediaUrl(loaded.videoUrl);
        }
        // On TV, only store the URL — preloading the next song steals a decoder
        // and can flash the wrong frame before the transition clip plays.
        if (!NATIVE_TV) {
          videoRef.current?.armNext(loaded.videoUrl);
        }
      } finally {
        armingRef.current = false;
      }
    },
    [transitionUrls]
  );

  // Song finished naturally -> transition (desktop) or direct next song (TV).
  const handleSongEnded = useCallback(async () => {
    if (stageRef.current !== "SONG") return;
    if (finalizedRef.current) return;
    if (songEndLockRef.current) return;
    songEndLockRef.current = true;
    cancelPlayCountQualification();
    console.log("[STATE] SONG ended", LOW_POWER ? "no-transitions" : NATIVE_TV ? "tv" : "desktop");
    // Freeze the ended song immediately — prevents stall-nudge from replaying
    // the last clip for a split second before the transition layer shows.
    videoRef.current?.freezeCurrentSong?.();
    // Keep the ended song frame visible until the transition paints — releasing
    // the decoder here caused a blank screen (logs: SILENCE song → ~1s black).

    const endedSongId = currentSongIdRef.current;
    // The hook has been caching provisional scores throughout playback, so
    // this resolves synchronously in the normal Challenge Mode path.
    const scorePromise = waitForScore(endedSongId);

    // Resolve the backend queue in parallel. The score reveal must not wait for
    // this network round trip; the five-second reveal gives the next song ample
    // time to resolve and preload in the background.
    const nextWorkPromise = (async () => {
      const endedRes = await postEnded();
      console.log("[QUEUE] playback/ended", endedRes?.status, endedRes?.song_id ?? "—");
      if (endedRes?.status === "next_started" && endedRes.song_id) {
        backendSongIdRef.current = sid(endedRes.song_id);
      }
      const next = await resolveNextAfterEnded(endedRes, armedNextRef.current);
      armedNextRef.current = next;
      logReadyBeforeSongEnd(next?.id);

      if (sid(currentSongIdRef.current) === sid(endedSongId)) {
        transitionTargetRef.current = next?.url
          ? {
              type: "song",
              id: sid(next.id),
              url: next.url,
              source: next.source || "remote",
            }
          : { type: "logo" };
      }

      if (!next?.url && endedRes?.status === "next_started" && endedRes.song_id) {
        dbg.current.lastEvent = "ended: fetch next FAIL, will recover from poll";
      } else if (!next?.url) {
        dbg.current.lastEvent = "ended: no next song";
      }
      return { endedRes, next };
    })();
    transitionResolutionRef.current = nextWorkPromise;

    // This normally resolves from the score cached during playback. If the
    // cache missed, the bounded wait is 650ms so the reveal still starts in
    // under one second with the prewarmed local video.
    const finalScore = await scorePromise;

    // TV: skip transition clip — hardware decoder pool is too small.
    if (LOW_POWER) {
      const { next } = await nextWorkPromise;
      transitionResolutionRef.current = null;
      dbg.current.lastEvent = next?.url ? "TV direct next" : "TV direct logo";
      await videoRef.current?.prepareForNextSong?.();
      songEndLockRef.current = false;
      transitionStartedAtRef.current = 0;

      if (next?.url) {
        let ok = await enterSong(next.id, next.url, { coldStart: true, urgent: true });
        if (!ok) {
          const loaded = await fetchSongWithUrl(next.id);
          if (loaded?.videoUrl) {
            ok = await enterSong(next.id, loaded.videoUrl, { coldStart: true, urgent: true });
          }
        }
        dbg.current.lastEvent = ok ? `TV next OK ${next.id}` : "TV next FAIL";
        if (!ok) goToLogo();
      } else {
        goToLogo();
      }
      return;
    }

    stageRef.current = "TRANSITION";
    transitionEndLockRef.current = false;
    transitionStartedAtRef.current = Date.now();
    const scoreVideoUrl = scoringVideoFor(finalScore, scoringVideoUrls);
    if (scoreVideoUrl) {
      armedTransitionRef.current = scoreVideoUrl;
      await videoRef.current?.armTransition(scoreVideoUrl);
    }
    if (!armedTransitionRef.current) {
      const turl = pickRandom(transitionUrls);
      if (turl) {
        armedTransitionRef.current = turl;
        await videoRef.current?.armTransition(turl);
      }
    }
    const transOk = await videoRef.current?.playTransition();
    if (transOk && scoreVideoUrl) {
      setScoreRevealScore(finalScore);
    }
    if (!transOk) {
      console.warn("[STATE] transition play failed — handoff will still run");
    }
    const { next } = await nextWorkPromise;
    transitionResolutionRef.current = null;
    // Start the next-song download only after the transition is visible;
    // playTransition intentionally clears the hidden song slot first.
    if (next?.url && !SAMSUNG_TV) {
      void videoRef.current?.beginHandoffLoad?.(next.url);
    }
  }, [cancelPlayCountQualification, postEnded, transitionUrls, scoringVideoUrls, enterSong, goToLogo, roomId, showExtensionNotification, waitForScore]);

  const commitHandoffSong = useCallback((songId, url) => {
    stageRef.current = "SONG";
    currentSongIdRef.current = sid(songId);
    hasPlayedRef.current = true;
    songEndLockRef.current = false;
    armedNextRef.current = null;
    armedTransitionRef.current = "";
    transitionTargetRef.current = null;
    safeSet("lastVideo", url);
    dbg.current.lastEvent = `handoff OK ${songId}`;
    qualifySongAfterThreeSeconds(songId);
    void onSongStarted(songId);
    prepareScore(songId);
  }, [prepareScore, qualifySongAfterThreeSeconds]);

  const tryHandoffToSong = useCallback(async (songId, url, source = "remote") => {
    if (!url) return false;
    console.log("[HANDOFF] source=" + source, songId);
    console.log("[HANDOFF] transition ended", { songId, url: url.split("?")[0] }, Date.now());
    let result = await videoRef.current?.handoffToSong?.(url, { timeoutMs: 5000, pollMs: 150 });
    if (result?.ok) {
      commitHandoffSong(songId, url);
      console.log("[STATE] transition -> song OK", songId, result.waitMs ?? "—", "ms wait");
      return true;
    }
    console.warn("[HANDOFF] first attempt failed", result);
    const loaded = await fetchSongWithUrl(songId);
    if (loaded?.videoUrl && loaded.videoUrl !== url) {
      result = await videoRef.current?.handoffToSong?.(loaded.videoUrl, { timeoutMs: 5000, pollMs: 150 });
      if (result?.ok) {
        commitHandoffSong(songId, loaded.videoUrl);
        console.log("[STATE] transition -> song OK (retry)", songId);
        return true;
      }
      console.warn("[HANDOFF] retry failed", result);
    }
    console.warn("[STATE] transition -> song FAIL", songId, "rs=", result?.readyState, "after", result?.elapsedMs, "ms");
    return false;
  }, [commitHandoffSong]);

  // Transition clip finished -> show next song or the logo.
  const handleTransitionEnded = useCallback(async () => {
    if (stageRef.current !== "TRANSITION") return;
    if (transitionEndLockRef.current) return;
    transitionEndLockRef.current = true;
    setScoreRevealScore(null);
    transitionStartedAtRef.current = 0;
    if (transitionResolutionRef.current) {
      try {
        await transitionResolutionRef.current;
      } catch (error) {
        console.warn("[QUEUE] transition resolution failed", error);
      } finally {
        transitionResolutionRef.current = null;
      }
    }
    const target = transitionTargetRef.current;
    // Keep target until handoff succeeds — poll uses it to avoid preempting.

    try {
      songEndLockRef.current = false;

      if (target?.type === "song" && target.url) {
        if (await tryHandoffToSong(target.id, target.url, target.source || "remote"))
          return;
      } else if (backendSongIdRef.current && queueLenRef.current > 0) {
        console.log("[STATE] transition -> recover from backend", backendSongIdRef.current);
        const loaded = await fetchSongWithUrl(backendSongIdRef.current);
        if (loaded?.videoUrl && (await tryHandoffToSong(backendSongIdRef.current, loaded.videoUrl))) {
          return;
        }
      }
      console.log("[HANDOFF] timeout -> logo", Date.now());
      transitionTargetRef.current = null;
      goToLogo();
    } finally {
      songEndLockRef.current = false;
      transitionEndLockRef.current = false;
    }
  }, [tryHandoffToSong, goToLogo]);

  const handleSongError = useCallback(
    async (info) => {
      console.warn("[VIDEO] song error", info?.message ?? info?.code ?? info);
      if (stageRef.current === "LOGO" || stageRef.current === "ENDING") return;
      if (stageRef.current !== "SONG") return;
      const songId = currentSongIdRef.current;
      if (songId) {
        const loaded = await fetchSongWithUrl(songId);
        if (loaded?.videoUrl) {
          const ok = await enterSong(songId, loaded.videoUrl, { urgent: true });
          if (ok) return;
        }
      }
      // Fall through to transition/next only during active song playback — not
      // from logo recovery retries (those would loop every 10–15s).
      if (!songEndLockRef.current && stageRef.current === "SONG") {
        void handleSongEnded();
      }
    },
    [handleSongEnded, enterSong]
  );

  // ---- Interaction gate / autoplay unlock ----------------------------------
  const markInteracted = useCallback(() => {
    const startupSong = startupSongRef.current;
    if (SAMSUNG_TV && backendSongIdRef.current && !startupSong) {
      return;
    }
    interactedRef.current = true;
    safeSessionSet("video_autoplay_enabled", "true");
    // Android TV needs a silent clip to unlock its WebView audio. On Samsung,
    // that extra Audio element competes with the video for media focus and can
    // pause the song about a second after it starts.
    if (!SAMSUNG_TV) unlockAudio();
    setNeedsInteraction(false);
    if (
      startupSong &&
      sid(startupSong.id) === sid(backendSongIdRef.current) &&
      stageRef.current === "LOGO"
    ) {
      startupSongRef.current = null;
      void enterSong(startupSong.id, startupSong.url, {
        urgent: true,
        coldStart: true,
        gestureStart: true,
      });
    } else {
      // Unmute/resume anything already playing muted.
      videoRef.current?.retryActive();
    }
    if (
      !SAMSUNG_TV &&
      "Notification" in window &&
      Notification.permission === "default"
    ) {
      void Notification.requestPermission().catch(() => {});
    }
  }, [enterSong]);

  const handlePlaybackBlocked = useCallback(() => {
    interactedRef.current = false;
    safeSessionSet("video_autoplay_enabled", "");
    setNeedsInteraction(true);
  }, []);

  useEffect(() => {
    console.log(
      "[STATE] playback mode:",
      LOW_POWER ? "no transitions" : NATIVE_TV ? "transitions (tv)" : "transitions (desktop)"
    );
    if (isCacheEnabled()) {
      console.log("[CACHE] enabled (next-song experiment)");
      void initNextSongCache();
    }
  }, []);

  useEffect(() => {
    const unlock = () => markInteracted();
    const events = ["click", "touchstart", "pointerdown"];
    events.forEach((e) => document.addEventListener(e, unlock, { passive: true }));
    return () => events.forEach((e) => document.removeEventListener(e, unlock));
  }, [markInteracted]);

  useEffect(
    () => () => {
      if (driveWatchdogRef.current) clearTimeout(driveWatchdogRef.current);
      if (summaryHideTimerRef.current) window.clearTimeout(summaryHideTimerRef.current);
    },
    []
  );

  // ---- Backend polling -----------------------------------------------------
  useEffect(() => {
    if (!roomId) return;
    let mounted = true;
    let inFlight = false;

    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const data = await api(`/rooms/${roomId}/session`);
        if (!mounted) return;
        const session = data.session;
        const queue = data.queue || [];

        // Diagnostics for the on-screen overlay.
        dbg.current.poll = new Date().toLocaleTimeString();
        dbg.current.sessionStatus = session?.status || "none";
        dbg.current.backendSong = session?.current_song_id ?? "—";
        dbg.current.queueLen = queue.length;

        // No session at all -> idle logo.
        if (!session) {
          if (stageRef.current !== "LOGO") goToLogo();
          finalizedRef.current = false;
          hasPlayedRef.current = false;
          activeSessionIdRef.current = null;
          sessionEndMsRef.current = null;
          setTimeLeft(null);
          return;
        }

        activeSessionIdRef.current = session.id || null;
        if (
          scheduledExtensionRef.current?.sessionId &&
          session.id &&
          sid(scheduledExtensionRef.current.sessionId) !== sid(session.id)
        ) {
          scheduledExtensionRef.current = null;
          safeSessionSet(`extension_prompt_pending:${roomId}`, "");
        }

        // New session id -> clear end locks so the next session runs normally.
        const sessionKey = session.id
          ? `${session.id}:${session.session_start_time || session.session_created_at || "pending"}`
          : null;
        if (sessionKey && sessionKey !== lastSessionIdRef.current) {
          lastSessionIdRef.current = sessionKey;
          finalizedRef.current = false;
          if (summaryHideTimerRef.current) {
            window.clearTimeout(summaryHideTimerRef.current);
            summaryHideTimerRef.current = null;
          }
          setFinalSummaryVisible(false);
          setFinalSummarySessionId(null);
          const storageKey = `display_played_songs:${roomId}:${sessionKey}`;
          playedHistoryStorageKeyRef.current = storageKey;
          let savedHistory = [];
          try {
            savedHistory = JSON.parse(safeGet(storageKey) || "[]");
            if (!Array.isArray(savedHistory)) savedHistory = [];
          } catch {
            savedHistory = [];
          }
          setPlayedSongs(savedHistory);
          playedSongSequenceRef.current = savedHistory.length;
          recordedPlaybackKeyRef.current = savedHistory.length
            ? savedHistory[savedHistory.length - 1]?.playback_key || null
            : null;
          if (stageRef.current === "LOGO") {
            currentSongIdRef.current = null;
          }
        }

        const isEnded =
          session.status === "completed" ||
          session.status === "ended" ||
          session.status === "finished";
        const active =
          !isEnded &&
          (session.status === "playing" ||
            session.status === "idle" ||
            session.status === "active");

        // Backend is the source of truth for session end — never self-lock on local clock.
        if (isEnded) {
          if (!finalizedRef.current) {
            if (hasPlayedRef.current) hardCutToLogo();
            else if (stageRef.current !== "LOGO") goToLogo("session_ended");
          }
          sessionEndMsRef.current = null;
          setTimeLeft(null);
          return;
        }

        // Recover finalized lock only if the session was extended (time added back).
        if (finalizedRef.current && active) {
          const remainingMs = remainingMsFromSession(session);
          if (remainingMs != null && remainingMs > 0) {
            finalizedRef.current = false;
          }
        }

        // Timer display: remaining_seconds from backend, or derive from session_end_time.
        const remainingMs = remainingMsFromSession(session);
        if (remainingMs != null) {
          if (remainingMs <= 0 && finalizedRef.current) {
            // Already hard-cut — don't re-arm an expired deadline every poll tick.
            sessionEndMsRef.current = null;
            setTimeLeft(0);
          } else {
            sessionEndMsRef.current = Date.now() + remainingMs;
            setTimeLeft(remainingMs);
          }
        } else {
          sessionEndMsRef.current = null;
          setTimeLeft(null);
        }

        // ---- Next-song banner (only re-render when it actually changes) ------
        const head = queue[0];
        if (head) {
          const title = head.title || head.song?.title || "Unknown";
          const artist =
            head.artist ||
            head.artist_name ||
            head.song?.artist ||
            head.song?.artist_name ||
            "";
          const key = `${title}|${artist}`;
          if (bannerKeyRef.current !== key) {
            bannerKeyRef.current = key;
            setNextSongBanner({ title, artist });
          }
        } else if (bannerKeyRef.current !== "") {
          bannerKeyRef.current = "";
          setNextSongBanner(null);
        }

        const backendSongId = sid(session.current_song_id);
        if (active && backendSongId) {
          const playbackKey = `${backendSongId}:${session.current_song_start_time || "current"}`;
          recordPlayedSong(backendSongId, playbackKey);
        }
        backendSongIdRef.current = backendSongId;
        sessionActiveRef.current = active;
        queueLenRef.current = queue.length;

        // Detect queue reorder / head change — drop stale armed-next from before shuffle.
        const headId = sid(queueHeadId(queue));
        if (headId !== queueHeadRef.current) {
          if (queueHeadRef.current != null && headId !== armedNextRef.current?.id) {
            armedNextRef.current = null;
            dbg.current.lastEvent = `queue head changed -> ${headId ?? "empty"}`;
          }
          queueHeadRef.current = headId;
        }

        // Gate: do not drive any playback until the user has interacted, so we
        // never fire a play() the browser will silently reject.
        if (!interactedRef.current) {
          if (SAMSUNG_TV && backendSongId && startupPrimeIdRef.current !== backendSongId) {
            startupPrimeIdRef.current = backendSongId;
            setStartupSongReady(false);
            void fetchSongWithUrl(backendSongId).then(async (loaded) => {
              if (
                !loaded?.videoUrl ||
                interactedRef.current ||
                sid(backendSongIdRef.current) !== backendSongId
              ) {
                return;
              }
              await videoRef.current?.armNext?.(loaded.videoUrl);
              if (
                interactedRef.current ||
                sid(backendSongIdRef.current) !== backendSongId
              ) {
                return;
              }
              startupSongRef.current = { id: backendSongId, url: loaded.videoUrl };
              setStartupSongReady(true);
            });
          }
          return;
        }

        // ---- Drive the state machine ---------------------------------------
        // CRITICAL: playback operations are fired in the background via drive()
        // and never awaited here. A slow/stalled video call must never block
        // this loop, or backend state (skip / session-stop / queue) stops being
        // read — which froze the TV build while Chrome (honoring fetch abort)
        // kept working.
        if (stageRef.current === "LOGO") {
          if (driveLockRef.current) {
            if (driveLockAtRef.current && Date.now() - driveLockAtRef.current > 20000) {
              forceUnlockDrive();
            } else {
              return;
            }
          }
          if (backendSongId) {
            const now = Date.now();
            const retryMs = queueLenRef.current > 0 ? 1500 : 3000;
            if (now - lastLogoPlayAttemptAtRef.current >= retryMs) {
              lastLogoPlayAttemptAtRef.current = now;
              tryStartFromLogo(backendSongId, { coldStart: true });
            }
          } else if (active && queue.length > 0) {
            const now = Date.now();
            if (now - lastLogoNudgeAtRef.current >= 8000) {
              lastLogoNudgeAtRef.current = now;
              void nudgeAdvance();
            }
          }
          return;
        }

        if (stageRef.current === "SONG" || stageRef.current === "TRANSITION") {
          // Scenario 2: skip — instant cut, no transition (including mid-transition).
          if (backendSongId && backendSongId !== sid(currentSongIdRef.current)) {
            // Song handoff after transition — don't preempt with skip logic.
            if (stageRef.current === "TRANSITION" && transitionEndLockRef.current) {
              return;
            }
            // Transition already in progress toward this song — don't interrupt.
            if (stageRef.current === "TRANSITION") {
              const pending = transitionTargetRef.current;
              if (pending?.type === "song" && sid(pending.id) === backendSongId) {
                return;
              }
            }
            // Already loading this skip — don't preempt again (that was causing
            // blank screen: each poll bumped driveSeq and silenced all videos).
            if (driveLockRef.current && skipTargetRef.current === backendSongId) {
              return;
            }
            const prevSkipTarget = skipTargetRef.current;
            skipTargetRef.current = backendSongId;
            dbg.current.lastEvent = `skip ${currentSongIdRef.current}->${backendSongId}`;
            drive(
              async (seq) => {
                try {
                  const ok = await performSkipTo(backendSongId, seq);
                  dbg.current.lastEvent = `skip ${ok ? "OK" : "FAIL"} ->${backendSongId}`;
                } finally {
                  if (skipTargetRef.current === backendSongId) {
                    skipTargetRef.current = null;
                  }
                }
              },
              { preempt: prevSkipTarget !== backendSongId }
            );
            return;
          }
          if (stageRef.current === "SONG") {
            void armAssets(queue);
          }
          return;
        }
      } catch (err) {
        console.error("[POLL] error:", err);
        dbg.current.lastError = String(err?.message || err);
      } finally {
        inFlight = false;
      }
    };

    poll();
    const interval = setInterval(poll, POLL_INTERVAL_MS);
    return () => {
      mounted = false;
      clearInterval(interval);
    };
  }, [roomId, goToLogo, hardCutToLogo, armAssets, nudgeAdvance, drive, forceUnlockDrive, tryStartFromLogo, performSkipTo, recordPlayedSong]);

  // LOGO idle recovery: after a long pause, driveLock / stale URLs can leave the
  // display on the logo even though the queue or current_song_id is ready.
  useEffect(() => {
    const timer = setInterval(() => {
      if (!interactedRef.current || finalizedRef.current) return;
      if (stageRef.current !== "LOGO") return;

      if (
        queueAdvancingRef.current &&
        queueAdvancingAtRef.current &&
        Date.now() - queueAdvancingAtRef.current > 25000
      ) {
        console.warn("[WATCHDOG] queueAdvancing stuck >25s, reset");
        queueAdvancingRef.current = false;
        queueAdvancingAtRef.current = 0;
      }

      if (driveLockRef.current && driveLockAtRef.current && Date.now() - driveLockAtRef.current > 20000) {
        forceUnlockDrive();
      }

      if (!sessionActiveRef.current) return;

      const backendSongId = backendSongIdRef.current;
      const now = Date.now();

      if (backendSongId) {
        if (now - lastLogoPlayAttemptAtRef.current < 10000) return;
        if (driveLockRef.current) return;
        lastLogoPlayAttemptAtRef.current = now;
        dbg.current.lastEvent = "logo recovery play";
        tryStartFromLogo(backendSongId, { coldStart: true });
      } else if (queueLenRef.current > 0) {
        if (now - lastLogoNudgeAtRef.current < 8000) return;
        lastLogoNudgeAtRef.current = now;
        dbg.current.lastEvent = "logo recovery nudge";
        void nudgeAdvance();
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [forceUnlockDrive, nudgeAdvance, tryStartFromLogo]);

  // Local timer expiry — hard cut from any stage (song, transition, logo).
  useEffect(() => {
    const tick = setInterval(() => {
      const endMs = sessionEndMsRef.current;
      if (endMs == null) return;
      const remaining = Math.max(0, endMs - Date.now());
      setTimeLeft(remaining);
      if (remaining <= 0 && !finalizedRef.current && sessionEndMsRef.current != null) {
        console.log("[STATE] local timer expired -> hard cut");
        sessionEndMsRef.current = null;
        hardCutToLogo();
      }
    }, 1000);
    return () => clearInterval(tick);
  }, [hardCutToLogo]);

  // The first Samsung remote key unlocks playback for the whole app session.
  useEffect(() => {
    if (!needsInteraction) return;
    const onKey = (event) => {
      if (event.repeat) return;
      event.preventDefault();
      markInteracted();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [needsInteraction, markInteracted]);

  // Wire VideoPlayer callbacks to stable refs (they read live state via refs).
  const onSongEnded = useCallback(() => void handleSongEnded(), [handleSongEnded]);
  const onTransitionEnded = useCallback(
    () => void handleTransitionEnded(),
    [handleTransitionEnded]
  );

  // ---- Transition watchdog -------------------------------------------------
  // A transition clip that never fires "ended" (decode/network hiccup) must
  // still resolve so we never stall on it. ~9s covers the longest clip.
  useEffect(() => {
    const timer = setInterval(() => {
      if (stageRef.current !== "TRANSITION") return;
      const startedAt = transitionStartedAtRef.current;
      if (!startedAt) return;
      if (Date.now() - startedAt < 6000) return;
      console.warn("[WATCHDOG] transition timed out -> resolving");
      transitionStartedAtRef.current = 0;
      void handleTransitionEnded();
    }, 1000);
    return () => clearInterval(timer);
  }, [handleTransitionEnded]);

  // ---- Debug overlay: toggle + refresh -------------------------------------
  // Toggle with the 'd'/'0' key or the remote MENU/INFO button only.
  useEffect(() => {
    const onKey = (e) => {
      const k = e.key;
      if (k === "d" || k === "D" || k === "0" || k === "Info" || k === "ContextMenu" || e.keyCode === 82) {
        setShowDebug((v) => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!showDebug) return undefined;
    const t = setInterval(() => setDebugTick((n) => (n + 1) % 1000), 500);
    return () => clearInterval(t);
  }, [showDebug]);

  const fmt = (ms) => {
    if (ms == null || ms <= 0) return "--:--:--";
    const totalSec = Math.floor(ms / 1000);
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    if (hrs > 0) {
      return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
    }
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  };

  const timeUrgent = timeLeft != null && timeLeft > 0 && timeLeft < 5 * 60 * 1000;

  return (
    <div
      className="display-root"
      style={{ height: "100vh", display: "flex", flexDirection: "column" }}
      onClick={markInteracted}
    >
      <Navbar
        timeText={fmt(timeLeft)}
        roomId={roomId}
        nextSong={nextSongBanner}
        timeUrgent={timeUrgent}
      />

      <div className="display-content" style={{ flex: 1, position: "relative", overflow: "hidden" }}>
        <div
          className="display-center"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, width: "100%", height: "100%" }}
        >
          <VideoPlayer
            ref={videoRef}
            logoSrc="/logo_noraebox.png"
            onSongEnded={onSongEnded}
            onTransitionEnded={onTransitionEnded}
            onSongError={handleSongError}
            onPlaybackBlocked={handlePlaybackBlocked}
          />
        </div>
        <PlaybackControls playerRef={videoRef} />
      </div>

      <ScoreOverlay score={scoreRevealScore} />
      {finalSummaryVisible && !extensionPrompt ? (
        <SessionHistoryModal
          roomId={roomId}
          sessionId={finalSummarySessionId}
          finalScreen
          fallbackSongs={playedSongs}
        />
      ) : null}
      {extensionPrompt ? (
        <ExtensionPrompt
          roomId={roomId}
          options={extensionPrompt.options}
          promptType={extensionPrompt.promptType}
          onClose={() => {
            if (extensionPrompt.resumePlayback === false) {
              setExtensionPrompt(null);
              return;
            }
            void resumeAfterExtensionPrompt();
          }}
          onExtended={(minutes) => {
            if (sessionEndMsRef.current != null) {
              sessionEndMsRef.current += minutes * 60 * 1000;
              setTimeLeft(Math.max(0, sessionEndMsRef.current - Date.now()));
            }
          }}
        />
      ) : null}

      {needsInteraction && !extensionPrompt ? (
        <div
          className="interaction-gate"
          role="button"
          tabIndex={0}
          onClick={markInteracted}
          onTouchStart={markInteracted}
        >
          <img src="/logo_noraebox.png" alt="Norebox" className="interaction-gate__logo" />
          <div className="interaction-gate__text">
            {SAMSUNG_TV
              ? startupSongReady || !backendSongIdRef.current
                ? "Press any button to start"
                : "Loading song…"
              : "Tap anywhere to start"}
          </div>
        </div>
      ) : null}

      {showDebug ? (
        <div className="debug-overlay">
          <div className="debug-overlay__title">NOREBOX DEBUG (press D to hide)</div>
          <div>stage: <b>{stageRef.current}</b> &nbsp; front: <b>{videoRef.current?.getDebug?.()?.front ?? "?"}</b></div>
          <div>display song: <b>{String(currentSongIdRef.current ?? "—")}</b></div>
          <div>backend song: <b>{String(dbg.current.backendSong)}</b></div>
          <div>session: <b>{dbg.current.sessionStatus}</b> &nbsp; queue: <b>{dbg.current.queueLen}</b></div>
          <div>armed next: <b>{String(armedNextRef.current?.id ?? "—")}</b></div>
          <div>driveLock: <b>{String(driveLockRef.current)}</b> &nbsp; busy: <b>{String(busyRef.current)}</b> &nbsp; interacted: <b>{String(interactedRef.current)}</b></div>
          <div>last poll: <b>{dbg.current.poll}</b></div>
          <div>last event: <b>{dbg.current.lastEvent}</b></div>
          <div className="debug-overlay__err">last error: {dbg.current.lastError}</div>
          <div>video: {(() => { const d = videoRef.current?.getDebug?.(); return d ? `rs=${d.readyState} paused=${d.paused} t=${d.currentTime}` : "—"; })()}</div>
        </div>
      ) : null}
    </div>
  );
}
