"""Draw measured Codex cost stability from pinned paired usage receipts.

Each row is a paired trial. Observed-cache and all-miss numbers are two cost
estimates for that same trial. Dots, the equality line, and descriptive ranges
make cache-sensitive changes visible without inferring a population interval.
"""

import argparse
from dataclasses import dataclass
import json
import math
from pathlib import Path
from statistics import median

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.font_manager import FontProperties, findfont
from matplotlib.ticker import FuncFormatter, MaxNLocator, NullLocator
from paperfig import paper_style, save


HERE = Path(__file__).resolve().parent
SCENARIOS = ("csv-task", "cleanup-task")
CONTINUATION = ("release-check", "shift-update", "claims-audit", "inventory-audit")
ARMS = ("fresh", "full", "suffix")
BASIS = ("observedDeltaPct", "coldDeltaPct")
PAPER, INK, MUTED = "#FFFFFF", "#152744", "#495B73"
BLUE, NEUTRAL, GRID = "#2059BF", "#4E5C69", "#DFE7F4"
PALE, WASH = "#F2F6FE", "#FBFCFE"
MARKERS = ("o", "D")

COPY = {
    "zh": {
        "title": "Codex 协作成本的逐次对照",
        "deck": "同题、同模型与档位。每一行是最新协作流程与上一版的一次配对估费。",
        "observed": "按实际缓存命中",
        "cold": "按全部未命中",
        "median": "中位数 {value}  ·  n = {n}",
        "range": "观察范围 {lower} 至 {upper}",
        "missing_basis": "无可计量配对  ·  n = 0",
        "scenarios": ("CSV 对账 CLI", "发布产物保留计划"),
        "decrease": "← 估费下降",
        "increase": "估费上升 →",
        "empty": "本批没有可比的费用配对。",
        "excluded_rows": "未纳入的配对",
        "included": "纳入成本图 {included}/{total} 对",
        "excluded_detail": "交付不全 {delivery}，用量不全 {usage}，得分不同 {score}，其他 {other}",
        "excluded_none": "没有排除配对",
        "scope": "同题同分、交付和用量齐全才纳入；范围为本批观测值。",
        "metric": "同一配对的两个标记采用不同缓存计费口径，均为用量估费。",
        "no_rate": "另有 {n} 个已纳入配对只取得一种计费口径。",
        "values": "实测缓存 / 全未命中",
    },
    "en": {
        "title": "Codex collaboration cost across paired runs",
        "deck": "Same task and model settings. Each row compares the latest workflow with the previous version.",
        "observed": "With observed cache hits",
        "cold": "With every input a cache miss",
        "median": "Median {value}  ·  n = {n}",
        "range": "Observed range {lower} to {upper}",
        "missing_basis": "No metered pairs  ·  n = 0",
        "scenarios": ("CSV reconciliation CLI", "Release retention planner"),
        "decrease": "← Lower estimate",
        "increase": "Higher estimate →",
        "empty": "No comparable cost pairs in this batch.",
        "excluded_rows": "Excluded pairs",
        "included": "{included}/{total} pairs in the cost plot",
        "excluded_detail": "{delivery} incomplete delivery · {usage} incomplete usage · {score} unequal score · {other} other",
        "excluded_none": "No pairs excluded",
        "scope": "Included pairs match on score and have complete delivery and usage. Ranges are observed sample bounds.",
        "metric": "The two marks for each pair use different cache pricing assumptions on the same usage.",
        "no_rate": "Only one pricing assumption is available for {n} of the included pairs.",
        "values": "Observed cache / All miss",
    },
}

