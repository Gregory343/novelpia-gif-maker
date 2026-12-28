"""이미지 1장으로 무한 반복되는 2D 모션 영상을 만듭니다.

python motion.py normalize --input up.jpg --output image.png
python motion.py render --input image.png --output out.mp4 --params '{...}' [--lossless]
                        [--end-input end.png --transition crossfade|dissolve_hold]

render 의 params: crop{x,y,w,h}, width, height, fps, duration, motion, effects[], intensity
끝 이미지를 주면 시작 → 끝 → 시작으로 전환합니다 (끝 이미지는 출력 비율로 중앙 크롭).
모든 움직임은 진행률 p(0~1)의 주기 함수라서 마지막 프레임이 첫 프레임으로 자연스럽게 이어집니다.
"""
import argparse
import json
import math
import os
import subprocess
import sys
import tempfile

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_PIXELS = 60_000_000
TAU = math.pi * 2
ZOOM = 0.12        # 줌 인/아웃 폭
BREATH = 0.06      # 호흡 줌 폭
PAN_ZOOM = 1.12    # 패닝할 때 확보하는 여유
FADE = 0.25        # 줌 인/아웃 루프 연결용 디졸브 구간
INTENSITY = {"low": 0.5, "medium": 1.0, "high": 1.8}
MOTIONS = ["none", "zoomin", "zoomout", "breath", "pan"]
EFFECTS = ["sparkle", "snow", "petals", "embers", "sweep"]
TRANSITIONS = ["crossfade", "dissolve_hold"]


# ---------- 업로드 이미지 정리 ----------
def normalize(source, output):
    """EXIF 회전 적용 + RGB 변환. 브라우저 미리보기와 좌표가 같아지도록 PNG 로 저장."""
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(source) as opened:
        if opened.format not in ("PNG", "JPEG", "WEBP", "MPO"):
            raise ValueError("PNG, JPG, WebP 이미지만 사용할 수 있습니다.")
        if opened.width * opened.height > MAX_PIXELS:
            raise ValueError("이미지가 너무 큽니다 (최대 6000만 화소).")
        image = ImageOps.exif_transpose(opened)
        if image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
            rgba = image.convert("RGBA")
            image = Image.new("RGB", rgba.size, (0, 0, 0))
            image.paste(rgba, mask=rgba.getchannel("A"))
        else:
            image = image.convert("RGB")
    if image.width < 32 or image.height < 48:
        raise ValueError("이미지가 너무 작습니다 (최소 32×48).")
    image.save(output, "PNG", compress_level=3)
    print(json.dumps({"width": image.width, "height": image.height}))


# ---------- 카메라 ----------
class Camera:
    """크롭 영역 안에서만 움직이는 가상 카메라 (바깥 픽셀이 보이지 않음)."""

    def __init__(self, image, crop, width, height, motion):
        self.width, self.height, self.motion = width, height, motion
        self.max_zoom = {"zoomin": 1 + ZOOM, "zoomout": 1 + ZOOM, "breath": 1 + BREATH, "pan": PAN_ZOOM}.get(motion, 1.0)
        x, y, w, h = (int(round(crop[key])) for key in ("x", "y", "w", "h"))
        region = image.crop((x, y, x + w, y + h))
        # 원본 해상도에서 한 번에 고품질 축소/확대 (가장 크게 확대할 때 필요한 크기)
        size = (round(width * self.max_zoom), round(height * self.max_zoom))
        resized = region.resize(size, Image.LANCZOS)
        self.source = cv2.cvtColor(np.asarray(resized), cv2.COLOR_RGB2BGR)

    def view(self, zoom, pan=0.0):
        """zoom: 1 이면 크롭 전체. pan: -1(왼쪽 끝) ~ 1(오른쪽 끝)."""
        sh, sw = self.source.shape[:2]
        step_x = sw / self.width / zoom
        step_y = sh / self.height / zoom
        left = (sw - step_x * self.width) * (0.5 + pan * 0.5)
        top = (sh - step_y * self.height) * 0.5
        # 픽셀 중심 기준 매핑 (dst → src)
        matrix = np.float32([[step_x, 0, left + step_x * 0.5 - 0.5], [0, step_y, top + step_y * 0.5 - 0.5]])
        return cv2.warpAffine(self.source, matrix, (self.width, self.height),
                              flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REFLECT)

    def frame(self, p):
        if self.motion == "breath":
            return self.view(1 + BREATH * (1 - math.cos(TAU * p)) / 2)
        if self.motion == "pan":
            return self.view(PAN_ZOOM, math.sin(TAU * p))
        if self.motion in ("zoomin", "zoomout"):
            frame = self.view(self._zoom(p))
            if p > 1 - FADE:  # 끝부분을 시작 직전 화면과 디졸브해 루프를 연결
                t = (p - (1 - FADE)) / FADE
                alpha = t * t * (3 - 2 * t)
                frame = cv2.addWeighted(frame, 1 - alpha, self.view(self._zoom(p - 1)), alpha, 0)
            return frame
        return self.view(1.0)

    def _zoom(self, p):
        progress = (p + FADE) / (1 + FADE)  # p 는 -FADE ~ 1
        if self.motion == "zoomout":
            progress = 1 - progress
        return 1 + ZOOM * progress


