# -*- mode: python ; coding: utf-8 -*-


a = Analysis(
    ['main.py'],
    pathex=[],
    binaries=[],
    datas=[('index.html', '.'), ('widget.html', '.'), ('assets', 'assets'), ('css', 'css'), ('js', 'js'), ('torrentio-module/engine.js', 'torrentio-module'), ('torrentio-module/sidecar.js', 'torrentio-module'), ('torrentio-module/client-sdk.js', 'torrentio-module'), ('torrentio-module/package.json', 'torrentio-module'), ('torrentio-module/manifest.json', 'torrentio-module'), ('torrentio-module/config.json', 'torrentio-module'), ('torrentio-module/public', 'torrentio-module/public')],
    hiddenimports=[],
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
    name='EncoreHUB',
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
    icon=['assets/logo.ico'],
)
