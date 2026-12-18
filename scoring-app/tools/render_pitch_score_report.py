"""Render a pitch-comparison score report from a completed scoring state file."""

from __future__ import annotations

import argparse
import csv
import json
import re
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
import numpy as np
from matplotlib.lines import Line2D


def rank_for(score: float) -> str:
    if score < 30:
        return "Rookie"
    if score < 50:
        return "Rising Star"
    if score < 60:
        return "Performer"
    if score < 70:
        return "Superstar"
    if score < 80:
        return "Elite"
    if score < 90:
        return "Grandmaster"
    return "Legend"


def finite(values: list[float | None]) -> np.ndarray:
    return np.asarray([np.nan if value is None else value for value in values], dtype=float)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("state_json", type=Path)
    parser.add_argument("output_dir", type=Path)
    parser.add_argument("--track", default="Maroon")
    parser.add_argument("--artist", default="Taylor Swift")
    parser.add_argument("--input", default="Taylor Swift - Maroon (Acapella - Vocals Only) - aesthetic acapellas.mp3")
    parser.add_argument("--customer-label", default="Vocals-only recording")
    parser.add_argument("--reference-label", default="Maroon reference")
    parser.add_argument(
        "--subtitle",
        default="Vocals-only recording compared with the Noraebox Maroon reference",
    )
    args = parser.parse_args()
    slug = re.sub(r"[^a-z0-9]+", "-", args.track.lower()).strip("-") or "song"

    state = json.loads(args.state_json.read_text(encoding="utf-8"))
    result = state["result"]
    graph = result["graph"]

    time = np.asarray(graph["time_seconds"], dtype=float)
    vocals = finite(graph["customer_midi"])
    reference = finite(graph["reference_midi"])
    duration = float(np.nanmax(time))

    args.output_dir.mkdir(parents=True, exist_ok=True)

    score = float(result["overall_score"])
    summary = {
        "track": args.track,
        "artist": args.artist,
        "input": args.input,
        "score": score,
        "rank": rank_for(score),
        "pitch_score": float(result["pitch_score"]),
        "timing_coverage_score": float(result["timing_coverage_score"]),
        "median_pitch_error_cents": float(result["median_absolute_pitch_error_cents"]),
        "within_50_cents_percent": float(result["within_50_cents_percent"]),
        "within_100_cents_percent": float(result["within_100_cents_percent"]),
        "within_200_cents_percent": float(result["within_200_cents_percent"]),
        "comparison_seconds": float(result["comparison_seconds"]),
        "matched_reliable_frames": int(result["matched_reliable_frames"]),
        "score_definition": result["score_definition"],
        "calibration": result["calibration"],
        "alignment": result["alignment"],
        "recording_id": state["recording_id"],
        "song_id": int(result["song_id"]) if result.get("song_id") is not None else None,
    }
    (args.output_dir / f"{slug}-score-report.json").write_text(
        json.dumps(summary, indent=2), encoding="utf-8"
    )

    with (args.output_dir / f"{slug}-pitch-data.csv").open(
        "w", newline="", encoding="utf-8"
    ) as handle:
        writer = csv.writer(handle)
        writer.writerow(["time_seconds", "vocals_only_midi", "maroon_reference_midi"])
        for t, vocal, ref in zip(time, vocals, reference, strict=True):
            writer.writerow(
                [
                    f"{t:.2f}",
                    "" if np.isnan(vocal) else f"{vocal:.3f}",
                    "" if np.isnan(ref) else f"{ref:.3f}",
                ]
            )

    bg = "#090512"
    panel = "#151026"
    grid = "#34294a"
    text = "#f8f5ff"
    muted = "#b8aecb"
    cyan = "#41d9ff"
    gold = "#ffd447"
    purple = "#a855f7"

    fig = plt.figure(figsize=(16, 9), dpi=160, facecolor=bg)
    gs = fig.add_gridspec(
        2,
        4,
        height_ratios=[1.0, 3.15],
        width_ratios=[1.18, 1, 1, 1],
        hspace=0.30,
        wspace=0.24,
        left=0.055,
        right=0.975,
        top=0.90,
        bottom=0.095,
    )

    fig.text(0.055, 0.958, f"{args.track.upper()} · PITCH COMPARISON", color=text, fontsize=23, weight="bold")
    fig.text(
        0.055,
        0.922,
        args.subtitle,
        color=muted,
        fontsize=12,
    )

    ax_score = fig.add_subplot(gs[0, 0])
    ax_score.set_facecolor(panel)
    ax_score.set_xticks([])
    ax_score.set_yticks([])
    for spine in ax_score.spines.values():
        spine.set_visible(False)
    ax_score.text(0.06, 0.79, "ORIGINAL SCORE", color=muted, fontsize=10, weight="bold", transform=ax_score.transAxes)
    score_size = 39 if score >= 100 else 45
    score_suffix_x = 0.78 if score >= 100 else 0.69
    ax_score.text(0.055, 0.22, f"{score:.2f}", color=text, fontsize=score_size, weight="bold", transform=ax_score.transAxes)
    ax_score.text(score_suffix_x, 0.30, "/100", color=muted, fontsize=15, weight="bold", transform=ax_score.transAxes)
    ax_score.text(0.06, 0.06, rank_for(score).upper(), color=gold, fontsize=12, weight="bold", transform=ax_score.transAxes)

    metrics = [
        ("Pitch accuracy", result["pitch_score"], "Pitch similarity"),
        ("Timing & coverage", result["timing_coverage_score"], "Aligned voiced coverage"),
        ("Close pitch frames", result["within_100_cents_percent"], "Within 100 cents"),
    ]
    for index, (label, value, note) in enumerate(metrics, start=1):
        ax = fig.add_subplot(gs[0, index])
        ax.set_facecolor(panel)
        ax.set_xticks([])
        ax.set_yticks([])
        for spine in ax.spines.values():
            spine.set_visible(False)
        ax.text(0.07, 0.74, label.upper(), color=muted, fontsize=9, weight="bold", transform=ax.transAxes)
        ax.text(0.07, 0.31, f"{float(value):.2f}", color=text, fontsize=27, weight="bold", transform=ax.transAxes)
        ax.text(0.07, 0.10, note, color=muted, fontsize=9, transform=ax.transAxes)

    ax = fig.add_subplot(gs[1, :])
    ax.set_facecolor(panel)
    ax.plot(time, reference, color=gold, linewidth=1.55, alpha=0.88, label=args.reference_label)
    ax.plot(time, vocals, color=cyan, linewidth=1.15, alpha=0.88, label=args.customer_label)
    x_max = max(220.0, duration)
    ax.set_xlim(0, x_max)

    finite_values = np.concatenate([vocals[np.isfinite(vocals)], reference[np.isfinite(reference)]])
    lower = max(35, np.floor(np.nanpercentile(finite_values, 1) - 2))
    upper = min(90, np.ceil(np.nanpercentile(finite_values, 99) + 2))
    ax.set_ylim(lower, upper)
    ax.set_xlabel("Time since vocals start (minutes:seconds)", color=muted, labelpad=11)
    ax.set_ylabel("Pitch (MIDI note)", color=muted, labelpad=10)
    ticks = np.arange(0, np.floor(x_max / 30) * 30 + 1, 30)
    ax.set_xticks(ticks, [f"{int(t // 60)}:{int(t % 60):02d}" for t in ticks])
    ax.grid(True, color=grid, linewidth=0.7, alpha=0.7)
    ax.tick_params(colors=muted, labelsize=9)
    for spine in ax.spines.values():
        spine.set_color(grid)

    legend = ax.legend(
        handles=[
            Line2D([0], [0], color=cyan, lw=2, label=args.customer_label),
            Line2D([0], [0], color=gold, lw=2, label=args.reference_label),
        ],
        loc="upper right",
        frameon=False,
        fontsize=10,
        ncol=2,
    )
    for item in legend.get_texts():
        item.set_color(text)

    ax.text(
        0.012,
        0.03,
        "Gaps indicate frames where a reliable sung pitch was not detected.",
        color=muted,
        fontsize=9,
        transform=ax.transAxes,
        bbox={"facecolor": panel, "edgecolor": "none", "alpha": 0.92, "pad": 4},
    )
    ax.text(
        0.988,
        0.03,
        f"Matched comparison: {float(result['comparison_seconds']):.2f} s  ·  Median pitch error: {float(result['median_absolute_pitch_error_cents']):.0f} cents",
        color=muted,
        fontsize=9,
        ha="right",
        transform=ax.transAxes,
        bbox={"facecolor": panel, "edgecolor": "none", "alpha": 0.92, "pad": 4},
    )

    output = args.output_dir / f"{slug}-pitch-comparison.png"
    fig.savefig(output, facecolor=bg)
    plt.close(fig)
    print(output.resolve())


if __name__ == "__main__":
    main()
