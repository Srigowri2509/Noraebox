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
        background: "transparent",
        color: "white",
        textAlign: "center",
        pointerEvents: "none",
      }}
    >
      <div
        style={{
          minWidth: "min(72vw, 760px)",
          padding: "clamp(28px, 5vw, 72px) clamp(42px, 8vw, 110px)",
          borderRadius: "clamp(28px, 4vw, 56px)",
          border: "2px solid rgba(255,255,255,0.34)",
          background: "linear-gradient(145deg, rgba(10,8,35,0.76), rgba(77,24,150,0.68))",
          boxShadow: "0 30px 100px rgba(0,0,0,0.55), 0 0 70px rgba(168,85,247,0.35)",
          backdropFilter: "blur(14px)",
        }}
      >
        <div style={{ fontSize: "clamp(28px, 4vw, 64px)", fontWeight: 800, letterSpacing: "0.08em", textShadow: "0 3px 20px rgba(0,0,0,0.75)" }}>
          CHALLENGE SCORE
        </div>
        <div style={{ fontSize: "clamp(150px, 26vw, 360px)", fontWeight: 900, lineHeight: 0.9, textShadow: "0 8px 35px rgba(0,0,0,0.7)" }}>
          {score}
        </div>
        <div style={{ marginTop: 20, fontSize: "clamp(24px, 4vw, 60px)", opacity: 0.8 }}>/ 100</div>
      </div>
    </div>
  );
}
