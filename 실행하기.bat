@echo off
setlocal
chcp 65001 >nul
title 노벨피아 GIF 메이커

set "APP_DIR=%~dp0"
if "%APP_DIR:~-1%"=="\" set "APP_DIR=%APP_DIR:~0,-1%"
cd /d "%APP_DIR%" || goto cd_failed

where node >nul 2>nul
if errorlevel 1 goto no_node
where ffmpeg >nul 2>nul
if errorlevel 1 goto no_ffmpeg
where ffprobe >nul 2>nul
if errorlevel 1 goto no_ffmpeg

node -e "require('express');require('multer')" >nul 2>nul
if not errorlevel 1 goto run

echo 처음 실행이라 필요한 파일을 설치합니다. 잠시만 기다려 주세요...
if exist "%APP_DIR%\package-lock.json" (
  call npm ci --no-audit --no-fund
) else (
  call npm install --no-audit --no-fund
)
if not errorlevel 1 (
  node -e "require('express');require('multer')" >nul 2>nul
  if not errorlevel 1 goto run
)

rem Google 드라이브 같은 가상 드라이브에서는 npm 이 파일 쓰기에 실패할 수 있음
rem 내 PC 임시 폴더에 먼저 설치한 뒤 이 폴더로 복사함
echo 다른 방법으로 다시 설치합니다...
set "TMP_INSTALL=%LOCALAPPDATA%\novelpia-gif-maker\install_%RANDOM%_%RANDOM%"
mkdir "%TMP_INSTALL%" || goto install_failed
copy /y "%APP_DIR%\package.json" "%TMP_INSTALL%\package.json" >nul || goto cleanup_failed
if exist "%APP_DIR%\package-lock.json" (
  copy /y "%APP_DIR%\package-lock.json" "%TMP_INSTALL%\package-lock.json" >nul || goto cleanup_failed
)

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

:run
set OPEN_BROWSER=1
node "%APP_DIR%\server.js"
pause
exit /b

:cd_failed
echo [오류] 프로그램 폴더로 이동할 수 없습니다: %APP_DIR%
pause
exit /b 1

:no_node
echo [오류] Node.js 가 설치되어 있지 않습니다. https://nodejs.org 에서 설치해 주세요.
pause
exit /b 1

:no_ffmpeg
echo [오류] FFmpeg 를 찾을 수 없습니다. README.md 의 설치 방법을 확인해 주세요.
pause
exit /b 1

:cleanup_failed
if defined TMP_INSTALL if exist "%TMP_INSTALL%" rmdir /s /q "%TMP_INSTALL%" >nul 2>nul

:install_failed
echo [오류] 설치에 실패했습니다. 인터넷 연결을 확인하고 다시 실행해 주세요.
pause
exit /b 1
