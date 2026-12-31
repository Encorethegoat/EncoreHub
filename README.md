# EncoreHUB — Native PC Media Suite (v13)

A high-performance desktop media suite unifying **Movies & TV** (Torrentio P2P + GPU HLSv2 + 30 Web Fallback Servers) and **Encoremusic** (YouTube Music Engine + Cross-Platform Firebase Jam Rooms + Synced Lyrics + 7 Desktop Mini-Widgets) inside an isolated **Edge WebView2 + Python + Node.js** desktop architecture.

---

## Key Features

### Movies & TV (`Obsidian Cinema UI`)
* **Priority Waterfall Playback:** Offline Library (`0ms`) → On-Device **Torrentio P2P + Auto GPU/CPU FFmpeg HLSv2** (Priority 1) → 30 Web Embed Servers with Native Shield (Priority 2).
* **Zero-Touch Auto-Setup:** Automatically downloads portable Node.js LTS and installs `torrent-stream` + `ffmpeg-static` in the background (or pre-installs everything during `build_exe.bat`) — no manual terminal setup required.
* **Studio-Clean Audio Pipeline:** Normalized 5.1/7.1 surround-to-stereo downmix (`rematrix_maxval=1.0`, `alimiter`, `-drc_scale 0`, 256k AAC-LC, 48 kHz timestamp lock) plus a 1-click **Clean / Dialogue+** toggle.
* **Precision Cinema Player:** Custom timeline scrubber with buffered range indicator, 0ms in-buffer HLS seeking, live **IRL `Ends HH:MM`** finish time, `Fit / Fill` aspect ratio toggle, and true edge-to-edge fullscreen.

### Encoremusic & Jam Rooms
* **Full-Audio Playback:** Offline cache + `yt-dlp` / 5-client Innertube + Piped fallback with pitch-preserving speed controls.
* **Cross-Platform Firebase Jam Rooms:** Real-time SSE sync + NTP clock calibration compatible across **PC Desktop Hub**, **EncoreHUB Android APK**, and the **Jammer Chrome Extension** (Host-Only & Collab modes).
* **Stages & Widgets:** Fullscreen **Ambient**, **Study** (pixel clock + focus timer + tasks), and **Deck** (spinning turntable) modes, 6-tier synced lyrics with `1080×1350` PNG share cards, Spotify/YT Music playlist importer, and **7 always-on-top desktop mini-widgets**.

---

## Architecture

| Layer | Technology | Responsibility |
| :--- | :--- | :--- |
| **Desktop Shell** | `main.py` (`pywebview` / Edge WebView2) | Isolated GUI process with zero GIL contention and native fullscreen / floating widget windows. |
| **Backend Worker** | `server.py` (`--server-only` subprocess) | Local HTTP server, music/lyrics/catalog APIs, offline cache, and automatic Torrentio runtime manager. |
| **Torrentio Sidecar** | `torrentio-module/` (Node.js + `torrent-stream` + `ffmpeg-static`) | Direct P2P streaming, offline movie downloads, and hardware-accelerated (`NVENC` / `QSV` / `AMF` / `VideoToolbox`) HLSv2 transcoding. |
| **Frontend UI** | `index.html`, `css/`, `js/` | Obsidian Cinema & Album-Adaptive Studio interface with lazy workspace loading. |

---

## Quick Start (Windows)

### Option A — Run Directly
1. Install **Python 3.10+** (with **Add Python to PATH** checked).
2. Double-click **`launch.bat`** (or **`launch_brave.bat`** to open in Brave/Edge app mode).
3. On first launch, EncoreHUB opens immediately and sets up the portable Node.js + Torrentio engine in the background.

### Option B — Build Standalone `EncoreHUB.exe`
1. Double-click **`build_exe.bat`**.
2. It pre-installs portable Node.js + Torrentio + FFmpeg (`main.py --prepare-build`) and compiles a self-contained **`EncoreHUB.exe`** in the project root.

### Running on Linux
```bash
pip install -r requirements.txt
python3 main.py --browser
```

---

## GitHub Actions Auto-Build

This repository includes `.github/workflows/build-windows-exe.yml`. Every push to `main` or manual workflow run automatically syntax-checks `main.py` / `server.py`, compiles `EncoreHUB.exe` on `windows-latest`, and publishes it under **Actions → Artifacts (`EncoreHUB-Windows-EXE`)**.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + K` or `/` | Focus Search |
| `Space` / `K` | Play / Pause |
| `←` / `→` | Seek ±10s (Movies) / ±5s (Music) |
| `J` / `L` | Seek -15s / +30s (Movies) |
| `↑` / `↓` | Volume Up / Down (Movies) |
| `M` | Mute / Unmute |
| `F` / `F11` | Toggle Fullscreen |
| `Esc` | Exit Fullscreen / Close Modal |
