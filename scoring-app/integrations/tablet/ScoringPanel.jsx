import React, { useState } from "react";
import { getApiBase } from "../api";
import useKaraokeScoring from "./useKaraokeScoring";

export default function ScoringPanel({ roomId }) {
  const [challengeEnabled, setChallengeEnabled] = useState(false);
  const [requesting, setRequesting] = useState(false);
  const { status, error, enableMicrophone, disableMicrophone } = useKaraokeScoring({
    enabled: challengeEnabled,
    roomId,
    noraeboxApiBase: getApiBase(),
  });

  const activateChallenge = async () => {
    setRequesting(true);
    try {
      const allowed = await enableMicrophone();
      if (allowed) setChallengeEnabled(true);
    } finally {
      setRequesting(false);
    }
  };

  const closeChallenge = () => {
    setChallengeEnabled(false);
    disableMicrophone();
  };

  const toggleChallenge = () => {
    if (requesting) return;
    if (challengeEnabled) closeChallenge();
    else void activateChallenge();
  };

  return (
    <section
      className="inline-flex h-8 shrink-0 items-center gap-2.5 text-white md:h-9"
      aria-live="polite"
      title={error || "Record the next performance for scoring"}
    >
      <strong className={`whitespace-nowrap text-xs font-extrabold md:text-sm ${error ? "text-red-300" : "text-white"}`}>
        {requesting ? "Enabling…" : status === "recording" ? "Challenge · Recording" : "Challenge"}
      </strong>
      <button
        type="button"
        role="switch"
        aria-label="Challenge Mode"
        aria-checked={challengeEnabled}
        disabled={requesting}
        onClick={toggleChallenge}
        style={{ borderRadius: "9999px", overflow: "hidden" }}
        className={`relative h-6 w-12 shrink-0 border border-white/60 bg-gradient-to-r shadow-[inset_0_1px_3px_rgba(15,23,42,0.35),0_2px_8px_rgba(0,0,0,0.3)] transition-all ${
          challengeEnabled
            ? "from-cyan-300 via-sky-300 to-violet-400"
            : "from-sky-200 via-cyan-100 to-violet-300"
        } ${requesting ? "cursor-wait opacity-60" : "cursor-pointer"}`}
      >
        <span
          className={`absolute left-0.5 top-0.5 h-5 w-5 rounded-full shadow-[0_2px_6px_rgba(15,23,42,0.5)] transition-all ${
            challengeEnabled
              ? "translate-x-6 bg-gradient-to-b from-cyan-300 to-cyan-600"
              : "translate-x-0 bg-gradient-to-b from-blue-500 to-indigo-900"
          }`}
        />
      </button>
      <span className={`w-6 text-[10px] font-extrabold uppercase ${challengeEnabled ? "text-cyan-300" : "text-slate-400"}`}>
        {challengeEnabled ? "On" : "Off"}
      </span>
    </section>
  );
}
