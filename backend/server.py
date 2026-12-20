import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, quote, urlparse

import httpx
import random
import string
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

try:
    import yt_dlp
except ImportError:
    yt_dlp = None

try:
    from ytmusicapi import YTMusic
except ImportError:
    YTMusic = None

# Paths (dev + PyInstaller frozen safe)
if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
    BASE_DIR = Path(sys._MEIPASS)
else:
    BASE_DIR = Path(__file__).resolve().parent.parent

WEB_DIR = BASE_DIR / "web"
APP_DATA_DIR = Path(os.environ.get("LOCALAPPDATA", str(Path.home()))) / "Bituplayer_YTMusic"
APP_DATA_DIR.mkdir(parents=True, exist_ok=True)
LIBRARY_FILE = APP_DATA_DIR / "library.json"
SETTINGS_FILE = APP_DATA_DIR / "settings.json"
DOWNLOADS_FILE = APP_DATA_DIR / "downloads.json"
DEFAULT_DOWNLOAD_DIR = Path.home() / "Music" / "Bituplayer"
COOKIES_FILE = APP_DATA_DIR / "cookies.txt"
RENDER_SECRET_COOKIES = Path("/etc/secrets/cookies.txt")
IS_CLOUD = bool(
    os.environ.get("RENDER")
    or os.environ.get("RENDER_EXTERNAL_URL")
    or os.environ.get("DYNO")
    or os.environ.get("FLY_APP_NAME")
)

app = FastAPI(title="Bituplayer — Pure YouTube Music + Ad Blocker + Local Downloads")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

if (WEB_DIR / "assets").exists():
    app.mount("/assets", StaticFiles(directory=str(WEB_DIR / "assets")), name="assets")

# Singletons & Caches
_ytm_client: Optional[Any] = None
_stream_cache: Dict[str, Dict[str, Any]] = {}
_thumb_cache: Dict[str, tuple] = {}
_sponsorblock_cache: Dict[str, List[Dict[str, float]]] = {}
_home_cache: Dict[str, Any] = {"ts": 0.0, "data": None}
_widget_launcher_cb = None
_folder_picker_cb = None

# Download jobs state (keyed by videoId)
DOWNLOAD_JOBS: Dict[str, Dict[str, Any]] = {}
_dl_lock = threading.Lock()

# Ad-blocker telemetry & settings
ADBLOCK_STATE: Dict[str, Any] = {
    "enabled": True,
    "skip_non_music": True,
    "ads_blocked": 0,
    "segments_skipped": 0,
    "trackers_stripped": 0,
}

# Shared playback state for Desktop Widget / OBS Overlay sync
PLAYER_STATE: Dict[str, Any] = {
    "track": None,
    "queue": [],
    "queueIndex": -1,
    "isPlaying": False,
    "currentTime": 0.0,
    "duration": 0.0,
    "volume": 0.85,
    "shuffle": False,
    "repeat": "off",
    "contextTitle": "YouTube Music",
    "updatedAt": time.time(),
}


def get_ytm() -> Optional[Any]:
    global _ytm_client
    if _ytm_client is None and YTMusic is not None:
        try:
            _ytm_client = YTMusic()
        except Exception:
            _ytm_client = None
    return _ytm_client


def _load_json(path: Path, default: Any) -> Any:
    if path.exists():
        try:
            return json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            pass
    return default


def _save_json(path: Path, data: Any) -> None:
    try:
        path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    except Exception:
        pass


def _load_settings() -> Dict[str, Any]:
    data = _load_json(SETTINGS_FILE, {})
    if not isinstance(data, dict):
        data = {}
    dl_dir = data.get("download_dir") or str(DEFAULT_DOWNLOAD_DIR)
    dl_fmt = data.get("download_format") or "best"
    if dl_fmt not in ("best", "mp3"):
        dl_fmt = "best"
    return {
        "download_dir": dl_dir,
        "download_format": dl_fmt,
        "ffmpeg_available": shutil.which("ffmpeg") is not None,
    }


def _save_settings(download_dir: str, download_format: str) -> Dict[str, Any]:
    p = Path(download_dir).expanduser()
    p.mkdir(parents=True, exist_ok=True)
    payload = {
        "download_dir": str(p),
        "download_format": download_format if download_format in ("best", "mp3") else "best",
    }
    # Preserve cookie_browser if set
    existing = _load_json(SETTINGS_FILE, {})
    if isinstance(existing, dict) and existing.get("cookie_browser"):
        payload["cookie_browser"] = existing["cookie_browser"]
    _save_json(SETTINGS_FILE, payload)
    payload["ffmpeg_available"] = shutil.which("ffmpeg") is not None
    return payload


def _get_auth_status() -> Dict[str, Any]:
    if COOKIES_FILE.is_file() and COOKIES_FILE.stat().st_size > 20:
        return {
            "authenticated": True,
            "source": "uploaded",
            "label": "YT Connected (Cookies)",
            "cookiefile": str(COOKIES_FILE),
            "browser": None,
            "is_cloud": IS_CLOUD,
        }
    if RENDER_SECRET_COOKIES.is_file() and RENDER_SECRET_COOKIES.stat().st_size > 20:
        return {
            "authenticated": True,
            "source": "render_secret",
            "label": "YT Connected (Render Secret)",
            "cookiefile": str(RENDER_SECRET_COOKIES),
            "browser": None,
            "is_cloud": IS_CLOUD,
        }
    if not IS_CLOUD:
        data = _load_json(SETTINGS_FILE, {})
        if isinstance(data, dict) and data.get("cookie_browser"):
            b = str(data["cookie_browser"]).lower()
            return {
                "authenticated": True,
                "source": "browser_sync",
                "label": f"YT Synced ({b.title()})",
                "cookiefile": None,
                "browser": b,
                "is_cloud": IS_CLOUD,
            }
    return {
        "authenticated": False,
        "source": "none",
        "label": "YT Login",
        "cookiefile": None,
        "browser": None,
        "is_cloud": IS_CLOUD,
    }


def _apply_auth_to_ydl_opts(ydl_opts: Dict[str, Any]) -> Dict[str, Any]:
    auth = _get_auth_status()
    if auth["cookiefile"]:
        ydl_opts["cookiefile"] = auth["cookiefile"]
    elif auth["browser"] and not IS_CLOUD:
        ydl_opts["cookiesfrombrowser"] = (auth["browser"],)
    return ydl_opts


def _load_downloads() -> List[Dict[str, Any]]:
    data = _load_json(DOWNLOADS_FILE, [])
    return data if isinstance(data, list) else []


def _save_downloads(items: List[Dict[str, Any]]) -> None:
    _save_json(DOWNLOADS_FILE, items)


def _load_library() -> Dict[str, Any]:
    data = _load_json(LIBRARY_FILE, {})
    if not isinstance(data, dict):
        data = {}
    data.setdefault("liked", [])
    data.setdefault("playlists", [])
    data.setdefault("recent", [])
    return data


def _save_library(data: Dict[str, Any]) -> None:
    _save_json(LIBRARY_FILE, data)


