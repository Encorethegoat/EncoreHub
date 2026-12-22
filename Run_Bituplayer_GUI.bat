@echo off
title Bituplayer - Pure YouTube Music
cd /d "%~dp0"
set "PY_CMD="
where py >nul 2>&1 && (py -3 --version >nul 2>&1 && set "PY_CMD=py -3")
if not defined PY_CMD (where python >nul 2>&1 && (python --version >nul 2>&1 && set "PY_CMD=python"))
if not defined PY_CMD (
    echo [!] Python 3 not found. Install Python 3.11+ from https://www.python.org/downloads/
    pause
    exit /b 1
)
%PY_CMD% -c "import fastapi, uvicorn, httpx, certifi, yt_dlp, ytmusicapi; assert yt_dlp.version.__version__ >= '2026.10'" >nul 2>&1
if errorlevel 1 (
    echo [*] Installing/upgrading required packages...
    %PY_CMD% -m pip install --upgrade -r "%~dp0backend\requirements.txt" certifi
    %PY_CMD% -m pip install pywebview >nul 2>&1
)
%PY_CMD% "%~dp0desktop_app.py"
