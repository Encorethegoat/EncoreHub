@echo off
title Build Bituplayer_YTMusic.exe (v8.4)
cd /d "%~dp0"

echo [*] Installing/updating dependencies + PyInstaller...
python -m pip install --upgrade pip
python -m pip install -r backend\requirements.txt pywebview pyinstaller certifi

echo [*] Cleaning previous build/dist...
if exist build rmdir /s /q build
if exist dist rmdir /s /q dist

echo [*] Compiling Bituplayer_YTMusic.exe (with web + assets bundled)...
python -m PyInstaller --noconfirm --clean Bituplayer_YTMusic.spec

if exist "dist\Bituplayer_YTMusic.exe" (
    copy /y "dist\Bituplayer_YTMusic.exe" "Bituplayer_YTMusic.exe" >nul
    echo.
    echo [OK] Build complete! Launch Bituplayer_YTMusic.exe in this folder.
) else (
    echo.
    echo [ERROR] Build failed. Check the output above.
)
pause