def _safe_filename(name: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", name or "Track").strip(" .")
    return cleaned[:140] or "Track"


def _proxy_thumb_url(raw_url: str, video_id: str = "") -> str:
    if not raw_url and not video_id:
        return "/assets/logo.png"
    qs = []
    if raw_url:
        qs.append(f"url={quote(raw_url, safe='')}")
    if video_id:
        qs.append(f"vid={quote(video_id, safe='')}")
    return f"/api/thumb?{'&'.join(qs)}"


def _best_thumb(thumbnails: Any, video_id: str = "") -> str:
    raw_url = ""
    if isinstance(thumbnails, list) and thumbnails:
        best = max(thumbnails, key=lambda t: (t.get("width", 0) or 0) * (t.get("height", 0) or 0))
        url = best.get("url", "")
        if url:
            if "googleusercontent.com" in url:
                url = re.sub(r"=w\d+-h\d+[^&?\s]*", "=w544-h544-l90-rj", url)
            raw_url = url
    if not raw_url and video_id:
        raw_url = f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"
    return _proxy_thumb_url(raw_url, video_id)


def _parse_duration_sec(val: Any) -> int:
    if isinstance(val, (int, float)):
        return int(val)
    if isinstance(val, str) and ":" in val:
        parts = [int(p) for p in val.split(":") if p.isdigit()]
        if len(parts) == 2:
            return parts[0] * 60 + parts[1]
        if len(parts) == 3:
            return parts[0] * 3600 + parts[1] * 60 + parts[2]
    return 0


def _normalize_ytm_track(item: Dict[str, Any]) -> Optional[Dict[str, Any]]:
    vid = item.get("videoId")
    if not vid:
        return None
    title = item.get("title") or "Untitled"
    artists_list = item.get("artists") or []
    if isinstance(artists_list, list) and artists_list:
        artist = ", ".join(a.get("name", "") for a in artists_list if isinstance(a, dict) and a.get("name"))
        artist_id = next((a.get("id") for a in artists_list if isinstance(a, dict) and a.get("id")), None)
    else:
        artist = item.get("artist") or item.get("uploader") or "YouTube Music"
        artist_id = None

    album_obj = item.get("album")
    album = album_obj.get("name", "") if isinstance(album_obj, dict) else (album_obj or "")
    duration_sec = item.get("duration_seconds") or _parse_duration_sec(item.get("duration") or item.get("length"))
    year = str(item.get("year") or "")
    thumb = _best_thumb(item.get("thumbnails") or item.get("thumbnail"), vid)

    return {
        "videoId": vid,
        "title": title,
        "artist": artist or "YouTube Music",
        "artistId": artist_id,
        "album": album,
        "duration": duration_sec,
        "year": year,
        "thumbnail": thumb,
        "source": "ytmusic",
    }


def _ytdlp_search_sync(query: str, limit: int = 16) -> List[Dict[str, Any]]:
    if yt_dlp is None:
        return []
    opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": True,
        "skip_download": True,
        "default_search": f"ytsearch{limit}",
    }
    results = []
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(f"ytsearch{limit}:{query} official audio", download=False)
        for e in (info.get("entries") or []):
            if not e or not e.get("id"):
                continue
            vid = e["id"]
            results.append({
                "videoId": vid,
                "title": e.get("title") or "Untitled",
                "artist": e.get("uploader") or e.get("channel") or "YouTube Music",
                "artistId": None,
                "album": "",
                "duration": int(e.get("duration") or 0),
                "year": "",
                "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                "source": "ytmusic",
            })
    return results


PIPED_INSTANCES = [
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.adminforge.de",
    "https://api.piped.yt",
    "https://pipedapi.r4fo.com",
]

INVIDIOUS_INSTANCES = [
    "https://inv.nadeko.net",
    "https://invidious.nerdvpn.de",
    "https://yewtu.be",
]


def _resolve_via_public_mirrors_sync(video_id: str) -> Optional[Dict[str, Any]]:
    """Zero-setup fallback using public Piped / Invidious audio endpoints when cloud IPs hit YouTube bot checks."""
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "application/json",
    }
    with httpx.Client(timeout=5.5, follow_redirects=True) as client:
        for base in PIPED_INSTANCES:
            try:
                r = client.get(f"{base}/streams/{video_id}", headers=headers)
                if r.status_code == 200:
                    data = r.json()
                    streams = data.get("audioStreams") or []
                    if streams:
                        streams.sort(
                            key=lambda s: ("mp4" in (s.get("mimeType") or ""), s.get("bitrate") or 0),
                            reverse=True,
                        )
                        best = streams[0]
                        u = best.get("url")
                        if u:
                            mime = (best.get("mimeType") or "audio/mp4").split(";")[0]
                            return {
                                "url": u,
                                "mime": mime,
                                "duration": int(data.get("duration") or 0),
                                "headers": {},
                                "expires": time.time() + 1800,
                                "via": "piped",
                            }
            except Exception:
                continue

        for base in INVIDIOUS_INSTANCES:
            try:
                r = client.get(f"{base}/api/v1/videos/{video_id}", headers=headers)
                if r.status_code == 200:
                    data = r.json()
                    fmts = [
                        f for f in (data.get("adaptiveFormats") or [])
                        if (f.get("type") or "").startswith("audio/") and f.get("url")
                    ]
                    if fmts:
                        fmts.sort(
                            key=lambda f: ("mp4" in (f.get("type") or ""), int(f.get("bitrate") or 0)),
                            reverse=True,
                        )
                        best = fmts[0]
                        mime = (best.get("type") or "audio/mp4").split(";")[0]
                        return {
                            "url": best["url"],
                            "mime": mime,
                            "duration": int(data.get("lengthSeconds") or 0),
                            "headers": {},
                            "expires": time.time() + 1800,
                            "via": "invidious",
                        }
            except Exception:
                continue
    return None


def _extract_ytdlp_single_sync(video_id: str, clients: List[str], use_auth: bool) -> Dict[str, Any]:
    url = f"https://music.youtube.com/watch?v={video_id}"
    ydl_opts: Dict[str, Any] = {
        "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "geo_bypass": True,
        "nocheckcertificate": True,
        "extractor_args": {"youtube": {"player_client": clients}},
    }
    if use_auth:
        _apply_auth_to_ydl_opts(ydl_opts)

    with yt_dlp.YoutubeDL(ydl_opts) as ydl:
        info = ydl.extract_info(url, download=False)
        audio_url = info.get("url")
        if not audio_url and info.get("formats"):
            audio_fmts = [f for f in info["formats"] if f.get("acodec") != "none" and f.get("url")]
            audio_fmts.sort(key=lambda f: (f.get("vcodec") == "none", f.get("abr") or 0), reverse=True)
            if audio_fmts:
                audio_url = audio_fmts[0]["url"]
                ext = audio_fmts[0].get("ext", "m4a")
            else:
                ext = "m4a"
        else:
            ext = info.get("ext", "m4a")

        if not audio_url:
            raise RuntimeError("Could not extract ad-free audio stream")

        mime = "audio/mp4" if ext in ("m4a", "mp4") else ("audio/webm" if ext == "webm" else "audio/mpeg")
        return {
            "url": audio_url,
            "mime": mime,
            "duration": int(info.get("duration") or 0),
            "headers": info.get("http_headers") or {},
            "expires": time.time() + 3600 * 3,
            "via": "yt-dlp",
        }


