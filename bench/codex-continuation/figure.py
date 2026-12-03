"""Render the bilingual README figure from the same metered holdout data.

Run with Python, Matplotlib, paperfig (Icarus Figures), and a CJK font.
Use --output to choose the directory for the generated PNG, SVG and PDF.
"""

import argparse
import json
from decimal import Decimal
from math import isclose
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.font_manager import FontProperties, findfont
from matplotlib.patches import Rectangle
from matplotlib.ticker import NullLocator
from paperfig import paper_style, save

ARMS = ("fresh", "full", "delta")
PAPER = "#F4F8F7"
INK = "#132A2D"
MUTED = "#405C60"
GREEN = "#08685D"
GRID = "#D5E1E0"
BAR_COLORS = ("#B9CBCD", "#688487", GREEN)

LABELS = {
    "zh": {
        "title": "沿用原线程，只发变更",
        "sample": "{cases} 道合成工单 · 每组 {rounds} 轮 · 严格得分均为 {score}/{possible}",
        "comparison": "相对同线程重发全文的估费",
        "cost": "实测缓存口径下的协调器总估费",
        "arms": ("新线程发全文", "原线程发全文", "原线程只发变更"),
        "savings": "同线程对照的估费降幅",
        "length": ("短任务", "长任务"),
        "range": "横线为每类两道题的实测范围，圆点为合计降幅。",
        "cold": "全未命中重算",
        "cold_note": "相对原线程全文 {full}    ·    相对新线程全文 {fresh}",
        "foot": "GPT-6.2 Sol High · 仅计 Codex 协调器 · 估费包含首轮",
    },
    "en": {
        "title": "Keep the thread. Send the changes.",
        "sample": "{cases} synthetic jobs · {rounds} rounds per arm · {score}/{possible} strict score in every arm",
        "comparison": "estimated cost vs. same-thread full resend",
        "cost": "Total coordinator cost with observed cache",
        "arms": ("New thread, full text", "Same thread, full text", "Same thread, changes only"),
        "savings": "Cost reduction against same-thread full resend",
        "length": ("Short jobs", "Long jobs"),
        "range": "Line spans the two jobs in each group. Dot uses the pooled costs.",
        "cold": "All inputs repriced as misses",
        "cold_note": "{full} vs. same-thread full text    ·    {fresh} vs. new-thread full text",
        "foot": "GPT-6.2 Sol High · Codex coordinator calls · Includes initial rounds",
    },
}


def load_results(path):
    with path.open(encoding="utf-8") as stream:
        source = json.load(stream)
    rates = {name: Decimal(str(rate)) for name, rate in source["pricesUsdPerMillion"].items()}
    million = Decimal(1_000_000)
    for case in source["cases"]:
        for name in ARMS:
            run = case["arms"][name]
            if (run["metered"] != case["rounds"] or not run["priceIncludesAllCalls"] or
                    run["score"] != run["possible"]):
                raise ValueError("This figure requires complete usage and matching strict scores")
            amount = ((run["input"] - run["cached"]) * rates["input"]
                      + run["cached"] * rates["cachedInput"] + run["output"] * rates["output"]) / million
            cold = (run["input"] * rates["input"] + run["output"] * rates["output"]) / million
            if not (isclose(float(amount), run["estimatedObservedUsd"]) and
                    isclose(float(cold), run["estimatedAllMissUsd"])):
                raise ValueError("Stored costs disagree with metered usage")
            run["observed"], run["cold"] = amount, cold
    return source["cases"]


def total(cases, arm, field="observed"):
    return sum(case["arms"][arm][field] for case in cases)


def reduction(cases):
    return float(1 - total(cases, "delta") / total(cases, "full")) * 100


