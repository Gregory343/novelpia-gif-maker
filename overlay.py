"""작품 제목 텍스트 · 타이틀 로고를 출력 해상도의 투명 RGBA PNG 1장으로 만듭니다.

python overlay.py --output overlay.png --width 400 --height 600 --params '{...}' [--logo logo.png]

params: text, titlePosition(top|middle|bottom|custom), titleX · titleY(custom 일 때 제목 중심, 0~1),
        fontSize(400px 너비 기준), textColor, strokeColor,
        logoPosition(top|middle|bottom), logoWidth(출력 너비 대비 %)
"""
import argparse
import json
import os
import sys

from PIL import Image, ImageDraw, ImageFilter, ImageFont

FONT_DIR = os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts")
FONT_NAMES = ["malgunbd.ttf", "gulim.ttc", "batang.ttc", "arial.ttf"]
MARGIN = 0.05          # 위·아래 여백 (높이 비율)
CUSTOM_MARGIN = 0.02   # 자유 위치의 가장자리 여백 (짧은 변 비율)
MAX_LINES = 4
MAX_LOGO_HEIGHT = 0.45  # 세로로 긴 로고가 표지를 덮지 않게


def load_font(size):
    for name in FONT_NAMES:
        path = os.path.join(FONT_DIR, name)
        if os.path.exists(path):
            return ImageFont.truetype(path, size)
    raise ValueError("사용할 수 있는 글꼴을 찾지 못했습니다 (맑은 고딕 · 굴림 · 바탕 · Arial).")


def wrap(text, font, max_width):
    """단어 단위로 줄을 나누고, 한 단어가 너무 길면 글자 단위로 자름."""
    lines, line = [], ""
    for word in text.split():
        candidate = f"{line} {word}" if line else word
        if font.getlength(candidate) <= max_width:
            line = candidate
            continue
        if line:
            lines.append(line)
        line = ""
        for char in word:
            if line and font.getlength(line + char) > max_width:
                lines.append(line)
                line = ""
            line += char
    if line:
        lines.append(line)
    return lines


def text_block(params, width, height):
    """외곽선 + 부드러운 그림자가 있는 제목을 (너비 = 출력 너비)의 투명 이미지로 그림.

    (이미지, 여백을 포함한 실제 글자 너비)를 돌려줌. 글자는 이미지의 가로 가운데에 있음.
    """
    size = max(8, round(params["fontSize"] * width / 400))
    while True:
        font = load_font(size)
        stroke = max(2, round(size * 0.09))
        lines = wrap(params["text"], font, width * 0.92 - stroke * 2)
        line_height = round(size * 1.28)
        # 줄이 너무 많으면 글자를 줄여 다시 배치
        if (len(lines) <= MAX_LINES and line_height * len(lines) <= height * 0.5) or size <= 8:
            break
        size = max(8, int(size * 0.9))

    pad = stroke + max(4, round(size * 0.25))  # 그림자가 잘리지 않을 여백
    block_height = line_height * len(lines) + pad * 2
    shadow = Image.new("RGBA", (width, block_height), (0, 0, 0, 0))
    text = Image.new("RGBA", (width, block_height), (0, 0, 0, 0))
    shadow_draw, text_draw = ImageDraw.Draw(shadow), ImageDraw.Draw(text)
    offset = max(2, round(size * 0.09))
    for i, line in enumerate(lines):
        xy = (width / 2, pad + line_height * i + line_height / 2)
        shadow_draw.text((xy[0], xy[1] + offset), line, font=font, anchor="mm", fill=(0, 0, 0, 190),
                         stroke_width=stroke, stroke_fill=(0, 0, 0, 190))
        text_draw.text(xy, line, font=font, anchor="mm", fill=params["textColor"],
                       stroke_width=stroke, stroke_fill=params["strokeColor"])
    block = shadow.filter(ImageFilter.GaussianBlur(max(2, size * 0.1)))
    block.alpha_composite(text)
    text_width = round(max((font.getlength(line) for line in lines), default=0)) + pad * 2
    return block, text_width


def logo_block(path, params, width, height):
    with Image.open(path) as opened:
        logo = opened.convert("RGBA")
    scale = min(width * params["logoWidth"] / 100 / logo.width, height * MAX_LOGO_HEIGHT / logo.height)
    logo = logo.resize((max(1, round(logo.width * scale)), max(1, round(logo.height * scale))), Image.LANCZOS)
    block = Image.new("RGBA", (width, logo.height), (0, 0, 0, 0))
    block.alpha_composite(logo, ((width - logo.width) // 2, 0))
    return block


def place(center, size, total, margin):
    """중심 좌표를 시작 좌표로 바꾸고 [margin, total - size - margin] 안으로 제한. 안 들어가면 가운데."""
    high = total - size - margin
    if high < margin:
        return round((total - size) / 2)
    return round(min(max(center - size / 2, margin), high))


def build(params, width, height, logo_path=None):
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    groups = {"top": [], "middle": [], "bottom": []}
    # 같은 위치를 고르면 로고 아래에 제목이 쌓임
    if logo_path:
        groups[params["logoPosition"]].append(logo_block(logo_path, params, width, height))
    title = custom = None
    if params.get("text"):
        title, title_width = text_block(params, width, height)
        position = params.get("titlePosition") or params.get("textPosition") or "bottom"
        if position == "custom":
            custom = title_width
        else:
            groups[position].append(title)
    for position, blocks in groups.items():
        if not blocks:
            continue
        total = sum(block.height for block in blocks)
        y = {"top": round(height * MARGIN), "middle": (height - total) // 2,
             "bottom": height - round(height * MARGIN) - total}[position]
        y = max(0, y)
        for block in blocks:
            canvas.alpha_composite(block.crop((0, 0, width, min(block.height, height - y))), (0, y))
            y += block.height
            if y >= height:
                break
    if custom is not None:
        margin = round(min(width, height) * CUSTOM_MARGIN)
        left = place(params.get("titleX", 0.5) * width, custom, width, margin)
        top = place(params.get("titleY", 0.85) * height, title.height, height, margin)
        layer = Image.new("RGBA", (width, height), (0, 0, 0, 0))
        layer.paste(title, (left - (width - custom) // 2, top))  # paste 는 음수 좌표를 잘라 줌
        canvas.alpha_composite(layer)
    return canvas


def main():
    parser = argparse.ArgumentParser(description="표지 오버레이 PNG 생성")
    parser.add_argument("--output", required=True)
    parser.add_argument("--width", type=int, required=True)
    parser.add_argument("--height", type=int, required=True)
    parser.add_argument("--params", required=True)
    parser.add_argument("--logo")
    args = parser.parse_args()
    try:
        build(json.loads(args.params), args.width, args.height, args.logo).save(args.output, "PNG")
    except Exception as error:  # 서버는 stderr 마지막 줄을 화면에 보여줌
        message = str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {error}"
        print(f"제목/로고 합성 실패: {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