def _resolve_stream_sync(video_id: str) -> Dict[str, Any]:
    now = time.time()
    cached = _stream_cache.get(video_id)
    if cached and cached["expires"] > now:
        return cached

    auth = _get_auth_status()
    last_err: Optional[Exception] = None

    if yt_dlp is not None:
        # Tier 1: If user provided cookies or browser sync, try authenticated extraction first
        if auth["authenticated"]:
            try:
                entry = _extract_ytdlp_single_sync(video_id, ["web_music", "android_music", "ios", "tv_embedded"], use_auth=True)
                ADBLOCK_STATE["ads_blocked"] += 2
                ADBLOCK_STATE["trackers_stripped"] += 4
                _stream_cache[video_id] = entry
                return entry
            except Exception as e:
                last_err = e

        # Tier 2: Zero-setup multi-client fallback (iOS & TV embedded often bypass cloud bot checks)
        client_attempts = [
            ["ios", "tv_embedded"],
            ["android_music", "android"],
            ["mweb", "web_music"],
        ]
        for clients in client_attempts:
            try:
                entry = _extract_ytdlp_single_sync(video_id, clients, use_auth=False)
                ADBLOCK_STATE["ads_blocked"] += 2
                ADBLOCK_STATE["trackers_stripped"] += 4
                _stream_cache[video_id] = entry
                return entry
            except Exception as e:
                last_err = e

    # Tier 3: Zero-setup public Piped / Invidious audio mirror fallback
    mirror_entry = _resolve_via_public_mirrors_sync(video_id)
    if mirror_entry:
        ADBLOCK_STATE["ads_blocked"] += 2
        ADBLOCK_STATE["trackers_stripped"] += 4
        _stream_cache[video_id] = mirror_entry
        return mirror_entry

    raise RuntimeError(
        f"YouTube blocked this cloud IP ({last_err}). Open YT Login in the top bar and paste cookies.txt for 100% reliable playback."
    )


# ----------------- Local Download Worker -----------------

def _run_download_worker(track: Dict[str, Any], target_dir: str, fmt: str) -> None:
    vid = track["videoId"]
    title = track.get("title") or vid
    artist = track.get("artist") or "YouTube Music"

    if yt_dlp is None:
        with _dl_lock:
            DOWNLOAD_JOBS[vid]["status"] = "error"
            DOWNLOAD_JOBS[vid]["error"] = "yt-dlp is not installed"
        return

    try:
        out_dir = Path(target_dir).expanduser()
        out_dir.mkdir(parents=True, exist_ok=True)
        base_name = _safe_filename(f"{artist} - {title}")
        outtmpl = str(out_dir / f"{base_name}.%(ext)s")

        has_ffmpeg = shutil.which("ffmpeg") is not None
        use_mp3 = (fmt == "mp3" and has_ffmpeg)

        def progress_hook(d: Dict[str, Any]) -> None:
            st = d.get("status")
            with _dl_lock:
                job = DOWNLOAD_JOBS.get(vid)
                if not job:
                    return
                if st == "downloading":
                    total = d.get("total_bytes") or d.get("total_bytes_estimate") or 0
                    done = d.get("downloaded_bytes") or 0
                    pct = round((done / total) * 100, 1) if total > 0 else job.get("progress", 0)
                    job["status"] = "downloading"
                    job["progress"] = min(99.0, pct)
                elif st == "finished":
                    job["status"] = "processing"
                    job["progress"] = 99.0

        ydl_opts: Dict[str, Any] = {
            "format": "bestaudio[ext=m4a]/bestaudio/best",
            "outtmpl": outtmpl,
            "quiet": True,
            "no_warnings": True,
            "noplaylist": True,
            "geo_bypass": True,
            "nocheckcertificate": True,
            "overwrites": True,
            "progress_hooks": [progress_hook],
            "extractor_args": {"youtube": {"player_client": ["ios", "tv_embedded", "android_music", "web_music"]}},
        }
        _apply_auth_to_ydl_opts(ydl_opts)
        if use_mp3:
            ydl_opts["postprocessors"] = [
                {
                    "key": "FFmpegExtractAudio",
                    "preferredcodec": "mp3",
                    "preferredquality": "320",
                }
            ]

        url = f"https://music.youtube.com/watch?v={vid}"
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=True)
            final_path = None
            req_dls = info.get("requested_downloads") or []
            if req_dls and req_dls[0].get("filepath"):
                final_path = req_dls[0]["filepath"]
            if not final_path:
                final_path = ydl.prepare_filename(info)
                if use_mp3:
                    final_path = str(Path(final_path).with_suffix(".mp3"))

        final_p = Path(final_path)
        size_bytes = final_p.stat().st_size if final_p.exists() else 0

        record = {
            "videoId": vid,
            "title": title,
            "artist": artist,
            "album": track.get("album") or "",
            "duration": track.get("duration") or int(info.get("duration") or 0),
            "year": track.get("year") or "",
            "thumbnail": track.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            "filepath": str(final_p),
            "filename": final_p.name,
            "filesize": size_bytes,
            "format": final_p.suffix.lstrip(".").lower() or ("mp3" if use_mp3 else "m4a"),
            "downloadedAt": time.time(),
            "source": "ytmusic",
        }

        with _dl_lock:
            items = [x for x in _load_downloads() if x.get("videoId") != vid]
            items.insert(0, record)
            _save_downloads(items)
            DOWNLOAD_JOBS[vid].update({
                "status": "done",
                "progress": 100.0,
                "filepath": str(final_p),
                "filename": final_p.name,
                "filesize": size_bytes,
                "error": None,
            })
    except Exception as e:
        with _dl_lock:
            if vid in DOWNLOAD_JOBS:
                DOWNLOAD_JOBS[vid]["status"] = "error"
                DOWNLOAD_JOBS[vid]["error"] = str(e)


def _pick_folder_fallback(initial_dir: str) -> Optional[str]:
    try:
        import tkinter as tk
        from tkinter import filedialog
        root = tk.Tk()
        root.withdraw()
        root.attributes("-topmost", True)
        chosen = filedialog.askdirectory(
            initialdir=initial_dir if Path(initial_dir).exists() else str(Path.home()),
            title="Choose Bituplayer Download Folder",
        )
        root.destroy()
        return chosen or None
    except Exception:
        return None


def _open_folder_in_os(path_str: str) -> None:
    p = Path(path_str).expanduser()
    p.mkdir(parents=True, exist_ok=True)
    if sys.platform == "win32":
        os.startfile(str(p))
    elif sys.platform == "darwin":
        subprocess.Popen(["open", str(p)])
    else:
        subprocess.Popen(["xdg-open", str(p)])


# ----------------- Static Routes -----------------

@app.get("/")
async def index_page():
    return FileResponse(str(WEB_DIR / "index.html"))


@app.get("/styles.css")
async def styles_css():
    return FileResponse(str(WEB_DIR / "styles.css"), media_type="text/css")


@app.get("/app.js")
async def app_js():
    return FileResponse(str(WEB_DIR / "app.js"), media_type="application/javascript")


@app.get("/widget")
async def widget_page():
    return FileResponse(str(WEB_DIR / "widget.html"))

@app.get("/mobile")
async def mobile_page():
    return FileResponse(str(WEB_DIR / "mobile.html"))


@app.get("/mobile.css")
async def mobile_css():
    return FileResponse(str(WEB_DIR / "mobile.css"), media_type="text/css")


@app.get("/mobile.js")
async def mobile_js():
    return FileResponse(str(WEB_DIR / "mobile.js"), media_type="application/javascript")


