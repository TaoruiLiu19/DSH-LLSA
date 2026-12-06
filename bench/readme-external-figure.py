"""Render the paired external-workflow cost comparison from comparison.json.

The pooled estimates decline in both cache scenarios. The task-level ranges
show how much of the change depends on observed cache hits. The segments mark
the actual minimum and maximum across matched tasks.
"""

from collections import defaultdict
from decimal import Decimal
import json
from math import ceil, floor
import os
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.font_manager import FontProperties, findfont
from matplotlib.lines import Line2D
from matplotlib.patches import Rectangle
from matplotlib.ticker import NullLocator, PercentFormatter
from paperfig import paper_style, save


ROOT = Path(__file__).resolve().parent
FRAMEWORKS = {"langgraph": "LangGraph", "autogen": "AutoGen", "crewai": "CrewAI"}
MODES = ("observedCacheUsd", "allInputMissUsd")
PAPER = "#F5F8FD"
INK = "#162843"
MUTED = "#435A78"
BLUE = "#1D4DB4"
SLATE = "#577192"
RULE = "#D2DFF0"
SUMMARY = "#E5EEFE"
MARKS = ((BLUE, "o", BLUE), (SLATE, "D", PAPER))

LABELS = {
    "zh": {
        "kicker": "LeanLink · 同题对比接入前后",
        "title": "接入后的估费随缓存命中变化",
        "sample": "{date} · 共 {pairs} 对长任务运行 · 每个框架 n = {n}",
        "scenario": ("实测缓存", "全未命中重算"),
        "value_heading": "各框架合计",
        "spread": "线段为两道题的变化范围，标记按两题合计费用计算。",
        "summary": "六对合计",
        "checks": "调用 {calls} → {calls}    ·    严格得分 {before}/{maximum} → {after}/{maximum}",
    },
    "en": {
        "kicker": "Native vs LeanLink · Matched tasks",
        "title": "Cost reductions vary with cache hits",
        "sample": "{date} · {pairs} matched long-task pairs · n = {n} per framework",
        "scenario": ("Observed cache", "All input misses"),
        "value_heading": "Framework totals",
        "spread": "Lines span the two tasks. Markers use their combined costs.",
        "summary": "All six pairs",
        "checks": "Model calls {calls} → {calls}    ·    Strict score {before}/{maximum} → {after}/{maximum}",
    },
}


def load_pairs(path):
    with path.open(encoding="utf-8") as stream:
        source = json.load(stream, parse_float=Decimal)
    pairs = defaultdict(list)
    seen = set()
    for pair in source["externalLongPairs"]:
        key = (pair["framework"], pair["task"])
        if key in seen or pair["framework"] not in FRAMEWORKS:
            raise ValueError(f"Expected a distinct task per supported framework, got {key}")
        seen.add(key)
        original, linked = pair["baseline"], pair["candidate"]
        if (original["possible"] != linked["possible"] or original["meteredCalls"] != linked["meteredCalls"]
                or original["unmeteredCalls"] or linked["unmeteredCalls"]
                or any(run[mode] <= 0 for mode in MODES for run in (original, linked))):
            raise ValueError(f"Incomplete usage or unmatched conditions for {key}")
        pairs[pair["framework"]].append(pair)
    task_sets = {frozenset(item["task"] for item in group) for group in pairs.values()}
    if set(pairs) != set(FRAMEWORKS) or len(task_sets) != 1 or len(next(iter(task_sets))) != 2:
        raise ValueError("The three frameworks must share the same two tasks")
    return source["source"]["date"], pairs


def total(pairs, arm, key):
    return sum(pair[arm][key] for pair in pairs)


def change(pairs, key):
    return float((total(pairs, "candidate", key) / total(pairs, "baseline", key) - 1) * 100)


def percent(value):
    return f"{value:+.2f}%".replace("-", "−")


def font_for(language):
    choices = ("Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC") if language == "zh" else ("Arial", "DejaVu Sans")
    for name in choices:
        try:
            findfont(FontProperties(family=name), fallback_to_default=False)
        except ValueError:
            continue
        return name
    raise RuntimeError("Install a sans-serif font for the requested language")


