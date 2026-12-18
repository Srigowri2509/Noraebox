import React, { useMemo, useState } from "react";
import { getApiBase } from "../api";
import useKaraokeScoring from "./useKaraokeScoring";

export default function ScoringPanel({ roomId }) {
  const [challengeEnabled, setChallengeEnabled] = useState(false);
  const { status, result, error, enableMicrophone, disableMicrophone } = useKaraokeScoring({
    enabled: challengeEnabled,
    roomId,
    noraeboxApiBase: getApiBase(),
  });

  const graph = useMemo(() => {
    const source = result?.graph;
    if (!source?.time_seconds?.length) return null;
    const all = [...(source.customer_midi || []), ...(source.reference_midi || [])].filter(Number.isFinite);
    if (!all.length) return null;
    const min = Math.min(...all) - 1;
    const max = Math.max(...all) + 1;
    const lastTime = Math.max(1, source.time_seconds[source.time_seconds.length - 1]);
    const points = (values) => values.map((value, index) => {
      if (!Number.isFinite(value)) return null;
      const x = 10 + (source.time_seconds[index] / lastTime) * 300;
      const y = 130 - ((value - min) / Math.max(1, max - min)) * 115;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).filter(Boolean).join(" ");
    return { customer: points(source.customer_midi), reference: points(source.reference_midi) };
  }, [result]);

  const activateChallenge = async () => {
    const allowed = await enableMicrophone();
    if (allowed) setChallengeEnabled(true);
  };

  const closeChallenge = () => {
    setChallengeEnabled(false);
    disableMicrophone();
  };

  if (!challengeEnabled) {
    return (
      <section className="fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border border-cyan-300/30 bg-slate-950/95 p-3 text-white shadow-2xl">
        <button type="button" onClick={activateChallenge} className="rounded-full bg-cyan-500 px-5 py-2 font-semibold text-slate-950">
          Challenge Mode
        </button>
        <p className="mt-2 text-xs text-slate-300">Tap to score the next performance.</p>
        {error ? <p className="mt-2 text-sm text-red-300">{error}</p> : null}
      </section>
    );
  }

  return (
    <section className="fixed bottom-4 right-4 z-50 max-w-sm rounded-xl border border-white/15 bg-slate-950/90 p-3 text-white shadow-2xl" aria-live="polite">
      <div className="mb-2 flex items-center justify-between gap-4">
        <strong className="text-cyan-300">Challenge Mode</strong>
        {status === "ready" || status === "completed" || status === "awaiting_reference" ? (
          <button type="button" onClick={closeChallenge} className="text-xs text-slate-300 underline">Close</button>
        ) : null}
      </div>
      {status === "ready" ? <p className="text-sm">Ready. Scoring runs automatically in the background when the song starts.</p> : null}
      {status === "recording" ? <p><span className="mr-2 inline-block h-2 w-2 animate-pulse rounded-full bg-red-500" />Recording this performance in the background…</p> : null}
      {status === "processing" || status === "finalizing" ? <p>Calculating score…</p> : null}
      {status === "awaiting_reference" ? <p>This song does not have reference pitch data yet.</p> : null}
      {status === "completed" && result ? (
        <div>
          <strong className="text-3xl">{Number(result.overall_score).toFixed(1)}</strong>
          <span className="ml-1">/ 100</span>
          <p className="text-sm">Pitch {result.pitch_score} · Timing {result.timing_coverage_score}</p>
          {graph ? (
            <div className="mt-3 rounded-lg bg-slate-900 p-2">
              <svg viewBox="0 0 320 140" role="img" aria-label="Original singer and customer pitch comparison" className="h-36 w-full">
                <polyline points={graph.reference} fill="none" stroke="#22c55e" strokeWidth="2" opacity="0.9" />
                <polyline points={graph.customer} fill="none" stroke="#38bdf8" strokeWidth="2" opacity="0.9" />
              </svg>
              <p className="text-xs"><span className="text-green-400">Green: singer</span> · <span className="text-sky-400">Blue: customer</span></p>
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? <p className="mt-2 text-sm text-red-300">{error}</p> : null}
    </section>
  );
}
