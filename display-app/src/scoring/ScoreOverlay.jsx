import React from "react";

export default function ScoreOverlay({ score }) {
  if (!Number.isFinite(score)) return null;

  return (
    <div className="score-reveal" role="status" aria-live="polite">
      <div className="score-reveal__stage">
        <div className="score-reveal__eyebrow">SONG SCORE</div>
        <div className="score-reveal__number-wrap">
          <span className="score-reveal__number">{score}</span>
          <span className="score-reveal__total">/100</span>
        </div>
        <div className="score-reveal__meter" aria-hidden="true">
          <span style={{ width: `${score}%` }} />
        </div>
      </div>
    </div>
  );
}