CONTINUATION_COPY = {
    "zh": {
        "title": "Codex 后续修订的逐次成本",
        "deck": "两组各自续接起始线程，使用固定证据前缀。比较每轮重发全文与只提交变更。",
        "scenarios": ("发布核验 · 短题", "交班更新 · 短题", "理赔审阅 · 长题", "库存核查 · 长题"),
        "scope": "{batches} 批模拟长短题。图中比较两种原线程续接策略。",
        "metric": "每行的两个标记使用同一用量，分别按实测缓存和全未命中计价。",
        "totals": "三种线程用法 · 整批用量汇总",
        "arms": ("新线程发全文", "原线程发全文", "原线程只发变更"),
        "grade": "得分 {score}/{possible}  ·  完成 {completed}/{rounds} 轮",
        "traffic": "后续正文 {bytes} B",
        "meter": "回执 {metered}/{rounds}",
        "grid": "实测缓存估费",
    },
    "en": {
        "title": "What changes cost across Codex follow-ups",
        "deck": "Both workflows keep their own starting thread and a fixed evidence prefix. Compare full text with changes only.",
        "scenarios": ("Release check · Short", "Shift update · Short", "Claims audit · Long", "Inventory audit · Long"),
        "scope": "{batches} batches of synthetic short and long jobs. The plot compares the strategies that retain a thread.",
        "metric": "The two marks per row price the same usage with observed cache hits and with all misses.",
        "totals": "Three thread strategies across the complete batches",
        "arms": ("New thread, full text", "Same thread, full text", "Same thread, changes only"),
        "grade": "Score {score}/{possible}  ·  {completed}/{rounds} rounds complete",
        "traffic": "Follow-up text {bytes} B",
        "meter": "{metered}/{rounds} metered",
        "grid": "Observed est.",
    },
}


@dataclass(frozen=True)
class Pair:
    scenario: str
    batch: str
    eligible: bool
    observed: float | None
    cold: float | None
    previous: dict
    latest: dict

    @property
    def metered(self):
        return self.eligible and any(value is not None for value in self.values)

    @property
    def values(self):
        return self.observed, self.cold


def percentage(value, decimals=1):
    if value is None:
        return "—"
    if round(value, decimals) == 0:
        return f"{0:.{decimals}f}%"
    return f"{value:+.{decimals}f}%".replace("-", "−")


def validate_cost(value):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (float, int)) or not math.isfinite(value):
        raise ValueError("Cost deltas must be finite percentages or null")
    if value < -100:
        raise ValueError("Estimated cost cannot decrease by more than 100%")
    return float(value)


def load_dataset(path):
    with path.open(encoding="utf-8-sig") as stream:
        return json.load(stream)


def load_pairs(dataset, scenarios):
    records = dataset["pairs"]
    pairs = []
    keys = set()
    for record in records:
        scenario, batch = record["scenario"], record["batch"]
        if scenario not in scenarios or not isinstance(batch, str) or not batch.strip():
            raise ValueError("Each pair must identify a supported scenario and nonempty batch")
        key = scenario, batch
        if key in keys:
            raise ValueError(f"Duplicate pair: {scenario}/{batch}")
        keys.add(key)
        if not isinstance(record["comparable"], bool):
            raise ValueError("comparable must be a boolean")
        previous, latest = record["previous"], record["latest"]
        if not isinstance(previous, dict) or not isinstance(latest, dict):
            raise ValueError("Each pair requires two outcome records")
        values = tuple(validate_cost(record[field]) for field in BASIS)
        pairs.append(Pair(scenario, batch, record["comparable"], *values, previous, latest))
    return pairs


def complete_delivery(side):
    delivered, expected = side.get("delivered"), side.get("expected")
    if isinstance(delivered, bool):
        return delivered
    return isinstance(expected, int) and not isinstance(expected, bool) and expected > 0 and delivered == expected


def exclusion_counts(pairs):
    reasons = {"delivery": 0, "usage": 0, "score": 0, "other": 0}
    for pair in pairs:
        if pair.metered:
            continue
        sides = pair.previous, pair.latest
        if any(not complete_delivery(side) for side in sides):
            reasons["delivery"] += 1
        elif any(side.get("usageStatus") not in {"recorded", "complete", "metered"} for side in sides) or pair.eligible:
            reasons["usage"] += 1
        elif any(side.get("score") is not None for side in sides) and pair.previous.get("score") != pair.latest.get("score"):
            reasons["score"] += 1
        else:
            reasons["other"] += 1
    return reasons


def omitted_label(pair, scenario_name):
    old_score = pair.previous.get("score")
    new_score = pair.latest.get("score")
    possible = pair.latest.get("maxScore")
    label = f"{scenario_name} / {pair.batch}"
    if (old_score is not None and new_score is not None and old_score != new_score
            and possible and possible == pair.previous.get("maxScore")):
        label += f" ({old_score} → {new_score}/{possible})"
    return label