def find_family(language):
    choices = ("Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "SimHei") if language == "zh" else ("Arial", "DejaVu Sans")
    for family in choices:
        try:
            findfont(FontProperties(family=[family]), fallback_to_default=False)
        except ValueError:
            continue
        return family
    raise RuntimeError("Install a font that covers this language, such as Noto Sans CJK SC")


def prepare_axis(axis, ticks, limits):
    axis.set_facecolor(PAPER)
    axis.set_xlim(0, limits)
    axis.set_xticks(ticks)
    axis.set_yticks([])
    axis.xaxis.set_minor_locator(NullLocator())
    axis.grid(axis="x", color=GRID, linewidth=.8)
    axis.set_axisbelow(True)
    axis.tick_params(axis="x", length=0, pad=5, colors=MUTED)
    axis.spines[:].set_visible(False)
    for item in axis.get_xticklabels():
        item.set_fontsize(10)


def render(cases, language, output):
    copy = LABELS[language]
    family = find_family(language)
    fig = plt.figure(figsize=(11.6, 7.15), facecolor=PAPER)
    fig.add_artist(Rectangle((0, 0), 1, 1, transform=fig.transFigure, facecolor=PAPER, linewidth=0, zorder=-10))

    def text(x, y, value, size=12, color=INK, bold=False, align="left"):
        return fig.text(x, y, value, fontsize=size, color=color, ha=align, va="center", family=family,
                        fontweight="bold" if bold else "normal")

    n = len(cases)
    rounds = sum(case["rounds"] for case in cases)
    text(.061, .940, "LEANLINK   /   CODEX", 13, GREEN, True)
    text(.061, .869, copy["title"], 33 if language == "zh" else 28, bold=True)
    text(.063, .802, copy["sample"].format(cases=n, rounds=rounds, score=total(cases, "delta", "score"),
                                          possible=total(cases, "delta", "possible")), 12, MUTED)
    text(.944, .874, f"−{reduction(cases):.2f}%", 38, GREEN, True, "right")
    text(.944, .808, copy["comparison"], 10, MUTED, align="right")
    fig.add_artist(Rectangle((.062, .759), .882, .0018, transform=fig.transFigure, color=GRID, linewidth=0))

    text(.062, .715, copy["cost"], 16, bold=True)
    cost = fig.add_axes((.310, .465, .630, .214))
    prepare_axis(cost, (0, .2, .4, .6), .666)
    cost.set_xlabel("(USD)", loc="right", labelpad=1, color=MUTED, fontsize=9)
    cost.set_xticklabels(("$0", "$0.20", "$0.40", "$0.60"))
    cost.set_ylim(-.54, 2.54)
    for y, arm, label, color in zip((2, 1, 0), ARMS, copy["arms"], BAR_COLORS):
        value = float(total(cases, arm))
        cost.barh(y, value, height=.53, color=color, hatch="////" if arm == "full" else "",
                  edgecolor="#D5E3E3" if arm == "full" else color, linewidth=.55)
        cost.text(value + .012, y, f"${value:.5f}", va="center", color=GREEN if arm == "delta" else INK,
                  fontsize=12.5, fontweight="bold", family=family)
        y_fig = .465 + .214 * (y + .54) / 3.08
        text(.062, y_fig, label, 13, GREEN if arm == "delta" else INK, arm == "delta")

    text(.062, .369, copy["savings"], 15, bold=True)
    spread = fig.add_axes((.310, .219, .630, .121))
    prepare_axis(spread, (0, 20, 40, 60, 80), 82)
    spread.set_xticklabels(("0%", "20%", "40%", "60%", "80%"))
    spread.set_ylim(-.5, 1.5)
    for y, length, label in zip((1, 0), ("short", "long"), copy["length"]):
        cohort = [case for case in cases if case["length"] == length]
        pooled = reduction(cohort)
        paired = [reduction([case]) for case in cohort]
        lower, upper = min(paired), max(paired)
        spread.errorbar(pooled, y, xerr=[[pooled - lower], [upper - pooled]], fmt="o",
                        capsize=4, elinewidth=2.7, color=GREEN, ecolor="#6A8986", markersize=7)
        y_fig = .219 + .121 * (y + .5) / 2
        text(.062, y_fig, f"{label}  {pooled:.2f}%", 12, GREEN, True)
    text(.062, .163, copy["range"], 10.4, MUTED)

    fig.add_artist(Rectangle((.061, .072), .883, .063, transform=fig.transFigure,
                             facecolor="#E4EEEC", linewidth=0, zorder=-1))
    text(.075, .104, copy["cold"], 11, INK, True)
    full = (total(cases, "delta", "cold") / total(cases, "full", "cold") - 1) * 100
    fresh = (total(cases, "delta", "cold") / total(cases, "fresh", "cold") - 1) * 100
    text(.944 - .016, .104, copy["cold_note"].format(full=f"{full:+.2f}%", fresh=f"{fresh:+.2f}%"),
         11, MUTED, align="right")
    text(.063, .043, copy["foot"], 10, MUTED)

    if language == "zh":
        save(fig, "codex-continuation.zh", outdir=output)
    else:
        save(fig, "codex-continuation.en", outdir=output)
    plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("outputs/figures"))
    args = parser.parse_args()
    paper_style(font="sans")
    data = load_results(Path(__file__).with_name("holdout.json"))
    for locale in LABELS:
        render(data, locale, args.output)
