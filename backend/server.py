import asyncio
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import base64
import hashlib
import hmac
import sqlite3
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional
from urllib.parse import parse_qs, quote, urlparse

import httpx
import random
import string
from fastapi import FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from collections import OrderedDict
from fastapi.responses import FileResponse, RedirectResponse, Response, StreamingResponse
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

try:
    import jwt as _pyjwt
except ImportError:
    _pyjwt = None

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
ACCOUNTS_DB = Path(os.environ.get("BITU_DB_PATH", str(APP_DATA_DIR / "accounts.db")))
GOOGLE_CLIENT_ID = (os.environ.get("GOOGLE_CLIENT_ID") or "").strip()
AUTH_JWT_SECRET = (os.environ.get("AUTH_JWT_SECRET") or "").strip()
IS_CLOUD = bool(
    os.environ.get("RENDER")
    or os.environ.get("RENDER_EXTERNAL_URL")
    or os.environ.get("DYNO")
    or os.environ.get("FLY_APP_NAME")
)

app = FastAPI(title="Bituplayer — Pure YouTube Music + Ad Blocker + Local Downloads")
room_latest_gen: Dict[str, int] = {}

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

ASSETS_DIR = (WEB_DIR / "assets") if (WEB_DIR / "assets").exists() else (BASE_DIR / "assets")
if ASSETS_DIR.exists():
    app.mount("/assets", StaticFiles(directory=str(ASSETS_DIR)), name="assets")

# Singletons & Caches
_ytm_client: Optional[Any] = None
_stream_cache: Dict[str, Dict[str, Any]] = {}
_thumb_cache: Dict[str, tuple] = {}
_prefetch_inflight: set = set()
_shared_http: Optional[httpx.AsyncClient] = None
_media_http: Optional[httpx.AsyncClient] = None

# Disk-backed progressive playback cache (250 MB LRU — keeps RAM flat & makes Next/Skip ~1-5ms)
STREAM_CACHE_DIR = APP_DATA_DIR / "stream_cache"
STREAM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
MAX_STREAM_CACHE_BYTES = 250 * 1024 * 1024
_bg_cache_sem = threading.Semaphore(2)
_cache_dl_locks: Dict[str, threading.Lock] = {}
_cache_map_lock = threading.Lock()
_disk_cache_inflight: set = set()
_disk_inflight_lock = threading.Lock()

# Proxy circuit breaker: if HTTP/1.1 proxy hits 2 consecutive errors against YouTube CDN,
# route straight to the bulletproof yt-dlp cache engine for 15 min (zero wasted wait per click).
_proxy_fail_streak = 0
_proxy_circuit_until = 0.0
_proxy_cb_lock = threading.Lock()

# Warm singleton YoutubeDL pool (rebuilt automatically on any extraction error)
_ydl_pool: Dict[str, Any] = {}
_ydl_locks: Dict[str, threading.Lock] = {
    "guest": threading.Lock(),
    "auth": threading.Lock(),
}
_resolve_inflight_locks: Dict[str, threading.Lock] = {}
_resolve_map_lock = threading.Lock()


def _log_stream(msg: str) -> None:
    try:
        print(f"[stream] {msg}", flush=True)
    except Exception:
        pass


def _parse_url_expire(url: str, default_ttl: int = 3600 * 3, margin: int = 120) -> float:
    try:
        qs = parse_qs(urlparse(url).query)
        exp_vals = qs.get("expire")
        if exp_vals and exp_vals[0].isdigit():
            return float(int(exp_vals[0]) - margin)
    except Exception:
        pass
    return time.time() + default_ttl


def _mime_for_ext(ext: str) -> str:
    e = (ext or "").lstrip(".").lower()
    if e in ("m4a", "mp4", "aac"):
        return "audio/mp4"
    if e in ("webm", "opus"):
        return "audio/webm"
    if e == "ogg":
        return "audio/ogg"
    if e == "mp3":
        return "audio/mpeg"
    return "audio/mp4"


def _proxy_is_open() -> bool:
    with _proxy_cb_lock:
        return time.time() < _proxy_circuit_until


def _proxy_record_success() -> None:
    global _proxy_fail_streak, _proxy_circuit_until
    with _proxy_cb_lock:
        _proxy_fail_streak = 0
        _proxy_circuit_until = 0.0


def _proxy_record_failure(reason: str) -> None:
    global _proxy_fail_streak, _proxy_circuit_until
    with _proxy_cb_lock:
        _proxy_fail_streak += 1
        if _proxy_fail_streak >= 2:
            _proxy_circuit_until = time.time() + 900.0
            _log_stream(f"proxy circuit OPEN for 15m (auto yt-dlp cache mode): {reason}")
        else:
            _log_stream(f"proxy error ({_proxy_fail_streak}/2): {reason}")


def _invalidate_stream_and_ydl() -> None:
    _stream_cache.clear()
    for key in ("guest", "auth"):
        with _ydl_locks[key]:
            old = _ydl_pool.pop(key, None)
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
    _proxy_record_success()


def _get_video_lock(video_id: str) -> threading.Lock:
    with _resolve_map_lock:
        lk = _resolve_inflight_locks.get(video_id)
        if lk is None:
            lk = threading.Lock()
            if len(_resolve_inflight_locks) > 256:
                _resolve_inflight_locks.clear()
            _resolve_inflight_locks[video_id] = lk
        return lk


def _get_cache_lock(video_id: str) -> threading.Lock:
    with _cache_map_lock:
        lk = _cache_dl_locks.get(video_id)
        if lk is None:
            lk = threading.Lock()
            if len(_cache_dl_locks) > 256:
                _cache_dl_locks.clear()
            _cache_dl_locks[video_id] = lk
        return lk


def _find_downloaded_file(video_id: str) -> Optional[Path]:
    try:
        items = _load_downloads()
        for it in items:
            if it.get("videoId") == video_id and it.get("filepath"):
                p = Path(it["filepath"])
                if p.is_file() and p.stat().st_size > 8192:
                    return p
    except Exception:
        pass
    return None


def _find_stream_cache_file(video_id: str) -> Optional[Path]:
    safe_vid = re.sub(r"[^a-zA-Z0-9_-]", "", video_id or "")
    if not safe_vid:
        return None
    for ext in ("m4a", "webm", "opus", "mp4", "mp3", "ogg"):
        p = STREAM_CACHE_DIR / f"{safe_vid}.{ext}"
        try:
            if p.is_file() and p.stat().st_size > 8192:
                # Touch mtime for LRU tracking
                try:
                    os.utime(p, None)
                except Exception:
                    pass
                return p
        except Exception:
            continue
    return None


def _stream_cache_stats() -> Dict[str, Any]:
    total = 0
    count = 0
    try:
        for p in STREAM_CACHE_DIR.iterdir():
            if p.is_file() and not p.name.endswith((".part", ".ytdl", ".tmp")):
                total += p.stat().st_size
                count += 1
    except Exception:
        pass
    return {"files": count, "mb": round(total / (1024 * 1024), 1)}


def _prune_stream_cache(keep_video_id: str = "") -> None:
    try:
        now = time.time()
        entries = []
        total = 0
        for p in STREAM_CACHE_DIR.iterdir():
            if not p.is_file():
                continue
            if p.name.endswith((".part", ".ytdl", ".tmp")):
                # Clean stale partial downloads older than 10 minutes
                try:
                    if now - p.stat().st_mtime > 600:
                        p.unlink(missing_ok=True)
                except Exception:
                    pass
                continue
            st = p.stat()
            total += st.st_size
            entries.append((st.st_mtime, st.st_size, p))
        if total <= MAX_STREAM_CACHE_BYTES:
            return
        entries.sort(key=lambda x: x[0])  # oldest first
        safe_keep = re.sub(r"[^a-zA-Z0-9_-]", "", keep_video_id or "")
        for idx, (mt, sz, p) in enumerate(entries):
            if total <= MAX_STREAM_CACHE_BYTES:
                break
            # Never evict the 3 newest files, files touched in last 30s, or the active video
            if idx >= len(entries) - 3 or (now - mt) < 30 or (safe_keep and p.stem == safe_keep):
                continue
            try:
                p.unlink(missing_ok=True)
                total -= sz
            except Exception:
                pass
    except Exception:
        pass


def get_http_client() -> httpx.AsyncClient:
    """Shared HTTP/2 client for fast metadata / lyrics / SponsorBlock / mirror APIs."""
    global _shared_http
    if _shared_http is None or _shared_http.is_closed:
        _shared_http = httpx.AsyncClient(
            http2=True,
            timeout=httpx.Timeout(12.0, read=25.0),
            limits=httpx.Limits(max_connections=32, max_keepalive_connections=16),
            follow_redirects=True,
        )
    return _shared_http


def get_media_http_client() -> httpx.AsyncClient:
    """Dedicated HTTP/1.1 client for googlevideo.com media streaming (avoids HTTP/2 stalls/PROTOCOL_ERRORs)."""
    global _media_http
    if _media_http is None or _media_http.is_closed:
        _media_http = httpx.AsyncClient(
            http2=False,
            timeout=httpx.Timeout(connect=6.0, read=20.0, write=10.0, pool=6.0),
            limits=httpx.Limits(max_connections=24, max_keepalive_connections=12),
            follow_redirects=True,
        )
    return _media_http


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


async def _fetch_piped_mirror(client: httpx.AsyncClient, base: str, video_id: str) -> Optional[Dict[str, Any]]:
    try:
        r = await client.get(
            f"{base}/streams/{video_id}",
            timeout=4.0,
            headers={"Accept": "application/json"},
        )
        if r.status_code != 200:
            return None
        data = r.json()
        streams = data.get("audioStreams") or []
        if not streams:
            return None
        streams.sort(
            key=lambda s: (
                "mp4" in (s.get("mimeType") or "").lower() or "m4a" in (s.get("mimeType") or "").lower(),
                s.get("bitrate") or 0,
            ),
            reverse=True,
        )
        best = streams[0]
        u = best.get("url")
        if not u:
            return None
        mime = (best.get("mimeType") or "audio/mp4").split(";")[0]
        return {
            "url": u,
            "mime": mime,
            "ext": "webm" if "webm" in mime else "m4a",
            "duration": int(data.get("duration") or 0),
            "headers": {},
            "expires": _parse_url_expire(u, default_ttl=1800),
            "via": "piped",
            "used_auth": False,
        }
    except Exception:
        return None


async def _fetch_invidious_mirror(client: httpx.AsyncClient, base: str, video_id: str) -> Optional[Dict[str, Any]]:
    try:
        r = await client.get(
            f"{base}/api/v1/videos/{video_id}",
            timeout=4.0,
            headers={"Accept": "application/json"},
        )
        if r.status_code != 200:
            return None
        data = r.json()
        fmts = [
            f for f in (data.get("adaptiveFormats") or [])
            if (f.get("type") or "").startswith("audio/") and f.get("url")
        ]
        if not fmts:
            return None
        fmts.sort(
            key=lambda f: (
                "mp4" in (f.get("type") or "").lower(),
                int(f.get("bitrate") or 0),
            ),
            reverse=True,
        )
        best = fmts[0]
        u = best["url"]
        mime = (best.get("type") or "audio/mp4").split(";")[0]
        return {
            "url": u,
            "mime": mime,
            "ext": "webm" if "webm" in mime else "m4a",
            "duration": int(data.get("lengthSeconds") or 0),
            "headers": {},
            "expires": _parse_url_expire(u, default_ttl=1800),
            "via": "invidious",
            "used_auth": False,
        }
    except Exception:
        return None


async def _resolve_via_public_mirrors_async(video_id: str) -> Optional[Dict[str, Any]]:
    """Parallel race across Piped & Invidious mirrors — returns the fastest valid audio URL."""
    client = get_http_client()
    tasks = [
        asyncio.create_task(_fetch_piped_mirror(client, base, video_id))
        for base in PIPED_INSTANCES
    ] + [
        asyncio.create_task(_fetch_invidious_mirror(client, base, video_id))
        for base in INVIDIOUS_INSTANCES
    ]
    pending = set(tasks)
    winner: Optional[Dict[str, Any]] = None
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                try:
                    res = t.result()
                except Exception:
                    res = None
                if res:
                    winner = res
                    break
            if winner is not None:
                break
    finally:
        for p in pending:
            p.cancel()
        if pending:
            await asyncio.gather(*pending, return_exceptions=True)
    return winner