# ---------- 시작/끝 이미지 전환 ----------
def cover_crop(width, height):
    """이미지 가운데에서 가장 큰 2:3 영역."""
    w = int(min(width, height * 2 / 3)) // 2 * 2
    h = w * 3 // 2
    return {"x": (width - w) // 2, "y": (height - h) // 2, "w": w, "h": h}


def transition_alpha(mode, p):
    """끝 이미지의 비율(0~1). p=0 과 p=1 에서 0, p=0.5 에서 1."""
    if mode == "crossfade":
        return 0.5 - 0.5 * math.cos(TAU * p)
    # dissolve_hold: 시작 유지(~0.15) → 전환 → 끝 유지(0.35~0.65) → 전환 → 시작 유지(0.85~)
    there = 1 - abs(2 * p - 1)
    t = min(1.0, max(0.0, (there - 0.3) / 0.4))
    return t * t * (3 - 2 * t)


def transition_frame(camera, end_camera, mode, p):
    if end_camera is None:
        return camera.frame(p)
    alpha = transition_alpha(mode, p)
    if alpha <= 0:
        return camera.frame(p)
    if alpha >= 1:
        return end_camera.frame(p)
    return cv2.addWeighted(camera.frame(p), 1 - alpha, end_camera.frame(p), alpha, 0)


# ---------- 파티클 ----------
def blit(canvas, sprite, color, cx, cy, opacity, additive=False):
    """sprite(0~1 알파)를 (cx, cy) 중심에 소수점 위치까지 맞춰 합성."""
    if opacity <= 0.01:
        return
    sh, sw = sprite.shape
    left, top = cx - sw / 2, cy - sh / 2
    x, y = math.floor(left), math.floor(top)
    shift = np.float32([[1, 0, left - x], [0, 1, top - y]])
    alpha = cv2.warpAffine(sprite, shift, (sw + 1, sh + 1), flags=cv2.INTER_LINEAR)
    x0, y0 = max(x, 0), max(y, 0)
    x1, y1 = min(x + sw + 1, canvas.shape[1]), min(y + sh + 1, canvas.shape[0])
    if x1 <= x0 or y1 <= y0:
        return
    alpha = alpha[y0 - y:y1 - y, x0 - x:x1 - x, None] * min(opacity, 1.0)
    target = canvas[y0:y1, x0:x1]
    color = np.float32(color)
    if additive:  # 스크린 합성: 밝은 곳이 타지 않음
        target += (255.0 - target) * (color / 255.0) * alpha
    else:
        target += (color - target) * alpha


def dot_sprite(radius, core=0.35):
    size = max(3, int(math.ceil(radius * 2)) | 1)
    axis = np.arange(size, dtype=np.float32) - size // 2
    dist = np.sqrt(axis[None, :] ** 2 + axis[:, None] ** 2) / max(radius, 0.5)
    return np.clip((1 - dist) / (1 - core), 0, 1).astype(np.float32)


def star_sprite(radius):
    size = int(math.ceil(radius * 2)) | 1
    axis = (np.arange(size, dtype=np.float32) - size // 2) / radius
    x, y = axis[None, :], axis[:, None]
    fade = np.clip(1 - np.sqrt(x ** 2 + y ** 2), 0, 1)
    rays = np.exp(-(y / 0.07) ** 2) + np.exp(-(x / 0.07) ** 2)
    core = np.exp(-(x ** 2 + y ** 2) / 0.04)
    return np.clip(rays * fade + core, 0, 1).astype(np.float32)


def petal_sprite(length):
    """끝이 살짝 갈라진 벚꽃잎 (4배 크기로 그린 뒤 축소해 경계를 부드럽게)."""
    size = max(8, int(length * 4))
    big = np.zeros((size, size), np.uint8)
    half = size / 2
    points = [(0.0, 0.92), (-0.42, 0.45), (-0.56, -0.15), (-0.40, -0.72), (-0.14, -0.90), (0.0, -0.66),
              (0.14, -0.90), (0.40, -0.72), (0.56, -0.15), (0.42, 0.45)]
    cv2.fillPoly(big, [np.int32([(half + x * half, half + y * half) for x, y in points])], 255)
    small = cv2.resize(big, (max(3, size // 4), max(3, size // 4)), interpolation=cv2.INTER_AREA)
    return small.astype(np.float32) / 255.0


class Effects:
    def __init__(self, names, intensity, width, height, duration):
        self.width, self.height = width, height
        self.duration = duration
        self.strength = INTENSITY[intensity]
        self.scale = width / 400.0
        self.layers = []
        builders = {"sweep": self._sweep, "snow": self._snow, "petals": self._petals,
                    "embers": self._embers, "sparkle": self._sparkle}
        for index, (name, build) in enumerate(builders.items()):
            if name in names:
                self.layers.append(build(np.random.default_rng(1000 + index)))

    def apply(self, frame, p):
        if not self.layers:
            return frame
        canvas = frame.astype(np.float32)
        for layer in self.layers:
            layer(canvas, p)
        return np.clip(canvas + 0.5, 0, 255).astype(np.uint8)

    def _count(self, base):
        return max(1, round(base * self.strength))

    def _cycles(self, seconds):
        """한 번 지나가는 데 약 seconds 초가 걸리도록, 루프당 정수 횟수를 반환."""
        return max(1, round(self.duration / seconds))

    def _snow(self, rng):
        flakes = []
        for _ in range(self._count(110)):
            depth = rng.random()
            flakes.append(dict(
                x=rng.random(), y=rng.random(), sprite=dot_sprite((1.2 + 3.2 * depth ** 2) * self.scale),
                n=self._cycles(3.0 if depth > 0.6 else 6.0), sway=(0.01 + 0.025 * rng.random()),
                m=int(rng.integers(1, 3)), phase=rng.random(), opacity=0.45 + 0.5 * depth))

        def draw(canvas, p):
            for f in flakes:
                y = ((f["y"] + f["n"] * p) % 1.0) * 1.1 - 0.05
                x = f["x"] + f["sway"] * math.sin(TAU * (f["m"] * p + f["phase"]))
                blit(canvas, f["sprite"], (255, 250, 245), x * self.width, y * self.height, f["opacity"])
        return draw

    def _petals(self, rng):
        colors = [(203, 183, 255), (216, 200, 255), (188, 160, 250), (232, 220, 255)]  # BGR 분홍
        petals = []
        for i in range(self._count(26)):
            petals.append(dict(
                x=rng.random(), y=rng.random(), sprite=petal_sprite((9 + 11 * rng.random()) * self.scale),
                n=self._cycles(4.0), drift=int(rng.integers(0, 2)), sway=0.02 + 0.04 * rng.random(),
                phase=rng.random(), angle=rng.random() * 360, spin=int(rng.choice([-1, 1])) * self._cycles(4.0),
                flip=self._cycles(2.0), color=colors[i % len(colors)], opacity=0.75 + 0.2 * rng.random()))

        def draw(canvas, p):
            for f in petals:
                y = ((f["y"] + f["n"] * p) % 1.0) * 1.16 - 0.08
                x = (f["x"] + f["drift"] * p) % 1.0 * 1.16 - 0.08 + f["sway"] * math.sin(TAU * (p + f["phase"]))
                sh, sw = f["sprite"].shape
                pad = int(math.ceil(math.hypot(sw, sh))) | 1
                # 회전 + 좌우 뒤집힘(팔랑거림)
                squash = 0.35 + 0.65 * abs(math.cos(TAU * (f["flip"] * p + f["phase"]) / 2))
                theta = math.radians(f["angle"] + 360 * f["spin"] * p)
                cos, sin = math.cos(theta), math.sin(theta)
                matrix = np.float32([[cos * squash, -sin, 0], [sin * squash, cos, 0]])
                matrix[:, 2] = np.float32([(pad - 1) / 2] * 2) - matrix[:, :2] @ np.float32([(sw - 1) / 2, (sh - 1) / 2])
                sprite = cv2.warpAffine(f["sprite"], matrix, (pad, pad), flags=cv2.INTER_LINEAR)
                blit(canvas, sprite, f["color"], x * self.width, y * self.height, f["opacity"])
        return draw

    def _embers(self, rng):
        embers = []
        for _ in range(self._count(55)):
            radius = (1.0 + 2.2 * rng.random()) * self.scale
            embers.append(dict(
                x=rng.random(), y=rng.random(), core=dot_sprite(radius), glow=dot_sprite(radius * 3.5, core=0.0),
                n=self._cycles(3.5), sway=0.01 + 0.035 * rng.random(), phase=rng.random(),
                flicker=self._cycles(0.6) + int(rng.integers(0, 3))))

        def draw(canvas, p):
            for f in embers:
                progress = (f["y"] + f["n"] * p) % 1.0
                y = 1.05 - progress * 1.0
                x = f["x"] + f["sway"] * math.sin(TAU * (p + f["phase"] + progress))
                life = min(1.0, progress * 6) * (1 - progress) ** 0.7
                opacity = life * (0.75 + 0.25 * math.sin(TAU * (f["flicker"] * p + f["phase"])))
                px, py = x * self.width, y * self.height
                blit(canvas, f["glow"], (0, 90, 255), px, py, opacity * 0.55, additive=True)
                blit(canvas, f["core"], (110, 205, 255), px, py, opacity, additive=True)
        return draw

    def _sparkle(self, rng):
        stars = []
        for _ in range(self._count(28)):
            stars.append(dict(
                x=rng.uniform(0.04, 0.96), y=rng.uniform(0.03, 0.97),
                sprite=star_sprite((5 + 11 * rng.random() ** 2) * self.scale),
                k=self._cycles(2.0), phase=rng.random(), tint=(255, 255, 255) if rng.random() < 0.6 else (190, 235, 255)))

        def draw(canvas, p):
            for f in stars:
                wave = max(0.0, math.sin(TAU * (f["k"] * p + f["phase"])))
                blit(canvas, f["sprite"], f["tint"], f["x"] * self.width, f["y"] * self.height,
                     wave ** 3, additive=True)
        return draw

    def _sweep(self, rng):
        yy, xx = np.mgrid[0:self.height, 0:self.width].astype(np.float32)
        # 오른쪽 위로 기울어진 대각선 좌표 (0~1)
        diagonal = (xx + yy * 0.45) / (self.width + self.height * 0.45)
        power = min(0.75, 0.32 * self.strength)
        color = np.float32([215, 240, 255])

        def draw(canvas, p):
            # p=0, 1 에서는 빛줄기가 화면 밖이라 루프가 끊기지 않음
            center = -0.4 + 1.8 * p
            band = np.exp(-((diagonal - center) / 0.085) ** 2) + 0.45 * np.exp(-((diagonal - center + 0.16) / 0.025) ** 2)
            canvas += (255.0 - canvas) * (color / 255.0) * (np.clip(band, 0, 1) * power)[..., None]
        return draw


# ---------- 렌더링 ----------
def render(args):
    params = json.loads(args.params)
    width, height = int(params["width"]), int(params["height"])
    fps, duration = int(params["fps"]), float(params["duration"])
    motion, effects, intensity = params["motion"], params["effects"], params["intensity"]
    if motion not in MOTIONS or intensity not in INTENSITY or any(e not in EFFECTS for e in effects):
        raise ValueError("알 수 없는 모션/효과 설정입니다.")
    total = max(1, round(fps * duration))

    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(args.input) as opened:
        camera = Camera(opened.convert("RGB"), params["crop"], width, height, motion)
    end_camera = None
    if args.end_input:  # 끝 이미지에도 같은 카메라 모션 적용
        with Image.open(args.end_input) as opened:
            end_camera = Camera(opened.convert("RGB"), cover_crop(*opened.size), width, height, motion)
    layers = Effects(effects, intensity, width, height, duration)

    if args.lossless:  # GIF 원본용: 색 변환 오차가 없는 무손실 RGB
        codec = ["-c:v", "libx264rgb", "-preset", "ultrafast", "-crf", "0", "-pix_fmt", "bgr24"]
    else:
        codec = ["-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "16",
                 "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                 "-movflags", "+faststart"]

    encoder = None
    with tempfile.TemporaryFile() as log:
        try:
            encoder = subprocess.Popen(
                ["ffmpeg", "-hide_banner", "-loglevel", "error",
                 "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
                 *codec, "-an", "-y", args.output],
                stdin=subprocess.PIPE, stderr=log,
            )
            try:
                for index in range(total):
                    p = index / total
                    frame = transition_frame(camera, end_camera, args.transition, p)
                    encoder.stdin.write(layers.apply(frame, p).tobytes())
                encoder.stdin.close()
            except OSError:
                pass  # FFmpeg 가 먼저 종료된 경우: 아래에서 오류 내용을 보고
            if encoder.wait() != 0:
                log.seek(0)
                raise RuntimeError("FFmpeg 인코딩 실패: " + log.read().decode("utf-8", "replace")[-2000:])
        finally:
            if encoder and encoder.poll() is None:
                encoder.kill()
                encoder.wait()


def main():
    parser = argparse.ArgumentParser(description="이미지 모션 표지")
    parser.add_argument("command", choices=["normalize", "render"])
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--params")
    parser.add_argument("--lossless", action="store_true")
    parser.add_argument("--end-input")
    parser.add_argument("--transition", choices=TRANSITIONS, default="crossfade")
    args = parser.parse_args()
    out_abs = os.path.abspath(args.output)
    if os.path.abspath(args.input) == out_abs or (args.end_input and os.path.abspath(args.end_input) == out_abs):
        print("입력과 출력 파일이 같습니다.", file=sys.stderr)
        return 1
    out_dir = os.path.dirname(out_abs) or "."
    fd, tmp_output = tempfile.mkstemp(prefix=".motion_tmp_", suffix=os.path.splitext(args.output)[1] or ".mp4", dir=out_dir)
    os.close(fd)
    orig_output = args.output
    args.output = tmp_output
    try:
        if args.command == "normalize":
            normalize(args.input, tmp_output)
        else:
            render(args)
        os.replace(tmp_output, orig_output)
    except BaseException as error:  # 실패 시 임시 파일만 정리 (기존 출력 파일 보존)
        if isinstance(error, UnidentifiedImageError):  # 내부 경로가 노출되지 않게
            error = ValueError("이미지 파일을 읽을 수 없습니다 (손상되었거나 지원하지 않는 형식).")
        if os.path.exists(tmp_output):
            os.remove(tmp_output)
        message = str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {error}"
        print(f"이미지 처리 실패: {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