def fonts(locale, override):
    if locale == "en":
        return {}
    if override:
        return {"fontproperties": FontProperties(fname=override)}
    for name in ("Microsoft YaHei", "Noto Sans CJK SC", "Source Han Sans SC", "PingFang SC", "SimSun"):
        try:
            path = findfont(FontProperties(family=[name]), fallback_to_default=False)
            return {"fontproperties": FontProperties(fname=path)}
        except ValueError:
            continue
    raise ValueError("Install a Chinese font or pass --font with the path to one.")


def stat_card(ax, left, marker, name, values, words, typeface):
    ax.scatter([left + .021], [.66], marker=marker, s=49, color=BLUE, transform=ax.transAxes)
    ax.text(left + .044, .68, name, transform=ax.transAxes, fontsize=12.6, color=INK,
            va="center", fontweight="bold", **typeface)
    stat = words["missing_basis"]
    stat_color = MUTED
    if values:
        n = len(values)
        center = median(values)
        stat_color = BLUE if center < 0 else NEUTRAL
        stat = words["median"].format(value=percentage(center), n=n)
        ax.text(left + .044, .11, words["range"].format(lower=percentage(min(values)), upper=percentage(max(values))),
                transform=ax.transAxes, fontsize=10.4, color=MUTED, va="center", **typeface)
    ax.text(left + .044, .37, stat, transform=ax.transAxes, fontsize=12, color=stat_color, va="center", **typeface)


def add_pair(ax, pair, row, partition, typeface):
    axis = ax.get_yaxis_transform()
    ax.text(-.029, row, pair.batch, fontsize=10.7, color=INK, ha="right", va="center", transform=axis, **typeface)
    ax.text(1.023, row, f"{percentage(pair.observed)}  /  {percentage(pair.cold)}",
            fontsize=10.3, color=INK, ha="left", va="center", transform=axis, **typeface)
    levels = row + .14, row - .14
    if all(value is not None for value in pair.values):
        ax.plot(pair.values, levels, linewidth=1.18, color="#A4B4C9", zorder=4)
    for value, level, marker in zip(pair.values, levels, MARKERS, strict=True):
        if value is None:
            continue
        favorable = value < 0
        ax.scatter([value], [level], s=56, marker=marker, facecolor=BLUE if favorable else "white",
                   edgecolor=BLUE if favorable else NEUTRAL, linewidth=1.35, zorder=5)
    if partition:
        ax.axhline(row - .45, color=GRID, linewidth=.75, zorder=0)


def metered_cost(value, metered, rounds):
    if value is None:
        return "—"
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise ValueError("Total estimate must be a nonnegative USD number or null")
    prefix = "≥$" if metered < rounds else "$"
    return f"{prefix}{value:.3f}"


def render_totals(fig, start, height, totals, words, typeface):
    fig.text(.04, (start + 1.15) / height, words["totals"], fontsize=10.4,
             color=INK, fontweight="bold", **typeface)
    strip = fig.add_axes([.04, start / height, .919, .98 / height], facecolor=PALE)
    strip.set_xticks([])
    strip.set_yticks([])
    for spine in strip.spines.values():
        spine.set_visible(False)
    for index, arm in enumerate(ARMS):
        row = totals[arm]
        stats = {key: row[key] for key in ("score", "possible", "completed", "rounds", "metered")}
        left = index / 3
        if index:
            strip.plot([left, left], [.18, .82], transform=strip.transAxes, color=GRID, linewidth=1)
        x = left + .016
        strip.text(x, .76, words["arms"][index], fontsize=11, color=BLUE if arm == "suffix" else INK,
                   transform=strip.transAxes, fontweight="bold", va="center", **typeface)
        strip.text(x, .52, words["grade"].format(**stats), fontsize=9.4, color=MUTED,
                   transform=strip.transAxes, va="center", **typeface)
        estimate = row["observed"] if row["observed"] is not None else row.get("observedKnown")
        cost = metered_cost(estimate, stats["metered"], stats["rounds"])
        strip.text(x, .31, words["grid"] + " " + cost + "  ·  " + words["meter"].format(**stats),
                   fontsize=9.4, color=MUTED, transform=strip.transAxes, va="center", **typeface)
        text = words["traffic"].format(bytes=f"{row['followupBytes']:,}")
        strip.text(x, .10, text, fontsize=9.4, color=MUTED, transform=strip.transAxes, va="center", **typeface)