def _build_ydl_opts(use_auth: bool, minimal: bool = False, player_clients: Optional[List[str]] = None) -> Dict[str, Any]:
    # Exact same preferred audio format string that already works reliably in Downloads (m4a AAC-LC plays everywhere in WebView2!)
    opts: Dict[str, Any] = {
        "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
        "quiet": True,
        "no_warnings": True,
        "noplaylist": True,
        "skip_download": True,
        "geo_bypass": True,
        "nocheckcertificate": True,
        "socket_timeout": 10,
    }
    if not minimal:
        yt_args: Dict[str, Any] = {"skip": ["translated_subs"]}
        if player_clients:
            yt_args["player_client"] = player_clients
        opts["extractor_args"] = {"youtube": yt_args}
    if use_auth:
        _apply_auth_to_ydl_opts(opts)
    return opts


def _get_ydl(use_auth: bool) -> Any:
    key = "auth" if use_auth else "guest"
    ydl = _ydl_pool.get(key)
    if ydl is None:
        ydl = yt_dlp.YoutubeDL(_build_ydl_opts(use_auth=use_auth, minimal=False))
        _ydl_pool[key] = ydl
    return ydl


def _parse_ytdlp_info(info: Dict[str, Any], used_auth: bool) -> Dict[str, Any]:
    audio_url = info.get("url")
    ext = (info.get("ext") or "m4a").lower()
    req_headers = dict(info.get("http_headers") or {})

    if not audio_url and info.get("formats"):
        audio_fmts = [f for f in info["formats"] if f.get("acodec") != "none" and f.get("url")]
        # Prefer pure audio-only m4a (universal WebView2 playback), then webm, then highest bitrate
        audio_fmts.sort(
            key=lambda f: (
                f.get("vcodec") == "none",
                (f.get("ext") or "").lower() == "m4a",
                (f.get("ext") or "").lower() == "webm",
                f.get("abr") or f.get("tbr") or 0,
            ),
            reverse=True,
        )
        if audio_fmts:
            chosen = audio_fmts[0]
            audio_url = chosen["url"]
            ext = (chosen.get("ext") or "m4a").lower()
            if chosen.get("http_headers"):
                req_headers.update(chosen["http_headers"])
    if not audio_url:
        raise RuntimeError("Could not extract ad-free audio stream")

    mime = _mime_for_ext(ext)
    return {
        "url": audio_url,
        "mime": mime,
        "ext": ext,
        "duration": int(info.get("duration") or 0),
        "headers": req_headers,
        "expires": _parse_url_expire(audio_url, default_ttl=3600 * 3),
        "via": "yt-dlp",
        "used_auth": used_auth,
    }


def _extract_ytdlp_warm_sync(video_id: str, use_auth: bool) -> Dict[str, Any]:
    key = "auth" if use_auth else "guest"
    lock = _ydl_locks[key]
    url = f"https://music.youtube.com/watch?v={video_id}"
    with lock:
        ydl = _get_ydl(use_auth=use_auth)
        try:
            info = ydl.extract_info(url, download=False)
        except Exception:
            old = _ydl_pool.pop(key, None)
            if old is not None:
                try:
                    old.close()
                except Exception:
                    pass
            # Retry with a fresh minimal YoutubeDL (exact parity with Downloads)
            with yt_dlp.YoutubeDL(_build_ydl_opts(use_auth=use_auth, minimal=True)) as fresh_ydl:
                info = fresh_ydl.extract_info(url, download=False)
    return _parse_ytdlp_info(info, used_auth=use_auth)


def _extract_ytdlp_fresh_sync(video_id: str, use_auth: bool, player_clients: Optional[List[str]] = None) -> Dict[str, Any]:
    url = f"https://music.youtube.com/watch?v={video_id}"
    opts = _build_ydl_opts(use_auth=use_auth, minimal=(player_clients is None), player_clients=player_clients)
    with yt_dlp.YoutubeDL(opts) as ydl:
        info = ydl.extract_info(url, download=False)
    return _parse_ytdlp_info(info, used_auth=use_auth)


def _resolve_stream_ytdlp_sync(video_id: str) -> tuple:
    now = time.time()
    cached = _stream_cache.get(video_id)
    if cached and cached["expires"] > now:
        return cached, None

    vlock = _get_video_lock(video_id)
    with vlock:
        cached = _stream_cache.get(video_id)
        if cached and cached["expires"] > time.time():
            return cached, None

        auth = _get_auth_status()
        last_err: Optional[Exception] = None

        if yt_dlp is not None:
            # Tier 1: Authenticated warm YoutubeDL (only if cookies/auth configured)
            if auth["authenticated"]:
                try:
                    entry = _extract_ytdlp_warm_sync(video_id, use_auth=True)
                    ADBLOCK_STATE["ads_blocked"] += 2
                    ADBLOCK_STATE["trackers_stripped"] += 4
                    _stream_cache[video_id] = entry
                    return entry, None
                except Exception as e:
                    last_err = e

            # Tier 2: Unauthenticated warm YoutubeDL (default clients, m4a-first matching Downloads)
            try:
                entry = _extract_ytdlp_warm_sync(video_id, use_auth=False)
                ADBLOCK_STATE["ads_blocked"] += 2
                ADBLOCK_STATE["trackers_stripped"] += 4
                _stream_cache[video_id] = entry
                return entry, None
            except Exception as e:
                last_err = e

            # Tier 3: Fresh minimal extraction with alternate live 2026 clients
            for clients in (["web_safari", "web_embedded"], ["tv_simply", "android_music"]):
                try:
                    entry = _extract_ytdlp_fresh_sync(video_id, use_auth=False, player_clients=clients)
                    ADBLOCK_STATE["ads_blocked"] += 2
                    ADBLOCK_STATE["trackers_stripped"] += 4
                    _stream_cache[video_id] = entry
                    return entry, None
                except Exception as e:
                    last_err = e

        return None, last_err


async def _resolve_stream_async(video_id: str) -> Dict[str, Any]:
    now = time.time()
    cached = _stream_cache.get(video_id)
    if cached and cached["expires"] > now:
        return cached

    entry, last_err = await asyncio.to_thread(_resolve_stream_ytdlp_sync, video_id)
    if entry is not None:
        return entry

    mirror_entry = await _resolve_via_public_mirrors_async(video_id)
    if mirror_entry:
        ADBLOCK_STATE["ads_blocked"] += 2
        ADBLOCK_STATE["trackers_stripped"] += 4
        _stream_cache[video_id] = mirror_entry
        return mirror_entry

    raise RuntimeError(
        f"YouTube blocked this IP ({last_err}). Open YT Login in the top bar and paste cookies.txt for reliable playback."
    )


def _resolve_stream_sync(video_id: str) -> Dict[str, Any]:
    entry, last_err = _resolve_stream_ytdlp_sync(video_id)
    if entry is not None:
        return entry
    try:
        loop = asyncio.new_event_loop()
        try:
            mirror_entry = loop.run_until_complete(_resolve_via_public_mirrors_async(video_id))
        finally:
            loop.close()
        if mirror_entry:
            ADBLOCK_STATE["ads_blocked"] += 2
            ADBLOCK_STATE["trackers_stripped"] += 4
            _stream_cache[video_id] = mirror_entry
            return mirror_entry
    except Exception:
        pass
    raise RuntimeError(
        f"YouTube blocked this IP ({last_err}). Open YT Login in the top bar and paste cookies.txt for reliable playback."
    )


def _download_to_stream_cache_sync(video_id: str, background: bool = False) -> Path:
    """Bulletproof yt-dlp download into disk stream_cache/ (EXACT same engine as working Downloads!)."""
    existing = _find_downloaded_file(video_id) or _find_stream_cache_file(video_id)
    if existing:
        return existing

    if yt_dlp is None:
        raise RuntimeError("yt-dlp is not installed")

    safe_vid = re.sub(r"[^a-zA-Z0-9_-]", "", video_id or "")
    if not safe_vid:
        raise RuntimeError("Invalid videoId")

    acquired_bg = False
    if background:
        acquired_bg = _bg_cache_sem.acquire(blocking=False)
        if not acquired_bg:
            raise RuntimeError("Background cache busy")

    try:
        clk = _get_cache_lock(safe_vid)
        with clk:
            existing = _find_downloaded_file(safe_vid) or _find_stream_cache_file(safe_vid)
            if existing:
                return existing

            STREAM_CACHE_DIR.mkdir(parents=True, exist_ok=True)
            outtmpl = str(STREAM_CACHE_DIR / f"{safe_vid}.%(ext)s")

            ydl_opts: Dict[str, Any] = {
                "format": "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
                "outtmpl": outtmpl,
                "quiet": True,
                "no_warnings": True,
                "noplaylist": True,
                "geo_bypass": True,
                "nocheckcertificate": True,
                "overwrites": True,
                "concurrent_fragment_downloads": 4,
                "buffersize": 65536,
                "http_chunk_size": 1048576,  # 1 MB chunks keep YouTube CDN fast & unthrottled
                "socket_timeout": 12,
                "retries": 2,
            }
            _apply_auth_to_ydl_opts(ydl_opts)

            url = f"https://music.youtube.com/watch?v={safe_vid}"
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=True)
                final_path = None
                req_dls = info.get("requested_downloads") or []
                if req_dls and req_dls[0].get("filepath"):
                    final_path = req_dls[0]["filepath"]
                if not final_path:
                    final_path = ydl.prepare_filename(info)

            final_p = Path(final_path)
            if not final_p.is_file() or final_p.stat().st_size <= 8192:
                found = _find_stream_cache_file(safe_vid)
                if found:
                    final_p = found
                else:
                    raise RuntimeError("Cached audio file missing or empty after yt-dlp download")

            ADBLOCK_STATE["ads_blocked"] += 2
            ADBLOCK_STATE["trackers_stripped"] += 4
            _log_stream(f"cached {safe_vid} -> {final_p.name} ({final_p.stat().st_size // 1024} KB)")
            _prune_stream_cache(keep_video_id=safe_vid)
            return final_p
    finally:
        if acquired_bg:
            _bg_cache_sem.release()


def _schedule_bg_cache(video_id: str) -> None:
    if IS_CLOUD:
        return
    if _find_downloaded_file(video_id) or _find_stream_cache_file(video_id):
        return
    with _disk_inflight_lock:
        if video_id in _disk_cache_inflight:
            return
        _disk_cache_inflight.add(video_id)

    def _run():
        try:
            _download_to_stream_cache_sync(video_id, background=True)
        except Exception as e:
            _log_stream(f"bg-cache skipped for {video_id}: {e}")
        finally:
            with _disk_inflight_lock:
                _disk_cache_inflight.discard(video_id)

    threading.Thread(target=_run, daemon=True).start()


def _build_upstream_media_headers(info: Dict[str, Any], range_hdr: Optional[str]) -> Dict[str, str]:
    raw = info.get("headers") or {}
    headers: Dict[str, str] = {}
    for k, v in raw.items():
        kl = k.lower()
        # Drop Accept-Encoding so byte ranges match raw media bytes 1:1
        if kl in ("host", "content-length", "accept-encoding", "connection"):
            continue
        headers[k] = str(v)
    headers.setdefault(
        "User-Agent",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    )
    headers.setdefault("Accept", "*/*")
    headers["Accept-Encoding"] = "identity"
    if range_hdr:
        headers["Range"] = range_hdr
    return headers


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

        # Fast-path: If already in local stream_cache, copy (or ffmpeg-convert) in milliseconds!
        cached_src = _find_stream_cache_file(vid)
        final_p: Optional[Path] = None
        duration_val = track.get("duration") or 0

        if cached_src is not None and cached_src.is_file():
            try:
                with _dl_lock:
                    DOWNLOAD_JOBS[vid]["status"] = "processing"
                    DOWNLOAD_JOBS[vid]["progress"] = 80.0
                if use_mp3:
                    dest = out_dir / f"{base_name}.mp3"
                    proc = subprocess.run(
                        ["ffmpeg", "-y", "-i", str(cached_src), "-vn", "-ab", "320k", str(dest)],
                        stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL,
                        timeout=60,
                    )
                    if proc.returncode == 0 and dest.is_file() and dest.stat().st_size > 4096:
                        final_p = dest
                else:
                    dest = out_dir / f"{base_name}{cached_src.suffix}"
                    shutil.copy2(cached_src, dest)
                    if dest.is_file() and dest.stat().st_size > 4096:
                        final_p = dest
            except Exception as ce:
                _log_stream(f"cache copy fallback to yt-dlp for {vid}: {ce}")
                final_p = None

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
            "concurrent_fragment_downloads": 4,
            "http_chunk_size": 1048576,
            "extractor_args": {"youtube": {"skip": ["translated_subs"]}},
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

        if final_p is None:
            url = f"https://music.youtube.com/watch?v={vid}"
            with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                info = ydl.extract_info(url, download=True)
                duration_val = duration_val or int(info.get("duration") or 0)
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
            "duration": duration_val,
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


