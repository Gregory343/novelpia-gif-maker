@echo off
setlocal EnableExtensions
chcp 65001 >nul
title 노벨GIF - 로컬 AI 설치

echo ========================================================
echo  노벨GIF 로컬 AI 영상 생성 패키지 설치
echo  - NVIDIA GPU (VRAM 12GB 권장), RAM 32GB 권장
echo  - 첫 영상을 만들 때 AI 모델 약 30GB 를 추가로 내려받습니다
echo ========================================================
echo.

where python >nul 2>nul
if errorlevel 1 goto no_python
where nvidia-smi >nul 2>nul
if errorlevel 1 goto no_gpu

python -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" >nul 2>nul
if not errorlevel 1 goto install_packages

echo [1/2] GPU 가속용 PyTorch(CUDA)를 설치합니다 (약 2.5GB)...
python -m pip install --upgrade --force-reinstall torch --index-url https://download.pytorch.org/whl/cu128
if not errorlevel 1 goto install_packages
python -m pip install --upgrade --force-reinstall torch --index-url https://download.pytorch.org/whl/cu126
if errorlevel 1 goto failed

:install_packages
echo [2/2] 로컬 AI 패키지를 설치합니다...
python -m pip install "diffusers>=0.32" transformers accelerate sentencepiece safetensors imageio imageio-ffmpeg protobuf
if errorlevel 1 goto failed
python -c "import torch, accelerate, sentencepiece; from diffusers import LTXImageToVideoPipeline; from transformers import T5EncoderModel; assert torch.cuda.is_available()"
if errorlevel 1 goto failed

echo.
echo ========================================================
echo  설치가 끝났습니다!
echo  노벨GIF 를 다시 열고 [AI 프롬프트 생성] 탭에서
echo  "내 PC 무료 로컬 AI" 를 선택해 주세요.
echo ========================================================
pause
exit /b 0

:no_python
echo [오류] Python 이 없습니다. 먼저 실행하기.bat 을 실행해 Python 을 설치해 주세요.
pause
exit /b 1

:no_gpu
echo [오류] NVIDIA GPU 를 찾을 수 없어 로컬 AI 를 사용할 수 없습니다.
echo        대신 외부 AI API (fal.ai) 방식을 사용해 주세요.
pause
exit /b 1

:failed
echo.
echo [오류] 설치에 실패했습니다. 위의 메시지와 인터넷 연결, 디스크 여유 공간을 확인해 주세요.
pause
exit /b 1
