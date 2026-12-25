@echo off
cd /d "%~dp0"
if exist "Bituplayer_YTMusic.exe" (
    start "" "Bituplayer_YTMusic.exe"
) else (
    python desktop_app.py
)