# ----------------- v8.0 Google Auth, Friends, Synced Playlists, Blends & Overlap % -----------------

_DB_LOCK = threading.Lock()
_AUTH_FALLBACK_SECRET = hashlib.sha256(f"bitu-auth::{APP_DATA_DIR}".encode()).digest()


def _jwt_secret() -> bytes:
    if AUTH_JWT_SECRET:
        return AUTH_JWT_SECRET.encode("utf-8")
    return _AUTH_FALLBACK_SECRET


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(s: str) -> bytes:
    pad = "=" * ((4 - len(s) % 4) % 4)
    return base64.urlsafe_b64decode((s + pad).encode("ascii"))


def _sign_session_token(user_id: str, ttl_days: int = 30) -> str:
    payload = {
        "sub": user_id,
        "iat": int(time.time()),
        "exp": int(time.time()) + ttl_days * 86400,
    }
    if _pyjwt is not None:
        try:
            return _pyjwt.encode(payload, _jwt_secret(), algorithm="HS256")
        except Exception:
            pass
    header_b = _b64url_encode(json.dumps({"alg": "HS256", "typ": "JWT"}, separators=(",", ":")).encode())
    payload_b = _b64url_encode(json.dumps(payload, separators=(",", ":")).encode())
    msg = f"{header_b}.{payload_b}".encode("ascii")
    sig = hmac.new(_jwt_secret(), msg, hashlib.sha256).digest()
    return f"{header_b}.{payload_b}.{_b64url_encode(sig)}"


def _verify_session_token(token: str) -> Optional[str]:
    if not token:
        return None
    token = token.strip()
    if _pyjwt is not None:
        try:
            data = _pyjwt.decode(token, _jwt_secret(), algorithms=["HS256"])
            sub = data.get("sub")
            return str(sub) if sub else None
        except Exception:
            return None
    parts = token.split(".")
    if len(parts) != 3:
        return None
    msg = f"{parts[0]}.{parts[1]}".encode("ascii")
    expected = hmac.new(_jwt_secret(), msg, hashlib.sha256).digest()
    try:
        actual = _b64url_decode(parts[2])
    except Exception:
        return None
    if not hmac.compare_digest(expected, actual):
        return None
    try:
        payload = json.loads(_b64url_decode(parts[1]))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        sub = payload.get("sub")
        return str(sub) if sub else None
    except Exception:
        return None


