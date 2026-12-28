"""노벨GIF - 내 PC 로컬 AI 영상 생성 (LTX-Video, 이미지 → 영상).

진행 상황은 표준 출력에 "PROGRESS <0~100> <안내 문구>" 형식으로 알립니다 (server.js 가 읽음).
"""
import argparse
import importlib.util
import os
import subprocess
import sys
import uuid

MODELS = {"ltx": "Lightricks/LTX-Video"}
FPS = 24
STEPS = 40
# 해상도 → (생성 크기, 저장 크기). 생성 크기는 LTX 조건에 맞는 32의 배수
SIZES = {
    "480": ((480, 704), (480, 704)),
    "720": ((704, 1056), (720, 1080)),
    "1080": ((704, 1056), (1080, 1620)),
}
NOT_INSTALLED = "로컬 AI 패키지가 설치되지 않았습니다. 로컬AI_설치하기.bat을 실행해 주세요."


def progress(percent, message):
    print(f"PROGRESS {percent} {message}", flush=True)


def fail(message):
    print(message, file=sys.stderr, flush=True)
    sys.exit(1)


def num_frames(seconds):
    """LTX 는 8k+1 프레임만 지원."""
    return round(seconds * FPS / 8) * 8 + 1


def save_video(frames, output, size):
    """PIL 프레임을 한 장씩 FFmpeg 로 스트리밍해 H.264 MP4 로 저장 (임시 파일에 만든 뒤 교체)."""
    import tempfile
    width, height = frames[0].size
    out_w, out_h = size
    tmp = f"{output}.{uuid.uuid4().hex}.tmp.mp4"
    command = [
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{width}x{height}", "-r", str(FPS), "-i", "pipe:0",
        "-vf", f"scale={out_w}:{out_h}:force_original_aspect_ratio=increase:flags=lanczos,crop={out_w}:{out_h},setsar=1",
        "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "18",
        "-pix_fmt", "yuv420p", "-movflags", "+faststart", tmp,
    ]
    encoder = None
    with tempfile.TemporaryFile() as log:
        try:
            encoder = subprocess.Popen(command, stdin=subprocess.PIPE, stderr=log)
            try:
                for frame in frames:
                    encoder.stdin.write(frame.convert("RGB").tobytes())
                encoder.stdin.close()
            except OSError:
                pass
            if encoder.wait() != 0:
                log.seek(0)
                raise RuntimeError("FFmpeg 저장 실패: " + log.read().decode("utf-8", "replace")[-500:])
            os.replace(tmp, output)
        finally:
            if encoder and encoder.poll() is None:
                encoder.kill()
                encoder.wait()
            if os.path.exists(tmp):
                os.remove(tmp)


def generate(args):
    required = ("torch", "diffusers", "transformers", "accelerate", "safetensors", "sentencepiece")
    if any(importlib.util.find_spec(name) is None for name in required):
        fail(NOT_INSTALLED)

    import torch
    from PIL import Image, ImageOps

    if not torch.cuda.is_available():
        fail("로컬 AI 는 NVIDIA GPU 와 CUDA 버전 PyTorch 가 필요합니다. 로컬AI_설치하기.bat 안내를 확인해 주세요.")
    try:
        from diffusers import LTXImageToVideoPipeline
    except ImportError as error:
        fail(f"{NOT_INSTALLED} ({error})")

    (width, height), output_size = SIZES[args.resolution]
    with Image.open(args.input) as source:
        image = ImageOps.fit(source.convert("RGB"), (width, height), Image.LANCZOS)

    progress(3, "AI 모델 불러오는 중… (처음 한 번은 약 30GB 를 내려받아 오래 걸립니다)")
    pipe = LTXImageToVideoPipeline.from_pretrained(MODELS[args.model], torch_dtype=torch.bfloat16)
    # 일부 transformers 버전에서 T5 입력 임베딩 연결이 풀리면 프롬프트가 무시되므로 다시 연결
    encoder = pipe.text_encoder
    if encoder.encoder.embed_tokens.weight is not encoder.shared.weight:
        encoder.encoder.embed_tokens = encoder.shared
    pipe.enable_model_cpu_offload()
    pipe.vae.enable_tiling()

    def on_step(_pipe, step, _timestep, values):
        progress(10 + round((step + 1) / STEPS * 75), f"영상 생성 중… {step + 1}/{STEPS} 단계")
        return values

    progress(10, "영상 생성 시작…")
    frames = pipe(
        image=image,
        prompt=args.prompt,
        negative_prompt=args.negative or None,
        width=width,
        height=height,
        num_frames=num_frames(args.duration),
        frame_rate=FPS,
        num_inference_steps=STEPS,
        decode_timestep=0.05,
        decode_noise_scale=0.025,
        callback_on_step_end=on_step,
    ).frames[0]

    progress(90, "MP4 로 저장 중…")
    save_video(frames, args.output, output_size)
    progress(95, "저장 완료")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--prompt", required=True)
    parser.add_argument("--negative", default="")
    parser.add_argument("--duration", type=float, default=4)
    parser.add_argument("--resolution", choices=list(SIZES), default="480")
    parser.add_argument("--model", choices=list(MODELS), default="ltx")
    args = parser.parse_args()
    try:
        generate(args)
    except Exception as error:  # 마지막 줄이 화면의 오류 문구가 됨
        if "out of memory" in str(error).lower():
            fail("GPU 메모리(VRAM)가 부족합니다. 해상도를 480p 로 낮추거나 다른 GPU 프로그램을 종료해 주세요.")
        import traceback
        traceback.print_exc()
        fail("로컬 AI 생성 실패: " + " ".join(str(error).split())[:400])


if __name__ == "__main__":
    main()
