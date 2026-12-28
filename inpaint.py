"""워터마크 AI 복원: 영상의 지정 영역을 LaMa 또는 OpenCV Telea 로 지웁니다.

python inpaint.py --input in.mp4 --output out.mp4 --mode lama --boxes '[{"x":0,"y":0,"w":10,"h":10}]'
좌표는 입력 영상의 픽셀 기준입니다.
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

DILATE = 4        # 워터마크 가장자리 잔상 제거용 팽창 (px)
FEATHER = 2       # 합성 경계를 부드럽게 (px)
PADDING = 72      # LaMa 에 함께 보여줄 주변 문맥 (px)
MIN_ROI = 128


def parse_boxes(text, width, height):
    data = json.loads(text)
    if not isinstance(data, list):
        raise ValueError("--boxes 는 JSON 배열이어야 합니다.")
    boxes = []
    for item in data:
        x, y, w, h = (float(item[key]) for key in ("x", "y", "w", "h"))
        x0, y0 = max(0, math.floor(x)), max(0, math.floor(y))
        x1, y1 = min(width, math.ceil(x + w)), min(height, math.ceil(y + h))
        if x1 > x0 and y1 > y0:
            boxes.append((x0, y0, x1, y1))
    if not boxes:
        raise ValueError("영상 안에 유효한 워터마크 영역이 없습니다.")
    return boxes


def box_mask(boxes, width, height, grow):
    mask = np.zeros((height, width), np.uint8)
    for x0, y0, x1, y1 in boxes:
        mask[max(0, y0 - grow):min(height, y1 + grow), max(0, x0 - grow):min(width, x1 + grow)] = 255
    return mask


def group_boxes(boxes):
    """겹치거나 가까운(간격이 PADDING 이하) 박스를 하나의 그룹으로 묶음."""
    groups = [(box, [box]) for box in boxes]
    merged = True
    while merged:
        merged = False
        for i in range(len(groups)):
            for j in range(i + 1, len(groups)):
                a, b = groups[i][0], groups[j][0]
                if (a[0] - PADDING <= b[2] and b[0] - PADDING <= a[2]
                        and a[1] - PADDING <= b[3] and b[1] - PADDING <= a[3]):
                    union = (min(a[0], b[0]), min(a[1], b[1]), max(a[2], b[2]), max(a[3], b[3]))
                    groups[i] = (union, groups[i][1] + groups[j][1])
                    del groups[j]
                    merged = True
                    break
            if merged:
                break
    return groups


def roi_span(lo, hi, limit):
    """[lo, hi] 를 여백 포함, 최소 128, 8의 배수 길이로 넓히고 프레임 안으로 이동."""
    size = max(MIN_ROI, hi - lo + PADDING * 2)
    size = min(limit, (size + 7) // 8 * 8)
    start = min(max(0, (lo + hi - size) // 2), limit - size)
    return start, start + size


def build_regions(boxes, width, height):
    # 모델에는 모든 워터마크를 가려서 보여줌 (옆 워터마크를 문맥으로 베끼지 않도록)
    full_mask = box_mask(boxes, width, height, DILATE + FEATHER)
    regions = []
    for (x0, y0, x1, y1), members in group_boxes(boxes):
        rx0, rx1 = roi_span(x0, x1, width)
        ry0, ry1 = roi_span(y0, y1, height)
        hard = box_mask(members, width, height, DILATE)
        soft = box_mask(members, width, height, DILATE + FEATHER)
        soft = cv2.GaussianBlur(soft, (FEATHER * 2 + 1, FEATHER * 2 + 1), 0)
        alpha = np.maximum(hard, soft)[ry0:ry1, rx0:rx1].astype(np.float32)[..., None] / 255.0
        regions.append(((ry0, ry1, rx0, rx1), full_mask[ry0:ry1, rx0:rx1], alpha))
    return regions


def make_lama(boxes, width, height):
    import torch
    from PIL import Image
    from simple_lama_inpainting import SimpleLama

    full_mask = box_mask(boxes, width, height, DILATE + FEATHER)
    if np.all(full_mask == 255):
        raise ValueError("워터마크 영역이 화면 전체를 덮어 복원할 주변 픽셀이 없습니다. 박스 크기나 크롭을 조정해 주세요.")

    lama = SimpleLama(device=torch.device("cuda" if torch.cuda.is_available() else "cpu"))
    regions = [(rect, Image.fromarray(mask), alpha) for rect, mask, alpha in build_regions(boxes, width, height)]

    def restore(frame):
        out = frame.copy()
        for (y0, y1, x0, x1), mask, alpha in regions:
            patch = frame[y0:y1, x0:x1]
            result = lama(Image.fromarray(cv2.cvtColor(patch, cv2.COLOR_BGR2RGB)), mask)
            # SimpleLama 는 8의 배수로 패딩하므로 ROI 크기에 맞춰 잘라냄
            fixed = cv2.cvtColor(np.asarray(result), cv2.COLOR_RGB2BGR)[: y1 - y0, : x1 - x0]
            blended = fixed * alpha + out[y0:y1, x0:x1] * (1.0 - alpha)
            out[y0:y1, x0:x1] = np.clip(blended + 0.5, 0, 255).astype(np.uint8)
        return out

    return restore


def make_telea(boxes, width, height):
    mask = box_mask(boxes, width, height, DILATE)
    if np.all(mask == 255):
        raise ValueError("워터마크 영역이 화면 전체를 덮어 복원할 주변 픽셀이 없습니다. 박스 크기나 크롭을 조정해 주세요.")
    return lambda frame: cv2.inpaint(frame, mask, 5, cv2.INPAINT_TELEA)


def run(args, tmp_output):
    capture = cv2.VideoCapture(args.input)
    encoder = None
    with tempfile.TemporaryFile() as log:
        try:
            if not capture.isOpened():
                raise RuntimeError("입력 영상을 열 수 없습니다.")
            fps = capture.get(cv2.CAP_PROP_FPS)
            ok, frame = capture.read()
            if not ok or not fps > 0:
                raise RuntimeError("입력 영상에서 프레임이나 FPS 를 읽지 못했습니다.")
            height, width = frame.shape[:2]
            boxes = parse_boxes(args.boxes, width, height)
            restore = (make_lama if args.mode == "lama" else make_telea)(boxes, width, height)

            # GIF 팔레트 단계까지 색 손실이 없도록 무손실 RGB 로 저장
            encoder = subprocess.Popen(
                ["ffmpeg", "-hide_banner", "-loglevel", "error",
                 "-f", "rawvideo", "-pix_fmt", "bgr24", "-s", f"{width}x{height}", "-r", str(fps), "-i", "-",
                 "-c:v", "libx264rgb", "-preset", "ultrafast", "-crf", "0", "-pix_fmt", "bgr24",
                 "-an", "-y", tmp_output],
                stdin=subprocess.PIPE, stderr=log,
            )
            try:
                while ok:
                    if frame.shape[:2] != (height, width) or frame.ndim != 3 or frame.shape[2] != 3:
                        raise RuntimeError("프레임 해상도 또는 채널 형식이 일치하지 않습니다.")
                    encoder.stdin.write(restore(frame).tobytes())
                    ok, frame = capture.read()
                encoder.stdin.close()
            except OSError:
                pass  # FFmpeg 가 먼저 종료된 경우 아래에서 stderr 보고
            if encoder.wait() != 0:
                log.seek(0)
                raise RuntimeError("FFmpeg 인코딩 실패: " + log.read().decode("utf-8", "replace")[-2000:])
        finally:
            capture.release()
            if encoder and encoder.poll() is None:
                encoder.kill()
                encoder.wait()


def main():
    parser = argparse.ArgumentParser(description="워터마크 AI 복원")
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--mode", choices=["lama", "telea"], default="lama")
    parser.add_argument("--boxes", required=True)
    args = parser.parse_args()
    if os.path.abspath(args.input) == os.path.abspath(args.output):
        print("입력과 출력 파일이 같습니다.", file=sys.stderr)
        return 1
    out_dir = os.path.dirname(os.path.abspath(args.output)) or "."
    fd, tmp_output = tempfile.mkstemp(prefix=".inpaint_tmp_", suffix=os.path.splitext(args.output)[1] or ".mp4", dir=out_dir)
    os.close(fd)
    try:
        run(args, tmp_output)
        os.replace(tmp_output, args.output)
    except BaseException as error:  # 실패 시 임시 파일만 정리 (기존 출력 파일 보존)
        if os.path.exists(tmp_output):
            os.remove(tmp_output)
        print(f"워터마크 복원 실패: {type(error).__name__}: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
