export const SCORE_TIERS = [
  {
    min: 90,
    id: "legend",
    title: "Legend",
    quote: "That was giving the main character energy.",
  },
  {
    min: 80,
    id: "grandmaster",
    title: "Grandmaster",
    quote: "That was a whole vibe, you nailed it.",
  },
  {
    min: 70,
    id: "elite",
    title: "Elite",
    quote: "That was elite, you sounded so good.",
  },
  {
    min: 60,
    id: "superstar",
    title: "Superstar",
    quote: "That was straight up fire, keep that energy.",
  },
  {
    min: 50,
    id: "performer",
    title: "Performer",
    quote: "You made that track your own, loved it.",
  },
  {
    min: 30,
    id: "rising",
    title: "Rising Star",
    quote: "That was a solid performance, you made it look easy.",
  },
  {
    min: 0,
    id: "rookie",
    title: "Rookie",
    quote: "Easy listen, you made that sound good.",
  },
];

export function getScoreTier(score) {
  const safeScore = Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 0;
  return SCORE_TIERS.find((tier) => safeScore >= tier.min) || SCORE_TIERS[SCORE_TIERS.length - 1];
}
