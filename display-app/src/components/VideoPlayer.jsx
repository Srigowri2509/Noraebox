import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { safeSessionSet } from "../utils/safeStorage";
import {
  isLowPowerDevice,
  isTelevisionDisplay,
  isSamsungTizenDisplay,
} from "../utils/device";

const BLACK_POSTER =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

// Android TV / set-top hardware usually exposes only 1–2 simultaneous video
// decoders, unlike desktop Chrome. Keeping the song + preloaded-next + transition
// all decoding at once (3) starves the decoder pool, which shows up as a black
// transition (it loses the decoder race) and stuttering playback (software
// fallback). On these devices we cap concurrent decoding at two by releasing
// decoders the moment they're no longer on screen. Desktop keeps the original
// fully-preloaded, gapless path.
const LOW_POWER = isLowPowerDevice();
const SAMSUNG_TV = isSamsungTizenDisplay();

function normalizeMediaUrl(u) {
  if (!u) return "";
  try {
    return String(u).split("#")[0];
  } catch {
    return String(u);
  }
}

function configureVideo(video, showControls = false) {
  if (!video) return;
  video.defaultMuted = true;
  video.controls = showControls;
  if (showControls) video.setAttribute("controls", "");
  else video.removeAttribute("controls");
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  video.playsInline = true;
}

/** Wait two animation frames so a just-played frame is actually painted
 *  before we toggle its layer visible (prevents a flash of the old/black
 *  frame on slow GPUs/CPUs). */
function nextPaint() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
  });
}

/** TVs need a beat after src removal before a new decoder can be allocated. */
function waitDecoderRelease() {
  return isTelevisionDisplay() || isLowPowerDevice()
    ? new Promise((resolve) => window.setTimeout(resolve, 400))
    : Promise.resolve();
}

function needsNativeDecoderCare() {
  return isTelevisionDisplay() || isLowPowerDevice();
}

function formatPlayError(err) {
  if (!err) return { name: "unknown", message: "" };
  return { name: err.name || "Error", message: err.message || String(err) };
}

function videoLog(tag, detail) {
  const ts = Date.now();
  if (detail !== undefined) {
    console.log(`[VIDEO] ${tag}`, detail, ts);
  } else {
    console.log(`[VIDEO] ${tag}`, ts);
  }
}

function handoffLog(tag, detail) {
  const ts = Date.now();
  if (detail !== undefined) {
    console.log(`[HANDOFF] ${tag}`, detail, ts);
  } else {
    console.log(`[HANDOFF] ${tag}`, ts);
  }
}

/** Resolve once the element has enough buffered data to start playing. */
function waitCanPlay(video, timeoutMs = 15000) {
  return new Promise((resolve) => {
    if (!video) {
      resolve(false);
      return;
    }
    if (video.readyState >= 3) {
      resolve(true);
      return;
    }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      window.clearTimeout(tid);
      video.removeEventListener("canplaythrough", onReady);
      video.removeEventListener("canplay", onReady);
      video.removeEventListener("loadeddata", onReady);
      resolve(ok);
    };
    // Android TV WebView sometimes reports a high readyState before it can
    // actually play; require HAVE_FUTURE_DATA (>=3). Only finish on an event
    // once that threshold is genuinely reached (loadeddata fires at rs=2).
    const onReady = () => {
      if (video.readyState >= 3) finish(true);
    };
    video.addEventListener("canplaythrough", onReady);
    video.addEventListener("canplay", onReady);
    video.addEventListener("loadeddata", onReady);
    const tid = window.setTimeout(() => finish(video.readyState >= 3), timeoutMs);
  });
}

/** Resolve once the element is actually advancing (the "playing" event). */
function waitPlaying(video, timeoutMs = 12000) {
  return new Promise((resolve) => {
    if (!video) {
      resolve(false);
      return;
    }
    if (!video.paused && video.readyState >= 3) {
      resolve(true);
      return;
    }
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      window.clearTimeout(tid);
      video.removeEventListener("playing", onPlaying);
      resolve(ok);
    };
    const onPlaying = () => finish(true);
    video.addEventListener("playing", onPlaying);
    const tid = window.setTimeout(() => finish(!video.paused && video.readyState >= 3), timeoutMs);
  });
}

/**
 * Playback stage with three permanently-mounted <video> elements and a logo.
 *
 *   - songA / songB : the two song slots (ping-pong). One is the visible
 *                     "current song", the other holds the PRELOADED next song.
 *   - transition    : holds the PRELOADED transition clip.
 *   - logo          : idle image.
 *
 * Every element exists in the DOM at all times. State changes are pure
 * visibility toggles + .play() on already-loaded media. We never add/remove
 * elements and never load media at the moment of a transition.
 *
 * Imperative API (see useImperativeHandle):
 *   armNext(url)        preload a song into the hidden next slot
 *   armTransition(url)  preload the transition clip
 *   playSong(url)       show + play a song (instant if it was armed)
 *   playTransition()    show + play the armed transition (muted)
 *   cutToLogo()         hard stop everything, show the logo
 *   retryActive()       re-attempt play()/unmute on the visible song
 *   getActiveVideo()    the currently visible song element (or null)
 */
