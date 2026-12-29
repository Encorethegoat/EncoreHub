@echo off
title EncoreHUB (Brave Shields Mode)
cd /d "%~dp0"

if exist "EncoreHUB.exe" (
    start "" "EncoreHUB.exe" --brave
    exit /b 0
)

set PYCMD=
where py >nul 2>nul && set PYCMD=py -3
if "%PYCMD%"=="" (
    where python >nul 2>nul && set PYCMD=python
)
if "%PYCMD%"=="" (
    echo [ERROR] Python 3 not found.
    pause
    exit /b 1
)

%PYCMD% main.py --brave
if %errorlevel% neq 0 pause