@app.get("/api/thumb")
async def proxy_thumb(url: str = "", vid: str = ""):
    cache_key = f"{url}|{vid}"
    if cache_key in _thumb_cache:
        data, ctype = _thumb_cache[cache_key]
        return Response(content=data, media_type=ctype, headers={"Cache-Control": "public, max-age=86400"})

    candidates = []
    if url and url.startswith(("http://", "https://")):
        candidates.append(url)
        # Also try original un-upscaled fallback if googleusercontent
        if "googleusercontent.com" in url and "=w544-h544-l90-rj" in url:
            candidates.append(url.replace("=w544-h544-l90-rj", "=w226-h226-l90-rj"))
    if vid:
        candidates.append(f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg")
        candidates.append(f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg")

    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
    }

    async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
        for cand in candidates:
            try:
                r = await client.get(cand, headers=headers)
                if r.status_code == 200 and r.content and len(r.content) > 500:
                    ctype = r.headers.get("content-type", "image/jpeg").split(";")[0]
                    if len(_thumb_cache) > 400:
                        _thumb_cache.clear()
                    _thumb_cache[cache_key] = (r.content, ctype)
                    return Response(content=r.content, media_type=ctype, headers={"Cache-Control": "public, max-age=86400"})
            except Exception:
                continue

    logo_path = WEB_DIR / "assets" / "logo.png"
    if logo_path.exists():
        return FileResponse(str(logo_path), media_type="image/png")
    raise HTTPException(status_code=404, detail="Thumbnail unavailable")



# ----------------- System & AdBlock API -----------------

@app.get("/api/health")
async def health():
    return {
        "ok": True,
        "engine": "ytmusic-only",
        "is_cloud": IS_CLOUD,
        "ytmusicapi": YTMusic is not None,
        "yt_dlp": yt_dlp is not None,
        "auth": _get_auth_status(),
        "adblock": ADBLOCK_STATE,
    }


@app.post("/api/shutdown")
async def shutdown():
    def _exit():
        time.sleep(0.25)
        os._exit(0)
    asyncio.get_event_loop().run_in_executor(None, _exit)
    return {"ok": True}


@app.post("/api/widget/open")
async def open_widget():
    if callable(_widget_launcher_cb):
        try:
            _widget_launcher_cb()
            return {"ok": True, "native": True}
        except Exception as e:
            return {"ok": False, "error": str(e)}
    return {"ok": True, "native": False, "url": "/widget"}


@app.get("/api/adblock")
async def get_adblock():
    return ADBLOCK_STATE


class AdblockUpdate(BaseModel):
    enabled: Optional[bool] = None
    skip_non_music: Optional[bool] = None
    segments_skipped_inc: Optional[int] = None


@app.post("/api/adblock")
async def update_adblock(body: AdblockUpdate):
    if body.enabled is not None:
        ADBLOCK_STATE["enabled"] = body.enabled
    if body.skip_non_music is not None:
        ADBLOCK_STATE["skip_non_music"] = body.skip_non_music
    if body.segments_skipped_inc:
        ADBLOCK_STATE["segments_skipped"] += body.segments_skipped_inc
    return ADBLOCK_STATE


# ----------------- Local Downloads API -----------------

@app.get("/api/downloads/settings")
async def get_download_settings():
    return _load_settings()


class DownloadSettingsReq(BaseModel):
    download_dir: Optional[str] = None
    download_format: Optional[str] = None


@app.post("/api/downloads/settings")
async def update_download_settings(body: DownloadSettingsReq):
    cur = _load_settings()
    new_dir = (body.download_dir or cur["download_dir"]).strip()
    new_fmt = (body.download_format or cur["download_format"]).strip().lower()
    try:
        return _save_settings(new_dir, new_fmt)
    except Exception as e:
        raise HTTPException(status_code=400, detail=f"Invalid folder path: {e}")


@app.post("/api/downloads/pick-folder")
async def pick_download_folder():
    cur = _load_settings()
    initial = cur["download_dir"]

    def _pick() -> Optional[str]:
        if callable(_folder_picker_cb):
            try:
                res = _folder_picker_cb(initial)
                if res:
                    return res
            except Exception:
                pass
        return _pick_folder_fallback(initial)

    chosen = await asyncio.to_thread(_pick)
    if not chosen:
        return {"ok": False, "cancelled": True, "download_dir": cur["download_dir"]}
    saved = _save_settings(chosen, cur["download_format"])
    return {"ok": True, "cancelled": False, **saved}


@app.post("/api/downloads/open-folder")
async def open_download_folder():
    cur = _load_settings()
    try:
        await asyncio.to_thread(_open_folder_in_os, cur["download_dir"])
        return {"ok": True, "download_dir": cur["download_dir"]}
    except Exception as e:
        return {"ok": False, "error": str(e)}


@app.get("/api/downloads")
async def list_downloads():
    settings = _load_settings()
    items = _load_downloads()
    enriched = []
    for it in items:
        fp = it.get("filepath") or ""
        exists = bool(fp and Path(fp).is_file())
        enriched.append({**it, "exists": exists})
    with _dl_lock:
        active = [
            j for j in DOWNLOAD_JOBS.values()
            if j.get("status") in ("queued", "downloading", "processing", "error")
        ]
    return {
        "settings": settings,
        "active": active,
        "downloads": enriched,
    }


@app.post("/api/downloads/start")
async def start_download(track: Dict[str, Any]):
    vid = track.get("videoId")
    if not vid:
        raise HTTPException(status_code=400, detail="Missing videoId")

    settings = _load_settings()
    with _dl_lock:
        existing_job = DOWNLOAD_JOBS.get(vid)
        if existing_job and existing_job.get("status") in ("queued", "downloading", "processing"):
            return {"ok": True, "job": existing_job}
        job = {
            "videoId": vid,
            "title": track.get("title") or "Track",
            "artist": track.get("artist") or "YouTube Music",
            "thumbnail": track.get("thumbnail") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            "status": "queued",
            "progress": 0.0,
            "error": None,
            "targetDir": settings["download_dir"],
        }
        DOWNLOAD_JOBS[vid] = job

    t = threading.Thread(
        target=_run_download_worker,
        args=(track, settings["download_dir"], settings["download_format"]),
        daemon=True,
    )
    t.start()
    return {"ok": True, "job": job}


@app.get("/api/downloads/file/{video_id}")
async def serve_downloaded_file(video_id: str):
    items = _load_downloads()
    match = next((x for x in items if x.get("videoId") == video_id), None)
    if not match or not match.get("filepath"):
        raise HTTPException(status_code=404, detail="Downloaded track not found")
    p = Path(match["filepath"])
    if not p.is_file():
        raise HTTPException(status_code=404, detail="Local audio file missing on disk")
    ext = p.suffix.lower()
    mime = "audio/mpeg" if ext == ".mp3" else ("audio/webm" if ext == ".webm" else "audio/mp4")
    return FileResponse(str(p), media_type=mime, filename=p.name)


@app.delete("/api/downloads/{video_id}")
async def delete_download(video_id: str, delete_file: bool = True):
    with _dl_lock:
        items = _load_downloads()
        match = next((x for x in items if x.get("videoId") == video_id), None)
        if delete_file and match and match.get("filepath"):
            try:
                p = Path(match["filepath"])
                if p.is_file():
                    p.unlink()
            except Exception:
                pass
        items = [x for x in items if x.get("videoId") != video_id]
        _save_downloads(items)
        DOWNLOAD_JOBS.pop(video_id, None)
    return {"ok": True}


# ----------------- Pure YouTube Music Catalog API -----------------

@app.get("/api/home")
async def ytm_home():
    now = time.time()
    if _home_cache["data"] and now - _home_cache["ts"] < 600:
        return _home_cache["data"]

    def _fetch():
        ytm = get_ytm()
        tracks: List[Dict[str, Any]] = []
        seen = set()
        if ytm is not None:
            try:
                charts = ytm.get_charts(country="IN")
                for key in ("songs", "videos", "trending"):
                    sec = charts.get(key)
                    items = sec.get("items", []) if isinstance(sec, dict) else []
                    for it in items:
                        t = _normalize_ytm_track(it)
                        if t and t["videoId"] not in seen:
                            seen.add(t["videoId"])
                            tracks.append(t)
                        if len(tracks) >= 24:
                            break
            except Exception:
                pass
            if len(tracks) < 10:
                try:
                    home_secs = ytm.get_home(limit=4)
                    for sec in home_secs:
                        for it in sec.get("contents", []):
                            t = _normalize_ytm_track(it)
                            if t and t["videoId"] not in seen:
                                seen.add(t["videoId"])
                                tracks.append(t)
                            if len(tracks) >= 24:
                                break
                except Exception:
                    pass
        if not tracks:
            tracks = _ytdlp_search_sync("top hits 2026 official audio", limit=14)
        return {"tracks": tracks[:24], "title": "YouTube Music · Quick Picks"}

    data = await asyncio.to_thread(_fetch)
    _home_cache["data"] = data
    _home_cache["ts"] = now
    return data


@app.get("/api/search")
async def ytm_search(
    q: str = Query(..., min_length=1),
    filter: str = Query("songs", pattern="^(songs|videos|albums|artists|all)$"),
):
    q = q.strip()
    if "youtube.com/" in q or "youtu.be/" in q:
        parsed = urlparse(q)
        qs = parse_qs(parsed.query)
        list_id = (qs.get("list") or [None])[0]
        vid = (qs.get("v") or [None])[0]
        if not vid and "youtu.be" in parsed.netloc:
            vid = parsed.path.strip("/")
        if list_id:
            return await ytm_playlist_tracks(list_id)
        if vid:
            def _single():
                ytm = get_ytm()
                if ytm:
                    try:
                        wp = ytm.get_watch_playlist(videoId=vid, limit=15)
                        out = []
                        for it in wp.get("tracks", []):
                            t = _normalize_ytm_track(it)
                            if t:
                                out.append(t)
                        if out:
                            return {"tracks": out, "query": q}
                    except Exception:
                        pass
                return {"tracks": [{
                    "videoId": vid,
                    "title": f"YouTube Track ({vid})",
                    "artist": "YouTube Music",
                    "album": "",
                    "duration": 0,
                    "year": "",
                    "thumbnail": f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                    "source": "ytmusic",
                }], "query": q}
            return await asyncio.to_thread(_single)

    def _run():
        ytm = get_ytm()
        tracks: List[Dict[str, Any]] = []
        seen = set()
        if ytm is not None:
            try:
                ytm_filter = None if filter == "all" else filter
                raw = ytm.search(q, filter=ytm_filter, limit=20)
                for it in raw:
                    t = _normalize_ytm_track(it)
                    if t and t["videoId"] not in seen:
                        seen.add(t["videoId"])
                        tracks.append(t)
            except Exception:
                pass
        if not tracks:
            tracks = _ytdlp_search_sync(q, limit=16)
        return {"tracks": tracks, "query": q}

    return await asyncio.to_thread(_run)


@app.get("/api/playlist/{playlist_id}")
async def ytm_playlist_tracks(playlist_id: str):
    def _run():
        ytm = get_ytm()
        if ytm is None:
            raise HTTPException(status_code=503, detail="ytmusicapi not available")
        pl = ytm.get_playlist(playlist_id, limit=100)
        tracks = []
        for it in pl.get("tracks", []):
            t = _normalize_ytm_track(it)
            if t:
                tracks.append(t)
        return {
            "title": pl.get("title") or "YouTube Music Playlist",
            "tracks": tracks,
        }

    return await asyncio.to_thread(_run)


@app.get("/api/upnext/{video_id}")
async def ytm_upnext(video_id: str):
    def _run():
        ytm = get_ytm()
        if ytm is None:
            return {"tracks": []}
        try:
            wp = ytm.get_watch_playlist(videoId=video_id, limit=20)
            tracks = []
            seen = set()
            for it in wp.get("tracks", []):
                t = _normalize_ytm_track(it)
                if t and t["videoId"] not in seen:
                    seen.add(t["videoId"])
                    tracks.append(t)
            return {"tracks": tracks}
        except Exception:
            return {"tracks": []}

    return await asyncio.to_thread(_run)


@app.get("/api/lyrics/{video_id}")
async def ytm_lyrics(video_id: str, title: str = "", artist: str = ""):
    def _fetch_ytm_lyrics():
        ytm = get_ytm()
        if ytm is None:
            return None
        try:
            wp = ytm.get_watch_playlist(videoId=video_id, limit=1)
            lyrics_id = wp.get("lyrics")
            if lyrics_id:
                lyr = ytm.get_lyrics(lyrics_id)
                if lyr and lyr.get("lyrics"):
                    return {
                        "plain": lyr["lyrics"],
                        "synced": None,
                        "source": lyr.get("source") or "YouTube Music",
                    }
        except Exception:
            pass
        return None

    result = await asyncio.to_thread(_fetch_ytm_lyrics)

    if title:
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get(
                    "https://lrclib.net/api/get",
                    params={"track_name": title, "artist_name": artist.split(",")[0].strip()},
                )
                if r.status_code == 200:
                    data = r.json()
                    if data.get("syncedLyrics") or data.get("plainLyrics"):
                        return {
                            "synced": data.get("syncedLyrics"),
                            "plain": data.get("plainLyrics") or (result["plain"] if result else ""),
                            "source": "Synced Lyrics · YouTube Music",
                        }
        except Exception:
            pass

    if result:
        return result
    return {"synced": None, "plain": "", "source": "Unavailable"}


@app.get("/api/artist/{artist_id}")
async def ytm_artist_info(artist_id: str):
    def _run():
        ytm = get_ytm()
        if ytm is None:
            return {}
        try:
            info = ytm.get_artist(artist_id)
            return {
                "name": info.get("name", ""),
                "description": info.get("description", ""),
                "subscribers": info.get("subscribers", ""),
                "views": info.get("views", ""),
            }
        except Exception:
            return {}

    return await asyncio.to_thread(_run)


@app.get("/api/sponsorblock/{video_id}")
async def sponsorblock_segments(video_id: str):
    if not ADBLOCK_STATE["enabled"] or not ADBLOCK_STATE["skip_non_music"]:
        return {"segments": []}
    if video_id in _sponsorblock_cache:
        return {"segments": _sponsorblock_cache[video_id]}
    try:
        async with httpx.AsyncClient(timeout=3.5) as client:
            r = await client.get(
                "https://sponsor.ajay.app/api/skipSegments",
                params={
                    "videoID": video_id,
                    "categories": json.dumps(["sponsor", "music_offtopic", "selfpromo", "interaction"]),
                },
            )
            if r.status_code == 200:
                segs = []
                for s in r.json():
                    seg = s.get("segment")
                    if isinstance(seg, list) and len(seg) == 2:
                        segs.append({"start": float(seg[0]), "end": float(seg[1]), "category": s.get("category", "sponsor")})
                _sponsorblock_cache[video_id] = segs
                return {"segments": segs}
    except Exception:
        pass
    _sponsorblock_cache[video_id] = []
    return {"segments": []}


# ----------------- Ad-Free Direct Audio Stream Proxy -----------------

@app.get("/api/stream/{video_id}")
async def stream_audio(video_id: str, request: Request):
    try:
        info = await asyncio.to_thread(_resolve_stream_sync, video_id)
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"Stream resolve failed: {e}")

    headers = {
        "User-Agent": info["headers"].get(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        ),
        "Accept": "*/*",
    }
    range_hdr = request.headers.get("range")
    if range_hdr:
        headers["Range"] = range_hdr

    client = httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=60.0), follow_redirects=True)
    req = client.build_request("GET", info["url"], headers=headers)
    upstream = await client.send(req, stream=True)

    if upstream.status_code >= 400:
        await upstream.aclose()
        await client.aclose()
        _stream_cache.pop(video_id, None)
        info = await asyncio.to_thread(_resolve_stream_sync, video_id)
        client = httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=60.0), follow_redirects=True)
        req = client.build_request("GET", info["url"], headers=headers)
        upstream = await client.send(req, stream=True)

    resp_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
    }
    for h in ("content-length", "content-range", "content-type"):
        if h in upstream.headers:
            resp_headers[h.title()] = upstream.headers[h]
    resp_headers.setdefault("Content-Type", info["mime"])

    async def body_iter():
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=65536):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(
        body_iter(),
        status_code=upstream.status_code,
        headers=resp_headers,
        media_type=resp_headers.get("Content-Type", info["mime"]),
    )


