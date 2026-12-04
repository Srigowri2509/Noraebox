import React from "react";

export default function ScoreOverlay({ score }) {
  if (!Number.isFinite(score)) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10000,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(2, 6, 23, 0.82)",
        color: "white",
        textAlign: "center",
        pointerEvents: "none",
      }}
    >
      <div>
        <div style={{ fontSize: "clamp(28px, 4vw, 64px)", fontWeight: 700, letterSpacing: "0.08em" }}>
          CHALLENGE SCORE
        </div>
        <div style={{ fontSize: "clamp(150px, 30vw, 420px)", fontWeight: 900, lineHeight: 0.9 }}>
          {score}
        </div>
        <div style={{ marginTop: 20, fontSize: "clamp(24px, 4vw, 60px)", opacity: 0.8 }}>/ 100</div>
      </div>
    </div>
  );
}