def draw(pairs, locale, destination, custom_font, totals=None):
    continuation_mode = totals is not None
    words = COPY[locale] | CONTINUATION_COPY[locale] if continuation_mode else COPY[locale]
    scenarios = CONTINUATION if continuation_mode else SCENARIOS
    typeface = fonts(locale, custom_font)
    plotted = [pair for pair in pairs if pair.metered]
    groups = [(scenario, [pair for pair in plotted if pair.scenario == scenario]) for scenario in scenarios]
    groups = [(scenario, trials) for scenario, trials in groups if trials]
    count = len(plotted)
    half_count = sum(any(value is None for value in pair.values) for pair in plotted)
    excluded = exclusion_counts(pairs)

    omitted = [pair for pair in pairs if not pair.metered]
    width, top = 12.25, 2.25
    footer_lines = bool(half_count) + bool(omitted)
    bottom = 1.48 + .22 * footer_lines + (1.33 if continuation_mode else 0)
    row_span = max(2.24, count * .43 + len(groups) * .43)
    height = top + row_span + bottom
    fig = plt.figure(figsize=(width, height), facecolor=PAPER)

    fig.text(.039, 1 - .35 / height, words["title"], fontsize=22, fontweight="bold", color=INK, **typeface)
    fig.text(.04, 1 - .73 / height, words["deck"], fontsize=11.6, color=MUTED, **typeface)
    card = fig.add_axes([.04, 1 - 1.94 / height, .919, .99 / height], facecolor=PALE)
    card.set_xticks([])
    card.set_yticks([])
    for spine in card.spines.values():
        spine.set_visible(False)
    card.plot([.495, .495], [.18, .82], transform=card.transAxes, color=GRID, linewidth=1)
    observed = [pair.observed for pair in plotted if pair.observed is not None]
    cold = [pair.cold for pair in plotted if pair.cold is not None]
    stat_card(card, .015, MARKERS[0], words["observed"], observed, words, typeface)
    stat_card(card, .526, MARKERS[1], words["cold"], cold, words, typeface)

    ax = fig.add_axes([.19, bottom / height, .645, row_span / height], facecolor=PAPER)
    # Marks on a common signed scale. The zero line is the equal-cost threshold.
    samples = observed + cold + [0]
    low, high = min(samples), max(samples)
    pad = max(3, (high - low) * .08)
    ax.set_xlim(min(low - pad, -5), max(high + pad, 5))
    ax.xaxis.set_major_locator(MaxNLocator(7, steps=[1, 2, 2.5, 5, 10]))
    ax.xaxis.set_major_formatter(FuncFormatter(lambda value, _: f"{value:g}".replace("-", "−")))
    ax.xaxis.set_minor_locator(NullLocator())
    ax.yaxis.set_minor_locator(NullLocator())
    ax.set_yticks([])
    ax.spines["left"].set_visible(False)
    ax.spines["bottom"].set_color(GRID)
    # Estimated cost change (%); font and axis units are shared across the figure.
    if locale == "zh":
        ax.set_xlabel("估费变化 (%)", labelpad=7, fontsize=11, color=INK, **typeface)
        ax.set_ylabel("配对批次 (编号)", rotation=0, fontsize=9.3, color=MUTED, **typeface)
    else:
        ax.set_xlabel("Change in estimated cost (%)", labelpad=7, fontsize=11, color=INK, **typeface)
        ax.set_ylabel("Paired batch (ID)", rotation=0, fontsize=9.3, color=MUTED, **typeface)
    ax.yaxis.set_label_coords(-.029, 1.02)
    ax.yaxis.label.set_horizontalalignment("right")
    ax.tick_params(axis="x", length=3, labelsize=10, labelcolor=MUTED, color="#A2B2C7")
    ax.grid(axis="x", color=GRID, linewidth=.8)
    ax.axvline(0, color="#6D7C90", linewidth=1.22, zorder=2)
    ax.text(0, -.29 / row_span, words["decrease"], va="top", fontsize=10, color=BLUE,
            transform=ax.transAxes, **typeface)
    ax.text(1, -.29 / row_span, words["increase"], va="top", ha="right", fontsize=10, color=NEUTRAL,
            transform=ax.transAxes, **typeface)
    if groups:
        position = count + .9 * len(groups)
        ax.set_ylim(-.14, position + .16)
        ax.text(1.023, position - .17, words["values"], transform=ax.get_yaxis_transform(),
                color=MUTED, fontsize=9.3, va="center", **typeface)
        for scenario, trials in groups:
            axis = ax.get_yaxis_transform()
            position -= .38
            label = words["scenarios"][scenarios.index(scenario)]
            ax.text(-.029, position, label, fontsize=11, fontweight="bold", color=INK,
                    ha="right", va="center", transform=axis, **typeface)
            ax.axhline(position - .34, color=GRID, linewidth=.9, zorder=0)
            for index, pair in enumerate(trials):
                position -= 1
                if index % 2 == 0:
                    ax.axhspan(position - .43, position + .43, color=WASH, linewidth=0, zorder=0)
                add_pair(ax, pair, position, index < len(trials) - 1, typeface)
            position -= .52
    else:
        ax.set_ylim(0, 1)
        ax.text(.5, .54, words["empty"], ha="center", va="center", transform=ax.transAxes,
                fontsize=12, color=MUTED, bbox={"facecolor": PAPER, "edgecolor": "none", "pad": 6}, **typeface)

    included = words["included"].format(included=count, total=len(pairs))
    detail = words["excluded_detail"].format(**excluded) if sum(excluded.values()) else words["excluded_none"]
    footer = .69 + .22 * footer_lines
    if continuation_mode:
        render_totals(fig, footer + .29, height, totals, words, typeface)
    fig.text(.04, footer / height, f"{included}   ·   {detail}", fontsize=10.1, color=INK,
             fontweight="bold", **typeface)
    footer -= .24
    scope = words["scope"].format(batches=len({pair.batch for pair in pairs}))
    fig.text(.04, footer / height, scope + " " + words["metric"], fontsize=9.15, color=MUTED, **typeface)
    if omitted:
        footer -= .22
        labels = [omitted_label(pair, words["scenarios"][scenarios.index(pair.scenario)]) for pair in omitted[:2]]
        if len(omitted) > len(labels):
            labels.append(f"+{len(omitted) - len(labels)}")
        fig.text(.04, footer / height, f"{words['excluded_rows']}  ·  " + "  ·  ".join(labels),
                 fontsize=9.15, color=MUTED, **typeface)
    if half_count:
        footer -= .22
        fig.text(.04, footer / height, words["no_rate"].format(n=half_count), fontsize=9.15, color=MUTED, **typeface)
    if continuation_mode and locale == "zh":
        save(fig, "codex-continuation-retest.zh", outdir=str(destination))
    elif continuation_mode:
        save(fig, "codex-continuation-retest.en", outdir=str(destination))
    elif locale == "zh":
        save(fig, "codex-stability.zh", outdir=str(destination))
    else:
        save(fig, "codex-stability.en", outdir=str(destination))
    plt.close(fig)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=HERE / "results.json")
    parser.add_argument("--output", type=Path, default=HERE)
    parser.add_argument("--font", type=Path, help="Override the Chinese font file (e.g. msyh.ttc)")
    parser.add_argument("--continuation", type=Path, help="Render the optional continuation dataset")
    parser.add_argument("--continuation-only", action="store_true", help="Render only the continuation dataset")
    args = parser.parse_args()
    paper_style(font="sans")
    if not args.continuation_only:
        paired = load_pairs(load_dataset(args.data), SCENARIOS)
        for locale in ("zh", "en"):
            draw(paired, locale, args.output, args.font)
    continuation_path = args.continuation or HERE / "continuation.json"
    if args.continuation or args.continuation_only or continuation_path.exists():
        continuation_data = load_dataset(continuation_path)
        paired = load_pairs(continuation_data, CONTINUATION)
        for locale in ("zh", "en"):
            draw(paired, locale, args.output, args.font, totals=continuation_data["totals"])


if __name__ == "__main__":
    main()