def render(date, grouped, language):
    words = LABELS[language]
    font = font_for(language)
    pairs = [pair for group in grouped.values() for pair in group]
    n = len(next(iter(grouped.values())))
    fig = plt.figure(figsize=(11, 6.15), facecolor=PAPER)

    def label(x, y, value, size=12, color=INK, bold=False, align="left"):
        fig.text(x, y, value, size=size, color=color, weight="bold" if bold else "normal",
                 ha=align, va="center", family=font, parse_math=False)

    label(.065, .924, words["kicker"], 12, BLUE, True)
    label(.065, .851, words["title"], 30 if language == "zh" else 29, bold=True)
    label(.065, .780, words["sample"].format(date=date, pairs=len(pairs), n=n), 12, MUTED)
    legend = [Line2D([], [], linestyle="none", marker=marker, markersize=7, color=color,
                     markerfacecolor=fill, markeredgewidth=1.7, label=words["scenario"][index])
              for index, (color, marker, fill) in enumerate(MARKS)]
    fig.legend(handles=legend, loc="upper left", bbox_to_anchor=(.056, .722), ncol=2,
               frameon=False, prop=FontProperties(family=font, size=12), labelcolor=MUTED)
    label(.936, .686, words["value_heading"], 10.5, MUTED, True, "right")

    axis = fig.add_axes((.245, .282, .59, .362), facecolor="#EBF2FC")
    axis.set_xlabel("Estimated cost change (%)" if language == "en" else "估算费用变化 (%)",
                    family=font, fontsize=12, labelpad=9, color=INK)
    axis.set_ylabel("Host framework" if language == "en" else "编排框架",
                    family=font, fontsize=9.5, labelpad=12, color=MUTED)
    axis.set_ylim(-.54, 2.54)
    axis.set_yticks((2, 1, 0), list(FRAMEWORKS.values()), fontfamily=font, fontsize=13.5, fontweight="bold")
    axis.tick_params(axis="y", which="both", length=0, pad=12, colors=INK)
    axis.tick_params(axis="x", which="both", length=0, pad=7, colors=MUTED, labelsize=10.5)
    axis.xaxis.set_minor_locator(NullLocator())
    axis.xaxis.set_major_formatter(PercentFormatter(xmax=100, decimals=0))
    axis.spines[:].set_visible(False)
    axis.grid(axis="x", color=RULE, linewidth=.8)
    axis.grid(False, axis="y")
    axis.set_axisbelow(True)
    axis.axvline(0, color="#647C9A", linewidth=1.1, linestyle="--", zorder=1)
    for boundary in (.5, 1.5):
        axis.axhline(boundary, color=RULE, linewidth=.65, zorder=0)

    paired_values = [change([pair], mode) for pair in pairs for mode in MODES]
    axis.set_xlim(10 * floor((min(paired_values) - 2) / 10), 10 * ceil((max(paired_values) + 2) / 10))
    for center, framework in zip((2, 1, 0), FRAMEWORKS):
        group = grouped[framework]
        for offset, mode, (color, marker, fill) in zip((.15, -.15), MODES, MARKS):
            y = center + offset
            pooled = change(group, mode)
            lower, upper = sorted(change([pair], mode) for pair in group)
            axis.errorbar(pooled, y, xerr=[[pooled - lower], [upper - pooled]], fmt=marker,
                          color=color, markerfacecolor=fill, markersize=7.3, markeredgewidth=1.6,
                          elinewidth=2, capsize=3.1, zorder=2)
            y_fig = fig.transFigure.inverted().transform(axis.transData.transform((0, y)))[1]
            label(.936, y_fig, percent(pooled), 12, color, True, "right")

    label(.065, .191, words["spread"], 10.6, MUTED)
    fig.add_artist(Rectangle((.061, .082), .878, .078, transform=fig.transFigure,
                             facecolor=SUMMARY, edgecolor="none", zorder=-1))
    label(.076, .121, words["summary"], 13, bold=True)
    for i, mode in enumerate(MODES):
        label((.38, .69)[i], .121, f'{words["scenario"][i]}  {percent(change(pairs, mode))}',
              13, MARKS[i][0], True)
    label(.065, .042, words["checks"].format(calls=total(pairs, "baseline", "meteredCalls"),
          before=total(pairs, "baseline", "strictScore"), after=total(pairs, "candidate", "strictScore"),
          maximum=total(pairs, "baseline", "possible")), 10.6, MUTED)

    return fig


if __name__ == "__main__":
    paper_style(font="sans")
    matplotlib.rcParams.update({"savefig.bbox": None, "savefig.facecolor": "auto", "svg.hashsalt": "llsa-external-cost"})
    os.environ.setdefault("SOURCE_DATE_EPOCH", "0")
    date, grouped = load_pairs(ROOT / "comparison.json")
    outdir = ROOT / "readme-figures"
    for lang in ("zh", "en"):
        fig = render(date, grouped, lang)
        name = f"external-cost.{lang}"
        save(fig, name, outdir=outdir, dpi=300)
        plt.close(fig)
        svg = outdir / f"{name}.svg"
        lines = svg.read_text(encoding="utf-8").splitlines()
        svg.write_text("\n".join(line.rstrip() for line in lines) + "\n", encoding="utf-8", newline="\n")