def _init_accounts_db() -> None:
    ACCOUNTS_DB.parent.mkdir(parents=True, exist_ok=True)
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS users (
                    id TEXT PRIMARY KEY,
                    google_sub TEXT UNIQUE NOT NULL,
                    email TEXT NOT NULL,
                    name TEXT NOT NULL,
                    picture TEXT DEFAULT '',
                    friend_code TEXT UNIQUE NOT NULL,
                    privacy TEXT DEFAULT 'friends',
                    created_at REAL NOT NULL
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS friendships (
                    user_id TEXT NOT NULL,
                    friend_id TEXT NOT NULL,
                    created_at REAL NOT NULL,
                    PRIMARY KEY (user_id, friend_id)
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS user_playlists (
                    user_id TEXT NOT NULL,
                    payload_json TEXT NOT NULL,
                    updated_at REAL NOT NULL,
                    PRIMARY KEY (user_id)
                )
            """)
            conn.execute("""
                CREATE TABLE IF NOT EXISTS play_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    user_id TEXT NOT NULL,
                    video_id TEXT NOT NULL,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    played_at REAL NOT NULL
                )
            """)
            conn.execute("CREATE INDEX IF NOT EXISTS idx_plays_user ON play_events(user_id, played_at)")
            conn.commit()
        finally:
            conn.close()


_init_accounts_db()


def _gen_friend_code(conn: sqlite3.Connection) -> str:
    alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    for _ in range(30):
        code = "BITU-" + "".join(random.choices(alphabet, k=5))
        row = conn.execute("SELECT 1 FROM users WHERE friend_code = ?", (code,)).fetchone()
        if not row:
            return code
    return "BITU-" + uuid.uuid4().hex[:6].upper()


def _db_user_row(conn: sqlite3.Connection, user_id: str) -> Optional[Dict[str, Any]]:
    row = conn.execute(
        "SELECT id, google_sub, email, name, picture, friend_code, privacy, created_at FROM users WHERE id = ?",
        (user_id,),
    ).fetchone()
    if not row:
        return None
    return {
        "id": row[0],
        "email": row[2],
        "name": row[3],
        "picture": row[4],
        "friendCode": row[5],
        "privacy": row[6] or "friends",
        "createdAt": row[7],
    }


def _get_current_user(request: Request) -> Optional[Dict[str, Any]]:
    auth_hdr = request.headers.get("authorization") or ""
    token = ""
    if auth_hdr.lower().startswith("bearer "):
        token = auth_hdr[7:].strip()
    if not token:
        token = (request.cookies.get("bitu_session") or "").strip()
    uid = _verify_session_token(token)
    if not uid:
        return None
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            return _db_user_row(conn, uid)
        finally:
            conn.close()


def _require_user(request: Request) -> Dict[str, Any]:
    u = _get_current_user(request)
    if not u:
        raise HTTPException(status_code=401, detail="Sign in with Google first")
    return u


async def _verify_google_id_token(id_token: str) -> Dict[str, Any]:
    token = (id_token or "").strip()
    if not token:
        raise HTTPException(status_code=400, detail="Missing Google ID token")
    async with httpx.AsyncClient(timeout=8.0) as client:
        r = await client.get("https://oauth2.googleapis.com/tokeninfo", params={"id_token": token})
    if r.status_code != 200:
        raise HTTPException(status_code=401, detail="Invalid Google ID token")
    info = r.json()
    if info.get("email_verified") not in ("true", True):
        raise HTTPException(status_code=401, detail="Google email is not verified")
    aud = (info.get("aud") or "").strip()
    if GOOGLE_CLIENT_ID and aud != GOOGLE_CLIENT_ID:
        raise HTTPException(status_code=401, detail="Google token audience mismatch")
    sub = (info.get("sub") or "").strip()
    email = (info.get("email") or "").strip()
    if not sub or not email:
        raise HTTPException(status_code=401, detail="Incomplete Google profile")
    name = (info.get("name") or email.split("@")[0]).strip()[:60]
    picture = (info.get("picture") or "").strip()
    return {"sub": sub, "email": email, "name": name, "picture": picture}


def _norm_song_key(track: Dict[str, Any]) -> str:
    vid = (track.get("videoId") or "").strip().lower()
    if vid:
        return f"vid:{vid}"
    title = re.sub(r"\s+", " ", (track.get("title") or "").strip().lower())
    artist = re.sub(r"\s+", " ", (track.get("artist") or "").strip().lower())
    return f"ta:{artist}::{title}"


def _norm_artist_key(artist_raw: str) -> str:
    s = (artist_raw or "").lower()
    s = re.sub(r"\s*-\s*topic\b", "", s)
    s = s.split(",")[0].split("&")[0].split("feat.")[0].split("ft.")[0]
    return re.sub(r"\s+", " ", s).strip()


def _extract_user_catalog(conn: sqlite3.Connection, user_id: str) -> Dict[str, Any]:
    row = conn.execute("SELECT payload_json FROM user_playlists WHERE user_id = ?", (user_id,)).fetchone()
    payload = {"liked": [], "playlists": []}
    if row and row[0]:
        try:
            parsed = json.loads(row[0])
            if isinstance(parsed, dict):
                payload = {
                    "liked": parsed.get("liked") if isinstance(parsed.get("liked"), list) else [],
                    "playlists": parsed.get("playlists") if isinstance(parsed.get("playlists"), list) else [],
                }
        except Exception:
            pass
    plays = conn.execute(
        "SELECT video_id, title, artist, played_at FROM play_events WHERE user_id = ? ORDER BY played_at DESC LIMIT 500",
        (user_id,),
    ).fetchall()
    return {"liked": payload["liked"], "playlists": payload["playlists"], "plays": plays}


def _compute_overlap_metrics(cat_a: Dict[str, Any], cat_b: Dict[str, Any]) -> Dict[str, Any]:
    songs_a = set()
    songs_b = set()
    for t in cat_a["liked"]:
        if isinstance(t, dict):
            songs_a.add(_norm_song_key(t))
    for pl in cat_a["playlists"]:
        for t in (pl.get("tracks") or []):
            if isinstance(t, dict):
                songs_a.add(_norm_song_key(t))

    for t in cat_b["liked"]:
        if isinstance(t, dict):
            songs_b.add(_norm_song_key(t))
    for pl in cat_b["playlists"]:
        for t in (pl.get("tracks") or []):
            if isinstance(t, dict):
                songs_b.add(_norm_song_key(t))

    union_songs = songs_a | songs_b
    shared_songs = songs_a & songs_b
    playlist_match_pct = round((len(shared_songs) / len(union_songs)) * 100, 1) if union_songs else 0.0

    # Time-decayed artist affinity vector for listening taste match %
    now = time.time()

    def _artist_vec(cat: Dict[str, Any]) -> Dict[str, float]:
        vec: Dict[str, float] = {}
        for vid, title, artist, ts in cat["plays"]:
            ak = _norm_artist_key(artist or "")
            if not ak:
                continue
            age_days = max(0.0, (now - float(ts or now)) / 86400.0)
            decay = 0.5 ** (age_days / 30.0)
            vec[ak] = vec.get(ak, 0.0) + decay
        # Fallback to playlist artists if play history is sparse
        if not vec:
            for t in cat["liked"]:
                if isinstance(t, dict):
                    ak = _norm_artist_key(t.get("artist") or "")
                    if ak:
                        vec[ak] = vec.get(ak, 0.0) + 1.0
            for pl in cat["playlists"]:
                for t in (pl.get("tracks") or []):
                    if isinstance(t, dict):
                        ak = _norm_artist_key(t.get("artist") or "")
                        if ak:
                            vec[ak] = vec.get(ak, 0.0) + 0.5
        return vec

    va = _artist_vec(cat_a)
    vb = _artist_vec(cat_b)
    common_artists = set(va.keys()) & set(vb.keys())
    if va and vb and common_artists:
        dot = sum(va[k] * vb[k] for k in common_artists)
        na = sum(v * v for v in va.values()) ** 0.5
        nb = sum(v * v for v in vb.values()) ** 0.5
        listening_match_pct = round((dot / (na * nb)) * 100, 1) if (na * nb) > 0 else 0.0
    else:
        listening_match_pct = 0.0

    top_shared_artists = sorted(common_artists, key=lambda k: min(va[k], vb[k]), reverse=True)[:5]
    return {
        "playlistMatchPct": playlist_match_pct,
        "listeningMatchPct": listening_match_pct,
        "sharedSongsCount": len(shared_songs),
        "totalUniqueSongs": len(union_songs),
        "topSharedArtists": top_shared_artists,
    }


def _build_blend_tracks(user_ids: List[str], limit: int = 40) -> List[Dict[str, Any]]:
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            buckets: List[List[Dict[str, Any]]] = []
            for uid in user_ids:
                u = _db_user_row(conn, uid)
                tag = u["name"] if u else uid[:8]
                cat = _extract_user_catalog(conn, uid)
                pool: List[Dict[str, Any]] = []
                seen = set()
                for t in cat["liked"]:
                    if isinstance(t, dict) and t.get("videoId") and t["videoId"] not in seen:
                        seen.add(t["videoId"])
                        item = dict(t)
                        item["blendFrom"] = tag
                        pool.append(item)
                for pl in cat["playlists"]:
                    for t in (pl.get("tracks") or []):
                        if isinstance(t, dict) and t.get("videoId") and t["videoId"] not in seen:
                            seen.add(t["videoId"])
                            item = dict(t)
                            item["blendFrom"] = tag
                            pool.append(item)
                random.shuffle(pool)
                buckets.append(pool)
        finally:
            conn.close()

    blended: List[Dict[str, Any]] = []
    used_vids = set()
    added = True
    while added and len(blended) < limit:
        added = False
        for b in buckets:
            while b:
                cand = b.pop(0)
                vid = cand.get("videoId")
                if vid and vid not in used_vids:
                    used_vids.add(vid)
                    blended.append(cand)
                    added = True
                    break
            if len(blended) >= limit:
                break

    # Artist-aware spacing pass so blended tracks don't clump by artist
    spaced: List[Dict[str, Any]] = []
    rem = list(blended)
    while rem:
        last_art = _norm_artist_key(spaced[-1].get("artist") or "") if spaced else ""
        pick_idx = 0
        if last_art:
            for i, cand in enumerate(rem):
                if _norm_artist_key(cand.get("artist") or "") != last_art:
                    pick_idx = i
                    break
        spaced.append(rem.pop(pick_idx))
    return spaced[:limit]


class GoogleLoginReq(BaseModel):
    id_token: str


@app.get("/api/auth/config")
async def google_auth_config():
    return {
        "enabled": bool(GOOGLE_CLIENT_ID),
        "clientId": GOOGLE_CLIENT_ID,
        "jwtLibrary": _pyjwt is not None,
        "build": "v8.2-auth-fresh",
        "dbPath": str(ACCOUNTS_DB),
    }


@app.post("/api/auth/google")
async def google_login(body: GoogleLoginReq, response: Response):
    profile = await _verify_google_id_token(body.id_token)
    now = time.time()
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            row = conn.execute("SELECT id FROM users WHERE google_sub = ?", (profile["sub"],)).fetchone()
            if row:
                uid = row[0]
                conn.execute(
                    "UPDATE users SET email = ?, name = ?, picture = ? WHERE id = ?",
                    (profile["email"], profile["name"], profile["picture"], uid),
                )
            else:
                uid = uuid.uuid4().hex[:16]
                fcode = _gen_friend_code(conn)
                conn.execute(
                    "INSERT INTO users (id, google_sub, email, name, picture, friend_code, privacy, created_at) VALUES (?, ?, ?, ?, ?, ?, 'friends', ?)",
                    (uid, profile["sub"], profile["email"], profile["name"], profile["picture"], fcode, now),
                )
                # Seed synced playlists from local library on first login if empty
                existing_pl = conn.execute("SELECT 1 FROM user_playlists WHERE user_id = ?", (uid,)).fetchone()
                if not existing_pl:
                    local_lib = _load_library()
                    conn.execute(
                        "INSERT INTO user_playlists (user_id, payload_json, updated_at) VALUES (?, ?, ?)",
                        (uid, json.dumps({"liked": local_lib.get("liked", []), "playlists": local_lib.get("playlists", [])}), now),
                    )
            conn.commit()
            user = _db_user_row(conn, uid)
        finally:
            conn.close()

    token = _sign_session_token(uid)
    response.set_cookie(
        key="bitu_session",
        value=token,
        httponly=True,
        samesite="lax",
        secure=IS_CLOUD,
        max_age=30 * 86400,
        path="/",
    )
    return {"ok": True, "token": token, "user": user}


@app.post("/api/auth/google/logout")
async def google_logout(response: Response):
    response.delete_cookie("bitu_session", path="/")
    return {"ok": True}


@app.get("/api/me")
async def get_me(request: Request):
    user = _get_current_user(request)
    if not user:
        return {"authenticated": False, "user": None}
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            cat = _extract_user_catalog(conn, user["id"])
            friend_cnt = conn.execute(
                "SELECT COUNT(*) FROM friendships WHERE user_id = ?", (user["id"],)
            ).fetchone()[0]
        finally:
            conn.close()
    return {
        "authenticated": True,
        "user": user,
        "friendsCount": friend_cnt,
        "likedCount": len(cat["liked"]),
        "playlistsCount": len(cat["playlists"]),
        "playsCount": len(cat["plays"]),
    }


class PrivacyReq(BaseModel):
    privacy: str


@app.post("/api/me/privacy")
async def set_privacy(body: PrivacyReq, request: Request):
    user = _require_user(request)
    priv = (body.privacy or "friends").lower()
    if priv not in ("private", "friends", "blend"):
        raise HTTPException(status_code=400, detail="Privacy must be private, friends, or blend")
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            conn.execute("UPDATE users SET privacy = ? WHERE id = ?", (priv, user["id"]))
            conn.commit()
            updated = _db_user_row(conn, user["id"])
        finally:
            conn.close()
    return {"ok": True, "user": updated}


class AddFriendReq(BaseModel):
    friend_code: str


@app.get("/api/friends")
async def list_friends(request: Request):
    user = _require_user(request)
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            my_cat = _extract_user_catalog(conn, user["id"])
            rows = conn.execute(
                """
                SELECT u.id, u.name, u.picture, u.friend_code, u.privacy
                FROM friendships f
                JOIN users u ON u.id = f.friend_id
                WHERE f.user_id = ?
                ORDER BY u.name ASC
                """,
                (user["id"],),
            ).fetchall()
            friends = []
            for fid, fname, fpic, fcode, fpriv in rows:
                fcat = _extract_user_catalog(conn, fid)
                if fpriv == "private":
                    overlap = {"playlistMatchPct": 0.0, "listeningMatchPct": 0.0, "sharedSongsCount": 0, "totalUniqueSongs": 0, "topSharedArtists": []}
                else:
                    overlap = _compute_overlap_metrics(my_cat, fcat)
                friends.append({
                    "id": fid,
                    "name": fname,
                    "picture": fpic,
                    "friendCode": fcode,
                    "privacy": fpriv,
                    "playlistsCount": len(fcat["playlists"]) if fpriv != "private" else 0,
                    "overlap": overlap,
                })
        finally:
            conn.close()
    return {"friends": friends}


@app.post("/api/friends/add")
async def add_friend(body: AddFriendReq, request: Request):
    user = _require_user(request)
    code = (body.friend_code or "").strip().upper()
    if not code:
        raise HTTPException(status_code=400, detail="Enter a friend code")
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            target = conn.execute("SELECT id, name, friend_code FROM users WHERE friend_code = ?", (code,)).fetchone()
            if not target:
                raise HTTPException(status_code=404, detail="Friend code not found")
            fid = target[0]
            if fid == user["id"]:
                raise HTTPException(status_code=400, detail="You cannot add yourself")
            now = time.time()
            conn.execute("INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)", (user["id"], fid, now))
            conn.execute("INSERT OR IGNORE INTO friendships (user_id, friend_id, created_at) VALUES (?, ?, ?)", (fid, user["id"], now))
            conn.commit()
        finally:
            conn.close()
    return {"ok": True, "friend": {"id": fid, "name": target[1], "friendCode": target[2]}}


@app.delete("/api/friends/{friend_id}")
async def remove_friend(friend_id: str, request: Request):
    user = _require_user(request)
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            conn.execute("DELETE FROM friendships WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)", (user["id"], friend_id, friend_id, user["id"]))
            conn.commit()
        finally:
            conn.close()
    return {"ok": True}


class SyncPlaylistsReq(BaseModel):
    liked: List[Dict[str, Any]] = []
    playlists: List[Dict[str, Any]] = []


@app.post("/api/playlists/sync")
async def sync_playlists(body: SyncPlaylistsReq, request: Request):
    user = _require_user(request)
    payload = {
        "liked": (body.liked or [])[:300],
        "playlists": (body.playlists or [])[:50],
    }
    now = time.time()
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            conn.execute(
                "INSERT INTO user_playlists (user_id, payload_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET payload_json = excluded.payload_json, updated_at = excluded.updated_at",
                (user["id"], json.dumps(payload), now),
            )
            conn.commit()
        finally:
            conn.close()
    return {"ok": True, "syncedAt": now}


@app.get("/api/friends/{friend_id}/playlists")
async def friend_playlists(friend_id: str, request: Request):
    user = _require_user(request)
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            rel = conn.execute(
                "SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ?", (user["id"], friend_id)
            ).fetchone()
            if not rel:
                raise HTTPException(status_code=403, detail="Not friends with this user")
            fuser = _db_user_row(conn, friend_id)
            if not fuser:
                raise HTTPException(status_code=404, detail="User not found")
            if fuser["privacy"] == "private":
                raise HTTPException(status_code=403, detail="Friend has set playlists to private")
            cat = _extract_user_catalog(conn, friend_id)
        finally:
            conn.close()
    return {"friend": fuser, "liked": cat["liked"], "playlists": cat["playlists"]}


class RecordPlayReq(BaseModel):
    videoId: str
    title: str = ""
    artist: str = ""


@app.post("/api/history/play")
async def record_play_event(body: RecordPlayReq, request: Request):
    user = _get_current_user(request)
    if not user or not body.videoId:
        return {"ok": False, "ignored": True}
    now = time.time()
    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            conn.execute(
                "INSERT INTO play_events (user_id, video_id, title, artist, played_at) VALUES (?, ?, ?, ?, ?)",
                (user["id"], body.videoId[:32], (body.title or "Track")[:160], (body.artist or "YouTube Music")[:140], now),
            )
            conn.execute(
                "DELETE FROM play_events WHERE user_id = ? AND id NOT IN (SELECT id FROM play_events WHERE user_id = ? ORDER BY played_at DESC LIMIT 500)",
                (user["id"], user["id"]),
            )
            conn.commit()
        finally:
            conn.close()
    return {"ok": True}


class CreateBlendReq(BaseModel):
    friend_ids: List[str]
    name: Optional[str] = None
    save: bool = True


@app.post("/api/blend/create")
async def create_blend(body: CreateBlendReq, request: Request):
    user = _require_user(request)
    fids = [str(x).strip() for x in (body.friend_ids or []) if str(x).strip() and str(x).strip() != user["id"]]
    if not fids:
        raise HTTPException(status_code=400, detail="Select at least one friend to blend with")

    with _DB_LOCK:
        conn = sqlite3.connect(str(ACCOUNTS_DB))
        try:
            my_cat = _extract_user_catalog(conn, user["id"])
            allowed_ids = [user["id"]]
            names = [user["name"]]
            overlaps = []
            for fid in fids[:5]:
                rel = conn.execute("SELECT 1 FROM friendships WHERE user_id = ? AND friend_id = ?", (user["id"], fid)).fetchone()
                if not rel:
                    continue
                fu = _db_user_row(conn, fid)
                if not fu or fu["privacy"] == "private":
                    continue
                allowed_ids.append(fid)
                names.append(fu["name"])
                fcat = _extract_user_catalog(conn, fid)
                overlaps.append({"friendId": fid, "friendName": fu["name"], **_compute_overlap_metrics(my_cat, fcat)})
        finally:
            conn.close()

    if len(allowed_ids) < 2:
        raise HTTPException(status_code=400, detail="No blendable friends found (check privacy settings)")

    tracks = _build_blend_tracks(allowed_ids, limit=40)
    blend_name = (body.name or "").strip() or ("Blend · " + " + ".join(names[:3]))
    blend_pl = {
        "id": "blend_" + uuid.uuid4().hex[:8],
        "name": blend_name,
        "source": "blend",
        "tracks": tracks,
    }
    if body.save:
        lib = _load_library()
        lib["playlists"] = [p for p in lib["playlists"] if p.get("id") != blend_pl["id"]]
        lib["playlists"].insert(0, blend_pl)
        _save_library(lib)
    return {"ok": True, "playlist": blend_pl, "overlaps": overlaps}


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
                    if len(_thumb_cache) > 80:
                        _thumb_cache.clear()
                    _thumb_cache[cache_key] = (r.content, ctype)
                    return Response(content=r.content, media_type=ctype, headers={"Cache-Control": "public, max-age=86400"})
            except Exception:
                continue

    logo_path = ASSETS_DIR / "logo.png"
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
        "stream_cache": _stream_cache_stats(),
        "proxy_circuit_open": _proxy_is_open(),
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
async def stream_audio(video_id: str, request: Request, proxy: int = 0, cache: int = 0):
    # 1. Local Downloads folder (~1 ms, full HTTP 206 seeking)
    dl_file = _find_downloaded_file(video_id)
    if dl_file is not None:
        return FileResponse(
            str(dl_file),
            media_type=_mime_for_ext(dl_file.suffix),
            headers={"Cache-Control": "public, max-age=3600", "X-Bituplayer-Via": "local-download"},
        )

    # 2. Local SSD stream_cache (~1 ms, full HTTP 206 seeking — warmed automatically for Next/Skip!)
    cached_file = _find_stream_cache_file(video_id)
    if cached_file is not None:
        return FileResponse(
            str(cached_file),
            media_type=_mime_for_ext(cached_file.suffix),
            headers={"Cache-Control": "public, max-age=3600", "X-Bituplayer-Via": "disk-cache"},
        )

    # 3. Bulletproof yt-dlp cache mode (explicit ?cache=1 OR proxy circuit-breaker tripped)
    if (not IS_CLOUD) and (cache or _proxy_is_open()):
        try:
            fp = await asyncio.to_thread(_download_to_stream_cache_sync, video_id, False)
            return FileResponse(
                str(fp),
                media_type=_mime_for_ext(fp.suffix),
                headers={"Cache-Control": "public, max-age=3600", "X-Bituplayer-Via": "ytdlp-cache"},
            )
        except Exception as e:
            _log_stream(f"ytdlp-cache failed for {video_id}: {e}")
            if cache:
                raise HTTPException(status_code=502, detail=f"Playback failed: {e}")

    # 4. Fast HTTP/1.1 Direct Proxy with exact yt-dlp headers (NO 302 redirect, NO HTTP/2 CDN stalls!)
    range_hdr = request.headers.get("range")
    client = get_media_http_client()
    upstream = None
    info: Optional[Dict[str, Any]] = None
    proxy_err: Optional[str] = None

    for attempt in range(2):
        try:
            if attempt == 1:
                _stream_cache.pop(video_id, None)
            info = await _resolve_stream_async(video_id)
            headers = _build_upstream_media_headers(info, range_hdr)
            req = client.build_request("GET", info["url"], headers=headers)
            resp = await client.send(req, stream=True)
            ctype = (resp.headers.get("content-type") or "").lower()
            clen = resp.headers.get("content-length")
            if resp.status_code in (200, 206) and "text/html" not in ctype and (clen is None or clen != "0"):
                upstream = resp
                _proxy_record_success()
                break
            proxy_err = f"HTTP {resp.status_code} ({ctype or 'no-type'})"
            await resp.aclose()
        except Exception as e:
            proxy_err = str(e)

    if upstream is None:
        _proxy_record_failure(proxy_err or "upstream rejected")
        # Seamless fallback inside the SAME request to the working yt-dlp download engine!
        if not IS_CLOUD:
            try:
                fp = await asyncio.to_thread(_download_to_stream_cache_sync, video_id, False)
                return FileResponse(
                    str(fp),
                    media_type=_mime_for_ext(fp.suffix),
                    headers={"Cache-Control": "public, max-age=3600", "X-Bituplayer-Via": "ytdlp-fallback"},
                )
            except Exception as e2:
                raise HTTPException(status_code=502, detail=f"Stream proxy ({proxy_err}) and yt-dlp fallback ({e2}) both failed.")
        raise HTTPException(status_code=502, detail=f"Stream failed: {proxy_err}")

    # Schedule silent background disk-cache copy so replay / seek / Download is instant next time!
    _schedule_bg_cache(video_id)

    resp_headers = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-cache",
        "X-Bituplayer-Via": f"http1-proxy:{info.get('via', 'yt-dlp') if info else 'yt-dlp'}",
    }
    for h in ("content-length", "content-range", "content-type"):
        if h in upstream.headers:
            resp_headers[h.title()] = upstream.headers[h]
    resp_headers.setdefault("Content-Type", (info or {}).get("mime", "audio/mp4"))

    async def adaptive_body_iter():
        small_sent = 0
        buf = bytearray()
        try:
            async for chunk in upstream.aiter_bytes(chunk_size=16384):
                if small_sent < 3:
                    yield chunk
                    small_sent += 1
                else:
                    buf.extend(chunk)
                    if len(buf) >= 131072:
                        yield bytes(buf)
                        buf.clear()
            if buf:
                yield bytes(buf)
        except Exception as se:
            _log_stream(f"mid-stream error on {video_id}: {se}")
        finally:
            await upstream.aclose()

    return StreamingResponse(
        adaptive_body_iter(),
        status_code=upstream.status_code,
        headers=resp_headers,
        media_type=resp_headers.get("Content-Type", "audio/mp4"),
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


# ----------------- Internet-Ready Jamming v2 (Delta Sync + Barrier + Fair Mix + QR + Chat) -----------------

JAM_ROOMS: Dict[str, Dict[str, Any]] = {}
_JAM_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
_JAM_MAX_CLIENTS = 20
_JAM_EMPTY_GRACE_SECS = 300  # Keep empty room alive 5 min for reconnects/refreshes
_JAM_BARRIER_TIMEOUT_SECS = 3.0
_JAM_CHAT_LIMIT = 30
_JAM_QUEUE_LIMIT = 60
_JAM_COLORS = [
    "#ef4444", "#f59e0b", "#22c55e", "#3b82f6",
    "#a855f7", "#ec4899", "#14b8a6", "#f97316",
]
_JAM_VALID_MODES = ("open", "dj", "broadcast")


def _gen_room_code() -> str:
    for _ in range(20):
        code = "".join(random.choices(_JAM_ALPHABET, k=6))
        if code not in JAM_ROOMS:
            return code
    return uuid.uuid4().hex[:6].upper()


def _jam_pick_color(room: Dict[str, Any]) -> str:
    used = {c.get("color") for c in room["clients"].values()}
    for col in _JAM_COLORS:
        if col not in used:
            return col
    return _JAM_COLORS[len(room["clients"]) % len(_JAM_COLORS)]


def _jam_slim_track(track: Optional[Dict[str, Any]], fallback_by: str = "", fallback_color: str = "", fallback_id: str = "") -> Optional[Dict[str, Any]]:
    if not isinstance(track, dict) or not track.get("videoId"):
        return None
    out = {
        "videoId": str(track["videoId"]),
        "title": str(track.get("title") or "Untitled")[:160],
        "artist": str(track.get("artist") or "YouTube Music")[:140],
        "artistId": track.get("artistId"),
        "album": str(track.get("album") or "")[:120],
        "duration": int(track.get("duration") or 0),
        "year": str(track.get("year") or "")[:8],
        "thumbnail": str(track.get("thumbnail") or f"https://i.ytimg.com/vi/{track['videoId']}/hqdefault.jpg"),
        "source": str(track.get("source") or "ytmusic"),
    }
    added_by = track.get("addedBy") or fallback_by
    added_color = track.get("addedByColor") or fallback_color
    added_id = track.get("addedById") or fallback_id
    if added_by:
        out["addedBy"] = str(added_by)[:28]
    if added_color:
        out["addedByColor"] = str(added_color)[:16]
    if added_id:
        out["addedById"] = str(added_id)[:24]
    return out


def _jam_new_room(code: str, mode: str = "open", state: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    now = time.time()
    clean_mode = mode if mode in _JAM_VALID_MODES else "dj"
    src_st = state if isinstance(state, dict) else {}
    raw_q = src_st.get("queue") or []
    slim_q = [t for t in (_jam_slim_track(x) for x in raw_q[:_JAM_QUEUE_LIMIT]) if t is not None]
    slim_track = _jam_slim_track(src_st.get("track"))
    q_idx = int(src_st.get("queueIndex", -1))
    if q_idx >= len(slim_q):
        q_idx = 0 if slim_q else -1
    if slim_track is None and 0 <= q_idx < len(slim_q):
        slim_track = slim_q[q_idx]

    return {
        "code": code,
        "host_id": None,
        "mode": clean_mode,
        "locked": False,
        "seq": 1,
        "created_at": now,
        "last_active_at": now,
        "empty_since": None,
        "cleanup_task": None,
        "prepare": None,
        "prepare_task": None,
        "skip_votes": {"videoId": slim_track["videoId"] if slim_track else "", "voters": set()},
        "chat": [],
        "state": {
            "track": slim_track,
            "queue": slim_q,
            "queueIndex": q_idx,
            "isPlaying": bool(src_st.get("isPlaying", False)),
            "currentTime": float(src_st.get("currentTime") or 0.0),
            "anchorServerTime": now,
            "startAt": None,
            "updatedAt": now,
        },
        "clients": {},
    }


def _jam_next_seq(room: Dict[str, Any]) -> int:
    room["seq"] = int(room.get("seq", 0)) + 1
    room["last_active_at"] = time.time()
    return room["seq"]


def _jam_can_control_playback(room: Dict[str, Any], cid: str) -> bool:
    if cid == room["host_id"]:
        return True
    return room["mode"] == "open"


def _jam_can_add_queue(room: Dict[str, Any], cid: str) -> bool:
    if cid == room["host_id"]:
        return True
    return room["mode"] in ("open", "dj")


def _jam_can_manage_queue(room: Dict[str, Any], cid: str) -> bool:
    if cid == room["host_id"]:
        return True
    return room["mode"] == "open"


def _room_participants(room: Dict[str, Any]) -> List[Dict[str, Any]]:
    return [
        {
            "id": cid,
            "name": c["name"],
            "color": c.get("color", "#f59e0b"),
            "isHost": cid == room["host_id"],
            "rttMs": int(c.get("rttMs") or 0),
            "status": c.get("status", "synced"),
        }
        for cid, c in room["clients"].items()
    ]


def _jam_skip_vote_info(room: Dict[str, Any]) -> Dict[str, Any]:
    sv = room.get("skip_votes") or {"videoId": "", "voters": set()}
    n = max(1, len(room["clients"]))
    needed = (n // 2) + 1
    return {
        "videoId": sv.get("videoId", ""),
        "count": len(sv.get("voters") or ()),
        "needed": needed,
        "voters": list(sv.get("voters") or ()),
    }


def _computed_state(room: Dict[str, Any]) -> Dict[str, Any]:
    now = time.time()
    st = dict(room["state"])
    anchor = float(st.get("anchorServerTime") or st.get("updatedAt") or now)
    start_at = st.get("startAt")
    if st.get("isPlaying"):
        if start_at and now < float(start_at):
            pass  # Waiting for scheduled start
        else:
            ref = float(start_at) if start_at and float(start_at) >= anchor else anchor
            elapsed = max(0.0, now - ref)
            st["currentTime"] = float(st.get("currentTime") or 0.0) + elapsed
            st["anchorServerTime"] = now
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


def _jam_cancel_prepare(room: Dict[str, Any]) -> None:
    task = room.get("prepare_task")
    if task and not task.done():
        task.cancel()
    room["prepare_task"] = None
    room["prepare"] = None


async def _jam_emit_track_start(room: Dict[str, Any], prepare_id: str) -> None:
    prep = room.get("prepare")
    if not prep or prep.get("id") != prepare_id:
        return
    now = time.time()
    lead = 0.06 if len(room["clients"]) <= 1 else 0.25
    start_at = now + lead
    st = room["state"]
    st["anchorServerTime"] = start_at
    st["startAt"] = start_at
    st["updatedAt"] = now
    seq = _jam_next_seq(room)
    target_pos = float(st.get("currentTime") or 0.0)
    is_playing = bool(st.get("isPlaying", True))
    vid = prep.get("videoId", "")
    room["prepare"] = None
    room["prepare_task"] = None
    for c in room["clients"].values():
        c["status"] = "synced" if is_playing else "paused"
    await _jam_broadcast(
        room,
        {
            "type": "track_start",
            "seq": seq,
            "prepareId": prepare_id,
            "gen": prep.get("gen", 0),
            "videoId": vid,
            "position": target_pos,
            "isPlaying": is_playing,
            "startAt": start_at,
            "serverTime": now,
            "participants": _room_participants(room),
        },
    )


async def _jam_begin_track_change(
    room: Dict[str, Any],
    track: Optional[Dict[str, Any]],
    queue_index: int,
    position: float,
    is_playing: bool,
    by_name: str,
    origin_event: str = "",
) -> None:
    _jam_cancel_prepare(room)
    now = time.time()
    st = room["state"]
    slim = _jam_slim_track(track)
    if slim is None and 0 <= queue_index < len(st["queue"]):
        slim = st["queue"][queue_index]
    st["track"] = slim
    st["queueIndex"] = queue_index
    st["currentTime"] = max(0.0, float(position or 0.0))
    st["isPlaying"] = bool(is_playing)
    st["anchorServerTime"] = now
    st["startAt"] = None
    st["updatedAt"] = now

    vid = slim["videoId"] if slim else ""
    room["skip_votes"] = {"videoId": vid, "voters": set()}
    seq = _jam_next_seq(room)

    # Mark everyone buffering if preparing to play a track
    if slim and is_playing:
        prep_id = uuid.uuid4().hex[:8]
        cur_gen = room_latest_gen.get(room["code"], 0)
        room["prepare"] = {
            "id": prep_id,
            "videoId": vid,
            "gen": cur_gen,
            "readyIds": set(),
        }
        for c in room["clients"].values():
            c["status"] = "buffering"

        await _jam_broadcast(
            room,
            {
                "type": "track_prepare",
                "seq": seq,
                "prepareId": prep_id,
                "track": slim,
                "queueIndex": queue_index,
                "position": st["currentTime"],
                "isPlaying": True,
                "by": by_name,
                "originEvent": origin_event,
                "deadlineSecs": _JAM_BARRIER_TIMEOUT_SECS,
                "skipVotes": _jam_skip_vote_info(room),
                "serverTime": now,
                "participants": _room_participants(room),
            },
        )

        # Solo room starts right away; multi-client room waits up to 3.0s for client_ready
        if len(room["clients"]) <= 1:
            await _jam_emit_track_start(room, prep_id)
        else:
            async def _barrier_timer(pid: str):
                try:
                    await asyncio.sleep(_JAM_BARRIER_TIMEOUT_SECS)
                    await _jam_emit_track_start(room, pid)
                except asyncio.CancelledError:
                    pass

            room["prepare_task"] = asyncio.create_task(_barrier_timer(prep_id))
    else:
        for c in room["clients"].values():
            c["status"] = "paused"
        await _jam_broadcast(
            room,
            {
                "type": "track_change",
                "seq": seq,
                "track": slim,
                "queueIndex": queue_index,
                "position": st["currentTime"],
                "isPlaying": False,
                "by": by_name,
                "originEvent": origin_event,
                "skipVotes": _jam_skip_vote_info(room),
                "serverTime": now,
                "participants": _room_participants(room),
            },
        )


async def _jam_broadcast_participants(room: Dict[str, Any], notice: str = "") -> None:
    payload = {
        "type": "participants",
        "seq": _jam_next_seq(room),
        "hostId": room["host_id"],
        "mode": room["mode"],
        "hostOnly": room["mode"] != "open",
        "locked": bool(room.get("locked", False)),
        "participants": _room_participants(room),
        "skipVotes": _jam_skip_vote_info(room),
    }
    if notice:
        payload["notice"] = notice
    await _jam_broadcast(room, payload)


# ---- Pure-Python Zero-Dependency QR Code SVG Encoder (ISO/IEC 18004, ECC M, Ver 1..6) ----
_QR_GF_EXP = [0] * 512
_QR_GF_LOG = [0] * 256
_qr_x = 1
for _qr_i in range(255):
    _QR_GF_EXP[_qr_i] = _qr_x
    _QR_GF_LOG[_qr_x] = _qr_i
    _qr_x <<= 1
    if _qr_x & 0x100:
        _qr_x ^= 0x11D
for _qr_i in range(255, 512):
    _QR_GF_EXP[_qr_i] = _QR_GF_EXP[_qr_i - 255]

_QR_VER_M = [
    (1, 21, 16, 10, 1, 16, 0, 0, []),
    (2, 25, 28, 16, 1, 28, 0, 0, [6, 18]),
    (3, 29, 44, 26, 1, 44, 0, 0, [6, 22]),
    (4, 33, 64, 18, 2, 32, 0, 0, [6, 26]),
    (5, 37, 86, 24, 2, 43, 0, 0, [6, 30]),
    (6, 41, 108, 16, 4, 27, 0, 0, [6, 34]),
]


def _qr_gf_mul(a: int, b: int) -> int:
    return 0 if (a == 0 or b == 0) else _QR_GF_EXP[_QR_GF_LOG[a] + _QR_GF_LOG[b]]


def _qr_rs_encode(data: List[int], ec_len: int) -> List[int]:
    gen = [1]
    for i in range(ec_len):
        nxt = [0] * (len(gen) + 1)
        f = _QR_GF_EXP[i]
        for j, coef in enumerate(gen):
            nxt[j] ^= coef
            nxt[j + 1] ^= _qr_gf_mul(coef, f)
        gen = nxt
    buf = list(data) + [0] * ec_len
    for i in range(len(data)):
        coef = buf[i]
        if coef:
            for j in range(1, len(gen)):
                buf[i + j] ^= _qr_gf_mul(gen[j], coef)
    return buf[len(data):]


def _qr_bch_format(data5: int) -> int:
    val = data5 << 10
    for i in range(4, -1, -1):
        if val & (1 << (i + 10)):
            val ^= 0x537 << i
    return ((data5 << 10) | val) ^ 0x5412


def _make_qr_svg(text: str, module_px: int = 6, border: int = 3) -> str:
    raw = text.encode("utf-8")
    spec = None
    for s in _QR_VER_M:
        if len(raw) <= s[2] - 2:
            spec = s
            break
    if spec is None:
        raw = raw[:_QR_VER_M[-1][2] - 2]
        spec = _QR_VER_M[-1]

    ver, size, total_dcw, ec_len, g1_cnt, g1_len, g2_cnt, g2_len, align = spec
    bits = [0, 1, 0, 0] + [(len(raw) >> i) & 1 for i in range(7, -1, -1)]
    for b in raw:
        bits.extend((b >> i) & 1 for i in range(7, -1, -1))
    bits.extend([0] * min(4, total_dcw * 8 - len(bits)))
    while len(bits) % 8 != 0:
        bits.append(0)
    data_cw = [sum(bits[i + j] << (7 - j) for j in range(8)) for i in range(0, len(bits), 8)]
    pad_t = 0
    while len(data_cw) < total_dcw:
        data_cw.append(0xEC if pad_t == 0 else 0x11)
        pad_t ^= 1

    d_blocks, e_blocks, pos = [], [], 0
    for cnt, blen in ((g1_cnt, g1_len), (g2_cnt, g2_len)):
        for _ in range(cnt):
            blk = data_cw[pos:pos + blen]
            pos += blen
            d_blocks.append(blk)
            e_blocks.append(_qr_rs_encode(blk, ec_len))

    stream_cw = []
    for i in range(max(len(b) for b in d_blocks)):
        for blk in d_blocks:
            if i < len(blk):
                stream_cw.append(blk[i])
    for i in range(ec_len):
        for blk in e_blocks:
            stream_cw.append(blk[i])
    stream_bits = [(cw >> i) & 1 for cw in stream_cw for i in range(7, -1, -1)]

    mat = [[0] * size for _ in range(size)]
    resv = [[False] * size for _ in range(size)]

    def set_m(r: int, c: int, val: int) -> None:
        if 0 <= r < size and 0 <= c < size:
            mat[r][c] = val
            resv[r][c] = True

    for fr, fc in ((0, 0), (0, size - 7), (size - 7, 0)):
        for r in range(-1, 8):
            for c in range(-1, 8):
                rr, cc = fr + r, fc + c
                if 0 <= rr < size and 0 <= cc < size:
                    dark = (0 <= r <= 6 and 0 <= c <= 6) and (r in (0, 6) or c in (0, 6) or (2 <= r <= 4 and 2 <= c <= 4))
                    set_m(rr, cc, 1 if dark else 0)

    for ar in align:
        for ac in align:
            if resv[ar][ac]:
                continue
            for r in range(-2, 3):
                for c in range(-2, 3):
                    set_m(ar + r, ac + c, 1 if (abs(r) == 2 or abs(c) == 2 or (r == 0 and c == 0)) else 0)

    for i in range(8, size - 8):
        set_m(6, i, 1 if i % 2 == 0 else 0)
        set_m(i, 6, 1 if i % 2 == 0 else 0)
    set_m(4 * ver + 9, 8, 1)

    for i in range(9):
        if i != 6:
            resv[8][i] = True
            resv[i][8] = True
    for i in range(8):
        resv[8][size - 1 - i] = True
        resv[size - 1 - i][8] = True

    bidx, col, upward = 0, size - 1, True
    while col > 0:
        if col == 6:
            col -= 1
        rows = range(size - 1, -1, -1) if upward else range(size)
        for r in rows:
            for dc in (0, -1):
                c = col + dc
                if not resv[r][c]:
                    mat[r][c] = stream_bits[bidx] if bidx < len(stream_bits) else 0
                    bidx += 1
        upward = not upward
        col -= 2

    best_m, best_p = None, 10**9
    for mid in range(8):
        m = [row[:] for row in mat]
        for r in range(size):
            for c in range(size):
                if resv[r][c]:
                    continue
                if mid == 0: fl = (r + c) % 2 == 0
                elif mid == 1: fl = r % 2 == 0
                elif mid == 2: fl = c % 3 == 0
                elif mid == 3: fl = (r + c) % 3 == 0
                elif mid == 4: fl = (r // 2 + c // 3) % 2 == 0
                elif mid == 5: fl = ((r * c) % 2 + (r * c) % 3) == 0
                elif mid == 6: fl = ((r * c) % 2 + (r * c) % 3) % 2 == 0
                else: fl = ((r + c) % 2 + (r * c) % 3) % 2 == 0
                if fl:
                    m[r][c] ^= 1
        fmt = _qr_bch_format((0b00 << 3) | mid)
        for i in range(15):
            bit = (fmt >> i) & 1
            if i < 6: m[i][8] = bit
            elif i < 8: m[i + 1][8] = bit
            elif i == 8: m[8][7] = bit
            else: m[8][14 - i] = bit
        for i in range(15):
            bit = (fmt >> i) & 1
            if i < 8: m[8][size - 1 - i] = bit
            else: m[size - 15 + i][8] = bit

        pen = 0
        for r in range(size):
            run = 1
            for c in range(1, size):
                if m[r][c] == m[r][c - 1]:
                    run += 1
                    if run == 5: pen += 3
                    elif run > 5: pen += 1
                else:
                    run = 1
        for c in range(size):
            run = 1
            for r in range(1, size):
                if m[r][c] == m[r - 1][c]:
                    run += 1
                    if run == 5: pen += 3
                    elif run > 5: pen += 1
                else:
                    run = 1
        for r in range(size - 1):
            for c in range(size - 1):
                v = m[r][c]
                if m[r][c + 1] == v and m[r + 1][c] == v and m[r + 1][c + 1] == v:
                    pen += 3
        if pen < best_p:
            best_p, best_m = pen, m

    dim = (size + 2 * border) * module_px
    paths = []
    for r in range(size):
        for c in range(size):
            if best_m[r][c]:
                x = (c + border) * module_px
                y = (r + border) * module_px
                paths.append(f"M{x},{y}h{module_px}v{module_px}h-{module_px}z")
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {dim} {dim}" '
        f'width="{dim}" height="{dim}" shape-rendering="crispEdges">'
        f'<rect width="100%" height="100%" fill="#ffffff"/>'
        f'<path d="{"".join(paths)}" fill="#0b0b0b"/></svg>'
    )


@app.get("/api/jam/qr")
async def jam_qr_svg(data: str = Query(..., min_length=1, max_length=120)):
    svg = _make_qr_svg(data.strip())
    return Response(content=svg, media_type="image/svg+xml", headers={"Cache-Control": "public, max-age=3600"})


class CreateJamReq(BaseModel):
    hostName: str = "Host"
    mode: str = "open"
    hostOnly: Optional[bool] = None
    state: Optional[Dict[str, Any]] = None


@app.post("/api/jam/create")
async def create_jam_room(body: CreateJamReq):
    code = _gen_room_code()
    mode = body.mode if body.mode in _JAM_VALID_MODES else ("dj" if body.hostOnly else "dj")
    if body.hostOnly is True and body.mode not in _JAM_VALID_MODES:
        mode = "dj"
    JAM_ROOMS[code] = _jam_new_room(code, mode=mode, state=body.state)
    return {"ok": True, "code": code, "mode": mode}


@app.get("/api/jam/rooms/{room_code}")
async def inspect_jam_room(room_code: str):
    code = room_code.strip().upper()
    room = JAM_ROOMS.get(code)
    if not room:
        raise HTTPException(status_code=404, detail="Jam room not found")
    return {
        "ok": True,
        "code": code,
        "mode": room["mode"],
        "hostOnly": room["mode"] != "open",
        "locked": bool(room.get("locked", False)),
        "seq": room["seq"],
        "participants": _room_participants(room),
        "state": _computed_state(room),
        "skipVotes": _jam_skip_vote_info(room),
    }


@app.websocket("/ws/jam/{room_code}")
async def jam_websocket(
    websocket: WebSocket,
    room_code: str,
    name: str = "Listener",
    client_id: str = "",
    create: int = 0,
    mode: str = "open",
):
    await websocket.accept()
    code = room_code.strip().upper()
    cid = (client_id or uuid.uuid4().hex[:10]).strip()[:24]
    display_name = (name or "Listener").strip()[:28] or "Listener"

    room = JAM_ROOMS.get(code)
    if room is None:
        if create:
            room = _jam_new_room(code, mode=mode if mode in _JAM_VALID_MODES else "dj")
            JAM_ROOMS[code] = room
        else:
            await websocket.send_json({"type": "error", "message": f"Room {code} not found"})
            await websocket.close(code=4004)
            return

    # Cancel empty-room cleanup timer if rejoining within grace period
    ctask = room.get("cleanup_task")
    if ctask and not ctask.done():
        ctask.cancel()
        room["cleanup_task"] = None
    room["empty_since"] = None

    # Enforce lock & room capacity (allow existing client_id to reconnect)
    if cid not in room["clients"]:
        if room.get("locked") and room["host_id"] is not None:
            await websocket.send_json({"type": "error", "message": f"Room {code} is locked by the host"})
            await websocket.close(code=4003)
            return
        if len(room["clients"]) >= _JAM_MAX_CLIENTS:
            await websocket.send_json({"type": "error", "message": f"Room {code} is full ({_JAM_MAX_CLIENTS} max)"})
            await websocket.close(code=4005)
            return

    if not room["host_id"] or room["host_id"] not in room["clients"]:
        room["host_id"] = cid

    color = room["clients"].get(cid, {}).get("color") or _jam_pick_color(room)
    room["clients"][cid] = {
        "ws": websocket,
        "name": display_name,
        "color": color,
        "rttMs": 0,
        "status": "synced" if room["state"]["isPlaying"] else "paused",
        "joinedAt": time.time(),
    }

    await websocket.send_json({
        "type": "welcome",
        "code": code,
        "clientId": cid,
        "color": color,
        "isHost": cid == room["host_id"],
        "mode": room["mode"],
        "hostOnly": room["mode"] != "open",
        "locked": bool(room.get("locked", False)),
        "seq": room["seq"],
        "participants": _room_participants(room),
        "state": _computed_state(room),
        "skipVotes": _jam_skip_vote_info(room),
        "chat": room["chat"][-_JAM_CHAT_LIMIT:],
        "serverTime": time.time(),
    })

    await _jam_broadcast(
        room,
        {
            "type": "participants",
            "seq": _jam_next_seq(room),
            "hostId": room["host_id"],
            "mode": room["mode"],
            "hostOnly": room["mode"] != "open",
            "locked": bool(room.get("locked", False)),
            "participants": _room_participants(room),
            "skipVotes": _jam_skip_vote_info(room),
            "notice": f"{display_name} joined the Jam",
        },
        exclude_id=cid,
    )

    try:
        while True:
            msg = await websocket.receive_json()
            mtype = msg.get("type")
            now = time.time()
            if mtype in ("track_change", "client_ready"):
                incoming_gen = int(msg.get("gen") or msg.get("trackGen") or 0)
                cur_gen = room_latest_gen.get(code, 0)
                if mtype == "track_change":
                    if incoming_gen <= cur_gen:
                        incoming_gen = cur_gen + 1
                        msg["gen"] = incoming_gen
                    room_latest_gen[code] = incoming_gen
                elif incoming_gen and incoming_gen < cur_gen:
                    continue

            if mtype == "ping":
                await websocket.send_json({
                    "type": "pong",
                    "t0": msg.get("t0"),
                    "serverTime": now,
                })

            elif mtype == "client_telemetry":
                cl = room["clients"].get(cid)
                if cl:
                    rtt = msg.get("rttMs")
                    status = msg.get("status")
                    changed = False
                    if isinstance(rtt, (int, float)) and 0 <= rtt < 15000:
                        cl["rttMs"] = int(rtt)
                        changed = True
                    if status in ("synced", "buffering", "paused", "ready", "degraded") and cl["status"] != status:
                        cl["status"] = status
                        changed = True
                    if changed:
                        await _jam_broadcast(
                            room,
                            {
                                "type": "telemetry",
                                "participants": _room_participants(room),
                            },
                        )

            elif mtype == "resync_request":
                await websocket.send_json({
                    "type": "state_sync",
                    "seq": _jam_next_seq(room),
                    "by": "Resync",
                    "state": _computed_state(room),
                    "serverTime": time.time(),
                })

            elif mtype == "heartbeat_snapshot":
                if _jam_can_control_playback(room, cid) and isinstance(msg.get("state"), dict):
                    st_in = msg["state"]
                    room["state"]["track"] = _jam_slim_track(st_in.get("track")) or room["state"].get("track")
                    room["state"]["queueIndex"] = int(st_in.get("queueIndex", room["state"].get("queueIndex", -1)))
                    room["state"]["isPlaying"] = bool(st_in.get("isPlaying", room["state"].get("isPlaying", False)))
                    room["state"]["currentTime"] = float(st_in.get("currentTime") or 0.0)
                    room["state"]["anchorServerTime"] = now
                    room["state"]["startAt"] = None
                    room["state"]["updatedAt"] = now
                    await _jam_broadcast(
                        room,
                        {
                            "type": "heartbeat",
                            "seq": _jam_next_seq(room),
                            "state": _computed_state(room),
                            "serverTime": now,
                        },
                        exclude_id=cid,
                    )

            elif mtype == "restore":
                # Self-healing restore when host reconnects after a Render sleep/restart into an empty room
                if cid == room["host_id"] and msg.get("state") and not room["state"].get("track"):
                    st_in = msg.get("state") or {}
                    raw_q = st_in.get("queue") or []
                    slim_q = [t for t in (_jam_slim_track(x) for x in raw_q[:_JAM_QUEUE_LIMIT]) if t is not None]
                    slim_t = _jam_slim_track(st_in.get("track"))
                    q_idx = int(st_in.get("queueIndex", -1))
                    room["state"] = {
                        "track": slim_t,
                        "queue": slim_q,
                        "queueIndex": q_idx,
                        "isPlaying": bool(st_in.get("isPlaying", False)),
                        "currentTime": float(st_in.get("currentTime") or 0.0),
                        "anchorServerTime": now,
                        "startAt": None,
                        "updatedAt": now,
                    }
                    if msg.get("mode") in _JAM_VALID_MODES:
                        room["mode"] = msg["mode"]
                    await _jam_broadcast(
                        room,
                        {
                            "type": "state_sync",
                            "seq": _jam_next_seq(room),
                            "by": display_name,
                            "state": _computed_state(room),
                            "serverTime": now,
                        },
                        exclude_id=cid,
                    )

            elif mtype == "play":
                if not _jam_can_control_playback(room, cid):
                    await websocket.send_json({"type": "notice", "message": "DJ Queue: only host can control playback"})
                    continue
                pos = max(0.0, float(msg.get("position", room["state"].get("currentTime") or 0.0)))
                start_at = now + (0.05 if len(room["clients"]) <= 1 else 0.14)
                room["state"]["isPlaying"] = True
                room["state"]["currentTime"] = pos
                room["state"]["anchorServerTime"] = start_at
                room["state"]["startAt"] = start_at
                room["state"]["updatedAt"] = now
                for c in room["clients"].values():
                    c["status"] = "synced"
                await _jam_broadcast(
                    room,
                    {
                        "type": "play",
                        "seq": _jam_next_seq(room),
                        "position": pos,
                        "startAt": start_at,
                        "by": display_name,
                        "originEvent": str(msg.get("originEvent") or ""),
                        "serverTime": now,
                    },
                    exclude_id=cid,
                )

            elif mtype == "pause":
                if not _jam_can_control_playback(room, cid):
                    await websocket.send_json({"type": "notice", "message": "DJ Queue: only host can pause"})
                    continue
                pos = max(0.0, float(msg.get("position", room["state"].get("currentTime") or 0.0)))
                room["state"]["isPlaying"] = False
                room["state"]["currentTime"] = pos
                room["state"]["anchorServerTime"] = now
                room["state"]["startAt"] = None
                room["state"]["updatedAt"] = now
                for c in room["clients"].values():
                    c["status"] = "paused"
                await _jam_broadcast(
                    room,
                    {
                        "type": "pause",
                        "seq": _jam_next_seq(room),
                        "position": pos,
                        "by": display_name,
                        "originEvent": str(msg.get("originEvent") or ""),
                        "serverTime": now,
                    },
                    exclude_id=cid,
                )

            elif mtype == "seek":
                if not _jam_can_control_playback(room, cid):
                    await websocket.send_json({"type": "notice", "message": "DJ Queue: only host can seek"})
                    continue
                pos = max(0.0, float(msg.get("position") or 0.0))
                room["state"]["currentTime"] = pos
                room["state"]["anchorServerTime"] = now
                room["state"]["startAt"] = None
                room["state"]["updatedAt"] = now
                await _jam_broadcast(
                    room,
                    {
                        "type": "seek",
                        "seq": _jam_next_seq(room),
                        "position": pos,
                        "isPlaying": room["state"]["isPlaying"],
                        "by": display_name,
                        "originEvent": str(msg.get("originEvent") or ""),
                        "serverTime": now,
                    },
                    exclude_id=cid,
                )

            elif mtype == "track_change":
                if not _jam_can_control_playback(room, cid):
                    await websocket.send_json({"type": "notice", "message": "DJ Queue: use Vote Skip or wait for host"})
                    continue
                tr = msg.get("track")
                q_idx = int(msg.get("queueIndex", room["state"].get("queueIndex", -1)))
                pos = max(0.0, float(msg.get("position") or 0.0))
                is_play = bool(msg.get("isPlaying", True))
                # Ensure track exists in queue if index is missing
                q = room["state"]["queue"]
                if isinstance(tr, dict) and tr.get("videoId"):
                    existing_idx = next((i for i, x in enumerate(q) if x.get("videoId") == tr["videoId"]), -1)
                    if existing_idx >= 0:
                        q_idx = existing_idx
                    elif 0 <= q_idx <= len(q):
                        slim = _jam_slim_track(tr, display_name, color, cid)
                        if slim:
                            q.insert(q_idx, slim)
                            del q[_JAM_QUEUE_LIMIT:]
                await _jam_begin_track_change(
                    room,
                    tr,
                    q_idx,
                    pos,
                    is_play,
                    display_name,
                    origin_event=str(msg.get("originEvent") or ""),
                )

            elif mtype == "client_ready":
                prep = room.get("prepare")
                prep_id = str(msg.get("prepareId") or "")
                if prep and prep.get("id") == prep_id:
                    prep["readyIds"].add(cid)
                    if cid in room["clients"]:
                        room["clients"][cid]["status"] = "ready"
                    if all(uid in prep["readyIds"] for uid in room["clients"].keys()):
                        await _jam_emit_track_start(room, prep_id)

            elif mtype == "queue_add" or mtype == "add_track":
                if not _jam_can_add_queue(room, cid):
                    await websocket.send_json({"type": "notice", "message": "Broadcast mode: queue is locked"})
                    continue
                slim = _jam_slim_track(msg.get("track"), display_name, color, cid)
                if slim:
                    q = list(room["state"].get("queue") or [])
                    if len(q) >= _JAM_QUEUE_LIMIT:
                        await websocket.send_json({"type": "notice", "message": f"Queue limit reached ({_JAM_QUEUE_LIMIT})"})
                        continue
                    q.append(slim)
                    room["state"]["queue"] = q
                    seq = _jam_next_seq(room)
                    await _jam_broadcast(
                        room,
                        {
                            "type": "queue_add",
                            "seq": seq,
                            "by": display_name,
                            "track": slim,
                            "index": len(q) - 1,
                        },
                    )

            elif mtype == "queue_remove":
                q = list(room["state"].get("queue") or [])
                idx = int(msg.get("index", -1))
                if not (0 <= idx < len(q)):
                    continue
                target_item = q[idx]
                owns_item = target_item.get("addedById") == cid
                if not (_jam_can_manage_queue(room, cid) or (room["mode"] == "dj" and owns_item)):
                    await websocket.send_json({"type": "notice", "message": "You can only remove your own queued tracks"})
                    continue
                if idx == room["state"]["queueIndex"]:
                    await websocket.send_json({"type": "notice", "message": "Skip the playing track instead of removing it"})
                    continue
                removed = q.pop(idx)
                if idx < room["state"]["queueIndex"]:
                    room["state"]["queueIndex"] -= 1
                room["state"]["queue"] = q
                await _jam_broadcast(
                    room,
                    {
                        "type": "queue_remove",
                        "seq": _jam_next_seq(room),
                        "index": idx,
                        "videoId": removed.get("videoId"),
                        "queueIndex": room["state"]["queueIndex"],
                        "by": display_name,
                    },
                )

            elif mtype == "queue_move":
                if not _jam_can_manage_queue(room, cid):
                    await websocket.send_json({"type": "notice", "message": "Only host can reorder in DJ/Broadcast mode"})
                    continue
                q = list(room["state"].get("queue") or [])
                f_idx = int(msg.get("fromIndex", -1))
                t_idx = int(msg.get("toIndex", -1))
                cur_idx = room["state"]["queueIndex"]
                if 0 <= f_idx < len(q) and 0 <= t_idx < len(q) and f_idx != t_idx and f_idx != cur_idx and t_idx > cur_idx:
                    item = q.pop(f_idx)
                    q.insert(t_idx, item)
                    room["state"]["queue"] = q
                    await _jam_broadcast(
                        room,
                        {
                            "type": "queue_move",
                            "seq": _jam_next_seq(room),
                            "fromIndex": f_idx,
                            "toIndex": t_idx,
                            "by": display_name,
                        },
                    )

            elif mtype == "queue_replace":
                if not _jam_can_manage_queue(room, cid):
                    await websocket.send_json({"type": "notice", "message": "Only host can shuffle/replace the queue"})
                    continue
                raw_q = msg.get("queue") or []
                slim_q = [t for t in (_jam_slim_track(x) for x in raw_q[:_JAM_QUEUE_LIMIT]) if t is not None]
                q_idx = int(msg.get("queueIndex", room["state"].get("queueIndex", 0)))
                if q_idx >= len(slim_q):
                    q_idx = 0 if slim_q else -1
                room["state"]["queue"] = slim_q
                room["state"]["queueIndex"] = q_idx
                if 0 <= q_idx < len(slim_q):
                    room["state"]["track"] = slim_q[q_idx]
                await _jam_broadcast(
                    room,
                    {
                        "type": "queue_replace",
                        "seq": _jam_next_seq(room),
                        "queue": slim_q,
                        "queueIndex": q_idx,
                        "label": str(msg.get("label") or "Queue updated")[:60],
                        "by": display_name,
                    },
                )

            elif mtype == "queue_clear_upcoming":
                if cid != room["host_id"]:
                    continue
                cur_idx = room["state"]["queueIndex"]
                if cur_idx >= 0:
                    room["state"]["queue"] = room["state"]["queue"][:cur_idx + 1]
                else:
                    room["state"]["queue"] = []
                await _jam_broadcast(
                    room,
                    {
                        "type": "queue_replace",
                        "seq": _jam_next_seq(room),
                        "queue": room["state"]["queue"],
                        "queueIndex": room["state"]["queueIndex"],
                        "label": "Upcoming queue cleared",
                        "by": display_name,
                    },
                )

            elif mtype == "vote_skip":
                q = room["state"]["queue"]
                cur_idx = room["state"]["queueIndex"]
                next_idx = cur_idx + 1
                if next_idx >= len(q):
                    await websocket.send_json({"type": "notice", "message": "No upcoming track to skip to"})
                    continue
                # Host or Open Jam advances immediately
                if _jam_can_control_playback(room, cid):
                    await _jam_begin_track_change(room, q[next_idx], next_idx, 0.0, True, display_name)
                    continue
                if room["mode"] == "broadcast":
                    await websocket.send_json({"type": "notice", "message": "Skip voting disabled in Broadcast mode"})
                    continue
                sv = room["skip_votes"]
                cur_vid = room["state"]["track"]["videoId"] if room["state"].get("track") else ""
                if sv.get("videoId") != cur_vid:
                    sv["videoId"] = cur_vid
                    sv["voters"] = set()
                if cid in sv["voters"]:
                    sv["voters"].discard(cid)
                else:
                    sv["voters"].add(cid)
                info = _jam_skip_vote_info(room)
                if info["count"] >= info["needed"]:
                    await _jam_broadcast(room, {"type": "notice", "message": f"Vote skip passed ({info['count']}/{info['needed']})"})
                    await _jam_begin_track_change(room, q[next_idx], next_idx, 0.0, True, "Vote Skip")
                else:
                    await _jam_broadcast(room, {"type": "skip_votes", "skipVotes": info, "by": display_name})

            elif mtype == "sync_state":
                # Legacy full-snapshot compat fallback
                if not _jam_can_control_playback(room, cid):
                    continue
                st_in = msg.get("state") or {}
                raw_q = st_in.get("queue") or []
                slim_q = [t for t in (_jam_slim_track(x) for x in raw_q[:_JAM_QUEUE_LIMIT]) if t is not None]
                room["state"] = {
                    "track": _jam_slim_track(st_in.get("track")),
                    "queue": slim_q,
                    "queueIndex": int(st_in.get("queueIndex", -1)),
                    "isPlaying": bool(st_in.get("isPlaying", False)),
                    "currentTime": float(st_in.get("currentTime") or 0.0),
                    "anchorServerTime": now,
                    "startAt": None,
                    "updatedAt": now,
                }
                await _jam_broadcast(
                    room,
                    {
                        "type": "state_sync",
                        "seq": _jam_next_seq(room),
                        "by": display_name,
                        "state": room["state"],
                        "serverTime": now,
                    },
                    exclude_id=cid,
                )

            elif mtype == "reaction":
                emoji = str(msg.get("emoji") or "🔥")[:6]
                await _jam_broadcast(
                    room,
                    {
                        "type": "reaction",
                        "emoji": emoji,
                        "sender": display_name,
                        "color": color,
                    },
                )

            elif mtype == "chat_send":
                txt = str(msg.get("text") or "").strip()[:240]
                if txt:
                    entry = {
                        "id": uuid.uuid4().hex[:8],
                        "sender": display_name,
                        "senderId": cid,
                        "color": color,
                        "text": txt,
                        "ts": now,
                    }
                    room["chat"].append(entry)
                    if len(room["chat"]) > _JAM_CHAT_LIMIT:
                        del room["chat"][:-_JAM_CHAT_LIMIT]
                    await _jam_broadcast(room, {"type": "chat_msg", "msg": entry})

            elif mtype == "set_mode":
                if cid == room["host_id"]:
                    new_mode = str(msg.get("mode") or "").lower()
                    if new_mode in _JAM_VALID_MODES:
                        room["mode"] = new_mode
                        labels = {"open": "Open Jam", "dj": "DJ Queue", "broadcast": "Broadcast"}
                        await _jam_broadcast_participants(room, f"Room mode: {labels[new_mode]}")

            elif mtype == "set_host_only":
                if cid == room["host_id"]:
                    room["mode"] = "dj" if msg.get("hostOnly") else "open"
                    await _jam_broadcast_participants(room, f"Room mode: {'DJ Queue' if room['mode'] == 'dj' else 'Open Jam'}")

            elif mtype == "set_locked":
                if cid == room["host_id"]:
                    room["locked"] = bool(msg.get("locked", False))
                    await _jam_broadcast_participants(room, "Room " + ("locked" if room["locked"] else "unlocked"))

            elif mtype == "transfer_host":
                target = str(msg.get("targetId") or "")
                if cid == room["host_id"] and target in room["clients"] and target != cid:
                    room["host_id"] = target
                    new_name = room["clients"][target]["name"]
                    await _jam_broadcast_participants(room, f"{new_name} is now Host")

            elif mtype == "kick":
                target = str(msg.get("targetId") or "")
                if cid == room["host_id"] and target in room["clients"] and target != cid:
                    kicked = room["clients"].pop(target)
                    try:
                        await kicked["ws"].send_json({"type": "kicked", "message": "Removed by host"})
                        await kicked["ws"].close(code=4008)
                    except Exception:
                        pass
                    await _jam_broadcast_participants(room, f"{kicked['name']} was removed")

    except WebSocketDisconnect:
        pass
    except Exception:
        pass
    finally:
        # Remove only if this socket is still the active entry for cid (handles fast reconnects)
        cur_entry = room["clients"].get(cid)
        if cur_entry and cur_entry.get("ws") is websocket:
            room["clients"].pop(cid, None)
            if room.get("skip_votes"):
                room["skip_votes"]["voters"].discard(cid)

        if not room["clients"]:
            room["empty_since"] = time.time()
            _jam_cancel_prepare(room)

            async def _delayed_cleanup(rm_code: str, rm_ref: Dict[str, Any]):
                try:
                    await asyncio.sleep(_JAM_EMPTY_GRACE_SECS)
                    if not rm_ref["clients"] and JAM_ROOMS.get(rm_code) is rm_ref:
                        JAM_ROOMS.pop(rm_code, None)
                except asyncio.CancelledError:
                    pass

            room["cleanup_task"] = asyncio.create_task(_delayed_cleanup(code, room))
        else:
            notice = f"{display_name} left the Jam"
            if room["host_id"] == cid:
                room["host_id"] = next(iter(room["clients"].keys()))
                notice = f"{display_name} left · {room['clients'][room['host_id']]['name']} is now Host"
            # Re-check barrier if remaining clients are all ready
            prep = room.get("prepare")
            if prep and all(uid in prep["readyIds"] for uid in room["clients"].keys()):
                await _jam_emit_track_start(room, prep["id"])
            await _jam_broadcast_participants(room, notice)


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
    _invalidate_stream_and_ydl()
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
    _invalidate_stream_and_ydl()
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
    _invalidate_stream_and_ydl()
    return {"ok": True, "auth": _get_auth_status()}


# ----------------- Direct Browser / Phone Download Stream (Cloud-Safe) -----------------

@app.get("/api/downloads/direct/{video_id}")
async def direct_browser_download(video_id: str, title: str = "Track", artist: str = "YouTube Music"):
    local = _find_downloaded_file(video_id) or _find_stream_cache_file(video_id)
    if local is not None:
        safe_name = _safe_filename(f"{artist} - {title}") + local.suffix
        return FileResponse(str(local), media_type=_mime_for_ext(local.suffix), filename=safe_name)

    try:
        info = await _resolve_stream_async(video_id)
    except Exception as e:
        raise HTTPException(status_code=502, detail=str(e))

    mime = info.get("mime", "audio/mp4")
    ext = "webm" if "webm" in mime else ("mp3" if "mpeg" in mime else "m4a")
    safe_name = _safe_filename(f"{artist} - {title}") + f".{ext}"

    headers = _build_upstream_media_headers(info, None)
    client = get_media_http_client()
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
            async for chunk in upstream.aiter_bytes(chunk_size=131072):
                yield chunk
        finally:
            await upstream.aclose()

    return StreamingResponse(body_iter(), status_code=upstream.status_code, headers=resp_headers, media_type=mime)


@app.post("/api/prefetch/{video_id}")
async def prefetch_audio(video_id: str, warm_file: int = 1, warm_head: int = 1):
    # Already on disk? Instant 0-work hit!
    if _find_downloaded_file(video_id) or _find_stream_cache_file(video_id):
        return {"ok": True, "cached": True, "disk": True}

    now = time.time()
    cached = _stream_cache.get(video_id)
    has_url = bool(cached and cached["expires"] > now)
    want_disk = bool((warm_file or warm_head) and not IS_CLOUD)

    if has_url and not want_disk:
        return {"ok": True, "cached": True, "disk": False}

    if want_disk:
        _schedule_bg_cache(video_id)
        return {"ok": True, "queued_disk": True}

    if video_id in _prefetch_inflight:
        return {"ok": True, "inflight": True}
    _prefetch_inflight.add(video_id)

    async def _bg_url():
        try:
            await _resolve_stream_async(video_id)
        except Exception:
            pass
        finally:
            _prefetch_inflight.discard(video_id)

    asyncio.create_task(_bg_url())
    return {"ok": True, "queued_url": True}


@app.get("/api/stream/status/{video_id}")
async def stream_status(video_id: str):
    dl = _find_downloaded_file(video_id)
    sc = _find_stream_cache_file(video_id)
    return {
        "videoId": video_id,
        "downloaded": bool(dl),
        "diskCached": bool(sc),
        "urlCached": bool(video_id in _stream_cache and _stream_cache[video_id]["expires"] > time.time()),
        "proxyCircuitOpen": _proxy_is_open(),
    }
