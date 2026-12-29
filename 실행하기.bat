@echo off
setlocal EnableExtensions
chcp 65001 >nul
title 노벨GIF

set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
cd /d "%APP_DIR%" || goto cd_failed

set "STATE_DIR=%LOCALAPPDATA%\novelpia-gif-maker"
set "SETUP_MARK=%STATE_DIR%\setup_v1.4.ok"

rem 2회차 실행부터는 설치 완료 표시가 있으면 0.1초 만에 바로 실행
if not exist "%SETUP_MARK%" goto first_check
if not exist "%APP_DIR%\node_modules\express" goto first_check
where node >nul 2>nul
if errorlevel 1 goto first_check
where ffmpeg >nul 2>nul
if errorlevel 1 goto first_check
goto run

:first_check
echo ========================================================
echo  노벨GIF 최초 실행 환경 점검 중...
echo ========================================================

set "MISSING_NODE=0"
set "MISSING_FFMPEG=0"
set "MISSING_PYTHON=0"
set "MISSING_LIST="

node -v >nul 2>nul
if errorlevel 1 set "MISSING_NODE=1" & set "MISSING_LIST=%MISSING_LIST% Node.js"
ffmpeg -version >nul 2>nul
if errorlevel 1 set "MISSING_FFMPEG=1" & set "MISSING_LIST=%MISSING_LIST% FFmpeg"
ffprobe -version >nul 2>nul
if errorlevel 1 if "%MISSING_FFMPEG%"=="0" set "MISSING_FFMPEG=1" & set "MISSING_LIST=%MISSING_LIST% FFmpeg"
python --version >nul 2>nul
if errorlevel 1 set "MISSING_PYTHON=1" & set "MISSING_LIST=%MISSING_LIST% Python"

if "%MISSING_LIST%"=="" goto check_node_pkg

echo.
echo [안내] 다음 필수 프로그램이 설치되어 있지 않습니다:%MISSING_LIST%
where winget >nul 2>nul
if errorlevel 1 goto no_winget

set "ANS_SYS="
set /p "ANS_SYS=자동으로 다운로드하여 설치할까요? (Y/N): "
if /i not "%ANS_SYS%"=="Y" goto sys_cancelled

if "%MISSING_NODE%"=="1" (
  echo [설치 중] Node.js LTS...
  winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
)
if "%MISSING_FFMPEG%"=="1" (
  echo [설치 중] FFmpeg...
  winget install --id Gyan.FFmpeg -e --accept-package-agreements --accept-source-agreements
)
if "%MISSING_PYTHON%"=="1" (
  echo [설치 중] Python 3.10...
  winget install --id Python.Python.3.10 -e --accept-package-agreements --accept-source-agreements
)
echo.
echo ========================================================
echo  프로그램 설치가 끝났습니다!
echo  Windows 환경변수 반영을 위해 이 창을 닫고
echo  [실행하기.bat] 을 한 번 더 더블클릭해 주세요.
echo ========================================================
pause
exit /b 0

:no_winget
echo [오류] Windows 자동 설치 도구(winget)를 찾을 수 없습니다.
echo README.md 를 참고해 필요한 프로그램을 설치한 뒤 다시 실행해 주세요.
pause
exit /b 1

:check_node_pkg
node -e "require('express');require('multer')" >nul 2>nul
if not errorlevel 1 goto check_python_pkg

echo [1/2] 웹 앱 필수 패키지를 설치합니다...
if exist "%APP_DIR%\package-lock.json" (
  call npm ci --no-audit --no-fund
) else (
  call npm install --no-audit --no-fund
)
node -e "require('express');require('multer')" >nul 2>nul
if not errorlevel 1 goto check_python_pkg

rem Google 드라이브 등 가상 드라이브 쓰기 오류 시 로컬 임시 폴더에서 설치 후 복사
echo 다른 방법으로 다시 설치합니다...
set "TMP_INSTALL=%STATE_DIR%\install_%RANDOM%_%RANDOM%"
if not exist "%STATE_DIR%" mkdir "%STATE_DIR%"
mkdir "%TMP_INSTALL%" || goto install_failed
copy /y "%APP_DIR%\package.json" "%TMP_INSTALL%\package.json" >nul || goto cleanup_failed
if exist "%APP_DIR%\package-lock.json" copy /y "%APP_DIR%\package-lock.json" "%TMP_INSTALL%\package-lock.json" >nul || goto cleanup_failed

pushd "%TMP_INSTALL%" || goto cleanup_failed
if exist "package-lock.json" (
  call npm ci --no-audit --no-fund
) else (
  call npm install --no-audit --no-fund
)
set "NPM_ERR=%ERRORLEVEL%"
popd
if not "%NPM_ERR%"=="0" goto cleanup_failed

if exist "%APP_DIR%\node_modules" rmdir /s /q "%APP_DIR%\node_modules"
robocopy "%TMP_INSTALL%\node_modules" "%APP_DIR%\node_modules" /E /R:5 /W:2 /NFL /NDL /NJH /NJS /NP >nul
if errorlevel 8 goto cleanup_failed
rmdir /s /q "%TMP_INSTALL%" >nul 2>nul

node -e "require('express');require('multer')" >nul 2>nul
if errorlevel 1 goto install_failed

:check_python_pkg
python -c "import cv2, PIL, numpy, torch, simple_lama_inpainting" >nul 2>nul
if not errorlevel 1 goto check_gpu_upgrade

