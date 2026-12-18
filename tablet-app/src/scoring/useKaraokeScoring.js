import { useCallback, useEffect, useRef, useState } from "react";

const DEFAULT_SCORING_URL = import.meta.env.VITE_SCORING_API_URL || "http://localhost:8010";

function supportedMimeType() {
  const candidates = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"];
  return candidates.find((type) => window.MediaRecorder?.isTypeSupported?.(type)) || "";
}

export default function useKaraokeScoring({ enabled, roomId, noraeboxApiBase, scoringApiBase = DEFAULT_SCORING_URL }) {
  const [status, setStatus] = useState("idle");
  const [result, setResult] = useState(null);
  const [error, setError] = useState("");
  const streamRef = useRef(null);
  const recorderRef = useRef(null);
  const activeRef = useRef(null);
  const uploadChainRef = useRef(Promise.resolve());
  const sequenceRef = useRef(0);
  const segmentStartRef = useRef(0);
  const shouldRecordRef = useRef(false);
  const beginSegmentRef = useRef(null);
  const resultRecordingIdRef = useRef(null);

  const enableMicrophone = useCallback(async () => {
    if (streamRef.current?.active) {
      setStatus("ready");
      return true;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      });
      streamRef.current = stream;
      setError("");
      setStatus("ready");
      return true;
    } catch (requestError) {
      setError(requestError?.message || "Microphone permission was denied");
      setStatus("permission_denied");
      return false;
    }
  }, []);

  const disableMicrophone = useCallback(() => {
    shouldRecordRef.current = false;
    streamRef.current?.getTracks?.().forEach((track) => track.stop());
    streamRef.current = null;
    setStatus("idle");
  }, []);

  const uploadSegment = useCallback((recordingId, sequence, blob, startedOffsetMs, durationMs) => {
    uploadChainRef.current = uploadChainRef.current.then(async () => {
      const response = await fetch(
        `${scoringApiBase}/api/v1/recordings/${recordingId}/segments/${sequence}` +
          `?started_offset_ms=${Math.max(0, Math.round(startedOffsetMs))}` +
          `&duration_ms=${Math.max(0, Math.round(durationMs))}`,
        { method: "PUT", headers: { "Content-Type": blob.type || "audio/webm" }, body: blob }
      );
      if (!response.ok) throw new Error(`Segment upload failed (${response.status})`);
    });
    return uploadChainRef.current;
  }, [scoringApiBase]);

  const beginSegment = useCallback(() => {
    const active = activeRef.current;
    if (!active || !shouldRecordRef.current || !streamRef.current) return;
    const mimeType = supportedMimeType();
    const recorder = new MediaRecorder(streamRef.current, mimeType ? { mimeType } : undefined);
    recorderRef.current = recorder;
    const chunks = [];
    const startedAt = Date.now();
    segmentStartRef.current = startedAt;
    recorder.ondataavailable = (event) => {
      if (event.data?.size) chunks.push(event.data);
    };
    recorder.onstop = () => {
      const stoppedAt = Date.now();
      const blob = new Blob(chunks, { type: recorder.mimeType || mimeType || "audio/webm" });
      const sequence = sequenceRef.current++;
      void uploadSegment(active.recordingId, sequence, blob, startedAt - active.startedAt, stoppedAt - startedAt)
        .catch((uploadError) => {
          setError(uploadError?.message || "Audio upload failed");
          setStatus("error");
        });
      if (shouldRecordRef.current && activeRef.current?.recordingId === active.recordingId) {
        window.setTimeout(() => beginSegmentRef.current?.(), 0);
      }
    };
    recorder.start();
    window.setTimeout(() => {
      if (recorder.state === "recording") recorder.stop();
    }, active.segmentSeconds * 1000);
  }, [uploadSegment]);

  useEffect(() => {
    beginSegmentRef.current = beginSegment;
  }, [beginSegment]);

  const startSong = useCallback(async (songId, sessionId = null) => {
    if (!streamRef.current || activeRef.current) return;
    const mimeType = supportedMimeType() || "audio/webm";
    const response = await fetch(`${scoringApiBase}/api/v1/recordings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        room_id: String(roomId),
        song_id: Number(songId),
        noraebox_session_id: sessionId ? String(sessionId) : null,
        mime_type: mimeType,
      }),
    });
    if (!response.ok) throw new Error(`Could not start scoring (${response.status})`);
    const created = await response.json();
    activeRef.current = {
      recordingId: created.recording_id,
      songId: Number(songId),
      startedAt: Date.now() - Number(created.resume_offset_ms || 0),
      segmentSeconds: created.segment_seconds || 15,
    };
    sequenceRef.current = Number(created.next_sequence || 0);
    shouldRecordRef.current = true;
    setResult(null);
    setStatus("recording");
    beginSegment();
  }, [beginSegment, roomId, scoringApiBase]);

  const stopSong = useCallback(async (reason = "ended") => {
    const active = activeRef.current;
    if (!active) return;
    shouldRecordRef.current = false;
    if (recorderRef.current?.state === "recording") {
      await new Promise((resolve) => {
        recorderRef.current.addEventListener("stop", resolve, { once: true });
        recorderRef.current.stop();
      });
    }
    setStatus("processing");
    await uploadChainRef.current;
    await fetch(`${scoringApiBase}/api/v1/recordings/${active.recordingId}/finalize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    resultRecordingIdRef.current = active.recordingId;
    activeRef.current = null;

    // Long songs already have a live score prepared from processed segments.
    // Publish it immediately; final persistence can finish in the background.
    const stateResponse = await fetch(`${scoringApiBase}/api/v1/recordings/${active.recordingId}`, {
      cache: "no-store",
    });
    if (stateResponse.ok) {
      const state = await stateResponse.json();
      if (Number.isFinite(Number(state?.result?.overall_score))) {
        setResult(state.result);
        setStatus("completed");
      }
    }
  }, [scoringApiBase]);

  useEffect(() => {
    if (!enabled || !roomId || !noraeboxApiBase) return undefined;
    let stopped = false;
    const poll = async () => {
      try {
        const response = await fetch(`${noraeboxApiBase}/rooms/${encodeURIComponent(roomId)}/session`);
        if (!response.ok) return;
        const data = await response.json();
        const songId = Number(data?.session?.current_song_id || 0) || null;
        const sessionId = data?.session?.id || null;
        const activeSongId = activeRef.current?.songId || null;
        if (songId && streamRef.current && !activeSongId) await startSong(songId, sessionId);
        else if ((!songId || songId !== activeSongId) && activeSongId) {
          await stopSong(songId ? "song_changed" : "ended");
          if (songId && streamRef.current) await startSong(songId, sessionId);
        }
      } catch (pollError) {
        if (!stopped) setError(pollError?.message || "Could not read room playback state");
      }
    };
    void poll();
    const timer = window.setInterval(poll, 1000);
    return () => { stopped = true; window.clearInterval(timer); };
  }, [enabled, noraeboxApiBase, roomId, startSong, stopSong]);

  useEffect(() => {
    if (status !== "processing" || !resultRecordingIdRef.current) return undefined;
    const pollResult = async () => {
      const response = await fetch(`${scoringApiBase}/api/v1/recordings/${resultRecordingIdRef.current}`);
      if (!response.ok) return;
      const state = await response.json();
      if (state?.result) {
        setResult(state.result);
        setStatus(state.status === "completed" ? "completed" : state.status);
      }
    };
    void pollResult();
    const timer = window.setInterval(pollResult, 1500);
    return () => window.clearInterval(timer);
  }, [scoringApiBase, status]);

  useEffect(() => () => {
    shouldRecordRef.current = false;
    if (recorderRef.current?.state === "recording") recorderRef.current.stop();
    streamRef.current?.getTracks?.().forEach((track) => track.stop());
  }, []);

  return { status, result, error, enableMicrophone, disableMicrophone };
}
