@echo off
title Bituplayer - Windows EXE Builder
cd /d "%~dp0"
set "PY_CMD="
where py >nul 2>&1 && (py -3 --version >nul 2>&1 && set "PY_CMD=py -3")
if not defined PY_CMD (where python >nul 2>&1 && (python --version >nul 2>&1 && set "PY_CMD=python"))
if not defined PY_CMD (
    echo [!] Python 3 not found.
    pause
    exit /b 1
)
%PY_CMD% -m pip install --upgrade -r "%~dp0backend\requirements.txt" pyinstaller certifi
%PY_CMD% -m pip install pywebview >nul 2>&1
%PY_CMD% -m PyInstaller --noconfirm --clean --onefile --noconsole --name "Bituplayer_YTMusic" ^
  --icon "%~dp0assets\charmander.ico" ^
  --add-data "%~dp0web;web" --add-data "%~dp0assets;assets" --collect-data certifi --collect-data ytmusicapi ^
  --hidden-import uvicorn.logging --hidden-import uvicorn.loops --hidden-import uvicorn.loops.auto ^
  --hidden-import uvicorn.protocols --hidden-import uvicorn.protocols.http --hidden-import uvicorn.protocols.http.auto ^
  --hidden-import uvicorn.protocols.websockets --hidden-import uvicorn.protocols.websockets.auto ^
  --hidden-import uvicorn.lifespan --hidden-import uvicorn.lifespan.on ^
  --hidden-import backend.server --collect-submodules yt_dlp --collect-submodules ytmusicapi "%~dp0desktop_app.py"
if exist "%~dp0dist\Bituplayer_YTMusic.exe" (
    copy /Y "%~dp0dist\Bituplayer_YTMusic.exe" "%~dp0Bituplayer_YTMusic.exe" >nul
    echo [OK] Bituplayer_YTMusic.exe is ready!
)
pause