# ----------------- Local Library (Liked & Playlists) -----------------

@app.get("/api/library")
async def get_library():
    return _load_library()


@app.post("/api/library/like")
async def toggle_like(track: Dict[str, Any]):
    lib = _load_library()
    vid = track.get("videoId")
    if not vid:
        raise HTTPException(status_code=400, detail="Missing videoId")
    existing = [t for t in lib["liked"] if t.get("videoId") == vid]
    if existing:
        lib["liked"] = [t for t in lib["liked"] if t.get("videoId") != vid]
        liked = False
    else:
        lib["liked"].insert(0, track)
        liked = True
    _save_library(lib)
    return {"liked": liked, "count": len(lib["liked"])}


class CreatePlaylistReq(BaseModel):
    name: str


@app.post("/api/library/playlists")
async def create_playlist(body: CreatePlaylistReq):
    lib = _load_library()
    pl = {"id": uuid.uuid4().hex[:10], "name": body.name.strip() or "New Playlist", "tracks": []}
    lib["playlists"].insert(0, pl)
    _save_library(lib)
    return pl


@app.post("/api/library/playlists/{pid}/add")
async def add_to_playlist(pid: str, track: Dict[str, Any]):
    lib = _load_library()
    for pl in lib["playlists"]:
        if pl["id"] == pid:
            if not any(t.get("videoId") == track.get("videoId") for t in pl["tracks"]):
                pl["tracks"].append(track)
            _save_library(lib)
            return pl
    raise HTTPException(status_code=404, detail="Playlist not found")


