"""Draw reproducible README charts from the published native benchmark summaries."""

import json
import os
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.patches import Patch
from matplotlib.ticker import FuncFormatter, MaxNLocator, PercentFormatter
from paperfig import paper_style, save


ROOT = Path(__file__).resolve().parent
OUT = ROOT / "readme-figures"
ARMS = ("single", "stock", "llsa")
INK = "#1a3151"
MUTED = "#465d7c"
BLUE = "#2165b3"
LIGHT_BLUE = "#b3d2f4"
PALE = "#edf2f9"
GRID = "#e0e9f4"

TEXT = {
    "zh": {
        "arms": ("单 Agent", "原版 SuperAgent", "DSH-LLSA"),
        "short": "短题答对率相同，估费差异明显",
        "short_detail": "2026-11-26 历史基准  ·  n = 2 道固定短题  ·  三组严格得分均为 6/6",
        "observed": "按实测缓存估费",
        "miss": "按全未命中重算",
        "short_note": "≥ 表示已知费用下界，原版缺 1 条用量。两种估费使用相同调用。",
        "long": "旧版长题低分主要来自未送达的轮次",
        "long_detail": "2026-11-26 历史基准  ·  n = 2 道多轮长题  ·  每轮 8 项独立核验",
        "strict": "严格通过",
        "other": "已送达但未通过",
        "absent": "未正式送达",
        "delivery": "正式送达",
        "long_note": "每项同时核对答案和出处。DSH-LLSA 已送达的 32 项全部通过。",
        "retest": "同一题面复跑，分开看得分和交付",
        "retest_detail": "2026-12-06  ·  对照使用原题和独立评分  ·  每题每组各 1 次",
        "conditions": ("单 Agent", "原版 SuperAgent", "LLSA · 旧预算", "LLSA · 默认预算"),
        "case_titles": ("比赛记录核对 · 1 轮", "拨款核对 · 4 轮"),
        "strict_axis": "严格通过比例",
        "retest_note": "条长表示严格通过比例。标注给出通过项数和已正式送达的轮次。",
    },
    "en": {
        "arms": ("Single agent", "Upstream SuperAgent", "DSH-LLSA"),
        "short": "Same short-task score, different estimated costs",
        "short_detail": "Historical benchmark, Nov 26, 2026  ·  n = 2 fixed tasks  ·  All three arms scored 6/6",
        "observed": "Observed cache",
        "miss": "Repriced as all misses",
        "short_note": "≥ marks a lower bound. Upstream is missing one usage receipt. Both estimates use the same calls.",
        "long": "Missing deliveries drove the older long-task score",
        "long_detail": "Historical benchmark, Nov 26, 2026  ·  n = 2 multi-stage tasks  ·  8 checks per stage",
        "strict": "Strict pass",
        "other": "Delivered, check failed",
        "absent": "Delivery missing",
        "delivery": "Delivered",
        "long_note": "Each check requires both the correct answer and its citation. All 32 delivered LLSA checks passed.",
        "retest": "A fresh run separates quality from delivery",
        "retest_detail": "Dec 6, 2026  ·  Original test cases and independent grading  ·  One run per task and arm",
        "conditions": ("Single agent", "Upstream SuperAgent", "LLSA · old cap", "LLSA · default cap"),
        "case_titles": ("Game records · 1 stage", "Grant reconciliation · 4 stages"),
        "strict_axis": "Strict pass rate",
        "retest_note": "Bar length shows the strict pass rate. Labels give the number of passing checks and stages formally delivered.",
    },
}


def total(rows, field):
    return sum(row[field] for row in rows)


def caption(fig, title, detail, note):
    fig.text(.06, .91, title, color=INK, fontsize=20, fontweight="bold")
    fig.text(.06, .84, detail, color=MUTED, fontsize=11)
    fig.text(.06, .064, note, color=MUTED, fontsize=9)


def panel():
    return plt.subplots(figsize=(10.4, 4.25))


def style_axis(ax, labels):
    ax.set_yticks(range(len(labels)), labels=labels)
    ax.invert_yaxis()
    ax.grid(axis="y", visible=False, which="both")
    ax.grid(axis="x", visible=True, color=GRID, linewidth=.8, which="major")
    ax.tick_params(axis="both", which="minor", bottom=False, left=False)
    ax.tick_params(axis="y", left=False, pad=10)
    ax.set_axisbelow(True)
    ax.spines[["right", "top", "left"]].set_visible(False)
    ax.spines["bottom"].set_color(GRID)


def legend(ax, handles):
    ax.legend(handles=handles, loc="upper left", bbox_to_anchor=(0, 1.22), frameon=False, ncol=len(handles))


def short_cost_chart(rows, labels, lang):
    fig, ax = panel()
    fig.subplots_adjust(left=.22, right=.91, bottom=.22, top=.69)
    for idx, arm in enumerate(ARMS):
        group = [row for row in rows if row["arm"] == arm and row["length"] == "short"]
        missing = total(group, "unmeteredCalls")
        for offset, key, color in ((-.16, "observedCacheUsd", BLUE), (.16, "allInputMissUsd", LIGHT_BLUE)):
            value = total(group, key)
            ax.barh(idx + offset, value, height=.26, color=color, edgecolor=INK, linewidth=.45,
                    hatch="///" if missing else None)
            ax.annotate(("≥" if missing else "") + f"${value:.5f}", (value, idx + offset),
                        xytext=(6, 0), textcoords="offset points", va="center", color=INK, fontsize=9)
    style_axis(ax, labels["arms"])
    ax.set_xlim(0, .49)
    ax.xaxis.set_major_locator(MaxNLocator(5))
    ax.xaxis.set_major_formatter(FuncFormatter(lambda value, _: f"${value:.2f}"))
    if lang == "zh":
        ax.set_xlabel("两道短题合计估费 (USD)", color=MUTED)
    else:
        ax.set_xlabel("Estimate for the two short tasks (USD)", color=MUTED)
    legend(ax, [Patch(facecolor=BLUE, label=labels["observed"]), Patch(facecolor=LIGHT_BLUE, label=labels["miss"])])
    caption(fig, labels["short"], labels["short_detail"], labels["short_note"])
    save(fig, f"native-short.{lang}", outdir=OUT, formats=("pdf", "png", "svg"))
    plt.close(fig)