echo.
echo [2/2] AI 워터마크 정밀 복원(LaMa) 및 2D 모션 패키지가 아직 설치되지 않았습니다.
set "ANS_AI="
set /p "ANS_AI=자동으로 설치할까요? (Y: 설치 / N: 기본 기능만 실행): "
if /i not "%ANS_AI%"=="Y" goto mark_done

echo Python 기본 패키지(OpenCV, Pillow, NumPy)를 설치합니다...
python -m pip install --upgrade opencv-python pillow numpy
where nvidia-smi >nul 2>nul
if errorlevel 1 goto install_torch_cpu

echo NVIDIA GPU 가 감지되었습니다. 고속 GPU 가속용 PyTorch(CUDA)를 설치합니다...
python -m pip install --upgrade --force-reinstall torch --index-url https://download.pytorch.org/whl/cu128
if not errorlevel 1 goto install_lama
python -m pip install --upgrade --force-reinstall torch --index-url https://download.pytorch.org/whl/cu126
if not errorlevel 1 goto install_lama
echo CUDA 설치에 실패해 일반 CPU 버전으로 설치합니다...

:install_torch_cpu
echo PyTorch(CPU 버전)를 설치합니다...
python -m pip install --upgrade torch

:install_lama
echo LaMa AI 워터마크 복원 엔진을 설치합니다...
python -m pip install --no-deps simple-lama-inpainting
goto mark_done

:check_gpu_upgrade
rem NVIDIA GPU 가 있는데 기존에 CPU 버전 PyTorch 가 깔려 있는 경우 고속 GPU 버전으로 자동 업그레이드 제안
where nvidia-smi >nul 2>nul
if errorlevel 1 goto mark_done
python -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" >nul 2>nul
if not errorlevel 1 goto mark_done

echo.
echo [안내] NVIDIA GPU 가 감지되었지만, 현재 PyTorch 가 CPU 버전으로 설치되어 있습니다.
echo        GPU 가속 버전(CUDA)으로 업그레이드하면 AI 워터마크 복원이 5배 이상 빨라집니다.
set "ANS_GPU="
set /p "ANS_GPU=고속 GPU 가속 버전으로 지금 자동 업그레이드할까요? (Y/N): "
if /i not "%ANS_GPU%"=="Y" goto mark_done

echo GPU 가속용 PyTorch(CUDA)를 설치합니다 (약 2.5GB, 1~3분 소요)...
python -m pip install --upgrade --force-reinstall torch --index-url https://download.pytorch.org/whl/cu128
if not errorlevel 1 goto mark_done
python -m pip install --upgrade --force-reinstall torch --index-url https://download.pytorch.org/whl/cu126

:mark_done
rem 다음 실행부터는 점검을 건너뛰도록 완료 표시 저장
if not exist "%STATE_DIR%" mkdir "%STATE_DIR%"
echo ok > "%SETUP_MARK%"

:run
rem 전용 노벨GIF 아이콘이 적용된 바로가기(노벨GIF.lnk)가 없으면 자동 생성
if exist "%APP_DIR%\노벨GIF.lnk" goto after_shortcut
if not exist "%APP_DIR%\public\novelgif.ico" goto after_shortcut
powershell -NoProfile -Command "$d = $env:APP_DIR; $s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $d '노벨GIF.lnk')); $s.TargetPath = (Join-Path $d '실행하기.bat'); $s.WorkingDirectory = $d; $s.IconLocation = (Join-Path $d 'public\novelgif.ico') + ',0'; $s.Description = '노벨GIF 실행'; $s.Save()" >nul 2>nul
:after_shortcut
rem 이미 켜져 있는 이전 버전 노벨GIF 가 있으면 안전하게 종료 후 재시작
powershell -NoProfile -Command "try { $h = Invoke-RestMethod -Uri 'http://127.0.0.1:3456/api/health' -TimeoutSec 1; if ($h.app -eq 'novelpia-gif-maker') { Get-NetTCPConnection -LocalPort 3456 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }; Start-Sleep -Milliseconds 400 } } catch {}" >nul 2>nul
set OPEN_BROWSER=1
rem 괄호 블록은 cmd 가 통째로 읽어 두므로, 실행 중 업데이트로 이 파일이 바뀌어도 안전합니다.
rem 종료 코드 75 = 자동 업데이트 후 새 창에서 다시 실행되었으므로 이 창은 닫음
(
  node "%APP_DIR%\server.js"
  if errorlevel 75 if not errorlevel 76 exit /b 0
  if errorlevel 1 if not exist "%APP_DIR%\node_modules\express" if exist "%SETUP_MARK%" del /f /q "%SETUP_MARK%" >nul 2>nul
  pause
  exit /b
)

:cd_failed
echo [오류] 프로그램 폴더로 이동할 수 없습니다: %APP_DIR%
pause
exit /b 1

:sys_cancelled
echo [안내] 필수 프로그램이 설치되지 않아 실행을 중단합니다.
pause
exit /b 1

:cleanup_failed
if defined TMP_INSTALL if exist "%TMP_INSTALL%" rmdir /s /q "%TMP_INSTALL%" >nul 2>nul

:install_failed
echo [오류] 설치에 실패했습니다. 인터넷 연결을 확인하고 다시 실행해 주세요.
pause
exit /b 1