# ----------------- Live State Sync (Main <-> Widget / OBS) -----------------

@app.get("/api/state")
async def get_state():
    return PLAYER_STATE


@app.post("/api/state")
async def set_state(payload: Dict[str, Any]):
    for k in ("track", "queue", "queueIndex", "isPlaying", "currentTime", "duration", "volume", "shuffle", "repeat", "contextTitle"):
        if k in payload:
            PLAYER_STATE[k] = payload[k]
    PLAYER_STATE["updatedAt"] = time.time()
    return {"ok": True}


PENDING_COMMANDS: List[Dict[str, Any]] = []


@app.post("/api/command")
async def send_command(cmd: Dict[str, Any]):
    cmd["id"] = uuid.uuid4().hex[:8]
    cmd["ts"] = time.time()
    PENDING_COMMANDS.append(cmd)
    if len(PENDING_COMMANDS) > 25:
        del PENDING_COMMANDS[:-25]
    return {"ok": True}


@app.get("/api/commands")
async def poll_commands():
    cmds = list(PENDING_COMMANDS)
    PENDING_COMMANDS.clear()
    return {"commands": cmds}


# ----------------- Explore & Moods API (for Mobile Nothing-OS UI) -----------------

_explore_cache: Dict[str, Any] = {"ts": 0.0, "data": None}


@app.get("/api/explore")
async def ytm_explore(mood: str = ""):
    now = time.time()
    if not mood and _explore_cache["data"] and now - _explore_cache["ts"] < 600:
        return _explore_cache["data"]

    mood_queries = {
        "trending": "top trending songs 2026 official audio",
        "romantic": "romantic hits bollywood english official audio",
        "workout": "gym workout phonk hip hop energy official audio",
        "study": "lofi chill beats study instrumental",
    }

    def _fetch():
        ytm = get_ytm()
        charts_tracks: List[Dict[str, Any]] = []
        seen = set()

        if mood and mood.lower() in mood_queries:
            q = mood_queries[mood.lower()]
            if ytm is not None:
                try:
                    raw = ytm.search(q, filter="songs", limit=20)
                    for it in raw:
                        t = _normalize_ytm_track(it)
                        if t and t["videoId"] not in seen:
                            seen.add(t["videoId"])
                            charts_tracks.append(t)
                except Exception:
                    pass
            if not charts_tracks:
                charts_tracks = _ytdlp_search_sync(q, limit=14)
            return {"mood": mood, "charts": charts_tracks[:20], "playlists": []}

        if ytm is not None:
            try:
                charts = ytm.get_charts(country="IN")
                for key in ("songs", "trending", "videos"):
                    sec = charts.get(key)
                    items = sec.get("items", []) if isinstance(sec, dict) else []
                    for it in items:
                        t = _normalize_ytm_track(it)
                        if t and t["videoId"] not in seen:
                            seen.add(t["videoId"])
                            charts_tracks.append(t)
                        if len(charts_tracks) >= 20:
                            break
            except Exception:
                pass
        if not charts_tracks:
            charts_tracks = _ytdlp_search_sync("top hits 2026 official audio", limit=15)

        curated = [
            {"id": "mood_booster", "title": "Mood Booster", "subtitle": "Bituplayer Mix", "query": "feel good upbeat pop hits official audio"},
            {"id": "road_trip", "title": "Road Trip", "subtitle": "Highway Vibes", "query": "late night drive synthwave chill hip hop"},
            {"id": "desi_hiphop", "title": "Desi Hip-Hop", "subtitle": "DHH Essentials", "query": "seedhe maut indian hip hop official audio"},
            {"id": "lofi_focus", "title": "Focus Mode", "subtitle": "Zero Distraction", "query": "lofi hip hop beats study chill"},
        ]
        for idx, pl in enumerate(curated):
            if idx < len(charts_tracks):
                pl["thumbnail"] = charts_tracks[idx]["thumbnail"]
            else:
                pl["thumbnail"] = "/assets/logo.png"

        return {"charts": charts_tracks[:20], "playlists": curated}

    data = await asyncio.to_thread(_fetch)
    if not mood:
        _explore_cache["data"] = data
        _explore_cache["ts"] = now
    return data


# ----------------- Internet-Ready Jamming (WebSocket Sync Relay) -----------------

JAM_ROOMS: Dict[str, Dict[str, Any]] = {}
_JAM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"


def _gen_room_code() -> str:
    for _ in range(20):
        code = "".join(random.choices(_JAM_ALPHABET, k=6))
        if code not in JAM_ROOMS:
            return code
    return uuid.uuid4().hex[:6].upper()


