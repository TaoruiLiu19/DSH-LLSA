"""Render the office-work fit rubric as a bilingual, normalized radar chart."""

import argparse
import json
from math import pi, sin
from pathlib import Path

from figure import BLUE, GRID, INK, MUTED, PANEL, PAPER, find_family

import matplotlib.pyplot as plt
from matplotlib.patches import Rectangle
from paperfig import paper_style, save

LABELS = {
    "zh": {
        "title": "办公任务适配度",
        "subtitle": "自制评分 · {n} 类常见任务 · 0–100 分",
        "start": "可以先试这两类",
        "description": "手上有资料，结果又能逐项核对，\n这类任务最容易发挥协作的优势。",
        "criteria": "评分权重",
        "foot": "每项按 0–5 分评估，加权后折算为百分制。分数反映工作流适配度。",
        "join": "、",
    },
    "en": {
        "title": "Where LeanLink fits at work",
        "subtitle": "Editorial ratings · {n} common workflows · 0–100 scale",
        "start": "Start with these two",
        "description": "These jobs lend themselves to teamwork\nwhen findings can be checked against sources.",
        "criteria": "Scoring weights",
        "foot": "Each criterion starts on a 0–5 scale. The weighted total is scaled to 100.",
        "join": ", ",
    },
}


def load_rubric(path):
    with path.open(encoding="utf-8") as stream:
        rubric = json.load(stream)
    criteria = rubric["criteria"]
    scale = rubric["scaleMax"]
    if scale <= 0 or sum(item["weight"] for item in criteria) != 100:
        raise ValueError("Choose a positive rating scale and weights that sum to 100")
    tasks = []
    for task in rubric["tasks"]:
        ratings = [task[item["key"]] for item in criteria]
        if any(not isinstance(value, int) or not 0 <= value <= scale for value in ratings):
            raise ValueError("Every rating must be an integer within the rating scale")
        weighted = sum(value * item["weight"] for value, item in zip(ratings, criteria))
        tasks.append({"zh": task["zh"], "en": task["en"], "score": weighted / scale})
    return criteria, tasks


def render(criteria, tasks, language, output):
    copy = LABELS[language]
    family = find_family(language)
    fig = plt.figure(figsize=(11.6, 6.18), facecolor=PAPER)
    fig.add_artist(Rectangle((0, 0), 1, 1, transform=fig.transFigure, facecolor=PAPER, linewidth=0, zorder=-10))

    def text(x, y, value, size=12, bold=False, color=INK, align="left"):
        return fig.text(x, y, value, fontsize=size, color=color, family=family, ha=align, va="center",
                        fontweight="bold" if bold else "normal", linespacing=1.36)

    n = len(tasks)
    text(.061, .938, "LEANLINK   /   WORKFLOWS", 13, True, BLUE)
    text(.061, .855, copy["title"], 32, True)
    text(.063, .779, copy["subtitle"].format(n=n), 12.5, color=MUTED)
    fig.add_artist(Rectangle((.062, .727), .88, .002, transform=fig.transFigure, facecolor=GRID, linewidth=0))

    axis = fig.add_axes((.064, .163, .525, .498), projection="polar", facecolor=PAPER)
    axis.set_theta_zero_location("N")
    axis.set_theta_direction(-1)
    axis.set_ylim(0, 100)
    axis.set_xticks([])
    axis.set_yticks([])
    axis.spines["polar"].set_visible(False)
    angles = [2 * pi * index / n for index in range(n)]
    cycle = [*angles, angles[0]]
    for radius in (20, 40, 60, 80, 100):
        axis.plot(cycle, [radius] * (n + 1), color=GRID, linewidth=1.05)
    for angle in angles:
        axis.plot([angle, angle], [0, 100], color=GRID, linewidth=.8)
    values = [entry["score"] for entry in tasks]
    outline = [*values, values[0]]
    axis.fill(cycle, outline, color="#5588EA", alpha=.23, zorder=2)
    axis.plot(cycle, outline, color=BLUE, linewidth=2.4, zorder=3)
    axis.scatter(angles, values, color=BLUE, edgecolor=PAPER, linewidth=1.1, s=39, zorder=4)
    for angle, task in zip(angles, tasks):
        side = sin(angle)
        align = "center" if abs(side) < .05 else "left" if side > 0 else "right"
        axis.text(angle, 111, f"{task[language]}  {task['score']:g}", family=family, color=INK,
                  fontsize=12, fontweight="bold", ha=align, va="center", clip_on=False)
    for radius in (20, 60, 100):
        axis.text(pi / 6, radius + 2, str(radius), ha="center", va="center",
                  fontsize=7.8, color=MUTED, family=family, clip_on=False)
    axis.set_xlabel("(0–100)", color=MUTED, fontsize=9, family=family, labelpad=21)

    fig.add_artist(Rectangle((.614, .158), .328, .526, transform=fig.transFigure,
                             facecolor=PANEL, linewidth=0, zorder=-1))
    text(.641, .630, copy["start"], 13, True, BLUE)
    top = sorted(tasks, key=lambda task: task["score"], reverse=True)[:2]
    text(.641, .572, copy["join"].join(task[language] for task in top), 18 if language == "zh" else 13.5, True)
    text(.641, .502, copy["description"], 10.8, color=MUTED)
    fig.add_artist(Rectangle((.640, .444), .278, .0018, transform=fig.transFigure, facecolor="#C9D9F4", linewidth=0))
    text(.641, .404, copy["criteria"], 13, True)
    for index, criterion in enumerate(criteria):
        y = .353 - .050 * index
        text(.641, y, criterion[language], 10.8, color=MUTED)
        text(.914, y, f"{criterion['weight']}%", 11.2, True, BLUE, "right")
    text(.063, .073, copy["foot"], 10.5, color=MUTED)

    if language == "zh":
        save(fig, "office-work-fit.zh", outdir=output)
    else:
        save(fig, "office-work-fit.en", outdir=output)
    plt.close(fig)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=Path("outputs/figures"))
    args = parser.parse_args()
    paper_style(font="sans")
    ratings, scenarios = load_rubric(Path(__file__).with_name("office-fit.json"))
    for locale in LABELS:
        render(ratings, scenarios, locale, args.output)
