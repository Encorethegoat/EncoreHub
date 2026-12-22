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