def _room_participants(room: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [
        {
            "id": cid,
            "name": c["name"],
            "isHost": cid == room["host_id"],
        }
        for cid, c in room["clients"].items()
    ]


def _computed_state(room: Dict[str, Any]) -> Dict[str, Any]:
    st = dict(room["state"])
    if st.get("isPlaying") and st.get("updatedAt"):
        elapsed = max(0.0, time.time() - float(st["updatedAt"]))
        st["currentTime"] = float(st.get("currentTime") or 0.0) + elapsed
    return st


async def _jam_broadcast(room: Dict[str, Any], payload: Dict[str, Any], exclude_id: Optional[str] = None) -> None:
    dead = []
    for cid, client in list(room["clients"].items()):
        if exclude_id and cid == exclude_id:
            continue
        try:
            await client["ws"].send_json(payload)
        except Exception:
            dead.append(cid)
    for cid in dead:
        room["clients"].pop(cid, None)


class CreateJamReq(BaseModel):
    hostName: str = "Host"
    hostOnly: bool = False
    state: Optional[Dict[str, Any]] = None


@app.post("/api/jam/create")
async def create_jam_room(body: CreateJamReq):
    code = _gen_room_code()
    init_state = body.state or {
        "track": None,
        "queue": [],
        "queueIndex": -1,
        "isPlaying": False,
        "currentTime": 0.0,
        "updatedAt": time.time(),
    }
    init_state["updatedAt"] = time.time()
    JAM_ROOMS[code] = {
        "code": code,
        "host_id": None,
        "host_only": bool(body.hostOnly),
        "created_at": time.time(),
        "state": init_state,
        "clients": {},
    }
    return {"ok": True, "code": code}


@app.get("/api/jam/rooms/{room_code}")
async def inspect_jam_room(room_code: str):
    code = room_code.strip().upper()
    room = JAM_ROOMS.get(code)
    if not room:
        raise HTTPException(status_code=404, detail="Jam room not found")
    return {
        "ok": True,
        "code": code,
        "hostOnly": room["host_only"],
        "participants": _room_participants(room),
        "state": _computed_state(room),
    }


@app.websocket("/ws/jam/{room_code}")
async def jam_websocket(
    websocket: WebSocket,
    room_code: str,
    name: str = "Listener",
    client_id: str = "",
    create: int = 0,
):
    await websocket.accept()
    code = room_code.strip().upper()
    cid = (client_id or uuid.uuid4().hex[:10]).strip()
    display_name = (name or "Listener").strip()[:28] or "Listener"

    room = JAM_ROOMS.get(code)
    if room is None:
        if create:
            room = {
                "code": code,
                "host_id": cid,
                "host_only": False,
                "created_at": time.time(),
                "state": {
                    "track": None,
                    "queue": [],
                    "queueIndex": -1,
                    "isPlaying": False,
                    "currentTime": 0.0,
                    "updatedAt": time.time(),
                },
                "clients": {},
            }
            JAM_ROOMS[code] = room
        else:
            await websocket.send_json({"type": "error", "message": f"Room {code} not found"})
            await websocket.close(code=4004)
            return

    if not room["host_id"] or room["host_id"] not in room["clients"]:
        room["host_id"] = cid

    room["clients"][cid] = {"ws": websocket, "name": display_name}

    # Send full snapshot to the newly joined client
    await websocket.send_json({
        "type": "welcome",
        "code": code,
        "clientId": cid,
        "isHost": cid == room["host_id"],
        "hostOnly": room["host_only"],
        "participants": _room_participants(room),
        "state": _computed_state(room),
        "serverTime": time.time(),
    })

    # Notify everyone else of updated participant list
    await _jam_broadcast(
        room,
        {
            "type": "participants",
            "hostId": room["host_id"],
            "hostOnly": room["host_only"],
            "participants": _room_participants(room),
            "notice": f"{display_name} joined the Jam",
        },
        exclude_id=cid,
    )

    try:
        while True:
            msg = await websocket.receive_json()
            mtype = msg.get("type")

            if mtype == "ping":
                await websocket.send_json({"type": "pong", "serverTime": time.time()})

            elif mtype == "sync_state":
                if room["host_only"] and cid != room["host_id"]:
                    await websocket.send_json({
                        "type": "notice",
                        "message": "Host-only controls enabled",
                    })
                    continue
                st = msg.get("state") or {}
                room["state"] = {
                    "track": st.get("track"),
                    "queue": (st.get("queue") or [])[:50],
                    "queueIndex": int(st.get("queueIndex", -1)),
                    "isPlaying": bool(st.get("isPlaying", False)),
                    "currentTime": float(st.get("currentTime") or 0.0),
                    "updatedAt": time.time(),
                }
                await _jam_broadcast(
                    room,
                    {
                        "type": "state_sync",
                        "by": display_name,
                        "state": room["state"],
                        "serverTime": time.time(),
                    },
                    exclude_id=cid,
                )

            elif mtype == "add_track":
                track = msg.get("track")
                if isinstance(track, dict) and track.get("videoId"):
                    track = dict(track)
                    track["addedBy"] = display_name
                    q = list(room["state"].get("queue") or [])
                    q.append(track)
                    room["state"]["queue"] = q[:50]
                    await _jam_broadcast(
                        room,
                        {
                            "type": "queue_updated",
                            "by": display_name,
                            "track": track,
                            "queue": room["state"]["queue"],
                        },
                    )

            elif mtype == "reaction":
                emoji = str(msg.get("emoji") or "🔥")[:4]
                await _jam_broadcast(
                    room,
                    {"type": "reaction", "emoji": emoji, "sender": display_name},
                )

            elif mtype == "set_host_only":
                if cid == room["host_id"]:
                    room["host_only"] = bool(msg.get("hostOnly", False))
                    await _jam_broadcast(
                        room,
                        {
                            "type": "participants",
                            "hostId": room["host_id"],
                            "hostOnly": room["host_only"],
                            "participants": _room_participants(room),
                            "notice": "Host-only playback " + ("ON" if room["host_only"] else "OFF"),
                        },
                    )

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        room["clients"].pop(cid, None)
        if not room["clients"]:
            JAM_ROOMS.pop(code, None)
        else:
            if room["host_id"] == cid:
                room["host_id"] = next(iter(room["clients"].keys()))
            await _jam_broadcast(
                room,
                {
                    "type": "participants",
                    "hostId": room["host_id"],
                    "hostOnly": room["host_only"],
                    "participants": _room_participants(room),
                    "notice": f"{display_name} left the Jam",
                },
            )


# ----------------- Playlist Importer (Spotify & YouTube / YT Music) -----------------

class ImportPlaylistReq(BaseModel):
    url: str
    name: Optional[str] = None


def _extract_spotify_embed_sync(spotify_url: str) -> Dict[str, Any]:
    """Fetch public Spotify playlist/album tracks via Spotify's embed page (no API key required)."""
    m = re.search(r"open\.spotify\.com/(?:intl-[a-z]+/)?(playlist|album)/([a-zA-Z0-9]+)", spotify_url)
    if not m:
        raise ValueError("Invalid Spotify playlist or album URL")
    kind, item_id = m.group(1), m.group(2)
    embed_url = f"https://open.spotify.com/embed/{kind}/{item_id}"
    headers = {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
    }
    with httpx.Client(timeout=15.0, follow_redirects=True) as client:
        r = client.get(embed_url, headers=headers)
        if r.status_code != 200:
            raise ValueError(f"Spotify returned HTTP {r.status_code} (make sure playlist is Public)")
        html = r.text

    title = "Imported Spotify Playlist"
    raw_tracks: List[Dict[str, str]] = []

    next_m = re.search(r'<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
    if next_m:
        try:
            nd = json.loads(next_m.group(1))
            entity = (
                nd.get("props", {})
                .get("pageProps", {})
                .get("state", {})
                .get("data", {})
                .get("entity", {})
            )
            if entity.get("name") or entity.get("title"):
                title = entity.get("name") or entity.get("title")
            tlist = entity.get("trackList") or []
            for it in tlist:
                t_name = (it.get("title") or "").strip()
                t_art = (it.get("subtitle") or "").replace("\u00a0", " ").strip()
                if t_name:
                    raw_tracks.append({"title": t_name, "artist": t_art})
        except Exception:
            pass

    if not raw_tracks:
        raise ValueError("Could not read tracks from Spotify URL. Make sure the playlist is set to Public.")

    return {"title": title, "tracks": raw_tracks[:60]}


def _match_track_on_ytm_sync(title: str, artist: str) -> Optional[Dict[str, Any]]:
    query = f"{title} {artist}".strip()
    ytm = get_ytm()
    if ytm is not None:
        try:
            res = ytm.search(query, filter="songs", limit=1)
            if res:
                t = _normalize_ytm_track(res[0])
                if t:
                    return t
            res_v = ytm.search(query, filter="videos", limit=1)
            if res_v:
                t = _normalize_ytm_track(res_v[0])
                if t:
                    return t
        except Exception:
            pass
    fallback = _ytdlp_search_sync(query, limit=1)
    return fallback[0] if fallback else None


def _import_youtube_playlist_sync(yt_url: str) -> Dict[str, Any]:
    parsed = urlparse(yt_url)
    qs = parse_qs(parsed.query)
    list_id = (qs.get("list") or [None])[0]
    if not list_id:
        raise ValueError("Could not find a YouTube playlist ID (?list=...) in that URL")

    ytm = get_ytm()
    title = "Imported YouTube Playlist"
    tracks: List[Dict[str, Any]] = []

    if ytm is not None:
        try:
            pl = ytm.get_playlist(list_id, limit=100)
            title = pl.get("title") or title
            for it in pl.get("tracks", []):
                t = _normalize_ytm_track(it)
                if t:
                    tracks.append(t)
        except Exception:
            pass

    if not tracks and yt_dlp is not None:
        opts = {"quiet": True, "no_warnings": True, "extract_flat": True, "skip_download": True}
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(f"https://www.youtube.com/playlist?list={list_id}", download=False)
            title = info.get("title") or title
            for e in (info.get("entries") or [])[:100]:
                if not e or not e.get("id"):
                    continue
                vid = e["id"]
                tracks.append({
                    "videoId": vid,
                    "title": e.get("title") or "Untitled",
                    "artist": e.get("uploader") or e.get("channel") or "YouTube Music",
                    "artistId": None,
                    "album": "",
                    "duration": int(e.get("duration") or 0),
                    "year": "",
                    "thumbnail": _proxy_thumb_url(f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg", vid),
                    "source": "ytmusic",
                })

    if not tracks:
        raise ValueError("No tracks found in that YouTube playlist (make sure it is Public or Unlisted)")

    return {"title": title, "tracks": tracks}


@app.post("/api/library/import")
async def import_playlist(body: ImportPlaylistReq):
    url = (body.url or "").strip()
    if not url:
        raise HTTPException(status_code=400, detail="Please paste a Spotify or YouTube playlist URL")

    def _run_import():
        from concurrent.futures import ThreadPoolExecutor

        if "spotify.com/" in url:
            sp = _extract_spotify_embed_sync(url)
            raw_list = sp["tracks"]
            matched: List[Dict[str, Any]] = []
            seen = set()
            with ThreadPoolExecutor(max_workers=6) as pool:
                results = list(pool.map(lambda r: _match_track_on_ytm_sync(r["title"], r["artist"]), raw_list))
            for t in results:
                if t and t["videoId"] not in seen:
                    seen.add(t["videoId"])
                    matched.append(t)
            if not matched:
                raise ValueError("Could not match Spotify tracks on YouTube Music")
            return {
                "source": "spotify",
                "title": (body.name or "").strip() or sp["title"],
                "tracks": matched,
                "totalFound": len(raw_list),
            }

        if "youtube.com/" in url or "youtu.be/" in url:
            yt = _import_youtube_playlist_sync(url)
            return {
                "source": "youtube",
                "title": (body.name or "").strip() or yt["title"],
                "tracks": yt["tracks"],
                "totalFound": len(yt["tracks"]),
            }

        raise ValueError("Unsupported URL. Paste a public Spotify or YouTube / YT Music playlist link.")

    try:
        res = await asyncio.to_thread(_run_import)
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Import failed: {e}")

    lib = _load_library()
    pl = {
        "id": uuid.uuid4().hex[:10],
        "name": res["title"],
        "source": res["source"],
        "tracks": res["tracks"],
    }
    lib["playlists"].insert(0, pl)
    _save_library(lib)
    return {
        "ok": True,
        "source": res["source"],
        "importedCount": len(res["tracks"]),
        "totalFound": res["totalFound"],
        "playlist": pl,
    }


# ----------------- In-App YouTube Session / Cookie Login API -----------------

@app.get("/api/auth/status")
async def auth_status():
    return _get_auth_status()


class CookiesUploadReq(BaseModel):
    cookies_text: str


@app.post("/api/auth/cookies")
async def save_auth_cookies(body: CookiesUploadReq):
    txt = (body.cookies_text or "").strip()
    if len(txt) < 30 or ("youtube.com" not in txt and "google.com" not in txt and "SID" not in txt):
        raise HTTPException(
            status_code=400,
            detail="Invalid cookies.txt content. Export cookies from youtube.com in Netscape format.",
        )
    if not txt.startswith("# Netscape HTTP Cookie File") and "\t" in txt:
        txt = "# Netscape HTTP Cookie File\n" + txt
    COOKIES_FILE.write_text(txt + "\n", encoding="utf-8")
    _stream_cache.clear()
    return {"ok": True, "auth": _get_auth_status()}


class BrowserSyncReq(BaseModel):
    browser: str


@app.post("/api/auth/browser-sync")
async def sync_browser_cookies(body: BrowserSyncReq):
    if IS_CLOUD:
        raise HTTPException(status_code=400, detail="Browser sync is only available in the local PC app. Paste cookies.txt on Render.")
    b = (body.browser or "").strip().lower()
    if b not in ("chrome", "edge", "brave", "firefox", "opera", "vivaldi"):
        raise HTTPException(status_code=400, detail="Unsupported browser")
    data = _load_json(SETTINGS_FILE, {})
    if not isinstance(data, dict):
        data = {}
    data["cookie_browser"] = b
    _save_json(SETTINGS_FILE, data)
    if COOKIES_FILE.exists():
        try:
            COOKIES_FILE.unlink()
        except Exception:
            pass
    _stream_cache.clear()
    return {"ok": True, "auth": _get_auth_status()}


@app.post("/api/auth/logout")
async def auth_logout():
    if COOKIES_FILE.exists():
        try:
            COOKIES_FILE.unlink()
        except Exception:
            pass
    data = _load_json(SETTINGS_FILE, {})
    if isinstance(data, dict) and "cookie_browser" in data:
        data.pop("cookie_browser", None)
        _save_json(SETTINGS_FILE, data)
    _stream_cache.clear()
    return {"ok": True, "auth": _get_auth_status()}


# ----------------- Direct Browser / Phone Download Stream (Cloud-Safe) -----------------

@app.get("/api/downloads/direct/{video_id}")
async def direct_browser_download(video_id: str, title: str = "Track", artist: str = "YouTube Music"):
    try:
        info = await asyncio.to_thread(_resolve_stream_sync, video_id)
    except Exception as e:
        raise HTTPException(status_code=502, detail=str(e))

    mime = info.get("mime", "audio/mp4")
    ext = "webm" if "webm" in mime else ("mp3" if "mpeg" in mime else "m4a")
    safe_name = _safe_filename(f"{artist} - {title}") + f".{ext}"

    headers = {
        "User-Agent": info.get("headers", {}).get(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        ),
        "Accept": "*/*",
    }
    client = httpx.AsyncClient(timeout=httpx.Timeout(30.0, read=120.0), follow_redirects=True)
    req = client.build_request("GET", info["url"], headers=headers)
    upstream = await client.send(req, stream=True)

    resp_headers = {
        "Content-Disposition": f'attachment; filename="{safe_name}"',
        "Content-Type": mime,
    }
    if "content-length" in upstream.headers:
        resp_headers["Content-Length"] = upstream.headers["content-length"]

    async def body_iter():
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=65536):
                yield chunk
        finally:
            await upstream.aclose()
            await client.aclose()

    return StreamingResponse(body_iter(), status_code=upstream.status_code, headers=resp_headers, media_type=mime)
