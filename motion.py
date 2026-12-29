"""이미지 1장으로 무한 반복되는 2D 모션 영상을 만듭니다.

python motion.py normalize --input up.jpg --output image.png [--keep-alpha]
python motion.py render --input image.png --output out.mp4 --params '{...}' [--lossless]
                        [--end-input end.png --transition crossfade|dissolve_hold] [--overlay overlay.png]
python motion.py apply-video --input in.mp4 --output out.mp4 --params '{"motion":..,"effects":[..],"intensity":..}'
    (영상 탭: 크롭·크기·FPS 가 이미 적용된 영상 위에 카메라 모션과 효과를 합성해 무손실 RGB 로 저장)

render 의 params: crop{x,y,w,h}, width, height, fps, duration, motion, effects[], intensity,
                  color{brightness,contrast,saturation,sharpen} (선택)
공통 선택 params: motionStrength 0.2~2.0 (카메라 움직임 폭, 기본 1),
                  effectStrengths{효과:0.2~2.0}, effectRegion{x,y,w,h: 출력 대비 0~1} (apply-video 에도 적용)
                  effectRegions{효과:{x,y,w,h}} 효과별 영역. 지정한 효과는 effectRegion 대신 자기 영역에만 적용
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
PAN_ZOOM = 1.12    # 패닝·틸트·원형 패닝 여유
FLOAT_ZOOM = 1.07  # 부유 모션 여유
SWAY_ZOOM = 1.08   # 기울기·진동 회전 시 모서리 여유
HEART_ZOOM = 0.08  # 심장 박동 줌 폭
FADE = 0.25        # 줌 인/아웃 루프 연결용 디졸브 구간
INTENSITY = {"low": 0.5, "medium": 1.0, "high": 1.8}
MOTIONS = ["none", "zoomin", "zoomout", "breath", "pan", "float", "tilt", "orbit", "sway", "shake", "heartbeat"]
EFFECTS = ["sparkle", "snow", "petals", "embers", "sweep", "rain", "lightning", "mist", "aura", "glow", "bokeh", "droplets",
           "fireflies", "feathers", "leaves", "starlight", "lensflare", "slash", "blood", "glitch"]
STRENGTH_MIN, STRENGTH_MAX = 0.2, 2.0
# 모션별 (강도 1.0 의 기본 줌 여유, 최대 상하좌우 이동(-1~1), 최대 회전각(도))
MOTION_LIMITS = {
    "zoomin": (ZOOM, 0.0, 0.0), "zoomout": (ZOOM, 0.0, 0.0), "breath": (BREATH, 0.0, 0.0),
    "pan": (PAN_ZOOM - 1, 1.0, 0.0), "float": (FLOAT_ZOOM - 1, 0.8, 0.0),
    "tilt": (PAN_ZOOM - 1, 1.0, 0.0), "orbit": (PAN_ZOOM - 1, 0.75, 0.0),
    "sway": (SWAY_ZOOM - 1, 0.25, 1.8), "shake": (SWAY_ZOOM - 1, 0.75, 0.7),
    "heartbeat": (HEART_ZOOM, 0.0, 0.0),
}
TRANSITIONS = ["crossfade", "dissolve_hold"]
LOSSLESS_CODEC = ["-c:v", "libx264rgb", "-preset", "ultrafast", "-crf", "0", "-pix_fmt", "bgr24"]


# ---------- 업로드 이미지 정리 ----------
def normalize(source, output, keep_alpha=False):
    """EXIF 회전 적용 + RGB 변환. 브라우저 미리보기와 좌표가 같아지도록 PNG 로 저장.
    keep_alpha: 타이틀 로고용. 투명도를 유지하고 작은 크기도 허용."""
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(source) as opened:
        if opened.format not in ("PNG", "JPEG", "WEBP", "MPO"):
            raise ValueError("PNG, JPG, WebP 이미지만 사용할 수 있습니다.")
        if opened.width * opened.height > MAX_PIXELS:
            raise ValueError("이미지가 너무 큽니다 (최대 6000만 화소).")
        image = ImageOps.exif_transpose(opened)
        if keep_alpha:
            image = image.convert("RGBA")
        elif image.mode in ("RGBA", "LA", "PA") or "transparency" in image.info:
            rgba = image.convert("RGBA")
            image = Image.new("RGB", rgba.size, (0, 0, 0))
            image.paste(rgba, mask=rgba.getchannel("A"))
        else:
            image = image.convert("RGB")
    if keep_alpha:
        if image.width < 8 or image.height < 8:
            raise ValueError("로고 이미지가 너무 작습니다 (최소 8×8).")
        image.thumbnail((2160, 2160), Image.LANCZOS)
    elif image.width < 32 or image.height < 48:
        raise ValueError("이미지가 너무 작습니다 (최소 32×48).")
    image.save(output, "PNG", compress_level=3)
    print(json.dumps({"width": image.width, "height": image.height}))


# ---------- 색감 보정 ----------
def adjust_color(image, color):
    """BGR 이미지에 FFmpeg eq + unsharp=5:5 와 같은 방식의 보정을 적용 (영상 탭과 결과를 맞춤)."""
    color = color or {}

    def value(key, default, low, high):
        return min(high, max(low, float(color.get(key, default))))

    brightness = value("brightness", 0, -0.25, 0.25)
    contrast = value("contrast", 1, 0.7, 1.4)
    saturation = value("saturation", 1, 0.5, 1.6)
    sharpen = value("sharpen", 0, 0, 1.5)
    if (brightness, contrast, saturation, sharpen) == (0, 1, 1, 0):
        return image
    ycc = cv2.cvtColor(image.astype(np.float32) / 255.0, cv2.COLOR_BGR2YCrCb)
    # eq 는 제한 범위(16~235) 휘도에 적용되므로 같은 범위로 옮겨 계산
    y = (16 + 219 * ycc[..., 0]) / 255.0
    y = np.clip((y - 0.5) * contrast + 0.5 + brightness, 0, 1)
    if sharpen > 0:
        y = np.clip(y + (y - cv2.blur(y, (5, 5))) * sharpen, 0, 1)
    ycc[..., 0] = (y * 255.0 - 16) / 219.0
    ycc[..., 1:] = (ycc[..., 1:] - 0.5) * saturation + 0.5
    out = cv2.cvtColor(ycc, cv2.COLOR_YCrCb2BGR)
    return np.clip(out * 255.0 + 0.5, 0, 255).astype(np.uint8)


# ---------- 카메라 ----------
def clean_motion_strength(value):
    """카메라 모션 강도 0.2~2.0 (없거나 잘못된 값은 1.0)."""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return 1.0
    return min(STRENGTH_MAX, max(STRENGTH_MIN, float(value)))


def motion_max_zoom(motion, strength, width, height):
    """이 모션에 필요한 줌. 기본 여유(1 + 여유×강도)를 두되, 회전·이동해도 바깥이 보이지 않는 값 이상으로 잡음."""
    if motion not in MOTION_LIMITS:
        return 1.0
    margin, shift, angle = MOTION_LIMITS[motion]
    zoom = 1 + margin * strength
    if angle:
        rad = math.radians(angle * strength)
        ratio = max(width / height, height / width)
        cover = math.cos(rad) + ratio * math.sin(rad)  # 회전한 화면이 차지하는 폭 배율
        zoom = max(zoom, (cover - shift) / (1 - shift))
    return zoom


class Camera:
    """크롭 영역 안에서만 움직이는 가상 카메라 (바깥 픽셀이 보이지 않음)."""

    def __init__(self, image, crop, width, height, motion, color=None, strength=1.0):
        self.width, self.height, self.motion = width, height, motion
        self.strength = strength
        self.max_zoom = motion_max_zoom(motion, strength, width, height)
        x, y, w, h = (int(round(crop[key])) for key in ("x", "y", "w", "h"))
        region = image.crop((x, y, x + w, y + h))
        # 원본 해상도에서 한 번에 고품질 축소/확대 (가장 크게 확대할 때 필요한 크기)
        size = (round(width * self.max_zoom), round(height * self.max_zoom))
        resized = region.resize(size, Image.LANCZOS)
        self.source = adjust_color(cv2.cvtColor(np.asarray(resized), cv2.COLOR_RGB2BGR), color)

    def view(self, zoom, pan=0.0, tilt=0.0, angle=0.0):
        """zoom: 1 이면 크롭 전체. pan: -1~1. tilt: -1~1. angle: 회전 각도(도)."""
        sh, sw = self.source.shape[:2]
        step_x = sw / self.width / zoom
        step_y = sh / self.height / zoom
        cx = (sw - step_x * self.width) * (0.5 + pan * 0.5) + step_x * self.width * 0.5
        cy = (sh - step_y * self.height) * (0.5 + tilt * 0.5) + step_y * self.height * 0.5
        dcx, dcy = (self.width - 1) * 0.5, (self.height - 1) * 0.5
        rad = math.radians(angle)
        cos_a, sin_a = math.cos(rad), math.sin(rad)
        # 출력 픽셀 중심 (dx, dy) → 회전 및 스케일 → 원본 좌표 (sx, sy)
        a = cos_a * step_x
        b = sin_a * step_x
        c = -sin_a * step_y
        d = cos_a * step_y
        tx = (cx - 0.5) - (a * dcx + b * dcy)
        ty = (cy - 0.5) - (c * dcx + d * dcy)
        matrix = np.float32([[a, b, tx], [c, d, ty]])
        return cv2.warpAffine(self.source, matrix, (self.width, self.height),
                              flags=cv2.INTER_CUBIC | cv2.WARP_INVERSE_MAP, borderMode=cv2.BORDER_REFLECT)

    def frame(self, p):
        if self.motion == "breath":
            return self.view(1 + BREATH * self.strength * (1 - math.cos(TAU * p)) / 2)
        if self.motion == "pan":
            return self.view(self.max_zoom, math.sin(TAU * p))
        if self.motion == "float":  # 작은 타원을 그리며 떠다님 (상하가 더 크게)
            return self.view(self.max_zoom, 0.45 * math.sin(TAU * p), 0.8 * math.cos(TAU * p))
        if self.motion == "tilt":  # 세로 표지 상하 훑어보기
            return self.view(self.max_zoom, 0.0, math.sin(TAU * p))
        if self.motion == "orbit":  # 원형 궤도로 입체 패닝
            return self.view(self.max_zoom, 0.75 * math.sin(TAU * p), 0.75 * math.cos(TAU * p))
        if self.motion == "sway":  # 미세 기울기 회전 + 부드러운 흔들림
            return self.view(self.max_zoom, 0.25 * math.sin(TAU * p), 0.0, 1.8 * self.strength * math.sin(TAU * p))
        if self.motion == "shake":  # 액션·각성용 주기적 임팩트 진동
            px = 0.35 * math.sin(5 * TAU * p) + 0.25 * math.sin(11 * TAU * p) + 0.15 * math.cos(17 * TAU * p)
            py = 0.35 * math.cos(7 * TAU * p) + 0.25 * math.sin(13 * TAU * p) + 0.15 * math.sin(19 * TAU * p)
            ang = 0.7 * math.sin(9 * TAU * p)
            return self.view(self.max_zoom, px, py, ang * self.strength)
        if self.motion == "heartbeat":  # 두근거리는 더블 펄스 줌
            q = p % 1.0
            pulse = math.exp(-((q - 0.18) / 0.045) ** 2) + 0.75 * math.exp(-((q - 0.34) / 0.055) ** 2)
            return self.view(1 + HEART_ZOOM * self.strength * pulse)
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
        return 1 + ZOOM * self.strength * progress


class VideoCamera(Camera):
    """영상 탭용 카메라: 출력 크기의 프레임 한 장마다 같은 주기 함수의 zoom/pan/tilt/angle 을 적용."""

    def __init__(self, width, height, motion, strength=1.0):
        self.width, self.height, self.motion = width, height, motion
        self.strength = strength
        self.max_zoom = motion_max_zoom(motion, strength, width, height)
        self.source = None

    def apply(self, image, p):
        if self.motion == "none":
            return image
        self.source = image
        if self.motion in ("zoomin", "zoomout"):
            # 화면이 계속 움직이므로 디졸브(잔상) 대신, 천천히 확대한 뒤 마지막 구간에서 부드럽게 되돌아와 루프를 연결
            rise = p / (1 - FADE) if p < 1 - FADE else (1 - p) / FADE
            progress = (1 - math.cos(math.pi * rise)) / 2
            if self.motion == "zoomout":
                progress = 1 - progress
            return self.view(1 + ZOOM * self.strength * progress)
        return self.frame(p)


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


def bokeh_sprite(radius):
    """가장자리가 살짝 밝고 부드러운 원형 빛망울."""
    size = int(math.ceil(radius * 2.4)) | 1
    axis = np.arange(size, dtype=np.float32) - size // 2
    dist = np.sqrt(axis[None, :] ** 2 + axis[:, None] ** 2) / radius
    disc = np.clip((1.12 - dist) / 0.24, 0, 1)
    rim = np.exp(-((dist - 0.86) / 0.14) ** 2)
    sprite = np.clip(disc * (0.7 + 0.3 * rim), 0, 1).astype(np.float32)
    return cv2.GaussianBlur(sprite, (0, 0), max(0.8, radius * 0.09))


def water_drop(canvas, source, cx, cy, rx, ry, light=1.0):
    """(cx, cy)에 물방울 하나를 그림. source 는 물방울이 굴절시켜 보여줄 배경."""
    x0, x1 = max(int(cx - rx * 1.5) - 1, 0), min(int(cx + rx * 1.5) + 2, canvas.shape[1])
    y0, y1 = max(int(cy - ry * 1.6) - 1, 0), min(int(cy + ry * 1.8) + 2, canvas.shape[0])
    if x1 <= x0 or y1 <= y0:
        return
    u = (np.arange(x0, x1, dtype=np.float32)[None, :] - cx) / rx
    v = (np.arange(y0, y1, dtype=np.float32)[:, None] - cy) / ry
    dist = np.sqrt(u ** 2 + v ** 2)
    edge = 1.2 / max(rx, 1.0)  # 경계 안티앨리어싱 폭
    mask = np.clip((1 - dist) / edge + 0.5, 0, 1)
    target = canvas[y0:y1, x0:x1]

    # 아래쪽에 드리우는 옅은 그림자 (물방울 바깥에만)
    shadow = np.clip(1.35 - np.sqrt(u ** 2 + (v - 0.28) ** 2), 0, 0.35) / 0.35
    target *= 1 - 0.3 * (shadow * (1 - mask))[..., None]

    # 볼록 렌즈처럼 배경이 뒤집혀 비침
    pull = 1.2 + 0.6 * np.minimum(dist, 1) ** 2
    map_x = (cx - u * rx * pull).astype(np.float32)
    map_y = (cy - v * ry * pull).astype(np.float32)
    lens = cv2.remap(source, map_x, map_y, cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
    lens *= (1.06 - 0.42 * np.clip(dist, 0, 1) ** 4)[..., None]  # 테두리는 어둡게
    caustic = np.exp(-(u / 0.6) ** 2 - ((v - 0.56) / 0.24) ** 2)  # 아래쪽에 모인 빛
    lens += (255.0 - lens) * (0.38 * light * caustic)[..., None]
    spot = np.exp(-((u + 0.36) ** 2 + (v + 0.42) ** 2) / 0.035)  # 왼쪽 위 하이라이트
    lens += (255.0 - lens) * np.clip(0.95 * light * spot, 0, 1)[..., None]
    target += (lens - target) * mask[..., None]


def rotate_sprite(sprite, degrees, squash=1.0):
    """스프라이트를 가로로 squash 만큼 눌러(뒤집힘) 회전."""
    sh, sw = sprite.shape
    pad = int(math.ceil(math.hypot(sw, sh))) | 1
    theta = math.radians(degrees)
    cos, sin = math.cos(theta), math.sin(theta)
    matrix = np.float32([[cos * squash, -sin, 0], [sin * squash, cos, 0]])
    matrix[:, 2] = np.float32([(pad - 1) / 2] * 2) - matrix[:, :2] @ np.float32([(sw - 1) / 2, (sh - 1) / 2])
    return cv2.warpAffine(sprite, matrix, (pad, pad), flags=cv2.INTER_LINEAR)


def polygon_sprite(length, polygons, lines=()):
    """-1~1 좌표의 다각형을 4배 크기로 그린 뒤 축소. lines: (점 목록, 밝기, 굵기 비율) 로 덧그리는 잎맥/깃대."""
    size = max(8, int(length * 4))
    big = np.zeros((size, size), np.uint8)
    half = size / 2
    to_px = lambda points: np.int32([(half + x * half, half + y * half) for x, y in points])
    cv2.fillPoly(big, [to_px(points) for points in polygons], 225, cv2.LINE_AA)
    for points, value, thick in lines:
        cv2.polylines(big, [to_px(points)], False, value, max(1, round(size * thick)), cv2.LINE_AA)
    small = cv2.resize(big, (max(3, size // 4), max(3, size // 4)), interpolation=cv2.INTER_AREA)
    return small.astype(np.float32) / 255.0


def feather_sprite(length):
    """결이 살짝 갈라진 깃털 (가운데 깃대는 밝게)."""
    vane = [(0.0, -0.95), (0.17, -0.74), (0.29, -0.44), (0.31, -0.10), (0.16, -0.02), (0.29, 0.08), (0.22, 0.38),
            (0.06, 0.60), (-0.07, 0.62), (-0.24, 0.42), (-0.30, 0.20), (-0.15, 0.16), (-0.31, 0.04),
            (-0.29, -0.34), (-0.17, -0.70)]
    return polygon_sprite(length, [vane], [([(0.0, -0.85), (0.02, 0.0), (0.0, 0.55), (-0.06, 0.95)], 255, 0.04)])


def leaf_sprite(length):
    """다섯 갈래 단풍잎."""
    half = [(0.0, -0.95), (0.16, -0.55), (0.42, -0.66), (0.36, -0.28), (0.92, -0.34), (0.70, -0.04),
            (0.82, 0.12), (0.36, 0.26), (0.46, 0.55), (0.06, 0.44)]
    outline = half + [(-x, y) for x, y in reversed(half[1:])]
    veins = [([(0.0, 0.95), (0.0, -0.6)], 150, 0.035), ([(0.62, -0.2), (0.0, 0.25), (-0.62, -0.2)], 150, 0.025)]
    return polygon_sprite(length, [outline], veins)


def screen(canvas, mask, color, power=1.0):
    """0~1 마스크 위치에 color(BGR) 빛을 스크린 합성."""
    canvas += (255.0 - canvas) * (np.float32(color) / 255.0) * (np.clip(mask * power, 0, 1))[..., None]


def cloud_tile(rng, rows, width, cells_x, cells_y):
    """좌우가 이어지는 부드러운 구름 무늬 (0~1)."""
    total = np.zeros((rows, width), np.float32)
    for octave, weight in ((1, 0.65), (2, 0.35)):
        grid = rng.random((cells_y * octave, cells_x * octave)).astype(np.float32)
        pad = 2
        wrapped = np.pad(grid, ((0, 0), (pad, pad)), mode="wrap")
        cell = width / (cells_x * octave)
        big = cv2.resize(wrapped, (round(cell * wrapped.shape[1]), rows), interpolation=cv2.INTER_CUBIC)
        offset = round(cell * pad)
        total += weight * big[:, offset:offset + width]
    return np.clip((total - 0.3) / 0.45, 0, 1)


def drift_clouds(layers, p, out_width, frame_height):
    """(무늬, 방향, 위상) 구름 레이어들을 좌우로 흘려 합친 밀도."""
    rows = layers[0][0].shape[0]
    density = np.zeros((rows, out_width), np.float32)
    for texture, direction, phase in layers:
        width = texture.shape[1]
        position = np.arange(out_width) + ((direction * p + phase) % 1.0) * width
        left = np.floor(position).astype(int)
        frac = (position - left).astype(np.float32)
        scrolled = texture[:, left % width] * (1 - frac) + texture[:, (left + 1) % width] * frac
        bob = 0.02 * frame_height * math.sin(TAU * (p + phase))
        density += cv2.warpAffine(scrolled, np.float32([[1, 0, 0], [0, 1, bob]]), (out_width, rows),
                                  flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return density


def clean_strengths(value):
    """효과별 강도 {이름: 0.2~2.0}."""
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("효과별 강도 설정이 올바르지 않습니다.")
    result = {}
    for name, amount in value.items():
        if name in EFFECTS and isinstance(amount, (int, float)) and math.isfinite(amount):
            result[name] = min(STRENGTH_MAX, max(STRENGTH_MIN, float(amount)))
    return result


def region_mask(region, width, height):
    """효과 영역 {x,y,w,h}(출력 대비 0~1) → 경계가 부드러운 (height, width, 1) 마스크. None 이면 전체 적용."""
    if region is None:
        return None
    try:
        x, y, w, h = (float(region[key]) for key in ("x", "y", "w", "h"))
    except (TypeError, KeyError, ValueError):
        raise ValueError("효과 영역 설정이 올바르지 않습니다.") from None
    if not all(math.isfinite(v) for v in (x, y, w, h)):
        raise ValueError("효과 영역 설정이 올바르지 않습니다.")
    x0, x1 = (round(min(1.0, max(0.0, v)) * width) for v in (x, x + w))
    y0, y1 = (round(min(1.0, max(0.0, v)) * height) for v in (y, y + h))
    if x1 <= x0 or y1 <= y0:
        raise ValueError("효과 영역이 너무 작습니다.")
    mask = np.zeros((height, width), np.float32)
    mask[y0:y1, x0:x1] = 1.0
    sigma = min(width * 0.06, max(1.5, min(x1 - x0, y1 - y0) * 0.035))
    # 화면 끝에 닿은 변은 흐려지지 않도록 가장자리를 복제
    return cv2.GaussianBlur(mask, (0, 0), sigma, borderType=cv2.BORDER_REPLICATE)[..., None]


def region_masks(regions, names, width, height):
    """효과별 영역 {이름: {x,y,w,h}} → 선택한 효과의 {이름: 마스크}."""
    if regions is None:
        return {}
    if not isinstance(regions, dict):
        raise ValueError("효과별 영역 설정이 올바르지 않습니다.")
    return {name: region_mask(region, width, height)
            for name, region in regions.items() if name in names and region is not None}


class Effects:
    def __init__(self, names, intensity, width, height, duration, effect_strengths=None, effect_region=None,
                 effect_regions=None):
        self.width, self.height = width, height
        self.duration = duration
        self.scale = width / 400.0
        self.layers = []
        strengths = clean_strengths(effect_strengths)
        self.mask = region_mask(effect_region, width, height)  # 공통 영역
        self.masks = region_masks(effect_regions, names, width, height)  # 효과별 영역 (한 번만 만들어 재사용)
        # 나열 순서가 합성 순서: 화면 보정 → 안개/빛 → 입자 → 비 → 번개/검기 → 렌즈에 맺힌 물방울 → 글리치. 숫자는 난수 시드
        builders = [("glow", self._glow, 1005), ("mist", self._mist, 1006), ("blood", self._blood, 1017),
                    ("sweep", self._sweep, 1000), ("lensflare", self._lensflare, 1016), ("aura", self._aura, 1007),
                    ("snow", self._snow, 1001), ("petals", self._petals, 1002), ("leaves", self._leaves, 1014),
                    ("feathers", self._feathers, 1013), ("embers", self._embers, 1003),
                    ("fireflies", self._fireflies, 1012), ("starlight", self._starlight, 1015),
                    ("sparkle", self._sparkle, 1004), ("rain", self._rain, 1008), ("bokeh", self._bokeh, 1010),
                    ("lightning", self._lightning, 1009), ("slash", self._slash, 1018),
                    ("droplets", self._droplets, 1011), ("glitch", self._glitch, 1019)]
        for name, build, seed in builders:
            if name in names:
                # 최종 강도 = 전체 강도 × 효과별 강도 (각 레이어는 만들 때의 값을 사용)
                self.strength = INTENSITY[intensity] * strengths.get(name, 1.0)
                self.layers.append((name, build(np.random.default_rng(seed))))

    def apply(self, frame, p):
        if not self.layers:
            return frame
        canvas = frame.astype(np.float32)
        if not self.masks:  # 공통 영역만 있으면 모두 합성한 뒤 한 번에 자름
            base = None if self.mask is None else canvas.copy()
            for _, layer in self.layers:
                layer(canvas, p)
            if base is not None:
                canvas = base + (canvas - base) * self.mask
        else:  # 효과마다 자기 영역(없으면 공통 영역, 그것도 없으면 전체)에 합성
            for name, layer in self.layers:
                mask = self.masks.get(name, self.mask)
                if mask is None:
                    layer(canvas, p)
                    continue
                before = canvas.copy()
                layer(canvas, p)
                canvas -= before
                canvas *= mask
                canvas += before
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
                # 회전 + 좌우 뒤집힘(팔랑거림)
                squash = 0.35 + 0.65 * abs(math.cos(TAU * (f["flip"] * p + f["phase"]) / 2))
                sprite = rotate_sprite(f["sprite"], f["angle"] + 360 * f["spin"] * p, squash)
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

    def _rain(self, rng):
        slant = 0.22  # 세로 1 만큼 떨어질 때 가로로 밀리는 비율
        margin = 0.12  # 화면 밖에서 나타나고 사라지도록 하는 여유 (빗줄기 길이보다 큼)
        layers = []
        # (개수, 길이(높이 비율), 굵기, 불투명도, 한 번 떨어지는 시간)
        for count, length, thick, opacity, seconds in ((130, 0.030, 1.0, 0.28, 1.1), (75, 0.055, 1.2, 0.42, 0.8),
                                                       (30, 0.085, 2.0, 0.55, 0.6)):
            drops = [(rng.random(), rng.random(), 0.75 + 0.5 * rng.random()) for _ in range(self._count(count))]
            layers.append((drops, length, max(1, round(thick * self.scale)), opacity, self._cycles(seconds)))
        color = np.float32([255, 232, 210])

        def draw(canvas, p):
            drift = slant * (1 + 2 * margin) * self.height
            for drops, length, thick, opacity, n in layers:
                mask = np.zeros((self.height, self.width), np.uint8)
                for x0, y0, size in drops:
                    progress = (y0 + n * p) % 1.0
                    y = (progress * (1 + 2 * margin) - margin) * self.height
                    x = x0 * (self.width + drift) - drift + progress * drift
                    tail = length * size * self.height
                    # shift=4: 1/16 px 단위 좌표
                    cv2.line(mask, (round((x - slant * tail) * 16), round((y - tail) * 16)),
                             (round(x * 16), round(y * 16)), 255, thick, cv2.LINE_AA, 4)
                alpha = mask.astype(np.float32)[..., None] * (opacity / 255.0)
                canvas += (color - canvas) * alpha
        return draw

    def _lightning(self, rng):
        w, h = self.width, self.height

        def path(start, end, roughness):
            points = [np.float64(start), np.float64(end)]
            for _ in range(6):  # 중점 변위로 꺾인 선 생성
                refined = [points[0]]
                for a, b in zip(points, points[1:]):
                    normal = np.float64([a[1] - b[1], b[0] - a[0]])
                    refined += [(a + b) / 2 + normal * rng.uniform(-roughness, roughness), b]
                points = refined
            return np.int32(points)

        def bolt(x_start):
            core = np.zeros((h, w), np.uint8)
            main = path((x_start * w, -0.02 * h), ((x_start + rng.uniform(-0.25, 0.25)) * w, rng.uniform(0.55, 0.75) * h), 0.22)
            cv2.polylines(core, [main], False, 255, max(1, round(2.2 * self.scale)), cv2.LINE_AA)
            for _ in range(4):  # 가지
                origin = main[int(rng.integers(len(main) // 6, len(main) * 3 // 4))]
                tip = origin + np.float64([rng.choice([-1, 1]) * rng.uniform(0.1, 0.3) * w, rng.uniform(0.06, 0.18) * h])
                cv2.polylines(core, [path(origin, tip, 0.25)], False, 190, max(1, round(self.scale)), cv2.LINE_AA)
            halo = cv2.GaussianBlur(core, (0, 0), 6 * self.scale).astype(np.float32) / 255.0
            return core.astype(np.float32)[..., None] / 255.0, np.clip(halo * 3.0, 0, 1)[..., None]

        bolts = [bolt(rng.uniform(0.18, 0.4)), bolt(rng.uniform(0.6, 0.82))]
        power = min(1.0, 0.55 + 0.45 * self.strength)
        flash = min(0.6, 0.28 * self.strength)
        halo_color = np.float32([255, 150, 170]) / 255.0  # BGR 푸른 보라
        flash_color = np.float32([255, 225, 215]) / 255.0

        def pulse(seconds, decay):
            return math.exp(-seconds / decay) if 0 <= seconds < decay * 4 else 0.0

        def draw(canvas, p):
            t = (p - 0.45) * self.duration  # 루프 중간에만 번쩍이고 처음/끝은 평온
            envelopes = (pulse(t, 0.11), 0.8 * pulse(t - 0.3, 0.13))
            level = max(envelopes)
            if level <= 0:
                return
            canvas += (255.0 - canvas) * flash_color * (flash * level)
            for (core, halo), envelope in zip(bolts, envelopes):
                if envelope > 0.05:
                    strength = min(1.0, envelope * 1.6) * power
                    canvas += (255.0 - canvas) * halo_color * halo * strength
                    canvas += (255.0 - canvas) * core * strength
        return draw

    def _mist(self, rng):
        w, h = self.width, self.height
        top = int(h * 0.4)
        rows = h - top

        layers = [(cloud_tile(rng, rows, max(8, int(w * 1.1)), 3, 5), 1, 0.0),
                  (cloud_tile(rng, rows, max(8, int(w * 0.7)), 2, 7), -1, 0.37)]
        y = np.linspace(0, 1, rows, dtype=np.float32)[:, None]
        rise = np.clip(y / 0.75, 0, 1)
        rise = rise * rise * (3 - 2 * rise)  # 위쪽은 서서히 사라짐
        edge = 1 + 0.25 * np.abs(np.linspace(-1, 1, w, dtype=np.float32))[None, :]  # 가장자리를 조금 더 짙게
        opacity = min(0.75, 0.42 * self.strength)
        color = np.float32([245, 232, 228])

        def draw(canvas, p):
            density = drift_clouds(layers, p, w, h)
            alpha = np.clip(density * 0.6 * rise * edge * opacity, 0, 0.85)[..., None]
            canvas[top:] += (color - canvas[top:]) * alpha
        return draw

    def _aura(self, rng):
        orbs = []
        for _ in range(self._count(60)):
            radius = (1.8 + 3.2 * rng.random() ** 2) * self.scale
            gold = rng.random() < 0.4
            orbs.append(dict(
                x=rng.random(), y=rng.random(), core=dot_sprite(radius), glow=dot_sprite(radius * 4.5, core=0.0),
                n=self._cycles(4.0), sway=0.02 + 0.05 * rng.random(), phase=rng.random(), turns=int(rng.integers(1, 3)),
                core_color=(170, 230, 255) if gold else (255, 210, 245),
                glow_color=(40, 185, 255) if gold else (255, 60, 185)))

        def draw(canvas, p):
            for f in orbs:
                progress = (f["y"] + f["n"] * p) % 1.0
                y = 1.06 - progress * 0.95
                x = f["x"] + f["sway"] * math.sin(TAU * (f["turns"] * progress + p + f["phase"]))
                life = min(1.0, progress * 5) * (1 - progress) ** 0.8  # 생성·소멸 시점은 투명
                opacity = life * (0.8 + 0.2 * math.sin(TAU * (3 * p + f["phase"])))
                px, py = x * self.width, y * self.height
                blit(canvas, f["glow"], f["glow_color"], px, py, opacity * 0.65, additive=True)
                blit(canvas, f["core"], f["core_color"], px, py, opacity, additive=True)
        return draw

    def _bokeh(self, rng):
        colors = [(110, 200, 255), (205, 185, 255), (255, 222, 165)]  # BGR 따뜻한 금빛 / 연분홍 / 하늘빛
        lights = []
        for i in range(self._count(22)):
            big = rng.random() ** 2
            lights.append(dict(
                x=rng.random(), y=rng.random(), sprite=bokeh_sprite((8 + 34 * big) * self.scale),
                color=colors[i % len(colors)], ax=0.02 + 0.05 * rng.random(), ay=0.015 + 0.04 * rng.random(),
                phase=rng.random(), pulse=self._cycles(3.0), offset=rng.random(), opacity=0.5 - 0.22 * big))

        def draw(canvas, p):
            for f in lights:
                angle = TAU * (p + f["phase"])
                x = f["x"] + f["ax"] * math.sin(angle)
                y = f["y"] + f["ay"] * math.cos(angle)
                breath = 0.65 + 0.35 * math.sin(TAU * (f["pulse"] * p + f["offset"]))
                blit(canvas, f["sprite"], f["color"], x * self.width, y * self.height,
                     f["opacity"] * breath, additive=True)
        return draw

    def _droplets(self, rng):
        w, h = self.width, self.height
        still = []
        for count, low, high in ((34, 2.5, 6.0), (9, 8.0, 15.0)):
            for _ in range(self._count(count)):
                radius = rng.uniform(low, high) * self.scale
                still.append((rng.random() * w, rng.random() * h, radius, radius * rng.uniform(0.95, 1.2),
                              rng.random()))
        # 흘러내리는 큰 물방울: 화면을 좌우로 나눠 겹치지 않게 배치
        total = self._count(3)
        sliding = [dict(x=(i + rng.uniform(0.25, 0.75)) / total, phase=(i * 0.37 + rng.random() * 0.2) % 1.0,
                        radius=rng.uniform(12, 17) * self.scale, sway=rng.random()) for i in range(total)]
        margin = 0.22  # 꼬리(0.16)까지 화면 밖으로 나간 뒤 처음 위치로 돌아감
        n = self._cycles(5.0)

        def position(f, progress):
            # 머뭇거렸다가 미끄러지는 움직임 (단조 증가, 0→0, 1→1)
            eased = progress - 0.8 * math.sin(2 * TAU * progress) / (2 * TAU)
            y = (eased * (1 + 2 * margin) - margin) * h
            x = f["x"] * w + 2.5 * self.scale * math.sin(TAU * (3 * eased + f["sway"]))
            return x, y

        def draw(canvas, p):
            source = canvas.copy()
            for x, y, rx, ry, phase in still:
                water_drop(canvas, source, x, y, rx, ry, 0.9 + 0.1 * math.sin(TAU * (p + phase)))
            for f in sliding:
                progress = (f["phase"] + n * p) % 1.0
                x, y = position(f, progress)
                # 지나온 자리에 남는 작은 물기 (위로 갈수록 작아짐)
                for step in range(7, 0, -1):
                    tx = x + 1.5 * self.scale * math.sin(step * 2.1 + TAU * f["sway"])
                    ty = y - step * 0.022 * h
                    size = f["radius"] * (0.34 - 0.032 * step)
                    water_drop(canvas, source, tx, ty, size, size * 1.35, 0.7)
                water_drop(canvas, source, x, y, f["radius"], f["radius"] * 1.3)
        return draw

    def _glow(self, rng):
        w, h = self.width, self.height
        small = (max(2, w // 4), max(2, h // 4))
        yy = np.linspace(-1, 1, h, dtype=np.float32)[:, None]
        xx = np.linspace(-1, 1, w, dtype=np.float32)[None, :]
        vignette = np.clip((xx ** 2 + yy ** 2 - 0.35) / 1.65, 0, 1)[..., None]
        strength = self.strength

        def draw(canvas, p):
            wave = math.sin(TAU * p)
            tiny = cv2.resize(canvas, small, interpolation=cv2.INTER_AREA)
            bright = tiny * np.clip((tiny.max(axis=2) - 110.0) / 145.0, 0, 1)[..., None]
            bloom = cv2.resize(cv2.GaussianBlur(bright, (0, 0), 3 * self.scale), (w, h), interpolation=cv2.INTER_LINEAR)
            amount = min(1.0, (0.38 + 0.22 * wave) * strength)
            canvas += (255.0 - canvas) * (bloom / 255.0) * amount
            gain = 0.045 * strength * wave
            canvas += ((255.0 - canvas) if gain > 0 else canvas) * gain
            canvas *= 1 - vignette * min(0.6, (0.22 - 0.1 * wave) * strength)
        return draw

    # ---------- 웹소설 특화 효과 (모두 p 의 주기가 1) ----------
    def _fireflies(self, rng):
        flies = []
        for _ in range(self._count(24)):
            radius = (1.4 + 1.6 * rng.random()) * self.scale
            flies.append(dict(
                x=rng.uniform(0.04, 0.96), y=rng.uniform(0.08, 0.96), core=dot_sprite(radius),
                glow=dot_sprite(radius * 6, core=0.0), ax=rng.uniform(0.03, 0.11), ay=rng.uniform(0.02, 0.07),
                fx=int(rng.integers(1, 3)), fy=int(rng.integers(1, 3)), px=rng.random(), py=rng.random(),
                blink=self._cycles(2.0) + int(rng.integers(0, 2)), phase=rng.random()))

        def draw(canvas, p):
            q = p % 1.0
            for f in flies:
                x = f["x"] + f["ax"] * math.sin(TAU * (f["fx"] * q + f["px"])) + 0.02 * math.sin(TAU * (3 * q + f["py"]))
                y = f["y"] + f["ay"] * math.cos(TAU * (f["fy"] * q + f["py"]))
                opacity = 0.15 + 0.85 * max(0.0, math.sin(TAU * (f["blink"] * q + f["phase"]))) ** 1.5
                px, py = x * self.width, y * self.height
                blit(canvas, f["glow"], (40, 235, 190), px, py, opacity * 0.7, additive=True)
                blit(canvas, f["core"], (160, 255, 250), px, py, opacity, additive=True)
        return draw

    def _falling(self, rng, sprites, colors, count, seconds, sway, spin_turns):
        """화면 위에서 아래로 떨어지며 흔들리는 조각(깃털/낙엽). 화면 밖에서 처음 위치로 돌아감."""
        items = []
        for i in range(self._count(count)):
            items.append(dict(
                x=rng.random(), y=rng.random(), sprite=sprites(rng), color=colors[i % len(colors)],
                n=self._cycles(seconds), sway=sway[0] + (sway[1] - sway[0]) * rng.random(), phase=rng.random(),
                m=int(rng.integers(1, 3)), angle=rng.uniform(0, 360), spin=int(rng.choice([-1, 1])) * spin_turns,
                flip=self._cycles(2.5), opacity=0.75 + 0.2 * rng.random()))
        return items

    def _feathers(self, rng):
        items = self._falling(rng, lambda r: feather_sprite((24 + 20 * r.random()) * self.scale),
                              [(255, 252, 250), (245, 240, 235)], 16, 7.0, (0.05, 0.11), 0)

        def draw(canvas, p):
            q = p % 1.0
            for f in items:
                wave = TAU * (f["m"] * q + f["phase"])
                y = ((f["y"] + f["n"] * q) % 1.0) * 1.24 - 0.12
                x = f["x"] + f["sway"] * math.sin(wave)
                # 흔들리는 방향으로 기울어지며 살랑거림
                angle = (60 if f["angle"] > 180 else -60) + 38 * math.cos(wave)
                sprite = rotate_sprite(f["sprite"], angle, 0.6 + 0.4 * abs(math.cos(wave / 2)))
                blit(canvas, sprite, f["color"], x * self.width, y * self.height, f["opacity"])
        return draw

    def _leaves(self, rng):
        items = self._falling(rng, lambda r: leaf_sprite((21 + 18 * r.random()) * self.scale),
                              [(36, 58, 196), (30, 112, 232), (28, 82, 214), (44, 150, 236)], 22, 4.5,
                              (0.03, 0.08), self._cycles(4.0))

        def draw(canvas, p):
            q = p % 1.0
            for f in items:
                y = ((f["y"] + f["n"] * q) % 1.0) * 1.2 - 0.1
                x = (f["x"] + q) % 1.0 * 1.2 - 0.1 + f["sway"] * math.sin(TAU * (f["m"] * q + f["phase"]))
                squash = 0.3 + 0.7 * abs(math.cos(TAU * (f["flip"] * q + f["phase"]) / 2))
                sprite = rotate_sprite(f["sprite"], f["angle"] + 360 * f["spin"] * q, squash)
                blit(canvas, sprite, f["color"], x * self.width, y * self.height, f["opacity"])
        return draw

    def _starlight(self, rng):
        w, h = self.width, self.height
        stars = []
        for i in range(self._count(46)):
            big = i % 5 == 0
            sprite = star_sprite(rng.uniform(5, 10) * self.scale) if big else dot_sprite(rng.uniform(0.8, 2.0) * self.scale)
            stars.append(dict(x=rng.random(), y=rng.random() * 0.85, sprite=sprite,
                              k=self._cycles(2.5) + int(rng.integers(0, 2)), phase=rng.random()))
        total = self._count(max(1.0, self.duration / 2))
        meteors = []
        for i in range(total):  # 유성마다 겹치지 않는 시간대를 배정 (처음과 끝에는 없음)
            meteors.append(dict(start=(i + 0.12 + 0.3 * rng.random()) / total,
                                span=min(0.5 / total, 0.9 / self.duration),
                                x=rng.uniform(0.55, 1.05), y=rng.uniform(0.02, 0.4)))

        def draw(canvas, p):
            q = p % 1.0
            for f in stars:
                wave = max(0.0, math.sin(TAU * (f["k"] * q + f["phase"])))
                blit(canvas, f["sprite"], (255, 244, 225), f["x"] * w, f["y"] * h, 0.2 + 0.8 * wave ** 2, additive=True)
            for m in meteors:
                u = (q - m["start"]) / m["span"]
                if not 0 < u < 1:
                    continue
                direction = np.float64([-0.84, 0.54])
                head = np.float64([m["x"] * w, m["y"] * h]) + direction * (0.95 * w * u)
                length = 0.34 * w * math.sin(math.pi * u) ** 0.5
                mask = np.zeros((h, w), np.uint8)
                for step in range(14, 0, -1):  # 꼬리: 머리에서 멀수록 가늘고 어둡게
                    a = head - direction * length * step / 14
                    b = head - direction * length * (step - 1) / 14
                    fade = 1 - (step - 1) / 14
                    cv2.line(mask, tuple(np.round(a * 16).astype(int).tolist()), tuple(np.round(b * 16).astype(int).tolist()),
                             int(255 * fade), max(1, round(2.6 * fade * self.scale)), cv2.LINE_AA, 4)
                core = mask.astype(np.float32) / 255.0
                envelope = math.sin(math.pi * u) ** 0.6
                screen(canvas, cv2.GaussianBlur(core, (0, 0), 3 * self.scale), (255, 200, 160), 2.2 * envelope)
                screen(canvas, core, (255, 250, 240), envelope)
                blit(canvas, star_sprite(11 * self.scale), (255, 250, 235), head[0], head[1], envelope, additive=True)
        return draw

    def _lensflare(self, rng):
        w, h = self.width, self.height
        ox, oy = 0.9 * w, 0.07 * h
        yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
        dist = np.sqrt((xx - ox) ** 2 + (yy - oy) ** 2)
        angle = np.arctan2(yy - oy, xx - ox)
        halo = 0.55 * np.exp(-(dist / (0.6 * w)) ** 2) + 0.65 * np.exp(-(dist / (0.17 * w)) ** 2)
        falloff = np.exp(-dist / (0.55 * h)) * np.clip(dist / (0.12 * w), 0, 1)
        amount = min(1.0, 0.7 * self.strength)
        # 광원에서 화면 가운데를 지나는 선 위의 플레어 원: (위치, 반지름, 색, 밝기)
        circles = [(t, bokeh_sprite(radius * self.scale), color, opacity) for t, radius, color, opacity in (
            (0.32, 16, (130, 200, 255), 0.28), (0.55, 7, (200, 255, 190), 0.38),
            (0.78, 30, (255, 190, 140), 0.17), (1.05, 12, (170, 150, 255), 0.30), (1.3, 46, (140, 210, 255), 0.11))]
        phase = rng.random() * TAU

        def draw(canvas, p):
            q = p % 1.0
            wave = math.sin(TAU * q)
            turn = 0.22 * wave
            rays = (0.5 + 0.5 * np.cos(9 * (angle + turn) + phase)) ** 6 + 0.6 * (0.5 + 0.5 * np.cos(17 * (angle - turn))) ** 10
            screen(canvas, halo + 0.34 * rays * falloff, (150, 215, 255), amount * (0.88 + 0.12 * wave))
            for t, sprite, color, opacity in circles:
                shift = t + 0.03 * wave
                blit(canvas, sprite, color, ox + (0.35 * w - ox) * shift, oy + (0.72 * h - oy) * shift,
                     opacity * amount * (0.8 + 0.2 * math.cos(TAU * (q + t))), additive=True)
        return draw

    def _slash(self, rng):
        w, h = self.width, self.height
        total = min(5, self._count(2))
        cuts = []
        for i in range(total):
            tilt = math.radians(rng.uniform(25, 52))
            side = 1 if i % 2 == 0 else -1
            direction = np.float64([math.cos(tilt) * side, math.sin(tilt)])
            center = np.float64([rng.uniform(0.4, 0.6) * w, rng.uniform(0.32, 0.68) * h])
            sparks = [(rng.random(), rng.uniform(-1, 1), rng.uniform(0.3, 1.0)) for _ in range(self._count(22))]
            cuts.append(dict(start=(i + 0.2 + 0.25 * rng.random()) / total, span=min(0.5 / total, 0.65 / self.duration),
                             a=center - direction * 0.72 * w, b=center + direction * 0.72 * w,
                             normal=np.float64([-direction[1], direction[0]]), sparks=sparks))
        ease = lambda v: 1 - (1 - min(1.0, max(0.0, v))) ** 3
        power = min(1.0, 0.65 + 0.35 * self.strength)
        thickness = 7.0 * self.scale * min(1.6, 0.6 + 0.4 * self.strength)

        def draw(canvas, p):
            q = p % 1.0
            for c in cuts:
                u = (q - c["start"]) / c["span"]
                if not 0 < u < 1:
                    continue
                head = c["a"] + (c["b"] - c["a"]) * ease(u / 0.28)
                tail = c["a"] + (c["b"] - c["a"]) * ease((u - 0.22) / 0.75)
                fade = min(1.0, u * 12) * (1 - max(0.0, (u - 0.35) / 0.65))
                middle = tail + (head - tail) * 0.6
                wide = c["normal"] * thickness * (1 - 0.5 * u)
                blade = np.round(np.float64([tail, middle + wide, head, middle - wide]) * 16).astype(np.int32)
                mask = np.zeros((h, w), np.uint8)
                cv2.fillPoly(mask, [blade], 255, cv2.LINE_AA, 4)
                core = mask.astype(np.float32) / 255.0
                screen(canvas, cv2.GaussianBlur(core, (0, 0), 9 * self.scale), (255, 170, 90), 2.6 * fade * power)
                screen(canvas, core, (255, 250, 240), fade * power)
                canvas += (255.0 - canvas) * (0.16 * power * max(0.0, 1 - abs(u - 0.2) / 0.2))  # 순간 섬광
                after = u - 0.18
                if after <= 0:
                    continue
                for along, across, speed in c["sparks"]:
                    origin = c["a"] + (c["b"] - c["a"]) * (0.15 + 0.7 * along)
                    pos = origin + c["normal"] * across * speed * after * 0.3 * w
                    pos[1] += 0.12 * h * after ** 2
                    blit(canvas, dot_sprite((1.2 + 2.2 * speed) * self.scale), (190, 230, 255), pos[0], pos[1],
                         power * (1 - u), additive=True)
        return draw

    def _blood(self, rng):
        w, h = self.width, self.height
        top = int(h * 0.42)
        rows = h - top
        layers = [(cloud_tile(rng, rows, max(8, int(w * 1.15)), 3, 4), 1, 0.11),
                  (cloud_tile(rng, rows, max(8, int(w * 0.75)), 2, 6), -1, 0.58)]
        y = np.linspace(0, 1, rows, dtype=np.float32)[:, None]
        rise = np.clip(y / 0.85, 0, 1) ** 1.6
        opacity = min(1.0, 0.75 * self.strength)
        color = np.float32([22, 6, 138])  # BGR 진홍
        motes = []
        for _ in range(self._count(48)):
            radius = (1.2 + 2.6 * rng.random() ** 2) * self.scale
            motes.append(dict(x=rng.random(), y=rng.random(), core=dot_sprite(radius), glow=dot_sprite(radius * 4, core=0.0),
                              n=self._cycles(4.0), sway=0.01 + 0.04 * rng.random(), phase=rng.random()))

        def draw(canvas, p):
            q = p % 1.0
            density = drift_clouds(layers, q, w, h)
            alpha = np.clip((0.35 + 0.65 * density) * rise * opacity * (0.92 + 0.08 * math.sin(TAU * q)), 0, 0.88)[..., None]
            canvas[top:] += (color - canvas[top:]) * alpha
            for f in motes:
                progress = (f["y"] + f["n"] * q) % 1.0
                x = f["x"] + f["sway"] * math.sin(TAU * (q + f["phase"] + progress))
                life = min(1.0, progress * 5) * (1 - progress) ** 0.8
                px, py = x * w, (1.05 - progress * 0.72) * h
                blit(canvas, f["glow"], (20, 0, 190), px, py, life * 0.7, additive=True)
                blit(canvas, f["core"], (60, 40, 255), px, py, life)
        return draw

    def _glitch(self, rng):
        w, h = self.width, self.height
        span = min(0.1, 0.34 / self.duration)  # 루프 중 짧은 순간에만 발생
        windows = [(0.22, span), (0.66, span * 0.7)]
        strength = self.strength
        count = max(2, round(6 * strength))
        steps = [[(dict(shift=rng.uniform(0.5, 1.0) * rng.choice([-1, 1]),
                        slices=[(rng.random(), rng.uniform(0.01, 0.07), rng.uniform(-1, 1)) for _ in range(count)],
                        noise=[rng.random() for _ in range(count)]))
                  for _ in range(8)] for _ in windows]
        columns = np.arange(w)

        def moved(pixels, offset):
            return pixels[:, np.clip(columns - offset, 0, w - 1)]

        def draw(canvas, p):
            q = p % 1.0
            for (start, length), frames in zip(windows, steps):
                u = (q - start) / length
                if not 0 <= u < 1:
                    continue
                f = frames[int(u * length * self.duration * 16) % len(frames)]
                shift = int(round(f["shift"] * 0.022 * w * min(2.5, strength)))
                for y0, height, offset in f["slices"]:  # 수평으로 어긋난 조각
                    top = int(y0 * h)
                    band = slice(top, min(h, top + max(2, int(height * h))))
                    canvas[band] = moved(canvas[band], int(offset * 0.08 * w * min(2.0, strength)))
                # RGB 색수차
                canvas[..., 0] = moved(canvas[..., 0], shift)
                canvas[..., 2] = moved(canvas[..., 2], -shift)
                gap = max(3, round(3 * self.scale))
                for row in range(max(1, gap // 3)):
                    canvas[row::gap] *= 1 - min(0.45, 0.22 * strength)
                for y in f["noise"]:
                    top = int(y * (h - 1))
                    canvas[top:top + max(1, round(self.scale))] += (255.0 - canvas[top:top + max(1, round(self.scale))]) * min(0.7, 0.35 * strength)
        return draw


# ---------- 제목 / 로고 오버레이 ----------
def load_overlay(path, width, height):
    """overlay.py 가 만든 투명 PNG → (BGR 색 × 알파, 1 - 알파)."""
    with Image.open(path) as opened:
        rgba = np.asarray(opened.convert("RGBA"), dtype=np.float32)
    if rgba.shape[:2] != (height, width):
        raise ValueError("오버레이 크기가 출력 해상도와 다릅니다.")
    alpha = rgba[..., 3:] / 255.0
    return rgba[..., 2::-1] * alpha, 1 - alpha


# ---------- 렌더링 ----------
def render(args):
    params = json.loads(args.params)
    width, height = int(params["width"]), int(params["height"])
    fps, duration = int(params["fps"]), float(params["duration"])
    motion, effects, intensity = params["motion"], params["effects"], params["intensity"]
    if motion not in MOTIONS or intensity not in INTENSITY or any(e not in EFFECTS for e in effects):
        raise ValueError("알 수 없는 모션/효과 설정입니다.")
    total = max(1, round(fps * duration))
    strength = clean_motion_strength(params.get("motionStrength"))

    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    with Image.open(args.input) as opened:
        camera = Camera(opened.convert("RGB"), params["crop"], width, height, motion, params.get("color"), strength)
    end_camera = None
    if args.end_input:  # 끝 이미지에도 같은 카메라 모션 적용
        with Image.open(args.end_input) as opened:
            end_camera = Camera(opened.convert("RGB"), cover_crop(*opened.size), width, height, motion,
                                params.get("color"), strength)
    layers = Effects(effects, intensity, width, height, duration,
                     params.get("effectStrengths"), params.get("effectRegion"), params.get("effectRegions"))
    overlay = load_overlay(args.overlay, width, height) if args.overlay else None

    if args.lossless:  # GIF 원본용: 색 변환 오차가 없는 무손실 RGB
        codec = LOSSLESS_CODEC
    else:
        codec = ["-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p",
                 "-c:v", "libx264", "-preset", "medium", "-crf", "16",
                 "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
                 "-movflags", "+faststart"]

    def frames():
        for index in range(total):
            p = index / total
            frame = transition_frame(camera, end_camera, args.transition, p)
            frame = layers.apply(frame, p)
            if overlay:  # 효과 위에 올려 제목이 가려지지 않게
                frame = (frame * overlay[1] + overlay[0] + 0.5).astype(np.uint8)
            yield frame

    encode(args.output, width, height, fps, codec, frames())


def encode(output, width, height, fps, codec, frames):
    """BGR 프레임들을 FFmpeg 파이프로 인코딩."""
    encoder = None
    with tempfile.TemporaryFile() as log:
        try:
            encoder = subprocess.Popen(
                ["ffmpeg", "-hide_banner", "-loglevel", "error",
                 "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
                 *codec, "-an", "-y", output],
                stdin=subprocess.PIPE, stderr=log,
            )
            try:
                for frame in frames:
                    encoder.stdin.write(frame.tobytes())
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


# ---------- 영상 연출 ----------
def apply_video(args):
    params = json.loads(args.params)
    motion, effects, intensity = params["motion"], params["effects"], params["intensity"]
    if motion not in MOTIONS or intensity not in INTENSITY or any(e not in EFFECTS for e in effects):
        raise ValueError("알 수 없는 모션/효과 설정입니다.")

    # 헤더의 프레임 수는 부정확할 수 있어 먼저 한 번 세고, 그 값으로 진행률 p 를 계산
    capture = cv2.VideoCapture(args.input)
    try:
        fps = capture.get(cv2.CAP_PROP_FPS)
        width = int(capture.get(cv2.CAP_PROP_FRAME_WIDTH))
        height = int(capture.get(cv2.CAP_PROP_FRAME_HEIGHT))
        total = 0
        while capture.grab():
            total += 1
    finally:
        capture.release()
    if not total or not fps > 0:
        raise ValueError("입력 영상에서 프레임이나 FPS 를 읽지 못했습니다.")

    camera = VideoCamera(width, height, motion, clean_motion_strength(params.get("motionStrength")))
    layers = Effects(effects, intensity, width, height, total / fps,
                     params.get("effectStrengths"), params.get("effectRegion"), params.get("effectRegions"))
    capture = cv2.VideoCapture(args.input)

    def frames():
        for index in range(total):
            ok, frame = capture.read()
            if not ok:
                raise RuntimeError("입력 영상을 끝까지 읽지 못했습니다.")
            p = index / total
            yield layers.apply(camera.apply(frame, p), p)

    try:
        encode(args.output, width, height, fps, LOSSLESS_CODEC, frames())
    finally:
        capture.release()


def main():
    parser = argparse.ArgumentParser(description="이미지 모션 표지")
    parser.add_argument("command", choices=["normalize", "render", "apply-video"])
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--params")
    parser.add_argument("--lossless", action="store_true")
    parser.add_argument("--end-input")
    parser.add_argument("--overlay")
    parser.add_argument("--keep-alpha", action="store_true")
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
            normalize(args.input, tmp_output, args.keep_alpha)
        elif args.command == "apply-video":
            apply_video(args)
        else:
            render(args)
        os.replace(tmp_output, orig_output)
    except BaseException as error:  # 실패 시 임시 파일만 정리 (기존 출력 파일 보존)
        if isinstance(error, UnidentifiedImageError):  # 내부 경로가 노출되지 않게
            error = ValueError("이미지 파일을 읽을 수 없습니다 (손상되었거나 지원하지 않는 형식).")
        if os.path.exists(tmp_output):
            os.remove(tmp_output)
        message = str(error) if isinstance(error, ValueError) else f"{type(error).__name__}: {error}"
        label = "영상 연출 실패" if args.command == "apply-video" else "이미지 처리 실패"
        print(f"{label}: {message}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
