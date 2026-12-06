"""Plot the published single-run comparisons from the README ledgers.

Game: compare estimated cost and time at the same full score and delivery.
Rerun: show score, formal delivery, and cost across the short and long tasks.
Each bar represents one observed run, so the figures report no sample interval.
"""

import json
import os
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.patches import Rectangle
from matplotlib.ticker import FuncFormatter, PercentFormatter
from paperfig import paper_style, save


ROOT = Path(__file__).resolve().parent
OUT = ROOT / "readme-figures"
INK = "#182c48"
MUTED = "#49617e"
EDGE = "#657d9b"
GRID = "#dfe9f5"
EMPTY = "#eef3fa"
COLORS = ("#93acc9", "#cbd8e9", "#2161b2")

LABELS = {
    "zh": {
        "arms": ("单 Agent", "上游 SuperAgent", "DSH-LLSA"),
        "architecture": "架构",
        "score": "成品得分",
        "strict": "严格得分",
        "score_unit": "满分比例",
        "delivery": "正式交付（轮）",
        "time": "耗时",
        "time_unit": "分钟",
        "cost": "实测缓存估费",
        "timeout": "超时",
        "game": "网页游戏 · {task}",
        "game_detail": "两组均获 {score}，并交齐三轮。LLSA 估费低 {reduction:.2%}，多用 {lag}。",
        "game_note": "{date}  ·  每组一次，未估计波动。上游含本地适配，斜线表示 {limit:g} 分钟超时。",
        "rerun": "核对任务复跑 · 短题与四轮长题",
        "rerun_detail": "短题三组均为 {short}。长题 LLSA 严格通过 {long}，正式送达 {stages} 轮。",
        "tasks": ("短题 · 比赛记录核对", "长题 · 拨款核对"),
        "rerun_note": "{date}  ·  每题每组一次，未估计波动。费用轴各自计量，≥ 表示上游长题缺 {missing} 条用量时的已知下界。",
    },
    "en": {
        "arms": ("Single agent", "Upstream SuperAgent", "DSH-LLSA"),
        "architecture": "Architecture",
        "score": "Artifact score",
        "strict": "Strict score",
        "score_unit": "Share of maximum",
        "delivery": "Formal delivery (stages)",
        "time": "Elapsed",
        "time_unit": "Minutes",
        "cost": "Observed estimate",
        "timeout": "timeout",
        "game": "Web game · {task}",
        "game_detail": "At the same {score} score and full delivery, LLSA cost {reduction:.2%} less and took {lag} longer.",
        "game_note": "{date}  ·  One run per arm, no variation estimate. Upstream used a local adapter. Hatching marks the {limit:g}-minute timeout.",
        "rerun": "Reconciliation reruns · short and four-stage tasks",
        "rerun_detail": "All arms scored {short} on the short task. LLSA scored {long} on the long task and delivered {stages}.",
        "tasks": ("Short · game records", "Long · grant reconciliation"),
        "rerun_note": "{date}  ·  One run per task and arm, no variation estimate. Cost scales differ. ≥ marks a lower bound with {missing} upstream receipt missing.",
    },
}


def read(name):
    with (ROOT / name).open(encoding="utf-8") as file:
        return json.load(file)


def duration(seconds, language):
    minutes, seconds = divmod(round(seconds), 60)
    return f"{minutes} 分 {seconds} 秒" if language == "zh" else f"{minutes}m {seconds}s"


def panel(ax, title, names=(), xlabel="", ylabel="", quantitative=True):
    ax.set_title(title, loc="left", color=INK, fontsize=11, fontweight="bold", pad=8)
    ax.set_ylim(2.55, -.55)
    ax.set_yticks(range(3), labels=names or ("", "", ""))
    ax.tick_params(axis="y", which="both", left=False, right=False, pad=8, labelsize=10, labelcolor=INK)
    ax.tick_params(axis="x", which="minor", bottom=False, top=False)
    ax.tick_params(axis="x", which="major", top=False, labeltop=False, labelsize=9, labelcolor=MUTED, color=GRID)
    ax.spines[["top", "left", "right"]].set_visible(False)
    ax.spines["bottom"].set_color(GRID)
    ax.grid(axis="y", visible=False, which="both")
    ax.set_axisbelow(True)
    if xlabel:
        ax.set_xlabel(xlabel, color=MUTED, fontsize=9, labelpad=4)
    if quantitative:
        ax.grid(axis="x", visible=True, color=GRID, linewidth=.75, which="major")
    else:
        ax.set_xticks([])
        ax.spines["bottom"].set_visible(False)
        ax.grid(axis="x", visible=False, which="both")
    if names:
        ax.get_yticklabels()[-1].set_fontweight("bold")
        ax.get_yticklabels()[-1].set_color(COLORS[-1])
        ax.set_ylabel(ylabel, color=INK, rotation=0, ha="right", fontsize=10, fontweight="bold")
        ax.yaxis.set_label_coords(-.07, 1.08)


