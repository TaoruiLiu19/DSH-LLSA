"""Render the matched cold-start CrewAI comparison from its metering data."""

import json
from pathlib import Path

import matplotlib

matplotlib.use("Agg")

import matplotlib.pyplot as plt
from matplotlib import font_manager
from matplotlib.patches import FancyBboxPatch, Patch, Rectangle


ROOT = Path(__file__).resolve().parent
OUT = ROOT / "readme-figures"
ARMS = ("native", "leanlink")
ROLES = ("sol", "luna")
INK, MUTED, BLUE = "#182c48", "#49617e", "#1956b9"
PAGE, BORDER, TRACK = "#f3f7fd", "#dce7f5", "#edf3fb"
ROLE_COLORS = (BLUE, "#86adf0")
TIME_COLORS = (("#6685b1",), (BLUE,))
TEXT = {
    "zh": {
        "title": "CrewAI 从零复现 HLRTF",
        "pair": "一对独立冷启动",
        "result": "两组均正式交付 {delivered}/{planned}，严格评分 {score}/{max_score}",
        "time": "端到端耗时",
        "cost": "API 等价估费",
        "usage": "总 token 用量",
        "billing": "按实测用量估费",
        "all_miss": "全未命中重算",
        "total": "主子模型的输入与输出合计",
        "sol_input": "Sol 输入 token",
        "native": "原生",
        "leanlink": "接入 LeanLink",
        "sol": "主模型 Sol",
        "luna": "子模型 Luna",
        "calls": "实际模型调用",
        "footnote": "估费按统一费率折算。全未命中将所有输入按未命中单价重算。",
    },
    "en": {
        "title": "CrewAI reproduces HLRTF from scratch",
        "pair": "One matched cold-start pair",
        "result": "Both arms delivered {delivered}/{planned} and scored {score}/{max_score}",
        "time": "End-to-end time",
        "cost": "API-equivalent cost",
        "usage": "Total tokens",
        "billing": "Observed usage",
        "all_miss": "All input uncached",
        "total": "Input and output across both roles",
        "sol_input": "Sol input tokens",
        "native": "Native",
        "leanlink": "With LeanLink",
        "sol": "Coordinator Sol",
        "luna": "Worker Luna",
        "calls": "Model calls",
        "footnote": "Both arms use the same rates. The uncached scenario reprices all input at the uncached rate.",
    },
}


def arm_values(arms, measure):
    return {
        arm: tuple(measure(arms[arm]["models"][role]) for role in ROLES)
        for arm in ARMS
    }


def change(values):
    before, after = (sum(values[arm]) for arm in ARMS)
    return f"{after / before - 1:+.2%}".replace("-", "−")


def total_tokens(model):
    return model["input"] + model["output"]


def duration(milliseconds, language):
    minutes, seconds = divmod(round(milliseconds / 1000), 60)
    return f"{minutes} 分 {seconds:02d} 秒" if language == "zh" else f"{minutes}m {seconds:02d}s"


def dollars(value):
    return "$" + f"{value:.5f}"


def panel(figure, extent, title, delta):
    axis = figure.add_axes(extent)
    axis.set_axis_off()
    axis.add_patch(FancyBboxPatch(
        (0.005, 0.007), 0.99, 0.986,
        boxstyle="round,pad=0,rounding_size=0.028", mutation_aspect=0.9,
        facecolor="white", edgecolor=BORDER, linewidth=1,
        transform=axis.transAxes, clip_on=False,
    ))
    axis.text(0.07, 0.888, title, transform=axis.transAxes, fontsize=14,
              color=INK, weight="bold", va="center")
    axis.text(0.93, 0.889, delta, transform=axis.transAxes, fontsize=12,
              color=BLUE, weight="bold", va="center", ha="right")
    return axis


def bar_rows(axis, words, values, rows, maximum, formatter, colors):
    for arm, row, palette in zip(ARMS, rows, colors, strict=True):
        segments = values[arm]
        total = sum(segments)
        delta_line = row - 0.066
        axis.text(0.07, row, words[arm], transform=axis.transAxes,
                  color=MUTED, fontsize=10.5, va="center")
        axis.text(0.93, row, formatter(total), transform=axis.transAxes, ha="right",
                  color=INK, fontsize=11.5, weight="bold" if arm == "leanlink" else "normal", va="center")
        axis.add_patch(Rectangle((0.07, delta_line), 0.86, 0.034, color=TRACK,
                                 linewidth=0, transform=axis.transAxes))
        offset = 0.07
        for amount, color in zip(segments, palette, strict=True):
            width = 0.86 * amount / maximum
            axis.add_patch(Rectangle((offset, delta_line), width, 0.034, color=color,
                                     linewidth=0, transform=axis.transAxes))
            offset += width


def subtitle(axis, position, text):
    axis.text(0.07, position, text, transform=axis.transAxes, color=MUTED,
              fontsize=10.5, va="center", weight="medium")


