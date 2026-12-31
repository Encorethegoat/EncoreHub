@echo off
title Build EncoreHUB.exe (v13 All-In-One Pre-Installed Build)
cd /d "%~dp0"

set PYCMD=
where py >nul 2>nul && set PYCMD=py -3
if "%PYCMD%"=="" (
    where python >nul 2>nul && set PYCMD=python
)
if "%PYCMD%"=="" (
    echo [ERROR] Python 3 not found. Install Python 3 from https://www.python.org/downloads/ and check "Add Python to PATH".
    pause
    exit /b 1
)

echo ============================================================
echo   EncoreHUB v13 All-In-One Builder
echo   Installs Node.js + Torrentio + FFmpeg + Builds EncoreHUB.exe
echo ============================================================
echo.

echo [1/4] Preparing Portable Node.js + Torrentio P2P + FFmpeg HLSv2...
%PYCMD% main.py --prepare-build
if %errorlevel% neq 0 (
    echo [WARNING] Torrentio pre-install had an issue - EncoreHUB.exe will still build and retry automatically on launch.
)

echo.
echo [2/4] Installing PyInstaller and PyWebView...
%PYCMD% -m pip install --upgrade pyinstaller pywebview >nul

echo.
echo [3/4] Compiling EncoreHUB.exe with custom icon...
%PYCMD% -m PyInstaller --noconfirm --onefile --windowed --name "EncoreHUB" ^
  --icon "assets\logo.ico" ^
  --add-data "index.html;." ^
  --add-data "widget.html;." ^
  --add-data "assets;assets" ^
  --add-data "css;css" ^
  --add-data "js;js" ^
  --add-data "torrentio-module\engine.js;torrentio-module" ^
  --add-data "torrentio-module\sidecar.js;torrentio-module" ^
  --add-data "torrentio-module\client-sdk.js;torrentio-module" ^
  --add-data "torrentio-module\package.json;torrentio-module" ^
  --add-data "torrentio-module\manifest.json;torrentio-module" ^
  --add-data "torrentio-module\config.json;torrentio-module" ^
  --add-data "torrentio-module\public;torrentio-module\public" ^
  main.py

if %errorlevel% neq 0 (
    echo [ERROR] PyInstaller build failed.
    pause
    exit /b 1
)

echo.
echo [4/4] Copying EncoreHUB.exe to this folder...
copy /Y "dist\EncoreHUB.exe" "EncoreHUB.exe" >nul

echo.
echo ============================================================
echo   ALL DONE! Everything is pre-installed.
echo   Double-click EncoreHUB.exe to launch immediately!
echo ============================================================
pause