def bar(ax, y, value, label, offset, hatched=False):
    ax.barh(y, value, height=.48, color=COLORS[y], edgecolor=EDGE if hatched else "none",
            linewidth=.6 if hatched else 0, hatch="///" if hatched else None, zorder=3)
    ax.text(value + offset, y, label, color=INK, ha="left", va="center", fontsize=10,
            fontweight="bold" if y == 2 else "normal")


def scores(ax, rows, field):
    ax.set_xlim(0, 1.43)
    ax.set_xticks((0, .5, 1))
    ax.xaxis.set_major_formatter(PercentFormatter(1, decimals=0))
    for index, row in enumerate(rows):
        grade, maximum = row[field], row["possible"]
        bar(ax, index, grade / maximum, f"{grade}/{maximum}", .038)


def delivery(ax, rows, delivered, planned):
    maximum = max(row[planned] for row in rows)
    ax.set_xlim(0, maximum * 1.23 + (1 if maximum > 1 else .6))
    for index, row in enumerate(rows):
        done, total = row[delivered], row[planned]
        for stage in range(total):
            fill = COLORS[index] if stage < done else EMPTY
            ax.add_patch(Rectangle((stage * 1.15, index - .21), .87, .42,
                                   facecolor=fill, edgecolor=GRID, linewidth=.8))
        ax.text(total * 1.15 + .03, index, f"{done}/{total}", va="center", color=INK,
                fontsize=10, fontweight="bold" if index == 2 else "normal")


def elapsed(ax, rows, limit, timeout):
    ax.set_xlim(0, limit * 1.44)
    ax.set_xticks((0, limit * .4, limit * .8))
    ax.axvline(limit, linestyle="--", linewidth=.8, color=EDGE, zorder=2)
    for index, row in enumerate(rows):
        minutes, seconds = divmod(round(row["elapsedSeconds"]), 60)
        capped = row["stopReason"] == "stage-1-timeout"
        label = f"{minutes}:{seconds:02d}" + (f" {timeout}" if capped else "")
        bar(ax, index, min(row["elapsedSeconds"] / 60, limit) if capped else row["elapsedSeconds"] / 60,
            label, limit * .035, hatched=capped)


def cost(ax, rows, missing, ticks):
    maximum = max(row["observedCacheUsd"] for row in rows)
    ax.set_xlim(0, max(maximum * 1.50, ticks[-1] * 1.22))
    ax.set_xticks(ticks)
    ax.set_xlabel("USD", color=MUTED, fontsize=9, labelpad=4)
    ax.xaxis.set_major_formatter(FuncFormatter(lambda value, _: f"${value:.2f}"))
    for index, row in enumerate(rows):
        undercount = bool(row[missing])
        price = row["observedCacheUsd"]
        bar(ax, index, price, ("≥" if undercount else "") + f"${price:.5f}", maximum * .031, hatched=undercount)


def add_heading(fig, title, detail, note):
    fig.text(.048, .925, title, color=INK, fontsize=22, fontweight="bold")
    fig.text(.048, .827, detail, color=MUTED, fontsize=11.3)
    fig.text(.048, .054, note, color=MUTED, fontsize=9.2)


