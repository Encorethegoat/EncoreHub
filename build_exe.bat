@echo off
title Build EncoreHUB.exe (Lightweight Native Edge WebView2)
cd /d "%~dp0"

set PYCMD=
where py >nul 2>nul && set PYCMD=py -3
if "%PYCMD%"=="" (
    where python >nul 2>nul && set PYCMD=python
)
if "%PYCMD%"=="" (
    echo [ERROR] Python 3 not found. Install Python 3 and check "Add Python to PATH".
    pause
    exit /b 1
)

echo ==================================================
echo   Building Lightweight EncoreHUB.exe (~15 MB)
echo   Engine: APK 5-Client Innertube + Edge WebView2
echo ==================================================
echo [1/3] Installing PyInstaller and PyWebView...
%PYCMD% -m pip install --upgrade pyinstaller pywebview >nul

echo [2/3] Compiling EncoreHUB.exe with custom icon...
%PYCMD% -m PyInstaller --noconfirm --onefile --windowed --name "EncoreHUB" ^
  --icon "assets\logo.ico" ^
  --add-data "index.html;." ^
  --add-data "widget.html;." ^
  --add-data "assets;assets" ^
  --add-data "css;css" ^
  --add-data "js;js" ^
  main.py

if %errorlevel% neq 0 (
    echo [ERROR] Build failed.
    pause
    exit /b 1
)

echo [3/3] Copying EncoreHUB.exe to this folder...
copy /Y "dist\EncoreHUB.exe" "EncoreHUB.exe" >nul
echo.
echo ==================================================
echo   DONE! Double-click EncoreHUB.exe to launch.
echo ==================================================
pause
