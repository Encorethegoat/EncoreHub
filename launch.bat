@echo off
title EncoreHUB - Encoremusic and Movies (WebView2)
cd /d "%~dp0"

if exist "EncoreHUB.exe" (
    start "" "EncoreHUB.exe"
    exit /b 0
)

set PYCMD=
where py >nul 2>nul && set PYCMD=py -3
if "%PYCMD%"=="" (
    where python >nul 2>nul && set PYCMD=python
)
if "%PYCMD%"=="" (
    echo [ERROR] Python 3 was not found in PATH.
    echo Install Python 3 from https://www.python.org/downloads/ and check "Add Python to PATH".
    pause
    exit /b 1
)

%PYCMD% -c "import webview" >nul 2>nul
if %errorlevel% neq 0 (
    echo [EncoreHUB] Installing pywebview once for native Windows Edge WebView2 window...
    %PYCMD% -m pip install --quiet pywebview >nul 2>nul
)

%PYCMD% main.py
if %errorlevel% neq 0 pause