def game_figure(data, language, words):
    by_arm = {row["arm"]: row for row in data["rows"]}
    rows = [by_arm[arm] for arm in ("single", "upstream", "llsa")]
    source = data["source"]
    limit = source["limits"]["deadlineMs"] / 60_000
    single, _, llsa = rows
    reduction = 1 - llsa["observedCacheUsd"] / single["observedCacheUsd"]
    fig, axes = plt.subplots(ncols=4, figsize=(12.8, 4.11), width_ratios=(1.03, 1.02, 1.42, 1.58))
    fig.subplots_adjust(left=.16, right=.982, bottom=.242, top=.69, wspace=.29)
    panel(axes[0], words["score"], words["arms"], xlabel=words["score_unit"], ylabel=words["architecture"])
    panel(axes[1], words["delivery"], quantitative=False)
    panel(axes[2], words["time"], xlabel=words["time_unit"])
    panel(axes[3], words["cost"])
    scores(axes[0], rows, "score")
    delivery(axes[1], rows, "formallyDelivered", "plannedStages")
    elapsed(axes[2], rows, limit, words["timeout"])
    cost(axes[3], rows, "missingReceipts", (0, .5, 1))
    add_heading(fig, words["game"].format(task=source["task"]),
                words["game_detail"].format(score=f"{llsa['score']}/{llsa['possible']}",
                                            reduction=reduction,
                                            lag=duration(llsa["elapsedSeconds"] - single["elapsedSeconds"], language)),
                words["game_note"].format(date=source["date"], limit=limit))
    return fig


def rerun_figure(data, words):
    latest = {(row["length"], row["arm"]): row for row in data["rows"]
              if row["arm"] != "llsa" or row["condition"] == "current-default"}
    groups = [[latest[length, arm] for arm in ("single", "stock", "llsa")] for length in ("short", "long")]
    fig, axes = plt.subplots(nrows=2, ncols=3, figsize=(12.25, 6.57), width_ratios=(1.15, 1.02, 1.58))
    fig.subplots_adjust(left=.175, right=.966, bottom=.158, top=.66, wspace=.35, hspace=1.22)
    for i, (rows, name, ticks) in enumerate(zip(groups, words["tasks"], ((0, .05, .10, .15), (0, .4, .8, 1.2)), strict=True)):
        score_ax, delivery_ax, cost_ax = axes[i]
        fig.text(.048, score_ax.get_position().y1 + .074, name, color=COLORS[-1], fontsize=13, fontweight="bold")
        panel(score_ax, words["strict"], words["arms"], xlabel=words["score_unit"], ylabel=words["architecture"])
        panel(delivery_ax, words["delivery"], quantitative=False)
        panel(cost_ax, words["cost"])
        scores(score_ax, rows, "strictScore")
        delivery(delivery_ax, rows, "delivered", "plannedRounds")
        cost(cost_ax, rows, "unmeteredCalls", ticks)
    short = groups[0][0]
    long = groups[1][2]
    add_heading(fig, words["rerun"],
                words["rerun_detail"].format(short=f"{short['strictScore']}/{short['possible']}",
                                             long=f"{long['strictScore']}/{long['possible']}",
                                             stages=f"{long['delivered']}/{long['plannedRounds']}"),
                words["rerun_note"].format(date=data["source"]["date"],
                                           missing=groups[1][1]["unmeteredCalls"]))
    return fig


def export(fig, name):
    save(fig, name, outdir=OUT, formats=("pdf", "png", "svg"))
    plt.close(fig)
    svg = OUT / f"{name}.svg"
    lines = svg.read_text(encoding="utf-8").splitlines()
    svg.write_text("\n".join(line.rstrip() for line in lines) + "\n", encoding="utf-8", newline="\n")


def main():
    game = read("readme-game-20261206.json")
    rerun = read("readme-retest-20261206.json")
    OUT.mkdir(exist_ok=True)
    font = next((name for name in ("Microsoft YaHei", "Noto Sans CJK SC", "SimSun")
                 if name in font_manager.get_font_names()), None)
    if not font:
        raise RuntimeError("A Simplified Chinese font is required to render the Chinese README figures")
    os.environ.setdefault("SOURCE_DATE_EPOCH", "1796515200")
    paper_style()
    for language, words in LABELS.items():
        with plt.rc_context({"font.family": font if language == "zh" else "DejaVu Sans",
                             "svg.hashsalt": "llsa-current-benchmarks"}):
            export(game_figure(game, language, words), f"current-game.{language}")
            export(rerun_figure(rerun, words), f"current-rerun.{language}")


if __name__ == "__main__":
    main()
