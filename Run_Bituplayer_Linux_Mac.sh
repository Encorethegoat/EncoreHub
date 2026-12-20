#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"
PY_CMD="python3"
command -v python3 >/dev/null 2>&1 || PY_CMD="python"

$PY_CMD -c "import fastapi, uvicorn, httpx, certifi, yt_dlp, ytmusicapi" 2>/dev/null || {
  echo "[*] Installing required packages..."
  $PY_CMD -m pip install --upgrade -r backend/requirements.txt certifi
  $PY_CMD -m pip install pywebview 2>/dev/null || true
}

exec $PY_CMD desktop_app.py