def long_delivery_chart(rows, labels, lang):
    fig, ax = panel()
    fig.subplots_adjust(left=.22, right=.73, bottom=.22, top=.69)
    for idx, arm in enumerate(ARMS):
        group = [row for row in rows if row["arm"] == arm and row["length"] == "long"]
        strict = total(group, "strictScore")
        maximum = total(group, "possible")
        delivered = total(group, "delivered")
        covered = 8 * delivered
        assert strict <= covered <= maximum
        ax.barh(idx, maximum, height=.52, color=PALE)
        ax.barh(idx, covered, height=.52, color=LIGHT_BLUE)
        ax.barh(idx, strict, height=.52, color=BLUE)
        ax.text(strict / 2, idx, f"{strict}/{maximum}", ha="center", va="center", color="white",
                fontweight="bold", fontsize=10)
        ax.text(1.035, idx, f"{delivered}/{maximum // 8}  {labels['delivery']}", transform=ax.get_yaxis_transform(),
                va="center", color=INK, fontsize=11)
    style_axis(ax, labels["arms"])
    ax.set_xlim(0, 72)
    ax.set_xticks((0, 16, 32, 48, 64, 72))
    if lang == "zh":
        ax.set_xlabel("严格核验项目数 (项)", color=MUTED)
    else:
        ax.set_xlabel("Strict checks (count)", color=MUTED)
    legend(ax, [Patch(facecolor=color, label=labels[key]) for color, key in
                ((BLUE, "strict"), (LIGHT_BLUE, "other"), (PALE, "absent"))])
    caption(fig, labels["long"], labels["long_detail"], labels["long_note"])
    save(fig, f"native-long.{lang}", outdir=OUT, formats=("pdf", "png", "svg"))
    plt.close(fig)


def rerun_chart(rows, labels, lang):
    cells = {(row["length"], row["arm"], row["condition"]): row for row in rows}
    conditions = tuple((arm, "matched-budget") for arm in ARMS) + (("llsa", "current-default"),)
    fig, axes = plt.subplots(ncols=2, figsize=(12.2, 4.45))
    fig.subplots_adjust(left=.21, right=.97, bottom=.22, top=.70, wspace=.39)
    for ax, length, title in zip(axes, ("short", "long"), labels["case_titles"], strict=True):
        for idx, (arm, condition) in enumerate(conditions):
            row = cells[length, arm, condition]
            fraction = row["strictScore"] / row["possible"]
            color = BLUE if condition == "current-default" else LIGHT_BLUE
            ax.barh(idx, 1, height=.5, color=PALE)
            ax.barh(idx, fraction, height=.5, color=color)
            grade = f"{row['strictScore']}/{row['possible']}"
            sent = f"{row['delivered']}/{row['plannedRounds']}"
            ax.text(1.035, idx, f"{grade}  ·  {sent}", va="center", ha="left", color=INK, fontsize=9)
        style_axis(ax, labels["conditions"] if length == "short" else ("",) * len(conditions))
        ax.set_xlim(0, 1.43)
        ax.set_xticks((0, .5, 1))
        ax.xaxis.set_major_formatter(PercentFormatter(xmax=1, decimals=0))
        ax.set_title(title, loc="left", color=INK, fontsize=12, fontweight="bold")
        ax.set_xlabel(labels["strict_axis"], color=MUTED)
    caption(fig, labels["retest"], labels["retest_detail"], labels["retest_note"])
    save(fig, f"native-rerun.{lang}", outdir=OUT, formats=("pdf", "png", "svg"))
    plt.close(fig)


def main():
    with (ROOT / "comparison.json").open(encoding="utf-8") as file:
        study = json.load(file)
    with (ROOT / "readme-retest-20261206.json").open(encoding="utf-8") as file:
        rerun = json.load(file)
    OUT.mkdir(exist_ok=True)
    family = next((name for name in ("Microsoft YaHei", "Noto Sans CJK SC", "SimSun")
                   if name in font_manager.get_font_names()), None)
    if not family:
        raise RuntimeError("A Chinese font such as Microsoft YaHei or Noto Sans CJK SC is required")
    paper_style()
    os.environ.setdefault("SOURCE_DATE_EPOCH", "1796515200")
    for lang, labels in TEXT.items():
        with plt.rc_context({"font.family": family if lang == "zh" else "DejaVu Sans"}):
            short_cost_chart(study["nativeRuns"], labels, lang)
            long_delivery_chart(study["nativeRuns"], labels, lang)
            rerun_chart(rerun["rows"], labels, lang)
    for svg in OUT.glob("native-*.svg"):
        lines = svg.read_text(encoding="utf-8").splitlines()
        svg.write_text("\n".join(line.rstrip() for line in lines) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
