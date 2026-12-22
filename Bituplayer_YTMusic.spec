# -*- mode: python ; coding: utf-8 -*-
from PyInstaller.utils.hooks import collect_data_files
from PyInstaller.utils.hooks import collect_submodules

datas = [('C:/Users/Lenovo/OneDrive/Documents/GitHub/Sever-Song-Khud-ka-Music-player-/web', 'web'), ('C:/Users/Lenovo/OneDrive/Documents/GitHub/Sever-Song-Khud-ka-Music-player-/assets', 'assets')]
hiddenimports = ['uvicorn.logging', 'uvicorn.loops', 'uvicorn.loops.auto', 'uvicorn.protocols', 'uvicorn.protocols.http', 'uvicorn.protocols.http.auto', 'uvicorn.protocols.websockets', 'uvicorn.protocols.websockets.auto', 'uvicorn.lifespan', 'uvicorn.lifespan.on', 'backend.server']
datas += collect_data_files('certifi')
datas += collect_data_files('ytmusicapi')
hiddenimports += collect_submodules('yt_dlp')
hiddenimports += collect_submodules('ytmusicapi')


a = Analysis(
    ['C:/Users/Lenovo/OneDrive/Documents/GitHub/Sever-Song-Khud-ka-Music-player-/desktop_app.py'],
    pathex=[],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    a.binaries,
    a.datas,
    [],
    name='Bituplayer_YTMusic',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    upx_exclude=[],
    runtime_tmpdir=None,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
    icon=['C:/Users/Lenovo/OneDrive/Documents/GitHub/Sever-Song-Khud-ka-Music-player-/assets/charmander.ico'],
)