const VideoPlayer = forwardRef(
  (
    {
      logoSrc = "/logo_noraebox.png",
      onSongEnded,
      onTransitionEnded,
      onSongError,
      onPlaybackBlocked,
    },
    ref
  ) => {
    const songARef = useRef(null);
    const songBRef = useRef(null);
    const transRef = useRef(null);
    const handoffFrameRef = useRef(null);

    // Which physical element currently holds the song vs the preloaded next.
    const roleRef = useRef({ song: "a", next: "b" });
    // Visible layer: 'a' | 'b' | 't' | 'logo'.
    const [front, setFront] = useState("logo");
    const frontRef = useRef("logo");
    // Coarse stage used by event handlers to ignore stale media events.
    const stageRef = useRef("logo"); // 'logo' | 'song' | 'transition'

    const armedNextUrlRef = useRef("");
    const armedTransUrlRef = useRef("");
    // Bumped on skip so a slow in-flight playSong cannot swap layers after a
    // newer skip has already taken over (common on TV where waitPlaying is slow).
    const playSeqRef = useRef(0);
    const loadSeqRef = useRef({ a: 0, b: 0, t: 0 });
    const playbackBusyRef = useRef(false);
    const manualPausedRef = useRef(false);
    const endedFiredRef = useRef(false);
    const transitionEndedFiredRef = useRef(false);
    const songHandoffAtRef = useRef(0);
    const userInteractedRef = useRef(false);
    const foregroundRecoveryAtRef = useRef(0);

    const cbRef = useRef({});
    useEffect(() => {
      cbRef.current = { onSongEnded, onTransitionEnded, onSongError, onPlaybackBlocked };
    }, [onSongEnded, onTransitionEnded, onSongError, onPlaybackBlocked]);

    const elById = useCallback((id) => {
      if (id === "a") return songARef.current;
      if (id === "b") return songBRef.current;
      if (id === "t") return transRef.current;
      return null;
    }, []);

    const songEl = useCallback(() => elById(roleRef.current.song), [elById]);
    const nextEl = useCallback(() => elById(roleRef.current.next), [elById]);

    const slotId = useCallback(
      (el) => {
        if (!el) return "?";
        if (el === songARef.current) return "a";
        if (el === songBRef.current) return "b";
        if (el === transRef.current) return "t";
        return "?";
      },
      []
    );

    useEffect(() => {
      configureVideo(songARef.current, false);
      configureVideo(songBRef.current, false);
      configureVideo(transRef.current, false);

      const attachDiag = (el, id) => {
        if (!el) return;
        el.addEventListener("loadedmetadata", () => videoLog("LOADEDMETADATA", id));
        el.addEventListener("canplay", () => videoLog("CANPLAY", { id, rs: el.readyState }));
        el.addEventListener("error", () => {
          videoLog("ERROR_EVENT", {
            id,
            code: el.error?.code,
            message: el.error?.message,
          });
        });
      };
      attachDiag(songARef.current, "a");
      attachDiag(songBRef.current, "b");
      attachDiag(transRef.current, "t");
    }, []);

    const setVisible = useCallback((id) => {
      frontRef.current = id;
      setFront(id);
    }, []);

    // Samsung exposes one dependable video decoder. Preserve the last painted
    // frame in a canvas while that decoder is released and reassigned, avoiding
    // the black frame that also makes the TV engage panel dimming.
    const holdFrame = useCallback(async (video) => {
      if (!SAMSUNG_TV || !video || !handoffFrameRef.current) return false;
      try {
        const canvas = handoffFrameRef.current;
        const width = Number(video.videoWidth || 1280);
        const height = Number(video.videoHeight || 720);
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        context.drawImage(video, 0, 0, width, height);
        canvas.style.opacity = "1";
        await nextPaint();
        return true;
      } catch (err) {
        videoLog("HOLD_FRAME_FAILED", formatPlayError(err));
        return false;
      }
    }, []);

    const clearHeldFrame = useCallback(async () => {
      if (!handoffFrameRef.current) return;
      await nextPaint();
      handoffFrameRef.current.style.opacity = "0";
    }, []);

    /** Pause + release an element's decoder. Awaits decoder drain on TV hardware. */
    const silence = useCallback(
      async (el) => {
        if (!el) return;
        const id = slotId(el);
        const hadSource = Boolean(el.currentSrc || el.getAttribute("src"));
        videoLog("SILENCE", id);
        try {
          el.pause();
          el.muted = true;
          el.volume = 0;
          if (el.currentSrc || el.getAttribute("src")) {
            el.removeAttribute("src");
            el.load();
          }
        } catch {
          /* ignore */
        }
        // Decoder drain is only needed when an element actually owned media.
        // Waiting 400ms for an already-empty hidden slot made every transition
        // visibly hesitate even when all assets were ready.
        if (needsNativeDecoderCare() && hadSource) {
          await waitDecoderRelease();
        }
      },
      [slotId]
    );

    /** Load a url into an element and wait until it can play. Never shows it. */
    const loadInto = useCallback(
      async (el, url, timeoutMs = 15000) => {
        if (!el || !url) return false;
        const id = slotId(el);
        const myLoad = ++loadSeqRef.current[id];
        const staleLoad = () => myLoad !== loadSeqRef.current[id];
        configureVideo(el);
        el.loop = false;
        el.muted = true;
        el.volume = 0;
        el.preload = "auto";
        if (normalizeMediaUrl(el.src) !== normalizeMediaUrl(url)) {
          videoLog("SET_SRC", { id, url: normalizeMediaUrl(url) });
          el.src = url;
          try {
            el.load();
          } catch {
            /* ignore */
          }
        }
        const ok = await waitCanPlay(el, timeoutMs);
        if (staleLoad()) return false;
        return ok;
      },
      [slotId]
    );

    /**
     * Start an element playing using the muted-first pattern. Muted autoplay is
     * always permitted by the browser, so we always start muted, then unmute
     * once playback is confirmed AND the user has interacted (unmuting without
     * a gesture pauses the element on some browsers). Every play() is wrapped
     * in try/catch with a single retry so a rejected play() can never silently
     * stall the state machine.
     */
    const startPlayback = useCallback(
      async (el, { withSound, urgent = false, coldStart = false, waitReadyMs = 0 } = {}) => {
        if (!el) return false;
        const id = slotId(el);
        const readyDeadline = Date.now() + (waitReadyMs || (needsNativeDecoderCare() ? 2500 : 0));
        while (el.readyState < 2 && Date.now() < readyDeadline) {
          await new Promise((r) => window.setTimeout(r, 50));
        }
        if (el.readyState < 2) {
          videoLog("PLAY_BLOCKED_NOT_READY", { id, rs: el.readyState });
          return false;
        }
        // Installed Samsung TV applications can autoplay media with sound.
        // Starting muted and unmuting after `playing` makes Tizen pause the
        // element about one second later, so start it audible from the outset.
        const samsungAudibleAutoplay = SAMSUNG_TV && withSound;
        el.volume = withSound ? 1 : 0;
        el.muted = !samsungAudibleAutoplay;

        const attemptPlay = async (label) => {
          videoLog("PLAY_ATTEMPT", { id, label, rs: el.readyState, paused: el.paused });
          await el.play();
          videoLog("PLAY_SUCCESS", { id, label });
        };

        try {
          await attemptPlay("primary");
        } catch (err) {
          const info = formatPlayError(err);
          videoLog("PLAY_FAILED", { id, ...info });
          // load() during handoff aborts a pending play() — wait and retry once.
          if (info.name === "AbortError" && needsNativeDecoderCare()) {
            await waitDecoderRelease();
          }
          try {
            await attemptPlay("retry");
          } catch (err2) {
            videoLog("PLAY_FAILED", { id, ...formatPlayError(err2), phase: "retry" });
            return false;
          }
        }

        const playWaitMs = urgent ? 4000 : coldStart ? 6000 : 12000;
        const ok = await waitPlaying(el, playWaitMs);
        if (!ok) {
          videoLog("PLAY_STALL", { id, rs: el.readyState, paused: el.paused });
        }
        if (ok && withSound && (SAMSUNG_TV || userInteractedRef.current)) {
          try {
            el.muted = false;
            el.volume = 1;
          } catch (err) {
            videoLog("UNMUTE_FAILED", formatPlayError(err));
          }
        }
        return ok;
      },
      [slotId]
    );

    // ---- Imperative API -------------------------------------------------

    const armTransition = useCallback(
      async (url) => {
        if (!url) return;
        if (normalizeMediaUrl(armedTransUrlRef.current) === normalizeMediaUrl(url)) {
          return;
        }
        armedTransUrlRef.current = url;
        // Loading here would take the only Samsung decoder away from the song.
        // playTransition loads it after preserving the song's final frame.
        if (SAMSUNG_TV) return;
        await loadInto(transRef.current, url);
      },
      [loadInto]
    );

    const armNext = useCallback(
      async (url) => {
        if (!url) return;
        const el = nextEl();
        if (!el) return;
        if (normalizeMediaUrl(armedNextUrlRef.current) === normalizeMediaUrl(url)) {
          return;
        }
        armedNextUrlRef.current = url;
        await loadInto(el, url);
      },
      [loadInto, nextEl]
    );

    /**
     * Show + play a song. If `url` matches the element already preloaded in the
     * hidden next slot, this is an instant visibility toggle. Otherwise we load
     * it into the next slot first (skip to a non-preloaded target), then swap.
     */
    const playSong = useCallback(
      async (
        url,
        { urgent = false, coldStart = false, afterTransition = false, gestureStart = false } = {}
      ) => {
        if (!url) return false;
        manualPausedRef.current = false;
        const mySeq = ++playSeqRef.current;
        const stale = () => mySeq !== playSeqRef.current;
        const loadTimeoutMs = urgent ? 8000 : coldStart ? 10000 : 15000;
        playbackBusyRef.current = true;

        // Samsung only treats play() as user-authorized when it is invoked in
        // the remote key event itself. The startup song is preloaded behind the
        // interaction gate so this branch can call play() before any await.
        const gestureIncoming = nextEl();
        const gesturePrepared =
          gestureStart &&
          gestureIncoming &&
          normalizeMediaUrl(gestureIncoming.src) === normalizeMediaUrl(url) &&
          gestureIncoming.readyState >= 2;
        if (gesturePrepared) {
          userInteractedRef.current = true;
          gestureIncoming.muted = false;
          gestureIncoming.volume = 1;

          let playPromise;
          try {
            playPromise = gestureIncoming.play();
          } catch (err) {
            playbackBusyRef.current = false;
            videoLog("PLAY_FAILED", { ...formatPlayError(err), phase: "gesture-start" });
            return false;
          }

          const previousSongId = roleRef.current.song;
          const incomingId = roleRef.current.next;
          roleRef.current = { song: incomingId, next: previousSongId };
          armedNextUrlRef.current = "";
          endedFiredRef.current = false;
          stageRef.current = "song";
          manualPausedRef.current = false;
          songHandoffAtRef.current = Date.now();
          setVisible(incomingId);

          try {
            await playPromise;
            const playing = await waitPlaying(gestureIncoming, 6000);
            if (!playing || stale()) {
              playbackBusyRef.current = false;
              return false;
            }
          } catch (err) {
            playbackBusyRef.current = false;
            videoLog("PLAY_FAILED", { ...formatPlayError(err), phase: "gesture-start" });
            return false;
          }

          void silence(elById(previousSongId));
          void silence(transRef.current);
          playbackBusyRef.current = false;
          return true;
        }

        if (afterTransition) {
          // Seamless handoff: next song was prefetched during the transition clip.
          // Only release the transition decoder — keep the preloaded next slot intact.
          await silence(transRef.current);
          if (stale()) return false;
        } else if (LOW_POWER || needsNativeDecoderCare()) {
          await silence(transRef.current);
          if (stale()) return false;
        }

        const incoming = nextEl();
        if (!incoming) {
          playbackBusyRef.current = false;
          return false;
        }

        const minReady = urgent || afterTransition ? 2 : 3;
        const preloaded =
          (afterTransition ||
            (!LOW_POWER && !needsNativeDecoderCare())) &&
          normalizeMediaUrl(incoming.src) === normalizeMediaUrl(url) &&
          incoming.readyState >= minReady;
        if (!preloaded) {
          if ((LOW_POWER || needsNativeDecoderCare()) && !afterTransition) {
            await silence(incoming);
            if (stale()) {
              playbackBusyRef.current = false;
              return false;
            }
          }
          const ok = await loadInto(incoming, url, loadTimeoutMs);
          if (stale()) {
            playbackBusyRef.current = false;
            return false;
          }
          if (!ok && incoming.readyState < minReady) {
            videoLog("LOAD_NOT_READY", { id: slotId(incoming), rs: incoming.readyState, minReady });
            playbackBusyRef.current = false;
            cbRef.current.onSongError?.({ videoUrl: url, message: "load not ready" });
            return false;
          }
        }

        if (afterTransition) {
          try {
            incoming.currentTime = 0;
          } catch {
            /* ignore */
          }
        }

        if (urgent && !afterTransition) {
          // Keep the current song visible while the replacement is loading.
          // Cut only once the incoming decoder is ready, avoiding a black gap
          // when a skip arrives before the background download has completed.
          const cur = songEl();
          if (cur && cur !== incoming) {
            try {
              cur.pause();
              cur.muted = true;
              cur.volume = 0;
            } catch {
              /* ignore */
            }
          }
          if (needsNativeDecoderCare()) {
            await silence(transRef.current);
          }
        }

        const playing = await startPlayback(incoming, {
          withSound: true,
          urgent: urgent || afterTransition,
          coldStart,
        });
        if (stale()) {
          playbackBusyRef.current = false;
          return false;
        }
        if (!playing) {
          playbackBusyRef.current = false;
          cbRef.current.onSongError?.({ videoUrl: url, message: "play failed" });
          return false;
        }

        const previousSongId = roleRef.current.song;
        const incomingId = roleRef.current.next;
        roleRef.current = { song: incomingId, next: previousSongId };
        armedNextUrlRef.current = "";
        endedFiredRef.current = false;
        stageRef.current = "song";
        manualPausedRef.current = false;
        songHandoffAtRef.current = Date.now();
        if (afterTransition) {
          setVisible(incomingId);
          await nextPaint();
        } else {
          await nextPaint();
          if (stale()) return false;
          setVisible(incomingId);
        }

        // Release the element we just swapped away from once the new song paints.
        const oldEl = elById(previousSongId);
        if (needsNativeDecoderCare()) {
          void silence(oldEl);
          void silence(transRef.current);
        } else {
          window.setTimeout(() => silence(oldEl), 600);
        }
        playbackBusyRef.current = false;
        return true;
      },
      [nextEl, songEl, loadInto, startPlayback, setVisible, elById, silence, slotId]
    );

    /** Pause the visible song and block stall-nudge from replaying it. */
    const freezeCurrentSong = useCallback(() => {
      endedFiredRef.current = true;
      const el = songEl();
      if (!el) return;
      try {
        el.pause();
        el.muted = true;
        el.volume = 0;
      } catch {
        /* ignore */
      }
    }, [songEl]);

    const playTransition = useCallback(async () => {
      const el = transRef.current;
      if (!el) return false;

      playbackBusyRef.current = true;
      freezeCurrentSong();

      await holdFrame(songEl());

      // Drop any preloaded next song first — prevents a flash of the next clip
      // before the transition layer is shown.
      await silence(nextEl());
      armedNextUrlRef.current = "";

      // Keep the ended song frame visible until the transition is actually playing
      // (setVisible("black") caused the blank screen users reported in logs).

      const armed =
        armedTransUrlRef.current &&
        normalizeMediaUrl(el.src) === normalizeMediaUrl(armedTransUrlRef.current) &&
        el.readyState >= 3;
      if (!armed && armedTransUrlRef.current) {
        if (needsNativeDecoderCare()) {
          await silence(elById(roleRef.current.song));
        }
        const loaded = await loadInto(el, armedTransUrlRef.current);
        if (!loaded && el.readyState < 3) {
          playbackBusyRef.current = false;
          cbRef.current.onTransitionEnded?.();
          return false;
        }
      }
      if (!armedTransUrlRef.current) {
        cbRef.current.onTransitionEnded?.();
        return false;
      }
      try {
        el.currentTime = 0;
      } catch {
        /* ignore */
      }
      stageRef.current = "transition";
      transitionEndedFiredRef.current = false;
      if (el.readyState < 3) {
        await waitCanPlay(el, 4000);
      }
      let playing = await startPlayback(el, { withSound: false, waitReadyMs: 3000 });
      if (!playing) {
        handoffLog("transition play retry", { rs: el.readyState });
        await waitCanPlay(el, 2000);
        playing = await startPlayback(el, { withSound: false, waitReadyMs: 2000 });
      }
      if (!playing) {
        playbackBusyRef.current = false;
        handoffLog("transition play failed — skipping clip", { rs: el.readyState });
        cbRef.current.onTransitionEnded?.();
        return false;
      }
      // Swap to transition only after its first frame is ready; then release song.
      await nextPaint();
      setVisible("t");
      await clearHeldFrame();
      if (needsNativeDecoderCare()) {
        void silence(elById(roleRef.current.song));
      }
      playbackBusyRef.current = false;
      return true;
    }, [loadInto, startPlayback, setVisible, silence, elById, nextEl, songEl, freezeCurrentSong, holdFrame, clearHeldFrame]);

    const abortTransition = useCallback(async () => {
      playSeqRef.current += 1;
      await silence(transRef.current);
      stageRef.current = "logo";
    }, [silence]);

    /** Release the visible song decoder (e.g. before postEnded network wait). */
    const releaseSongDecoder = useCallback(async () => {
      await silence(songEl());
    }, [silence, songEl]);

    /** Hold the transition on its last frame while the next song buffers. */
    const freezeTransitionFrame = useCallback(() => {
      const el = transRef.current;
      if (!el) return;
      try {
        const dur = Number(el.duration || 0);
        if (dur > 0) {
          el.currentTime = Math.max(0, dur - 0.034);
        }
        el.pause();
      } catch {
        /* ignore */
      }
      setVisible("t");
      stageRef.current = "transition";
      handoffLog("freeze transition frame", { rs: el.readyState });
    }, [setVisible]);

    /**
     * Start loading the next song into the hidden slot while the transition
     * clip plays (uses the second hardware decoder on TV).
     */
    const beginHandoffLoad = useCallback(
      async (url) => {
        if (!url) return;
        const incoming = nextEl();
        if (!incoming) return;
        const urlNorm = normalizeMediaUrl(url);
        if (normalizeMediaUrl(incoming.src) === urlNorm && incoming.readyState >= 1) {
          handoffLog("prefetch already started", { rs: incoming.readyState });
          return;
        }
        handoffLog("prefetch during transition", { url: urlNorm });
        await loadInto(incoming, url, 20000);
      },
      [nextEl, loadInto]
    );

    /**
     * Transition ended → keep transition visible → wait for next song (up to
     * timeoutMs) → play song → release transition. Never silences transition
     * until the song is ready to play.
     */
    const handoffToSong = useCallback(
      async (url, { timeoutMs = 5000, pollMs = 150 } = {}) => {
        if (!url) return { ok: false, reason: "no-url" };
        const mySeq = ++playSeqRef.current;
        const stale = () => mySeq !== playSeqRef.current;
        playbackBusyRef.current = true;
        const t0 = Date.now();
        const incoming = nextEl();
        const id = slotId(incoming);
        const urlNorm = normalizeMediaUrl(url);
        const minReady = 2;

        freezeTransitionFrame();

        if (!incoming) {
          playbackBusyRef.current = false;
          return { ok: false, reason: "no-slot", elapsedMs: 0 };
        }

        if (SAMSUNG_TV) {
          await holdFrame(transRef.current);
          await silence(transRef.current);
          await waitDecoderRelease();
        }

        if (normalizeMediaUrl(incoming.src) !== urlNorm) {
          handoffLog("waiting for next song", { id, rs: incoming.readyState });
          if (SAMSUNG_TV) {
            await loadInto(incoming, url, timeoutMs + 5000);
          } else {
            void loadInto(incoming, url, timeoutMs + 5000);
          }
        }

        const deadline = t0 + timeoutMs;
        let readyAt = 0;
        while (Date.now() < deadline) {
          if (stale()) {
            playbackBusyRef.current = false;
            return { ok: false, reason: "stale", elapsedMs: Date.now() - t0, readyState: incoming.readyState };
          }
          handoffLog("song readyState", { id, rs: incoming.readyState, elapsedMs: Date.now() - t0 });
          if (incoming.readyState >= minReady) {
            readyAt = Date.now();
            handoffLog("next song became ready", { id, rs: incoming.readyState, elapsedMs: readyAt - t0 });
            break;
          }
          await new Promise((r) => window.setTimeout(r, pollMs));
        }

        if (incoming.readyState < minReady) {
          handoffLog("timeout -> logo", { id, rs: incoming.readyState, elapsedMs: Date.now() - t0 });
          playbackBusyRef.current = false;
          return { ok: false, reason: "timeout", readyState: incoming.readyState, elapsedMs: Date.now() - t0 };
        }

        handoffLog("starting next song", { id, rs: incoming.readyState, waitMs: readyAt - t0 });

        if (!SAMSUNG_TV) {
          await silence(transRef.current);
        }
        if (needsNativeDecoderCare() && !SAMSUNG_TV) {
          await waitDecoderRelease();
        }
        if (stale()) {
          playbackBusyRef.current = false;
          return { ok: false, reason: "stale", elapsedMs: Date.now() - t0, readyState: incoming.readyState };
        }

        try {
          incoming.currentTime = 0;
        } catch {
          /* ignore */
        }

        let playing = await startPlayback(incoming, {
          withSound: true,
          urgent: true,
          coldStart: true,
          waitReadyMs: 2000,
        });
        if (!playing && incoming.readyState >= 2) {
          handoffLog("song play retry", { id, rs: incoming.readyState });
          playing = await startPlayback(incoming, {
            withSound: true,
            urgent: true,
            coldStart: true,
            waitReadyMs: 1500,
          });
        }
        if (stale()) {
          playbackBusyRef.current = false;
          return { ok: false, reason: "stale", elapsedMs: Date.now() - t0, readyState: incoming.readyState };
        }
        if (!playing) {
          playbackBusyRef.current = false;
          return {
            ok: false,
            reason: "play-failed",
            readyState: incoming.readyState,
            elapsedMs: Date.now() - t0,
          };
        }

        const previousSongId = roleRef.current.song;
        const incomingId = roleRef.current.next;
        roleRef.current = { song: incomingId, next: previousSongId };
        armedNextUrlRef.current = "";
        endedFiredRef.current = false;
        stageRef.current = "song";
        manualPausedRef.current = false;
        songHandoffAtRef.current = Date.now();
        setVisible(incomingId);
        await clearHeldFrame();

        void silence(elById(previousSongId));
        playbackBusyRef.current = false;
        handoffLog("handoff complete", { id, elapsedMs: Date.now() - t0, waitMs: readyAt - t0 });
        return {
          ok: true,
          readyState: incoming.readyState,
          elapsedMs: Date.now() - t0,
          waitMs: readyAt - t0,
        };
      },
      [nextEl, slotId, loadInto, startPlayback, setVisible, silence, elById, freezeTransitionFrame, holdFrame, clearHeldFrame]
    );

    /** Release all video decoders before loading the next song (TV path). */
    const prepareForNextSong = useCallback(async () => {
      playSeqRef.current += 1;
      await Promise.all([
        silence(elById(roleRef.current.song)),
        silence(nextEl()),
        silence(transRef.current),
      ]);
      armedNextUrlRef.current = "";
      armedTransUrlRef.current = "";
      endedFiredRef.current = false;
    }, [silence, elById, nextEl]);

    const cutToLogo = useCallback(() => {
      stageRef.current = "logo";
      manualPausedRef.current = false;
      armedNextUrlRef.current = "";
      endedFiredRef.current = false;
      if (handoffFrameRef.current) handoffFrameRef.current.style.opacity = "0";
      setVisible("logo");
      // Stop audio immediately; release decoders shortly after the logo paints.
      [songARef.current, songBRef.current, transRef.current].forEach((el) => {
        if (!el) return;
        try {
          el.pause();
          el.muted = true;
          el.volume = 0;
        } catch {
          /* ignore */
        }
      });
      window.setTimeout(() => {
        [songARef.current, songBRef.current, transRef.current].forEach((el) => void silence(el));
      }, 600);
    }, [setVisible, silence]);

    const retryActive = useCallback(() => {
      userInteractedRef.current = true;
      safeSessionSet("video_autoplay_enabled", "true");
      if (stageRef.current !== "song" || playbackBusyRef.current) return;
      const el = songEl();
      if (!el || el.readyState < 2) return;
      manualPausedRef.current = false;
      el.muted = false;
      el.volume = 1;
      videoLog("PLAY_ATTEMPT", { id: slotId(el), label: "retryActive", rs: el.readyState });
      Promise.resolve(el.play())
        .then(() => videoLog("PLAY_SUCCESS", { id: slotId(el), label: "retryActive" }))
        .catch((err) => videoLog("PLAY_FAILED", { id: slotId(el), ...formatPlayError(err), label: "retryActive" }));
    }, [songEl, slotId]);

    const pauseActive = useCallback(() => {
      if (stageRef.current !== "song") return false;
      const el = songEl();
      if (!el) return false;
      manualPausedRef.current = true;
      el.pause();
      return true;
    }, [songEl]);

    const resumeActive = useCallback(async () => {
      if (stageRef.current !== "song") return false;
      const el = songEl();
      if (!el || el.readyState < 2) return false;
      manualPausedRef.current = false;
      userInteractedRef.current = true;
      safeSessionSet("video_autoplay_enabled", "true");
      el.muted = false;
      el.volume = 1;
      try {
        await el.play();
        return true;
      } catch (err) {
        videoLog("PLAY_FAILED", { label: "manual-resume", ...formatPlayError(err) });
        return false;
      }
    }, [songEl]);

    const seekActive = useCallback((deltaSeconds) => {
      if (stageRef.current !== "song") return false;
      const el = songEl();
      if (!el) return false;
      const duration = Number(el.duration || 0);
      const target = Math.max(0, Number(el.currentTime || 0) + Number(deltaSeconds || 0));
      el.currentTime = duration > 0 ? Math.min(duration, target) : target;
      return true;
    }, [songEl]);

    const restartActive = useCallback(() => {
      if (stageRef.current !== "song") return false;
      const el = songEl();
      if (!el) return false;
      el.currentTime = 0;
      return true;
    }, [songEl]);

    const toggleMute = useCallback(() => {
      if (stageRef.current !== "song") return false;
      const el = songEl();
      if (!el) return false;
      el.muted = !el.muted;
      el.volume = el.muted ? 0 : 1;
      return el.muted;
    }, [songEl]);

    const getPlaybackState = useCallback(() => {
      const el = stageRef.current === "song" ? songEl() : null;
      return {
        available: Boolean(el),
        paused: el ? el.paused : true,
        muted: el ? el.muted : true,
        currentTime: el ? Number(el.currentTime || 0) : 0,
        duration: el ? Number(el.duration || 0) : 0,
      };
    }, [songEl]);

    const interruptForSkip = useCallback(async () => {
      playSeqRef.current += 1;
      const cur = songEl();
      if (cur) {
        try {
          cur.pause();
          cur.muted = true;
          cur.volume = 0;
        } catch {
          /* ignore */
        }
      }
      if (needsNativeDecoderCare()) {
        await silence(transRef.current);
      }
    }, [songEl, silence]);

    useImperativeHandle(ref, () => ({
      armNext,
      armTransition,
      playSong,
      playTransition,
      cutToLogo,
      abortTransition,
      prepareForNextSong,
      releaseSongDecoder,
      freezeCurrentSong,
      freezeTransitionFrame,
      beginHandoffLoad,
      handoffToSong,
      retryActive,
      pauseActive,
      resumeActive,
      seekActive,
      restartActive,
      toggleMute,
      getPlaybackState,
      interruptForSkip,
      getActiveVideo: () => (stageRef.current === "song" ? songEl() : null),
      getDebug: () => {
        const el = stageRef.current === "song" ? songEl() : elById(frontRef.current);
        return {
          front: frontRef.current,
          stage: stageRef.current,
          readyState: el ? el.readyState : -1,
          paused: el ? el.paused : true,
          currentTime: el ? Math.round((el.currentTime || 0) * 10) / 10 : 0,
        };
      },
    }));

    // ---- Media events ---------------------------------------------------

    const onEndedFor = useCallback(
      (id) => () => {
        if (id === "t") {
          if (stageRef.current !== "transition") return;
          if (transitionEndedFiredRef.current) return;
          transitionEndedFiredRef.current = true;
          videoLog("ENDED", id);
          cbRef.current.onTransitionEnded?.();
          return;
        }
        // Song element: only the visible song slot may signal completion.
        if (stageRef.current !== "song") return;
        if (roleRef.current.song !== id) return;
        if (endedFiredRef.current) return;
        endedFiredRef.current = true;
        videoLog("ENDED", id);
        const endedEl = elById(id);
        if (endedEl) {
          try {
            endedEl.pause();
            endedEl.muted = true;
            endedEl.volume = 0;
          } catch {
            /* ignore */
          }
        }
        cbRef.current.onSongEnded?.();
      },
      [elById]
    );

    const onErrorFor = useCallback(
      (id) => () => {
        const el = elById(id);
        if (!el?.getAttribute("src") && !el?.currentSrc) return;
        const url = el?.currentSrc || el?.src || "";
        const code = el?.error?.code;
        if (id === "t") {
          if (stageRef.current === "transition") {
            if (transitionEndedFiredRef.current) return;
            transitionEndedFiredRef.current = true;
            cbRef.current.onTransitionEnded?.();
          }
          return;
        }
        if (stageRef.current === "song" && roleRef.current.song === id) {
          cbRef.current.onSongError?.({ videoUrl: url, code, message: el?.error?.message });
        }
      },
      [elById]
    );

    // 24/7 stall nudge + end-of-tail completion. If the visible song pauses
    // unexpectedly, resume it. If it is stuck on the final frame without
    // firing "ended" (common on some TVs), force completion so the controller
    // can move on. handleSongEnded is idempotent (lock-guarded) on the
    // controller side, so a duplicate with the native event is harmless.
    const tailRef = useRef({ t: 0, at: 0 });
    const transTailRef = useRef({ t: 0, at: 0 });
    useEffect(() => {
      const interval = window.setInterval(() => {
        if (stageRef.current === "transition") {
          const tel = transRef.current;
          if (tel && !tel.paused && tel.readyState >= 2) {
            const t = Number(tel.currentTime || 0);
            const dur = Number(tel.duration || 0);
            const now = Date.now();
            if (dur > 0 && dur - t <= 0.5) {
              if (transTailRef.current.at === 0) {
                transTailRef.current = { t, at: now };
              } else if (now - transTailRef.current.at >= 800) {
                transTailRef.current = { t: 0, at: 0 };
                if (transitionEndedFiredRef.current) return;
                transitionEndedFiredRef.current = true;
                cbRef.current.onTransitionEnded?.();
              }
            } else {
              transTailRef.current = { t: 0, at: 0 };
            }
          }
          return;
        }

        if (stageRef.current !== "song") return;
        if (playbackBusyRef.current) return;
        const el = songEl();
        if (!el) return;

        const t = Number(el.currentTime || 0);
        const dur = Number(el.duration || 0);
        const now = Date.now();

        if (endedFiredRef.current) return;

        if (el.paused && el.readyState >= 2 && !manualPausedRef.current) {
          const handoffAge = Date.now() - songHandoffAtRef.current;
          // Avoid a second play() right after transition handoff — causes a visible restart.
          if (handoffAge >= 0 && handoffAge < 3000 && t > 0) return;
          // Song reached the end — never restart it; controller is moving on.
          if (dur > 0 && t >= dur - 1) return;
          const id = slotId(el);
          videoLog("PLAY_ATTEMPT", { id, label: "stall-nudge", rs: el.readyState });
          Promise.resolve(el.play())
            .then(() => videoLog("PLAY_SUCCESS", { id, label: "stall-nudge" }))
            .catch((err) => videoLog("PLAY_FAILED", { id, ...formatPlayError(err), label: "stall-nudge" }));
        }

        if (dur > 0 && dur - t <= 0.6) {
          if (tailRef.current.at === 0) {
            tailRef.current = { t, at: now };
          } else if (now - tailRef.current.at >= 1200) {
            tailRef.current = { t: 0, at: 0 };
            if (endedFiredRef.current) return;
            endedFiredRef.current = true;
            cbRef.current.onSongEnded?.();
          }
        } else {
          tailRef.current = { t, at: 0 };
        }
      }, 1000);
      return () => window.clearInterval(interval);
    }, [songEl, slotId]);

    // Browsers can keep reporting a video as "playing" after a background tab
    // loses its composited media surface. Repaint the authoritative front layer
    // and reassert play whenever the page becomes foregrounded. If audible
    // playback is blocked, ask the controller to restore the interaction gate.
    useEffect(() => {
      const recoverForegroundPlayback = () => {
        if (document.visibilityState !== "visible") return;
        if (playbackBusyRef.current || manualPausedRef.current) return;
        const now = Date.now();
        if (now - foregroundRecoveryAtRef.current < 250) return;
        foregroundRecoveryAtRef.current = now;

        const activeId =
          stageRef.current === "song"
            ? roleRef.current.song
            : stageRef.current === "transition"
              ? "t"
              : null;
        const el = activeId ? elById(activeId) : null;
        if (!el || el.readyState < 2) return;

        // Force a real React layer change. Re-setting the same front id is a
        // no-op and does not repair Chrome's discarded video surface.
        setVisible("black");
        window.requestAnimationFrame(() => {
          window.requestAnimationFrame(() => {
            setVisible(activeId);
            videoLog("PLAY_ATTEMPT", {
              id: activeId,
              label: "foreground-recovery",
              rs: el.readyState,
              paused: el.paused,
            });
            Promise.resolve(el.play())
              .then(() => videoLog("PLAY_SUCCESS", { id: activeId, label: "foreground-recovery" }))
              .catch((err) => {
                videoLog("PLAY_FAILED", {
                  id: activeId,
                  ...formatPlayError(err),
                  label: "foreground-recovery",
                });
                cbRef.current.onPlaybackBlocked?.();
              });
          });
        });
      };
      document.addEventListener("visibilitychange", recoverForegroundPlayback);
      window.addEventListener("focus", recoverForegroundPlayback);
      window.addEventListener("pageshow", recoverForegroundPlayback);
      return () => {
        document.removeEventListener("visibilitychange", recoverForegroundPlayback);
        window.removeEventListener("focus", recoverForegroundPlayback);
        window.removeEventListener("pageshow", recoverForegroundPlayback);
      };
    }, [elById, setVisible]);

    // Audio can continue even when an interrupted handoff/HMR update leaves the
    // React front-layer state pointing at a hidden transition or old song slot.
    // Keep the painted layer synchronized with the authoritative active role.
    useEffect(() => {
      const timer = window.setInterval(() => {
        if (stageRef.current !== "song") return;
        const activeId = roleRef.current.song;
        const activeEl = elById(activeId);
        if (!activeEl || activeEl.paused || activeEl.readyState < 2) return;

        let visuallyHidden = false;
        try {
          const style = window.getComputedStyle(activeEl);
          visuallyHidden = Number(style.opacity || 0) < 0.5 || style.visibility === "hidden";
        } catch {
          /* computed-style checks are best effort on older TV WebViews */
        }

        if (frontRef.current !== activeId || visuallyHidden) {
          videoLog("VISIBLE_LAYER_RECOVERY", {
            expected: activeId,
            actual: frontRef.current,
            visuallyHidden,
          });
          setVisible(activeId);
        }
      }, 400);
      return () => window.clearInterval(timer);
    }, [elById, setVisible]);

    // ---- Render ---------------------------------------------------------

    const cls = (id) =>
      `video-element video-slot ${
        front === id && front !== "black" ? "video-slot--front" : "video-slot--back"
      }`;

    const layerStyle = (id) => ({
      opacity: front === id ? 1 : 0,
      zIndex: front === id ? 2 : 1,
      visibility: "visible",
    });

    const sharedVideoProps = {
      poster: BLACK_POSTER,
      muted: true,
      preload: "auto",
      playsInline: true,
      disablePictureInPicture: true,
      disableRemotePlayback: true,
    };

    const songVideoProps = { ...sharedVideoProps, controls: false };

    return (
      <div className="video-dual-stack">
        <div className="video-stage-base" aria-hidden="true" />

        <canvas
          ref={handoffFrameRef}
          className="video-handoff-frame"
          aria-hidden="true"
        />

        <video
          ref={songARef}
          id="videoA"
          className={cls("a")}
          style={layerStyle("a")}
          {...songVideoProps}
          onEnded={onEndedFor("a")}
          onError={onErrorFor("a")}
        />
        <video
          ref={songBRef}
          id="videoB"
          className={cls("b")}
          style={layerStyle("b")}
          {...songVideoProps}
          onEnded={onEndedFor("b")}
          onError={onErrorFor("b")}
        />
        <video
          ref={transRef}
          id="videoT"
          className={cls("t")}
          style={layerStyle("t")}
          {...sharedVideoProps}
          controls={false}
          onEnded={onEndedFor("t")}
          onError={onErrorFor("t")}
        />

        {front === "logo" ? (
          <div className="video-placeholder">
            <img src={logoSrc} alt="Norebox logo" className="logo-fallback" />
          </div>
        ) : null}
      </div>
    );
  }
);

VideoPlayer.displayName = "VideoPlayer";
export default VideoPlayer;
