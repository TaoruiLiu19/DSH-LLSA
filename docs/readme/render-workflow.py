"""Render the bilingual conceptual workflow at the top of the README."""

from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


OUT = Path(__file__).resolve().parent
W, H, SCALE = 1200, 452, 2
PAGE, INK, MUTED = "#f1f6ff", "#132e56", "#466487"
BLUE, NAVY, RULE = "#235fce", "#12386e", "#d5e3f9"

COPY = {
    "zh": {
        "roles": ("更强主模型", "更经济的子模型", "更强主模型"),
        "headings": ("定方向", "按单执行", "验收交付"),
        "details": ("拆任务，明确验收条件", "完成子任务，汇报关键结果", "按原定标准核对结果"),
        "assignment": "工单",
        "summary": "简报",
        "reference": "短引用",
        "retrieve": "按需回查",
        "archive": "LeanLink 证据归档",
        "archive_details": "每轮短引用指向对应版本",
        "contents": ("原文与证据", "产物版本", "验收记录"),
    },
    "en": {
        "roles": ("Stronger lead model", "Lower-cost workers", "Stronger lead model"),
        "headings": ("Set the direction", "Do the work", "Verify & deliver"),
        "details": ("Define tasks and criteria", "Execute the scoped tasks", "Apply the agreed criteria"),
        "assignment": "Task brief",
        "summary": "Summary",
        "reference": "Reference",
        "retrieve": "Fetch as needed",
        "archive": "LeanLink evidence archive",
        "archive_details": "References point to the exact version",
        "contents": ("Source & evidence", "Artifact versions", "Review records"),
    },
}

FONTS = {
    "zh": (
        ("C:/Windows/Fonts/msyh.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", "/System/Library/Fonts/PingFang.ttc"),
        ("C:/Windows/Fonts/msyhbd.ttc", "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc", "/System/Library/Fonts/PingFang.ttc"),
    ),
    "en": (
        ("C:/Windows/Fonts/segoeui.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf"),
        ("C:/Windows/Fonts/segoeuib.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/System/Library/Fonts/Supplemental/Arial Bold.ttf"),
    ),
}


def px(values):
    return tuple(round(value * SCALE) for value in values)


def load_font(language, size, bold=False):
    for path in FONTS[language][bold]:
        if Path(path).is_file():
            return ImageFont.truetype(path, size * SCALE)
    raise OSError(f"No suitable font found for {language}")


def round_rect(draw, bounds, radius, fill, outline=None, width=1):
    draw.rounded_rectangle(px(bounds), radius=radius * SCALE, fill=fill, outline=outline, width=width * SCALE)


def line(draw, points, fill, width=2):
    draw.line(px(points), fill=fill, width=width * SCALE)


def triangle(draw, points, fill=BLUE):
    draw.polygon(list(zip(px(points)[::2], px(points)[1::2])), fill=fill)


def icon(draw, kind, x, y, color):
    if kind == "plan":
        draw.ellipse(px((x - 9, y - 9, x + 9, y + 9)), outline=color, width=2 * SCALE)
        draw.ellipse(px((x - 4, y - 4, x + 4, y + 4)), outline=color, width=2 * SCALE)
        line(draw, (x, y - 13, x, y - 8), color, 2)
        line(draw, (x + 8, y, x + 13, y), color, 2)
    elif kind == "work":
        for dx, dy in ((-9, -9), (2, -9), (-9, 2), (2, 2)):
            round_rect(draw, (x + dx, y + dy, x + dx + 7, y + dy + 7), 2, color)
    elif kind == "verify":
        round_rect(draw, (x - 9, y - 9, x + 9, y + 9), 5, None, color, 2)
        line(draw, (x - 5, y, x - 1, y + 4, x + 5, y - 4), color, 2)
    elif kind == "archive":
        round_rect(draw, (x - 9, y - 5, x + 9, y + 8), 2, None, color, 2)
        round_rect(draw, (x - 11, y - 9, x + 11, y - 4), 1, None, color, 2)
        line(draw, (x - 3, y, x + 3, y), color, 2)