def value_line(axis, y, value, color=INK):
    axis.text(0.07, y, value, transform=axis.transAxes, color=color,
              fontsize=14, weight="bold", va="center")


def draw(arms, planned, words, language):
    native = arms["native"]
    durations = {arm: (arms[arm]["wallMs"],) for arm in ARMS}
    observed = arm_values(arms, lambda model: model["estimatedUsd"])
    cold = arm_values(arms, lambda model: model["allMissUsd"])
    tokens = arm_values(arms, total_tokens)
    cost_axis_limit = max(sum(values[arm]) for arm in ARMS for values in (observed, cold)) * 1.025
    token_axis_limit = max(map(sum, tokens.values())) * 1.025
    calls = [sum(arms[arm]["models"][role]["calls"] for role in ROLES) for arm in ARMS]
    sol_input = {arm: (arms[arm]["models"]["sol"]["input"],) for arm in ARMS}

    figure = plt.figure(figsize=(12.8, 5.0), facecolor=PAGE)
    figure.text(0.037, 0.905, words["title"], color=INK, fontsize=23, weight="bold", va="center")
    context = words["result"].format(
        delivered=native["delivered"], planned=planned, score=native["score"], max_score=native["maxScore"],
    )
    figure.text(0.037, 0.813, words["pair"] + "  ·  " + context, color=MUTED, fontsize=11.7, va="center")
    figure.legend(
        [Patch(facecolor=color) for color in ROLE_COLORS], [words[role] for role in ROLES],
        ncol=2, loc="center right", bbox_to_anchor=(0.965, 0.812), borderaxespad=0,
        frameon=False, fontsize=10.8, labelcolor=INK, handlelength=1.15, columnspacing=1.15,
    )
    height = 0.64
    time_box = panel(figure, [0.035, 0.115, 0.293, height], words["time"], change(durations))
    cost_box = panel(figure, [0.343, 0.115, 0.315, height], words["cost"], change(observed))
    token_box = panel(figure, [0.673, 0.115, 0.293, height], words["usage"], change(tokens))

    bar_rows(time_box, words, durations, (0.695, 0.477), max(map(sum, durations.values())) * 1.025,
             lambda value: duration(value, language), TIME_COLORS)
    subtitle(time_box, 0.247, words["calls"])
    value_line(time_box, 0.152, f"{calls[0]} → {calls[1]}", color=BLUE)

    subtitle(cost_box, 0.76, words["billing"])
    bar_rows(cost_box, words, observed, (0.645, 0.507), cost_axis_limit, dollars, (ROLE_COLORS, ROLE_COLORS))
    subtitle(cost_box, 0.341, words["all_miss"])
    cost_box.text(0.93, 0.341, change(cold), transform=cost_box.transAxes,
                  color=BLUE, fontsize=10.5, weight="bold", ha="right", va="center")
    bar_rows(cost_box, words, cold, (0.242, 0.112), cost_axis_limit, dollars, (ROLE_COLORS, ROLE_COLORS))

    subtitle(token_box, 0.76, words["total"])
    bar_rows(token_box, words, tokens, (0.642, 0.482), token_axis_limit,
             lambda value: f"{value:,}", (ROLE_COLORS, ROLE_COLORS))
    subtitle(token_box, 0.248, words["sol_input"])
    token_box.text(0.93, 0.248, change(sol_input), transform=token_box.transAxes,
                   color=BLUE, fontsize=10.5, weight="bold", ha="right", va="center")
    value_line(token_box, 0.152, f"{sol_input['native'][0]:,} → {sol_input['leanlink'][0]:,}")
    figure.text(0.037, 0.065, words["footnote"], color=MUTED, fontsize=10.4, va="center")
    return figure


def main():
    with (ROOT / "readme-crewai-hlrtf-20261206.json").open(encoding="utf-8") as file:
        data = json.load(file)
    arms = data["batches"]["run-05-crewai"]["arms"]
    planned = data["plannedStages"]
    if any(arms[arm]["delivered"] != planned for arm in ARMS):
        raise ValueError("The chart requires full delivery in both arms")
    if len({(arms[arm]["score"], arms[arm]["maxScore"]) for arm in ARMS}) != 1:
        raise ValueError("The chart requires matched strict scores")
    fonts = set(font_manager.get_font_names())
    chinese = next((font for font in ("Microsoft YaHei", "Noto Sans CJK SC", "SimHei", "SimSun")
                    if font in fonts), None)
    if chinese is None:
        raise RuntimeError("A Simplified Chinese font is required")
    OUT.mkdir(exist_ok=True)
    for language, words in TEXT.items():
        with plt.rc_context({
            "font.family": chinese if language == "zh" else "DejaVu Sans",
            "text.parse_math": False,
        }):
            figure = draw(arms, planned, words, language)
            figure.savefig(OUT / f"crewai-hlrtf.{language}.png", dpi=160, facecolor=figure.get_facecolor())
            plt.close(figure)


if __name__ == "__main__":
    main()
