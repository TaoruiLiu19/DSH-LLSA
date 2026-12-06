"""Render the audited web revision pairs by model role and accounting basis."""

import json
import os
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.patches import Patch
from matplotlib.ticker import FuncFormatter
from paperfig import paper_style, save


ROOT = Path(__file__).resolve().parent
OUT = ROOT / "readme-figures"
FRAMEWORKS = {"langgraph": "LangGraph", "crewai": "CrewAI", "autogen": "AutoGen"}
COLORS = {"native": ("#52709e", "#a2b6d2"), "leanlink": ("#1956b9", "#72a0ed")}
INK, MUTED, GRID = "#182c48", "#49617e", "#dfe9f5"
TEXT = {
    "zh": {
        "title": "从同一份首稿开始 · 互动网页六轮修订",
        "frame": "同一框架内比较原生交接和 LeanLink，双方均通过 6/6 轮验收。",
        "fee": "回执估费 · 按模型角色",
        "traffic": "提交正文 · 按模型角色",
        "traffic_unit": "UTF-8 字节",
        "native": "原生",
        "leanlink": "接入 LeanLink",
        "parent": "主模型 Sol",
        "worker": "子模型 Luna",
        "note": "{date}  ·  每框架 n = 1 对，首稿不计入估费。相同的 Luna 提交模板产生相同的正文字节。",
    },
    "en": {
        "title": "Interactive web · Six revisions from a shared draft",
        "frame": "Both workflows passed all six revision checks within each framework.",
        "fee": "Usage-based estimate by role",
        "traffic": "Submitted text by role",
        "traffic_unit": "UTF-8 bytes",
        "native": "Native",
        "leanlink": "With LeanLink",
        "parent": "Coordinator Sol",
        "worker": "Worker Luna",
        "note": "{date}  ·  n = 1 pair per framework, shared draft excluded. The common Luna prompt template gives matching text bytes.",
    },
}


def amounts(row, arm, field):
    return tuple(row[arm][model][field] for model in ("sol", "luna"))


def metric(ax, rows, words, field, maximum, ticks, formatter, labels=False):
    axis_positions = []
    axis_labels = []
    for index, row in enumerate(rows):
        before = sum(amounts(row, "native", field))
        after = sum(amounts(row, "leanlink", field))
        for offset, arm in ((0, "native"), (.78, "leanlink")):
            position = index * 2.04 + offset
            sol, luna = amounts(row, arm, field)
            for left, width, color in zip((0, sol), (sol, luna), COLORS[arm], strict=True):
                ax.barh(position, width, height=.5, left=left, color=color, zorder=3)
            number = formatter(sol + luna)
            if arm == "leanlink":
                number += f"  ({after / before - 1:+.2%})".replace("-", "−")
            ax.text(sol + luna + maximum * .022, position, number, color=INK, va="center",
                    fontsize=10, fontweight="bold" if arm == "leanlink" else "normal")
            axis_positions.append(position)
            label = (f"{FRAMEWORKS[row['framework']]} {row['version']}\n" if offset == 0 else "") + words[arm]
            axis_labels.append(label if labels else "")
        if index < len(rows) - 1:
            ax.axhline(index * 2.04 + 1.41, color=GRID, linewidth=.8, zorder=1)
    ax.set_ylim(5.55, -.52)
    ax.set_xlim(0, maximum)
    ax.set_yticks(axis_positions, axis_labels)
    ax.set_xticks(ticks)
    ax.tick_params(axis="both", which="minor", bottom=False, top=False, left=False, right=False)
    ax.tick_params(axis="y", which="major", left=False, right=False, pad=9, labelsize=9, labelcolor=INK)
    ax.tick_params(axis="x", which="major", bottom=True, top=False, labelsize=9, labelcolor=MUTED, color=GRID)
    ax.spines[["right", "left", "top"]].set_visible(False)
    ax.spines["bottom"].set_color(GRID)
    ax.grid(axis="y", visible=False, which="both")
    ax.grid(axis="x", visible=True, color=GRID, linewidth=.75, which="major")
    ax.set_axisbelow(True)


def draw(rows, words, date):
    fig, (fee, traffic) = plt.subplots(ncols=2, figsize=(12.7, 5.1), width_ratios=(1.17, 1))
    fig.subplots_adjust(left=.173, right=.974, bottom=.165, top=.675, wspace=.19)
    metric(fee, rows, words, "usd", .55, (0, .10, .20, .30, .40), lambda x: f"${x:.5f}", labels=True)
    metric(traffic, rows, words, "wireBytes", 377000, (0, 100000, 200000, 300000), lambda x: f"{x:,}")
    fee.set_title(words["fee"], loc="left", color=INK, pad=12, fontsize=12, fontweight="bold")
    traffic.set_title(words["traffic"], loc="left", color=INK, pad=12, fontsize=12, fontweight="bold")
    fee.set_xlabel("USD", color=MUTED, fontsize=10)
    traffic.set_xlabel(words["traffic_unit"], color=MUTED, fontsize=10)
    fee.xaxis.set_major_formatter(FuncFormatter(lambda x, _: f"${x:.2f}"))
    traffic.xaxis.set_major_formatter(FuncFormatter(lambda x, _: f"{x / 1000:g}k"))
    fig.text(.047, .923, words["title"], color=INK, fontsize=21, fontweight="bold")
    fig.text(.047, .855, words["frame"], color=MUTED, fontsize=11)
    fig.legend(handles=[Patch(facecolor=color, label=label)
                        for color, label in zip(COLORS["leanlink"], (words["parent"], words["worker"]), strict=True)],
               ncol=2, loc="upper left", bbox_to_anchor=(.044, .818), frameon=False, fontsize=10)
    fig.text(.047, .05, words["note"].format(date=date), color=MUTED, fontsize=9.2)
    return fig


def main():
    with (ROOT / "readme-interop-revisions-20261206.json").open(encoding="utf-8") as file:
        data = json.load(file)
    web = {row["framework"]: row for row in data["rows"] if row["task"] == "web"}
    rows = [web[framework] for framework in FRAMEWORKS]
    rounds = data["source"]["limits"]["revisionRounds"]
    assert all(row[arm]["passedRounds"] == rounds for row in rows for arm in COLORS)
    paper_style()
    os.environ.setdefault("SOURCE_DATE_EPOCH", "1796515200")
    installed = font_manager.get_font_names()
    font = next((name for name in ("Microsoft YaHei", "Noto Sans CJK SC", "SimSun") if name in installed), None)
    if font is None:
        raise RuntimeError("A Simplified Chinese font is required")
    for lang, words in TEXT.items():
        with plt.rc_context({"font.family": font if lang == "zh" else "DejaVu Sans",
                             "svg.hashsalt": "llsa-interop-revisions"}):
            fig = draw(rows, words, data["source"]["archiveDate"])
            name = f"interop-web-revisions.{lang}"
            save(fig, name, outdir=OUT, formats=("pdf", "png", "svg"))
            plt.close(fig)
            svg = OUT / f"{name}.svg"
            lines = svg.read_text(encoding="utf-8").splitlines()
            svg.write_text("\n".join(line.rstrip() for line in lines) + "\n", encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