def render(language):
    words = COPY[language]
    image = Image.new("RGB", (W * SCALE, H * SCALE), PAGE)
    draw = ImageDraw.Draw(image)

    def label(position, value, size, color=INK, bold=False, anchor="lm", width=None):
        font = load_font(language, size, bold)
        if width is not None and draw.textlength(value, font=font) > width * SCALE:
            raise ValueError(f"Label does not fit in {language}: {value}")
        bounds = draw.textbbox(px(position), value, font=font, anchor=anchor)
        if not (0 <= bounds[0] <= bounds[2] <= W * SCALE and 0 <= bounds[1] <= bounds[3] <= H * SCALE):
            raise ValueError(f"Label falls outside the graphic: {value}")
        draw.text(px(position), value, fill=color, font=font, anchor=anchor)

    card_x, card_w, top, bottom = (36, 444, 852), 312, 34, 240
    palettes = [
        (NAVY, "#1d508e", "white", "#ccddfa", "#29518a", "#e5f0ff"),
        ("white", RULE, INK, MUTED, "#e9f1ff", BLUE),
        ("#e5efff", "#c5d8f6", INK, MUTED, "#cde0ff", BLUE),
    ]
    for i, x in enumerate(card_x):
        bg, edge, title, detail, icon_bg, icon_fg = palettes[i]
        round_rect(draw, (x, top + 4, x + card_w, bottom + 4), 20, "#e3edfb")
        round_rect(draw, (x, top, x + card_w, bottom), 20, bg, edge)
        round_rect(draw, (x + 24, 62, x + 60, 98), 12, icon_bg)
        icon(draw, ("plan", "work", "verify")[i], x + 42, 80, icon_fg)
        label((x + 71, 80), words["roles"][i], 20, detail, True, width=217)
        label((x + 24, 145), words["headings"][i], 31, title, True, width=264)
        label((x + 24, 194), words["details"][i], 19, detail, width=264)

    for left, right, key in ((356, 434, "assignment"), (764, 842, "summary")):
        center = (left + right) / 2
        label((center, 106), words[key], 18, MUTED, True, "mm", width=94)
        line(draw, (left, 136, right - 8, 136), BLUE)
        triangle(draw, (right - 8, 131, right, 136, right - 8, 141))

    # The reply carries a reference. Its archive entry also stays available for review.
    ref_x, review_x = 803, 978
    label((ref_x, 183), words["reference"], 17, MUTED, True, "mm", width=93)
    round_rect(draw, (ref_x - 35, 200, ref_x + 35, 231), 12, "#dbeaff", "#cadcfa")
    label((ref_x, 215), "ll1:…", 19, BLUE, True, "mm")
    for y in range(238, 319, 11):
        line(draw, (ref_x, y, ref_x, y + 5), "#7ca1d9")
    triangle(draw, (ref_x - 5, 321, ref_x, 329, ref_x + 5, 321), "#7ca1d9")
    for y in range(258, 328, 11):
        line(draw, (review_x, y, review_x, y + 5), "#7ca1d9")
    triangle(draw, (review_x - 5, 257, review_x, 249, review_x + 5, 257), "#7ca1d9")
    label((review_x + 15, 287), words["retrieve"], 20, BLUE, True, width=172)

    round_rect(draw, (36, 337, 1164, 424), 20, "#e2eeff", "#c8daf7")
    round_rect(draw, (58, 362, 96, 400), 12, "#cfe1ff")
    icon(draw, "archive", 77, 381, BLUE)
    label((112, 368), words["archive"], 24, INK, True, width=382)
    label((112, 397), words["archive_details"], 18, MUTED, width=382)
    for x, item in zip((514, 728, 942), words["contents"], strict=True):
        round_rect(draw, (x, 362, x + 200, 399), 11, "#f6faff", "#d3e2f8")
        label((x + 100, 381), item, 19, INK, True, "mm", width=177)

    path = OUT / f"leanlink-workflow.{language}.png"
    image.save(path, optimize=True)
    print(path)


if __name__ == "__main__":
    for language in COPY:
        render(language)
