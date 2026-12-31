import atexit
import base64
import collections
import gzip
import hashlib
import http.client
import json
import mimetypes
import os
import re
import shutil
import socket
import ssl
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

# ==================== CONSTANTS (Exact Mirror of InnertubeClient.kt & OfflineCacheManager.kt) ====================
WEB_REMIX_SEARCH_URL = "https://music.youtube.com/youtubei/v1/search?prettyPrint=false"
YT_PLAYER_URL = "https://www.youtube.com/youtubei/v1/player?prettyPrint=false"
YTDLP_RELEASE_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe"

WEB_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
VR_UA = "com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip"
ANDROID_UA = "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip"
TV_UA = "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version"

PIPED_INSTANCES = [
    "https://api.piped.private.coffee",
    "https://pipedapi.kavin.rocks",
    "https://pipedapi.r4fo.com",
]

CINEMETA_BASE = "https://v3-cinemeta.strem.io"
IMDB_SUGGEST_BASE = "https://v3.sg.media-imdb.com/suggestion"
TMDB_PROXY_BASE = "https://ymovies.mom/tmdb.php"
LRCLIB_SEARCH_BASE = "https://lrclib.net/api/search"
LRCLIB_GET_BASE = "https://lrclib.net/api/get"
ITUNES_SEARCH_BASE = "https://itunes.apple.com/search"

CHUNK_SIZE = 1536 * 1024  # 1.5 MB chunk size matching OfflineCacheManager.kt
MAX_OFFLINE_BYTES = 2 * 1024 * 1024 * 1024  # 2 GB on PC


def get_base_dir():
    if getattr(sys, "frozen", False) and hasattr(sys, "_MEIPASS"):
        return sys._MEIPASS
    return os.path.dirname(os.path.abspath(__file__))


def get_data_dir():
    if os.name == "nt":
        base = os.environ.get("LOCALAPPDATA") or os.path.expanduser("~")
    else:
        base = os.path.join(os.path.expanduser("~"), ".local", "share")
    d = os.path.join(base, "EncoreHUB")
    os.makedirs(os.path.join(d, "offline_cache"), exist_ok=True)
    os.makedirs(os.path.join(d, "stream_cache"), exist_ok=True)
    return d


ROOT_DIR = get_base_dir()
DATA_DIR = get_data_dir()
OFFLINE_DIR = os.path.join(DATA_DIR, "offline_cache")
STREAM_CACHE_DIR = os.path.join(DATA_DIR, "stream_cache")
OFFLINE_INDEX_FILE = os.path.join(OFFLINE_DIR, "index.json")

_cache = collections.OrderedDict()
_art_cache = collections.OrderedDict()
_stream_tokens = collections.OrderedDict()
_cache_lock = threading.Lock()
_state_lock = threading.Lock()
WIDGET_OPENER = None
FULLSCREEN_HANDLER = None
TORRENTIO_PORT = 0
TORRENTIO_STATUS_FN = None
TORRENTIO_MANAGER = None
SERVER_LAN_URL = ''

_now_playing_state = {
    "track": None,
    "playing": False,
    "currentTime": 0.0,
    "duration": 0.0,
    "domRgb": [214, 82, 58],
    "vibRgb": [238, 102, 72],
    "updatedAt": 0.0,
    "pendingCommand": None,
    "commandSeq": 0,
}
_ymovies_blocked_until = 0.0
_ytdlp_version_cache = None
_ssl_ctx = ssl.create_default_context()


def _lru_get(store, key, ttl=600):
    now = time.time()
    with _cache_lock:
        entry = store.get(key)
        if not entry:
            return None
        ts, val = entry
        if ttl and (now - ts >= ttl):
            store.pop(key, None)
            return None
        store.move_to_end(key)
        return val


def _lru_set(store, key, val, max_entries=260):
    now = time.time()
    with _cache_lock:
        store[key] = (now, val)
        store.move_to_end(key)
        while len(store) > max_entries:
            store.popitem(last=False)


def _load_offline_index():
    try:
        if os.path.exists(OFFLINE_INDEX_FILE):
            with open(OFFLINE_INDEX_FILE, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return {}


def _save_offline_index(idx):
    try:
        tmp = OFFLINE_INDEX_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(idx, f, ensure_ascii=False, indent=2)
        os.replace(tmp, OFFLINE_INDEX_FILE)
    except Exception:
        pass


def get_lan_ip():
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception:
        return "127.0.0.1"


def http_request(url, method="GET", body_bytes=None, headers=None, timeout=10):
    hdrs = {"User-Agent": WEB_UA, "Accept": "*/*", "Accept-Encoding": "gzip"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, data=body_bytes, headers=hdrs, method=method)
    with urllib.request.urlopen(req, timeout=timeout, context=_ssl_ctx) as resp:
        raw = resp.read()
        if (resp.headers.get("Content-Encoding") or "").lower() == "gzip":
            try:
                raw = gzip.decompress(raw)
            except Exception:
                pass
        return resp.status, resp.headers.get("Content-Type", ""), raw


def http_get_json(url, headers=None, timeout=10):
    _, _, raw = http_request(url, "GET", None, {"Accept": "application/json", **(headers or {})}, timeout)
    txt = raw.decode("utf-8", errors="replace").strip()
    if not (txt.startswith("{") or txt.startswith("[")):
        raise ValueError("Non-JSON response")
    return json.loads(txt)


def http_post_json(url, payload_obj, headers=None, timeout=8):
    data = json.dumps(payload_obj).encode("utf-8")
    hdrs = {"Content-Type": "application/json", "Accept": "application/json", **(headers or {})}
    _, _, raw = http_request(url, "POST", data, hdrs, timeout)
    txt = raw.decode("utf-8", errors="replace").strip()
    if not (txt.startswith("{") or txt.startswith("[")):
        raise ValueError("Non-JSON response")
    return json.loads(txt)


# ==================== 1. EXACT PORT OF InnertubeClient.kt (SEARCH + 5-CLIENT AUDIO RESOLVER) ====================

def _extract_runs(text_obj):
    if not isinstance(text_obj, dict):
        return ""
    runs = text_obj.get("runs")
    if isinstance(runs, list):
        return "".join(str(r.get("text") or "") for r in runs if isinstance(r, dict)).strip()
    return str(text_obj.get("simpleText") or "").strip()


def _parse_duration_str(s):
    m = re.match(r"^(\d+):(\d{2})(?::(\d{2}))?$", str(s or "").strip())
    if not m:
        return 0
    g1, g2, g3 = int(m.group(1)), int(m.group(2)), m.group(3)
    return (g1 * 3600 + g2 * 60 + int(g3)) if g3 is not None else (g1 * 60 + g2)


def _walk_ytm_search(node, out, seen, limit):
    if node is None or len(out) >= limit:
        return
    if isinstance(node, list):
        for it in node:
            if len(out) >= limit:
                return
            _walk_ytm_search(it, out, seen, limit)
    elif isinstance(node, dict):
        r = node.get("musicResponsiveListItemRenderer")
        if isinstance(r, dict):
            vid = (r.get("playlistItemData") or {}).get("videoId") or ""
            if not vid:
                nav = (
                    (r.get("overlay") or {})
                    .get("musicItemThumbnailOverlayRenderer", {})
                    .get("content", {})
                    .get("musicPlayButtonRenderer", {})
                    .get("playNavigationEndpoint", {})
                )
                vid = (nav.get("watchEndpoint") or {}).get("videoId") or ""
            if vid and re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) and vid not in seen:
                cols = r.get("flexColumns") or []
                title = _extract_runs((cols[0].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text")) if len(cols) > 0 else ""
                sub_runs = ((cols[1].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text") or {}).get("runs") if len(cols) > 1 else []
                sub_txt = _extract_runs((cols[1].get("musicResponsiveListItemFlexColumnRenderer") or {}).get("text")) if len(cols) > 1 else ""
                parts = [p.strip() for p in re.split(r"[•·]", sub_txt) if p.strip() and p.strip().lower() not in ("song", "video", "single", "ep")]
                duration = 0
                artist_parts = []
                album = ""
                for p in parts:
                    d = _parse_duration_str(p)
                    if d > 0:
                        duration = d
                    elif "plays" not in p.lower() and "views" not in p.lower():
                        artist_parts.append(p)
                # Try extracting album specifically from browseEndpoint in col1 runs
                if isinstance(sub_runs, list):
                    for run in sub_runs:
                        if not isinstance(run, dict):
                            continue
                        rt = str(run.get("text") or "").strip()
                        b_ep = (run.get("navigationEndpoint") or {}).get("browseEndpoint") or {}
                        b_id = str(b_ep.get("browseId") or "")
                        if b_id.startswith("MPREb_") and rt:
                            album = rt
                            break
                artist = artist_parts[0] if artist_parts else "YouTube Music"
                if not album and len(artist_parts) >= 2 and not re.fullmatch(r"\d{4}", artist_parts[1]):
                    album = artist_parts[1]
                thumbs = (
                    (r.get("thumbnail") or {})
                    .get("musicThumbnailRenderer", {})
                    .get("thumbnail", {})
                    .get("thumbnails") or []
                )
                thumb = ""
                if thumbs:
                    thumb = str(thumbs[-1].get("url") or "")
                    if "googleusercontent.com" in thumb or "ggpht.com" in thumb:
                        thumb = re.sub(r"=w\d+-h\d+[^&?]*", "=w600-h600-l90-rj", thumb)
                        thumb = re.sub(r"=s\d+[^&?]*", "=s600-l90-rj", thumb)
                if not thumb:
                    thumb = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                if title:
                    seen.add(vid)
                    out.append({
                        "id": f"yt_{vid}",
                        "videoId": vid,
                        "title": title,
                        "artist": artist,
                        "album": album,
                        "duration": duration,
                        "art": thumb,
                        "artThumb": thumb,
                        "url": f"https://music.youtube.com/watch?v={vid}",
                    })
        for v in node.values():
            if len(out) >= limit:
                return
            if isinstance(v, (dict, list)):
                _walk_ytm_search(v, out, seen, limit)


def innertube_search_songs(query, limit=20):
    q = str(query or "").strip()
    if not q:
        return []
    key = f"it_search:{q.lower()}:{limit}"
    hit = _lru_get(_cache, key, ttl=900)
    if hit is not None:
        return hit

    out = []
    seen = set()
    for use_song_filter in (True, False):
        if len(out) >= min(limit, 8):
            break
        payload = {
            "context": {
                "client": {
                    "clientName": "WEB_REMIX",
                    "clientVersion": "1.20241120.01.00",
                    "hl": "en",
                    "gl": "IN",
                }
            },
            "query": q,
        }
        if use_song_filter:
            payload["params"] = "EgWKAQIIAWoKEAMQBBAJEAoQBQ%3D%3D"
        try:
            data = http_post_json(
                WEB_REMIX_SEARCH_URL,
                payload,
                headers={"User-Agent": WEB_UA, "Origin": "https://music.youtube.com", "Referer": "https://music.youtube.com/"},
                timeout=7,
            )
            _walk_ytm_search(data, out, seen, limit)
        except Exception:
            continue

    if out:
        _lru_set(_cache, key, out)
    return out


def _probe_audio_url(url, user_agent):
    """Verify stream returns real audio bytes and detect whether ?range= or Range: header works."""
    sep = "&" if "?" in url else "?"
    base_hdr = {
        "User-Agent": user_agent or WEB_UA,
        "Origin": "https://music.youtube.com",
        "Referer": "https://music.youtube.com/",
        "Accept": "*/*",
        "Accept-Encoding": "identity",
    }
    for mode, test_url, extra_hdr in [
        ("query_range", f"{url}{sep}range=0-65535", {}),
        ("header_range", url, {"Range": "bytes=0-65535"}),
    ]:
        try:
            req = urllib.request.Request(test_url, headers={**base_hdr, **extra_hdr})
            with urllib.request.urlopen(req, timeout=6, context=_ssl_ctx) as r:
                if 200 <= r.status < 300:
                    sample = r.read(2048)
                    if len(sample) >= 512:
                        total_len = 0
                        cr = r.headers.get("Content-Range") or ""
                        if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
                            total_len = int(cr.rsplit("/", 1)[1])
                        return mode, total_len
        except Exception:
            continue
    return None, 0


def _resolve_with_innertube_client(video_id, client_name, client_version, extra_client, user_agent, client_header_id, third_party_embed=False):
    try:
        client_obj = {
            "clientName": client_name,
            "clientVersion": client_version,
            "hl": "en",
            "gl": "US",
            **extra_client,
        }
        ctx = {"client": client_obj}
        if third_party_embed:
            ctx["thirdParty"] = {"embedUrl": "https://www.youtube.com/"}
        payload = {
            "videoId": video_id,
            "contentCheckOk": True,
            "racyCheckOk": True,
            "context": ctx,
        }
        data = http_post_json(
            YT_PLAYER_URL,
            payload,
            headers={
                "User-Agent": user_agent,
                "X-YouTube-Client-Name": client_header_id,
                "X-YouTube-Client-Version": client_version,
            },
            timeout=7,
        )
        formats = (data.get("streamingData") or {}).get("adaptiveFormats") or []
        best_m4a, best_m4a_br = None, -1
        best_webm, best_webm_br = None, -1
        best_any, best_any_br = None, -1

        for f in formats:
            u = f.get("url") or ""
            mime = str(f.get("mimeType") or "")
            if not u or not mime.startswith("audio/"):
                continue
            br = int(f.get("bitrate") or 0)
            clen = int(f.get("contentLength") or 0)
            if clen <= 0:
                m_cl = re.search(r"[?&]clen=(\d+)", u)
                if m_cl:
                    clen = int(m_cl.group(1))
            base_mime = mime.split(";")[0].strip()
            item = {"url": u, "mime": base_mime, "contentLength": clen, "userAgent": user_agent, "client": client_name}
            if "audio/mp4" in base_mime and br > best_m4a_br:
                best_m4a_br, best_m4a = br, item
            if "audio/webm" in base_mime and br > best_webm_br:
                best_webm_br, best_webm = br, item
            if br > best_any_br:
                best_any_br, best_any = br, item

        # Edge WebView2 natively plays both audio/mp4 (AAC) and audio/webm (Opus) in hardware!
        chosen = best_m4a or best_webm or best_any
        if chosen:
            mode, probed_len = _probe_audio_url(chosen["url"], chosen["userAgent"])
            if mode:
                chosen["rangeMode"] = mode
                if probed_len > 0 and not chosen.get("contentLength"):
                    chosen["contentLength"] = probed_len
                vd = data.get("videoDetails") or {}
                chosen["duration"] = int(vd.get("lengthSeconds") or 0)
                return chosen
    except Exception:
        pass
    return None


def _resolve_via_piped(video_id):
    for base in PIPED_INSTANCES:
        try:
            data = http_get_json(f"{base}/streams/{video_id}", headers={"User-Agent": WEB_UA}, timeout=6)
            arr = data.get("audioStreams") or []
            best, best_br = None, -1
            for s in arr:
                u = s.get("url") or ""
                m = str(s.get("mimeType") or "audio/mp4").split(";")[0].strip()
                br = int(s.get("bitrate") or 0)
                clen = int(s.get("contentLength") or 0)
                if u.startswith("http") and br > best_br:
                    best_br = br
                    best = {"url": u, "mime": m, "contentLength": clen, "userAgent": WEB_UA, "client": "PIPED", "duration": int(data.get("duration") or 0)}
            if best:
                mode, probed_len = _probe_audio_url(best["url"], best["userAgent"])
                if mode:
                    best["rangeMode"] = mode
                    if probed_len > 0 and not best.get("contentLength"):
                        best["contentLength"] = probed_len
                    return best
        except Exception:
            continue
    return None


def _find_ytdlp_bin():
    exe_name = "yt-dlp.exe" if os.name == "nt" else "yt-dlp"
    exe_dir = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))
    for cand in [os.path.join(DATA_DIR, exe_name), os.path.join(exe_dir, exe_name), shutil.which("yt-dlp")]:
        if cand and os.path.isfile(cand):
            return cand
    return None


def _get_ytdlp_status():
    global _ytdlp_version_cache
    b = _find_ytdlp_bin()
    if not b:
        return {"installed": False, "version": "", "binPath": ""}
    if _ytdlp_version_cache:
        return {"installed": True, "version": _ytdlp_version_cache, "binPath": b}
    try:
        cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        p = subprocess.run([b, "--version"], capture_output=True, text=True, timeout=5, creationflags=cf)
        if p.returncode == 0:
            _ytdlp_version_cache = p.stdout.strip().splitlines()[0]
            return {"installed": True, "version": _ytdlp_version_cache, "binPath": b}
    except Exception:
        pass
    return {"installed": False, "version": "", "binPath": b}


def _ensure_ytdlp_bin():
    b = _find_ytdlp_bin()
    if b:
        return b
    try:
        dest = os.path.join(DATA_DIR, "yt-dlp.exe" if os.name == "nt" else "yt-dlp")
        dl_url = YTDLP_RELEASE_URL if os.name == "nt" else "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
        _, _, raw = http_request(dl_url, timeout=45)
        if len(raw) > 500000:
            with open(dest, "wb") as f:
                f.write(raw)
            if os.name != "nt":
                os.chmod(dest, 0o755)
            return dest
    except Exception:
        pass
    return None


def _prune_stream_cache(max_bytes=250 * 1024 * 1024):
    try:
        files = []
        total = 0
        for fn in os.listdir(STREAM_CACHE_DIR):
            fp = os.path.join(STREAM_CACHE_DIR, fn)
            if os.path.isfile(fp):
                st = os.stat(fp)
                total += st.st_size
                files.append((st.st_mtime, st.st_size, fp))
        if total <= max_bytes:
            return
        files.sort()
        for _, sz, fp in files:
            if total <= max_bytes * 0.75:
                break
            try:
                os.remove(fp)
                total -= sz
            except Exception:
                pass
    except Exception:
        pass


def _find_stream_cache_file(video_id):
    safe = re.sub(r"[^A-Za-z0-9_-]", "_", str(video_id or ""))
    if not safe:
        return None
    for ext in ("m4a", "webm", "opus", "mp3", "ogg", "mp4"):
        p = os.path.join(STREAM_CACHE_DIR, f"{safe}.{ext}")
        if os.path.isfile(p) and os.path.getsize(p) > 32768:
            return p
    return None


def _resolve_via_ytdlp_local_file(video_id, cookie_browser="none"):
    """Direct yt-dlp download into stream_cache (zero proxy 403, zero 1-min cutoff, instant Range seek!)."""
    existing = _find_stream_cache_file(video_id)
    if existing:
        ext = os.path.splitext(existing)[1].lstrip(".").lower()
        return {"localFile": existing, "mime": "audio/webm" if ext in ("webm", "opus") else "audio/mp4", "client": "YT-DLP", "duration": 0}

    b = _ensure_ytdlp_bin()
    if not b:
        return None

    safe = re.sub(r"[^A-Za-z0-9_-]", "_", video_id)
    out_tmpl = os.path.join(STREAM_CACHE_DIR, f"{safe}.%(ext)s")
    cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)

    for clients in ("android_vr,tv", "tv_embedded,mweb", "default"):
        cmd = [
            b, "--no-playlist", "--no-warnings", "--no-check-certificates",
            "--force-ipv4", "--no-part",
            "-f", "bestaudio[ext=m4a]/bestaudio[ext=webm]/bestaudio/best",
            "-o", out_tmpl,
        ]
        if clients != "default":
            cmd.extend(["--extractor-args", f"youtube:player_client={clients}"])
        if cookie_browser and cookie_browser != "none" and re.fullmatch(r"edge|chrome|brave|firefox|opera", cookie_browser):
            cmd.extend(["--cookies-from-browser", cookie_browser])
        cmd.append(f"https://www.youtube.com/watch?v={video_id}")
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=35, creationflags=cf)
            found = _find_stream_cache_file(video_id)
            if proc.returncode == 0 and found:
                _prune_stream_cache()
                ext = os.path.splitext(found)[1].lstrip(".").lower()
                return {"localFile": found, "mime": "audio/webm" if ext in ("webm", "opus") else "audio/mp4", "client": "YT-DLP", "duration": 0}
        except Exception:
            continue
    return None


def _register_stream_token(stream_info, video_id):
    tok = hashlib.md5(f"{stream_info['url']}|{time.time()}".encode("utf-8")).hexdigest()[:16]
    _lru_set(_stream_tokens, tok, {**stream_info, "videoId": video_id}, max_entries=120)
    return tok


def resolve_audio_stream(video_id="", title="", artist="", client_mode="auto", cookie_browser="none", force=False):
    vid = video_id.strip() if re.fullmatch(r"[A-Za-z0-9_-]{11}", str(video_id or "").strip()) else ""

    # 1. Offline Cache Check (instant 0ms, always works even when force=True!)
    if vid:
        idx = _load_offline_index()
        off = idx.get(vid)
        if off and off.get("filePath") and os.path.isfile(off["filePath"]):
            return {
                "ok": True,
                "streamUrl": f"/api/music/file?id={urllib.parse.quote(vid)}",
                "videoId": vid,
                "title": off.get("title") or title,
                "artist": off.get("artist") or artist,
                "album": off.get("album") or "",
                "duration": off.get("duration") or 0,
                "art": off.get("art") or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
                "client": "OFFLINE",
                "offline": True,
            }

    # Resolve videoId via Innertube Search if only title+artist were passed (e.g., from Jam Room!)
    if not vid and (title or artist):
        hits = innertube_search_songs(f"{title} {artist}".strip(), limit=5)
        if hits:
            vid = hits[0]["videoId"]
            if not title:
                title = hits[0]["title"]
            if not artist:
                artist = hits[0]["artist"]
    if not vid:
        return {"ok": False, "error": "Could not find YouTube track ID"}

    # 2. Check existing local stream_cache file (instant 0ms, zero mid-song drops!)
    existing_sc = _find_stream_cache_file(vid)
    if existing_sc:
        ext = os.path.splitext(existing_sc)[1].lstrip(".").lower() or "m4a"
        return {
            "ok": True,
            "streamUrl": f"/api/music/streamfile?id={urllib.parse.quote(vid)}",
            "videoId": vid,
            "title": title or "Track",
            "artist": artist or "YouTube Music",
            "duration": 0,
            "client": "LOCAL-CACHE",
            "ext": ext,
            "offline": False,
        }

    cache_key = f"stream:{vid}:{client_mode}:{cookie_browser}"
    if not force:
        cached = _lru_get(_cache, cache_key, ttl=1800)
        if cached and (cached.get("streamUrl", "").startswith("/api/music/streamfile") or _lru_get(_stream_tokens, cached.get("token"), ttl=2400)):
            return cached

    # 3. If force=True (playback recovery after a direct CDN drop), escalate directly to local yt-dlp file first
    #    so we NEVER loop on the same flaky direct CDN URL!
    if force:
        yt_local = _resolve_via_ytdlp_local_file(vid, cookie_browser)
        if yt_local and yt_local.get("localFile"):
            out = {
                "ok": True,
                "streamUrl": f"/api/music/streamfile?id={urllib.parse.quote(vid)}",
                "videoId": vid,
                "title": title or "Track",
                "artist": artist or "YouTube Music",
                "duration": yt_local.get("duration") or 0,
                "client": "YT-DLP",
                "ext": "webm" if "webm" in yt_local["mime"] else "m4a",
                "offline": False,
            }
            _lru_set(_cache, cache_key, out, max_entries=120)
            return out

    # 4. Exact 5-Client Innertube Cascade from InnertubeClient.kt + Piped + yt-dlp local file
    clients_order = [
        ("TVHTML5_SIMPLY_EMBEDDED_PLAYER", "2.0", {"clientScreen": "EMBED"}, TV_UA, "85", True),
        ("WEB_EMBEDDED_PLAYER", "1.20260301.01.00", {"clientScreen": "EMBED"}, WEB_UA, "56", True),
        ("ANDROID_VR", "1.60.19", {"deviceMake": "Oculus", "deviceModel": "Quest 3", "osName": "Android", "osVersion": "12L", "androidSdkVersion": 32}, VR_UA, "28", False),
        ("ANDROID", "20.10.38", {"androidSdkVersion": 34, "osName": "Android", "osVersion": "14"}, ANDROID_UA, "3", False),
    ]
    if client_mode == "android":
        clients_order = [clients_order[2], clients_order[3], clients_order[0], clients_order[1]]
    elif client_mode == "web":
        clients_order = [clients_order[1], clients_order[0], clients_order[2], clients_order[3]]

    resolved = None
    for cname, cver, extra, ua, hid, is_embed in clients_order:
        resolved = _resolve_with_innertube_client(vid, cname, cver, extra, ua, hid, third_party_embed=is_embed)
        if resolved:
            break

    if not resolved:
        resolved = _resolve_via_piped(vid)
    if not resolved:
        resolved = _resolve_via_ytdlp_local_file(vid, cookie_browser)

    if not resolved:
        return {"ok": False, "error": "Could not resolve audio stream — check your internet connection or click Update yt-dlp in Settings"}

    if resolved.get("localFile"):
        out = {
            "ok": True,
            "streamUrl": f"/api/music/streamfile?id={urllib.parse.quote(vid)}",
            "videoId": vid,
            "title": title or "Track",
            "artist": artist or "YouTube Music",
            "duration": resolved.get("duration") or 0,
            "client": "YT-DLP",
            "ext": "webm" if "webm" in resolved["mime"] else "m4a",
            "offline": False,
        }
        _lru_set(_cache, cache_key, out, max_entries=120)
        return out

    tok = _register_stream_token(resolved, vid)
    out = {
        "ok": True,
        "token": tok,
        "streamUrl": f"/api/music/audio?key={tok}",
        "videoId": vid,
        "title": title or "Track",
        "artist": artist or "YouTube Music",
        "duration": resolved.get("duration") or 0,
        "client": resolved["client"].split("_")[0],
        "ext": "webm" if "webm" in resolved["mime"] else "m4a",
        "offline": False,
    }
    _lru_set(_cache, cache_key, out, max_entries=120)
    return out


# ==================== 2. EXACT PORT OF OfflineCacheManager.kt CHUNKED DOWNLOADER ====================

def download_track_offline(body):
    vid = str(body.get("videoId") or "").strip()
    title = str(body.get("title") or "Track").strip()
    artist = str(body.get("artist") or "YouTube Music").strip()
    album = str(body.get("album") or "").strip()
    art = str(body.get("art") or body.get("artThumb") or "").strip()

    res = resolve_audio_stream(vid, title, artist, body.get("clientMode") or "auto", body.get("cookieBrowser") or "none")
    if not res.get("ok"):
        raise ValueError(res.get("error") or "Could not resolve track")
    if res.get("offline"):
        return {"ok": True, "alreadyCached": True}

    vid = res["videoId"]
    cached_stream_file = _find_stream_cache_file(vid)
    if cached_stream_file and os.path.isfile(cached_stream_file):
        ext = os.path.splitext(cached_stream_file)[1].lstrip(".").lower() or "m4a"
        safe_vid = re.sub(r"[^A-Za-z0-9_-]", "_", vid)
        dest = os.path.join(OFFLINE_DIR, f"{safe_vid}.{ext}")
        shutil.copy2(cached_stream_file, dest)
        sz = os.path.getsize(dest)
        idx = _load_offline_index()
        idx[safe_vid] = {
            "id": f"yt_{safe_vid}", "videoId": safe_vid, "title": title, "artist": artist, "album": album,
            "duration": body.get("duration") or res.get("duration") or 0,
            "art": art or f"https://i.ytimg.com/vi/{safe_vid}/hqdefault.jpg",
            "artThumb": art or f"https://i.ytimg.com/vi/{safe_vid}/hqdefault.jpg",
            "filePath": dest, "cachedAt": time.time(),
        }
        _save_offline_index(idx)
        return {"ok": True, "sizeBytes": sz}

    stream = _lru_get(_stream_tokens, res.get("token"), ttl=2400)
    if not stream:
        raise ValueError("Stream token expired")

    ext = "webm" if "webm" in stream["mime"] else "m4a"
    safe_vid = re.sub(r"[^A-Za-z0-9_-]", "_", vid)
    dest = os.path.join(OFFLINE_DIR, f"{safe_vid}.{ext}")

    # Chunked ?range=start-end download (exact mirror of OfflineCacheManager.kt!)
    total_len = int(stream.get("contentLength") or 0)
    sep = "&" if "?" in stream["url"] else "?"
    written = 0
    with open(dest, "wb") as out_f:
        start = 0
        for _ in range(40):
            end = min(start + CHUNK_SIZE - 1, total_len - 1) if total_len > 0 else (start + CHUNK_SIZE - 1)
            chunk_url = f"{stream['url']}{sep}range={start}-{end}"
            req = urllib.request.Request(
                chunk_url,
                headers={
                    "User-Agent": stream["userAgent"],
                    "Origin": "https://music.youtube.com",
                    "Referer": "https://music.youtube.com/",
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=15, context=_ssl_ctx) as r:
                    if not (200 <= r.status < 300):
                        break
                    if total_len <= 0:
                        cr = r.headers.get("Content-Range") or ""
                        if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
                            total_len = int(cr.rsplit("/", 1)[1])
                    chunk_read = 0
                    while True:
                        buf = r.read(32768)
                        if not buf:
                            break
                        out_f.write(buf)
                        written += len(buf)
                        chunk_read += len(buf)
            except Exception:
                break
            if chunk_read <= 0:
                break
            start += chunk_read
            if total_len > 0 and start >= total_len:
                break
            if chunk_read < CHUNK_SIZE and total_len <= 0:
                break

    if written < 32768:
        try:
            os.remove(dest)
        except Exception:
            pass
        raise ValueError("Download incomplete")

    idx = _load_offline_index()
    idx[safe_vid] = {
        "id": f"yt_{safe_vid}",
        "videoId": safe_vid,
        "title": title,
        "artist": artist,
        "album": album,
        "duration": body.get("duration") or res.get("duration") or 0,
        "art": art or f"https://i.ytimg.com/vi/{safe_vid}/hqdefault.jpg",
        "artThumb": art or f"https://i.ytimg.com/vi/{safe_vid}/hqdefault.jpg",
        "filePath": dest,
        "cachedAt": time.time(),
    }
    _save_offline_index(idx)
    return {"ok": True, "sizeBytes": written}



# ==================== PLAYLIST IMPORTER (SPOTIFY + YOUTUBE MUSIC — ZERO API KEYS) ====================

def _parse_spotify_embed_tracks(html_text):
    name = ""
    cover = ""
    tracks = []

    # 1. Primary: Spotify Embed Next.js __NEXT_DATA__ JSON (ships up to 100 tracks cleanly!)
    m = re.search(r'<script[^>]*id="__NEXT_DATA__"[^>]*>([\s\S]*?)</script>', html_text, flags=re.I)
    if m:
        try:
            data = json.loads(m.group(1))
            entity = (
                data.get("props", {})
                .get("pageProps", {})
                .get("state", {})
                .get("data", {})
                .get("entity", {})
            )
            if isinstance(entity, dict):
                name = str(entity.get("name") or entity.get("title") or "").strip()
                vi = entity.get("visualIdentity") or {}
                imgs = vi.get("image") or (entity.get("coverArt") or {}).get("sources") or []
                if isinstance(imgs, list) and imgs:
                    cover = str(imgs[0].get("url") or "")
                tlist = entity.get("trackList") or []
                for item in tlist:
                    if not isinstance(item, dict):
                        continue
                    title = str(item.get("title") or "").strip()
                    artist = str(item.get("subtitle") or "").replace("\u00a0", " ").strip()
                    dur_ms = int(item.get("duration") or 0)
                    dur_sec = round(dur_ms / 1000.0) if dur_ms > 1000 else dur_ms
                    t_art = cover
                    if title:
                        tracks.append({
                            "id": f"sp_{hashlib.md5(f'{title}|{artist}'.encode('utf-8')).hexdigest()[:10]}",
                            "videoId": "",
                            "title": title,
                            "artist": artist or "Unknown Artist",
                            "album": name if entity.get("type") == "album" else "",
                            "duration": dur_sec,
                            "art": t_art,
                            "artThumb": t_art,
                        })
        except Exception:
            pass

    # 2. Fallback: base64 / URL-encoded resource state script inside older Spotify embeds
    if not tracks:
        m2 = re.search(r'<script[^>]*id="initial-state"[^>]*>([\s\S]*?)</script>', html_text, flags=re.I)
        if m2:
            try:
                raw_b64 = m2.group(1).strip()
                decoded = json.loads(base64.b64decode(raw_b64).decode("utf-8", errors="replace"))
                ent = decoded.get("data", {}).get("entity", {})
                if not name:
                    name = str(ent.get("name") or ent.get("title") or "").strip()
                for item in (ent.get("trackList") or []):
                    title = str(item.get("title") or "").strip()
                    artist = str(item.get("subtitle") or "").replace("\u00a0", " ").strip()
                    dur_ms = int(item.get("duration") or 0)
                    if title:
                        tracks.append({
                            "id": f"sp_{hashlib.md5(f'{title}|{artist}'.encode('utf-8')).hexdigest()[:10]}",
                            "videoId": "",
                            "title": title,
                            "artist": artist or "Unknown Artist",
                            "album": "",
                            "duration": round(dur_ms / 1000.0) if dur_ms > 1000 else dur_ms,
                            "art": cover,
                            "artThumb": cover,
                        })
            except Exception:
                pass

    return name, cover, tracks


def _import_spotify_url(raw_url):
    m = re.search(r"open\.spotify\.com/(?:intl-[a-z-]+/)?(playlist|album|track)/([A-Za-z0-9]+)", raw_url, flags=re.I)
    if not m:
        raise ValueError("Invalid Spotify link — paste a public Spotify playlist, album, or track URL")
    kind, sid = m.group(1).lower(), m.group(2)
    embed_url = f"https://open.spotify.com/embed/{kind}/{sid}"
    _, _, raw = http_request(
        embed_url,
        headers={"User-Agent": WEB_UA, "Accept": "text/html,application/xhtml+xml", "Accept-Language": "en-US,en;q=0.9"},
        timeout=12,
    )
    html_text = raw.decode("utf-8", errors="replace")
    name, cover, tracks = _parse_spotify_embed_tracks(html_text)

    # Single track fallback
    if kind == "track" and not tracks:
        try:
            oe = http_get_json(f"https://open.spotify.com/oembed?url={urllib.parse.quote(raw_url)}", timeout=6)
            if oe and oe.get("title"):
                name = oe.get("title")
                cover = oe.get("thumbnail_url") or ""
                tracks.append({
                    "id": f"sp_{sid[:10]}", "videoId": "", "title": name, "artist": "Spotify",
                    "album": "", "duration": 0, "art": cover, "artThumb": cover,
                })
        except Exception:
            pass

    if not tracks:
        raise ValueError("Could not read tracks from Spotify — make sure the playlist is set to Public")

    return {
        "ok": True,
        "source": "Spotify",
        "id": f"sp_{kind}_{sid}",
        "name": name or "Spotify Playlist",
        "cover": cover or (tracks[0].get("art") if tracks else ""),
        "tracks": tracks,
    }


def _import_youtube_playlist(raw_url):
    m = re.search(r"[?&]list=([A-Za-z0-9_-]+)", raw_url)
    if not m:
        raise ValueError("Invalid YouTube / YT Music playlist link (missing ?list=...)")
    list_id = m.group(1)
    browse_id = list_id if list_id.startswith("VL") else f"VL{list_id}"

    name = ""
    cover = ""
    tracks = []
    seen = set()

    # 1. Try YouTube Music Innertube browse API first (gives clean official song titles, artists, square art)
    try:
        payload = {
            "context": {
                "client": {
                    "clientName": "WEB_REMIX",
                    "clientVersion": "1.20241120.01.00",
                    "hl": "en",
                    "gl": "IN",
                }
            },
            "browseId": browse_id,
        }
        data = http_post_json(
            "https://music.youtube.com/youtubei/v1/browse?prettyPrint=false",
            payload,
            headers={"User-Agent": WEB_UA, "Origin": "https://music.youtube.com", "Referer": "https://music.youtube.com/"},
            timeout=10,
        )
        # Extract playlist header title & cover
        hdr = (data.get("header") or {}).get("musicDetailHeaderRenderer") or (data.get("header") or {}).get("musicEditablePlaylistDetailHeaderRenderer", {}).get("header", {}).get("musicDetailHeaderRenderer") or {}
        if hdr:
            name = _extract_runs(hdr.get("title"))
            thumbs = ((hdr.get("thumbnail") or {}).get("croppedSquareThumbnailRenderer") or {}).get("thumbnail", {}).get("thumbnails") or []
            if thumbs:
                cover = str(thumbs[-1].get("url") or "")
        # Also check responsive header in newer YTM responses
        if not name:
            def _find_hdr(node):
                nonlocal name, cover
                if name or node is None:
                    return
                if isinstance(node, dict):
                    rh = node.get("musicResponsiveHeaderRenderer")
                    if isinstance(rh, dict):
                        name = _extract_runs(rh.get("title"))
                        th = ((rh.get("thumbnail") or {}).get("musicThumbnailRenderer") or {}).get("thumbnail", {}).get("thumbnails") or []
                        if th:
                            cover = str(th[-1].get("url") or "")
                        return
                    for v in node.values():
                        if isinstance(v, (dict, list)):
                            _find_hdr(v)
                elif isinstance(node, list):
                    for it in node:
                        _find_hdr(it)
            _find_hdr(data)

        _walk_ytm_search(data, tracks, seen, 150)
    except Exception:
        pass

    # 2. Fallback: scrape public YouTube playlist HTML ytInitialData (handles standard PL... playlists too!)
    if not tracks:
        try:
            _, _, raw = http_request(
                f"https://www.youtube.com/playlist?list={urllib.parse.quote(list_id)}",
                headers={"User-Agent": WEB_UA, "Accept-Language": "en-US,en;q=0.9"},
                timeout=10,
            )
            html_txt = raw.decode("utf-8", errors="ignore")
            m_init = re.search(r"var ytInitialData\s*=\s*(\{[\s\S]*?\});\s*</script>", html_txt)
            if m_init:
                yt_data = json.loads(m_init.group(1))
                if not name:
                    name = str((yt_data.get("metadata") or {}).get("playlistMetadataRenderer", {}).get("title") or "").strip()
                stack = [yt_data]
                while stack and len(tracks) < 150:
                    cur = stack.pop()
                    if isinstance(cur, dict):
                        pvr = cur.get("playlistVideoRenderer")
                        if isinstance(pvr, dict):
                            vid = str(pvr.get("videoId") or "")
                            if vid and re.fullmatch(r"[A-Za-z0-9_-]{11}", vid) and vid not in seen:
                                seen.add(vid)
                                t_title = _extract_runs(pvr.get("title"))
                                t_artist = re.sub(r"\s*-\s*Topic$", "", _extract_runs(pvr.get("shortBylineText")), flags=re.I)
                                dur_sec = int(pvr.get("lengthSeconds") or 0) or _parse_duration_str(_extract_runs(pvr.get("lengthText")))
                                art = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
                                if t_title:
                                    tracks.append({
                                        "id": f"yt_{vid}",
                                        "videoId": vid,
                                        "title": t_title,
                                        "artist": t_artist or "YouTube Music",
                                        "album": "",
                                        "duration": dur_sec,
                                        "art": art,
                                        "artThumb": art,
                                        "url": f"https://music.youtube.com/watch?v={vid}",
                                    })
                            continue
                        for v in cur.values():
                            if isinstance(v, (dict, list)):
                                stack.append(v)
                    elif isinstance(cur, list):
                        for i in range(len(cur) - 1, -1, -1):
                            stack.append(cur[i])
        except Exception:
            pass

    if not tracks:
        raise ValueError("Could not load playlist — make sure the YouTube / YT Music playlist is Public or Unlisted")

    return {
        "ok": True,
        "source": "YouTube Music",
        "id": f"ytpl_{list_id}",
        "name": name or "YouTube Music Playlist",
        "cover": cover or (tracks[0].get("art") if tracks else ""),
        "tracks": tracks,
    }


def import_external_playlist(raw_url):
    u = str(raw_url or "").strip()
    if not u:
        raise ValueError("Paste a Spotify or YouTube Music playlist URL")
    if "spotify.com" in u.lower():
        return _import_spotify_url(u)
    if "youtube.com" in u.lower() or "youtu.be" in u.lower() or "list=" in u.lower():
        return _import_youtube_playlist(u)
    raise ValueError("Unsupported URL — paste a public Spotify or YouTube Music playlist link")

# ==================== 3. 6-TIER ALBUM-AWARE THIRD-PARTY SYNCED LYRICS ====================

_STOP_WORDS = {"the", "a", "an", "of", "and", "feat", "ft", "with", "x", "dj", "mc"}


def _clean_lyrics_query(raw_title, raw_artist, raw_album):
    t = str(raw_title or "").strip()
    t = re.sub(r"\s*[\(\[](?:official\s*(?:music\s*)?(?:video|audio|lyric\s*video|visualizer)|hd|4k|hq|lyrics?|audio|video|explicit|clean|remastered[^)\]]*|bonus\s*track|from\s+[^)\]]*)[\)\]]", "", t, flags=re.I)
    t = re.sub(r"\s*[\(\[](?:feat\.?|ft\.?|with)\s+[^)\]]*[\)\]]", "", t, flags=re.I)
    t = re.sub(r"\s+-\s+(?:remastered|single\s+version|radio\s+edit|album\s+version|official\s+audio).*$", "", t, flags=re.I)
    t = re.sub(r"\s*\|.*$", "", t).strip()

    a = str(raw_artist or "").strip()
    a = re.sub(r"\s*-\s*Topic$", "", a, flags=re.I)
    a = re.sub(r"VEVO$", "", a, flags=re.I)
    a = re.sub(r"\s*•.*$", "", a).strip()
    if re.fullmatch(r"(?:youtube music|youtube|unknown|unknown artist)", a, flags=re.I):
        a = ""

    alb = str(raw_album or "").strip()
    alb = re.sub(r"\s*[\(\[](?:deluxe|explicit|clean|collector'?s?\s*edition|remastered|expanded|bonus|anniversary)[^)\]]*[\)\]]", "", alb, flags=re.I)
    alb = re.sub(r"\s*•.*$", "", alb).strip()
    if re.fullmatch(r"(?:youtube music|single|video|\d{4}|\d[\d.,]*[kmb]?\s*(?:views|plays))", alb, flags=re.I):
        alb = ""

    primary = re.split(r",|&|\bfeat\.?\b|\bft\.?\b|\bx\b", a, flags=re.I)[0].strip() if a else ""
    return {"title": t, "artist": a, "primaryArtist": primary, "album": alb}


def _norm_tok(s):
    return re.sub(r"\s+", " ", re.sub(r"[^a-z0-9\s]", " ", re.sub(r"[\(\)\[\]]", " ", str(s or "").lower()))).strip()


def _artist_match_strict(wa, wf, ca):
    a1, af, a2 = _norm_tok(wa), _norm_tok(wf), _norm_tok(ca)
    if not a1 and not af:
        return True
    if not a2:
        return False
    if a2 in (a1, af) or a1 in a2 or a2 in a1:
        return True
    wt = [w for w in (af or a1).split() if len(w) >= 2 and w not in _STOP_WORDS]
    ct = {w for w in a2.split() if len(w) >= 2 and w not in _STOP_WORDS}
    return any(w in ct for w in wt) if wt else (a1 in a2)


def _score_lyric(clean, want_dur, ct_raw, ca_raw, calb_raw, cand_dur, has_synced):
    wt, ct = _norm_tok(clean["title"]), _norm_tok(ct_raw)
    if not wt or not ct:
        return -100
    if (clean["primaryArtist"] or clean["artist"]) and not _artist_match_strict(clean["primaryArtist"], clean["artist"], ca_raw):
        return -100
    sc = 40 if has_synced else 10
    if ct == wt:
        sc += 55
    elif ct.startswith(wt + " ") or wt.startswith(ct + " "):
        sc += 36
    elif wt in ct or ct in wt:
        sc += 26
    else:
        ws, cs = set(wt.split()), set(ct.split())
        ov = len(ws & cs) / max(1, len(ws))
        if ov < 0.6:
            return -100
        sc += round(ov * 24)
    rw, rc = clean["title"].lower(), str(ct_raw or "").lower()
    for bad in ("remix", "live", "acoustic", "instrumental", "karaoke", "slowed", "sped up", "cover"):
        if bad in rc and bad not in rw:
            sc -= 35
    if clean["album"] and calb_raw:
        wa, ca = _norm_tok(clean["album"]), _norm_tok(calb_raw)
        if wa and ca:
            sc += 35 if wa == ca else (24 if (wa in ca or ca in wa) else 0)
    if want_dur > 20 and cand_dur > 20:
        diff = abs(want_dur - cand_dur)
        sc += 28 if diff <= 2.5 else (16 if diff <= 6 else (4 if diff <= 12 else (-18 if diff <= 20 else -55)))
    return sc


def _has_lrc(txt):
    return isinstance(txt, str) and bool(re.search(r"\[\d{1,2}:\d{2}(?:\.\d{1,3})?\]", txt))


def _synth_lrc(plain, dur_sec):
    lines = [
        l.strip() for l in str(plain or "").splitlines()
        if l.strip() and not re.fullmatch(r"\[(?:verse|chorus|bridge|intro|outro|hook|pre-chorus|instrumental).*\]", l.strip(), flags=re.I)
    ]
    if not lines:
        return ""
    total = dur_sec if dur_sec > 30 else max(120.0, len(lines) * 3.4)
    intro = min(12.0, total * 0.06)
    usable = max(20.0, total - intro - min(10.0, total * 0.05))
    weights = [max(12, min(80, len(l) + 8)) for l in lines]
    tw = sum(weights) or 1
    cur = intro
    out = []
    for l, w in zip(lines, weights):
        out.append(f"[{int(cur // 60):02d}:{(cur % 60):05.2f}] {l}")
        cur += (w / tw) * usable
    return "\n".join(out)


def resolve_lyrics_cascade(title, artist, album, dur, video_id, skip_list=None):
    skip = {s.lower() for s in (skip_list or [])}
    clean = _clean_lyrics_query(title, artist, album)
    plain_bk, plain_src = "", ""

    # Tier 1 & 2: LRCLIB
    if "lrclib" not in skip:
        if clean["title"] and clean["primaryArtist"]:
            tries = [{"track_name": clean["title"], "artist_name": clean["primaryArtist"], "album_name": clean["album"]}] if clean["album"] else []
            tries.append({"track_name": clean["title"], "artist_name": clean["primaryArtist"]})
            for p in tries:
                if dur > 20:
                    p["duration"] = str(round(dur))
                try:
                    ex = http_get_json(f"{LRCLIB_GET_BASE}?{urllib.parse.urlencode(p)}", timeout=6)
                    if ex and _has_lrc(ex.get("syncedLyrics")):
                        return {"syncedLyrics": ex["syncedLyrics"], "plainLyrics": ex.get("plainLyrics") or "", "source": "LRCLIB", "autoSynced": False}
                    if ex and ex.get("plainLyrics") and not plain_bk:
                        plain_bk, plain_src = ex["plainLyrics"], "LRCLIB"
                except Exception:
                    pass
        urls = []
        if clean["title"] and clean["primaryArtist"]:
            if clean["album"]:
                urls.append(f"{LRCLIB_SEARCH_BASE}?{urllib.parse.urlencode({'track_name': clean['title'], 'artist_name': clean['primaryArtist'], 'album_name': clean['album']})}")
            urls.append(f"{LRCLIB_SEARCH_BASE}?{urllib.parse.urlencode({'track_name': clean['title'], 'artist_name': clean['primaryArtist']})}")
            urls.append(f"{LRCLIB_SEARCH_BASE}?{urllib.parse.urlencode({'q': clean['title'] + ' ' + clean['primaryArtist']})}")
        elif clean["title"]:
            urls.append(f"{LRCLIB_SEARCH_BASE}?{urllib.parse.urlencode({'q': clean['title']})}")
        best, best_sc = None, -1
        for u in urls:
            try:
                items = http_get_json(u, timeout=6)
                if not isinstance(items, list):
                    continue
                for it in items:
                    synced = _has_lrc(it.get("syncedLyrics"))
                    sc = _score_lyric(clean, dur, it.get("trackName") or it.get("name"), it.get("artistName"), it.get("albumName") or "", float(it.get("duration") or 0), synced)
                    if synced and sc > best_sc:
                        best_sc, best = sc, it
                    if not plain_bk and it.get("plainLyrics") and sc >= 45:
                        plain_bk, plain_src = it["plainLyrics"], "LRCLIB"
                if best and best_sc >= 95:
                    break
            except Exception:
                pass
        if best and best_sc >= 65:
            return {"syncedLyrics": best["syncedLyrics"], "plainLyrics": best.get("plainLyrics") or "", "source": "LRCLIB", "autoSynced": False}

    # Tier 3: NetEase
    q_main = f"{clean['title']} {clean['primaryArtist']}".strip()
    if "netease" not in skip and q_main:
        try:
            sd = http_get_json(f"https://music.163.com/api/search/get/web?s={urllib.parse.quote(q_main)}&type=1&limit=8", headers={"Referer": "https://music.163.com/"}, timeout=6)
            songs = (sd.get("result") or {}).get("songs") or []
            scored = []
            for s in songs:
                ar = ", ".join(a.get("name", "") for a in (s.get("artists") or []))
                alb = (s.get("album") or {}).get("name") or ""
                sc = _score_lyric(clean, dur, s.get("name"), ar, alb, float(s.get("duration") or 0) / 1000.0, True)
                if sc >= 68:
                    scored.append((sc, s.get("id")))
            scored.sort(reverse=True)
            for _, sid in scored[:2]:
                ld = http_get_json(f"https://music.163.com/api/song/lyric?id={sid}&lv=1&tv=1", headers={"Referer": "https://music.163.com/"}, timeout=6)
                lrc = (ld.get("lrc") or {}).get("lyric") or ""
                if _has_lrc(lrc):
                    return {"syncedLyrics": lrc, "plainLyrics": "", "source": "NetEase", "autoSynced": False}
        except Exception:
            pass

    # Tier 4: KuGou
    if "kugou" not in skip and q_main:
        try:
            dms = round(dur * 1000) if dur > 20 else 200000
            sd = http_get_json(f"https://lyrics.kugou.com/search?ver=1&man=yes&client=pc&keyword={urllib.parse.quote(q_main)}&duration={dms}", timeout=6)
            scored = []
            for c in (sd.get("candidates") or []):
                sc = _score_lyric(clean, dur, c.get("song"), c.get("singer"), "", float(c.get("duration") or 0) / 1000.0, True)
                if sc >= 68:
                    scored.append((sc, c))
            scored.sort(key=lambda x: x[0], reverse=True)
            for _, c in scored[:2]:
                dl = http_get_json(f"https://lyrics.kugou.com/download?ver=1&client=pc&id={urllib.parse.quote(str(c.get('id')))}&accesskey={urllib.parse.quote(str(c.get('accesskey')))}&fmt=lrc&charset=utf8", timeout=6)
                if dl and dl.get("content"):
                    dec = base64.b64decode(dl["content"]).decode("utf-8", errors="replace")
                    if _has_lrc(dec):
                        return {"syncedLyrics": dec, "plainLyrics": "", "source": "KuGou", "autoSynced": False}
        except Exception:
            pass

    # Tier 5: YouTube TimedText Captions
    if "yt captions" not in skip and re.fullmatch(r"[A-Za-z0-9_-]{11}", str(video_id or "")):
        try:
            _, _, raw = http_request(f"https://www.youtube.com/watch?v={video_id}", headers={"Accept-Language": "en-US,en;q=0.9"}, timeout=7)
            m = re.search(r'"captionTracks":(\[[\s\S]*?\])', raw.decode("utf-8", errors="ignore"))
            if m:
                tracks = json.loads(m.group(1))
                tracks.sort(key=lambda tr: (1 if tr.get("kind") == "asr" else 0, 0 if re.match(r"^en", str(tr.get("languageCode") or ""), re.I) else 1))
                if tracks and tracks[0].get("baseUrl"):
                    cu = tracks[0]["baseUrl"]
                    j3 = http_get_json(f"{cu}{'&' if '?' in cu else '?'}fmt=json3", timeout=6)
                    lines = []
                    for ev in (j3.get("events") or []):
                        if not ev.get("segs") or ev.get("tStartMs") is None:
                            continue
                        txt = re.sub(r"\s+", " ", "".join(s.get("utf8", "") for s in ev["segs"])).strip()
                        if not txt or re.fullmatch(r"\[.*\]|♪+", txt):
                            continue
                        sec = float(ev["tStartMs"]) / 1000.0
                        lines.append(f"[{int(sec // 60):02d}:{(sec % 60):05.2f}] {txt}")
                    if len(lines) >= 4:
                        return {"syncedLyrics": "\n".join(lines), "plainLyrics": "", "source": "YT Captions", "autoSynced": False}
        except Exception:
            pass

    # Tier 6: Lyrics.ovh -> Auto-Sync
    if not plain_bk and "lyrics.ovh" not in skip and clean["title"] and clean["primaryArtist"]:
        try:
            d = http_get_json(f"https://api.lyrics.ovh/v1/{urllib.parse.quote(clean['primaryArtist'])}/{urllib.parse.quote(clean['title'])}", timeout=6)
            if d and isinstance(d.get("lyrics"), str) and len(d["lyrics"].strip()) > 30:
                plain_bk = re.sub(r"^Paroles de la chanson .*?\r?\n", "", d["lyrics"], flags=re.I).strip()
                plain_src = "Lyrics.ovh"
        except Exception:
            pass

    if plain_bk:
        return {"syncedLyrics": _synth_lrc(plain_bk, dur), "plainLyrics": plain_bk, "source": plain_src or "Auto-Sync", "autoSynced": True}
    return {"syncedLyrics": "", "plainLyrics": "", "source": "", "autoSynced": False}


# ==================== 4. MOVIES & TV CATALOG (Cinemeta + IMDb) ====================

def _resize_amazon_poster(url, width=420):
    if url and "media-amazon.com/images/" in url and "._V1_" in url:
        return re.sub(r"\._V1_.*?\.(jpg|jpeg|png|webp)$", f"._V1_UX{width}_.jpg", url, flags=re.I)
    return url or ""


def _map_cinemeta(meta, force_type=None):
    mtype = force_type or ("tv" if meta.get("type") == "series" else "movie")
    iid = meta.get("imdb_id") or meta.get("id") or ""
    ym = re.search(r"\d{4}", str(meta.get("releaseInfo") or meta.get("year") or ""))
    date_val = f"{ym.group(0)}-01-01" if ym else ""
    genres = meta.get("genres") or meta.get("genre") or []
    if isinstance(genres, str):
        genres = [g.strip() for g in genres.split(",") if g.strip()]
    cast = meta.get("cast") or []
    if isinstance(cast, str):
        cast = [c.strip() for c in cast.split(",") if c.strip()]
    try:
        rating = float(meta.get("imdbRating") or 0)
    except Exception:
        rating = 0.0
    item = {
        "id": iid, "tmdb_id": meta.get("moviedb_id"), "media_type": mtype,
        "poster_path": meta.get("poster") or "", "backdrop_path": meta.get("background") or meta.get("poster") or "",
        "overview": meta.get("description") or "", "vote_average": rating,
        "runtime": meta.get("runtime") or "", "genres": genres[:3], "cast": cast[:4],
        "external_ids": {"imdb_id": iid},
    }
    if mtype == "tv":
        item["name"] = meta.get("name") or "Untitled"
        item["first_air_date"] = date_val
    else:
        item["title"] = meta.get("name") or "Untitled"
        item["release_date"] = date_val
    return item


def _cinemeta_cat(ctype, cid, skip=0, search=None, genre=None):
    if search:
        u = f"{CINEMETA_BASE}/catalog/{ctype}/{cid}/search={urllib.parse.quote(search, safe='')}.json"
    elif genre:
        u = f"{CINEMETA_BASE}/catalog/{ctype}/{cid}/genre={urllib.parse.quote(genre, safe='')}{f'&skip={skip}' if skip > 0 else ''}.json"
    elif skip > 0:
        u = f"{CINEMETA_BASE}/catalog/{ctype}/{cid}/skip={skip}.json"
    else:
        u = f"{CINEMETA_BASE}/catalog/{ctype}/{cid}.json"
    return (http_get_json(u, timeout=10).get("metas")) or []


def _imdb_suggest(query):
    clean = re.sub(r"[^a-zA-Z0-9\s]", "", query).strip().lower()
    if not clean:
        return []
    first = clean[0] if clean[0].isalnum() else "x"
    try:
        data = http_get_json(f"{IMDB_SUGGEST_BASE}/{first}/{urllib.parse.quote(query.strip().lower(), safe='')}.json", timeout=7)
    except Exception:
        return []
    out = []
    for idx, e in enumerate(data.get("d") or []):
        iid = str(e.get("id") or "")
        if not iid.startswith("tt"):
            continue
        qid, ql = str(e.get("qid") or "").lower(), str(e.get("q") or "").lower()
        if qid in ("tvseries", "tvminiseries") or "tv" in ql:
            mtype = "tv"
        elif qid in ("movie", "tvmovie", "short", "video") or "feature" in ql:
            mtype = "movie"
        else:
            continue
        img = (e.get("i") or {}).get("imageUrl") or ""
        it = {
            "id": iid, "tmdb_id": None, "media_type": mtype,
            "poster_path": _resize_amazon_poster(img, 420), "backdrop_path": _resize_amazon_poster(img, 1280),
            "overview": "", "vote_average": 0.0, "runtime": "Series" if mtype == "tv" else "Movie",
            "genres": [], "cast": [c.strip() for c in str(e.get("s") or "").split(",") if c.strip()][:4],
            "external_ids": {"imdb_id": iid}, "_rank": 100 - idx,
        }
        if mtype == "tv":
            it["name"] = e.get("l") or "Untitled"
            it["first_air_date"] = f"{e['y']}-01-01" if e.get("y") else ""
        else:
            it["title"] = e.get("l") or "Untitled"
            it["release_date"] = f"{e['y']}-01-01" if e.get("y") else ""
        out.append(it)
    return out


def handle_tmdb(q):
    ck = "tmdb:" + json.dumps(q, sort_keys=True)
    hit = _lru_get(_cache, ck, ttl=600)
    if hit is not None:
        return hit
    path = q.get("path") or ""
    page = max(1, int(q.get("page") or "1"))
    skip = (page - 1) * 20
    genre = (q.get("genre") or "").strip() or None

    if path == "/trending/all/day":
        with ThreadPoolExecutor(max_workers=2) as pool:
            m = pool.submit(_cinemeta_cat, "movie", "top").result()[:14]
            s = pool.submit(_cinemeta_cat, "series", "top").result()[:14]
        comb = []
        for i in range(max(len(m), len(s))):
            if i < len(m):
                comb.append(_map_cinemeta(m[i], "movie"))
            if i < len(s):
                comb.append(_map_cinemeta(s[i], "tv"))
        res = {"page": 1, "results": comb}
    elif path == "/movie/popular":
        res = {"page": page, "results": [_map_cinemeta(x, "movie") for x in _cinemeta_cat("movie", "top", skip, genre=genre)[:24]]}
    elif path == "/tv/popular":
        res = {"page": page, "results": [_map_cinemeta(x, "tv") for x in _cinemeta_cat("series", "top", skip, genre=genre)[:24]]}
    elif path == "/movie/top_rated":
        res = {"page": page, "results": [_map_cinemeta(x, "movie") for x in _cinemeta_cat("movie", "imdbRating", skip, genre=genre)[:24]]}
    elif path == "/tv/top_rated":
        res = {"page": page, "results": [_map_cinemeta(x, "tv") for x in _cinemeta_cat("series", "imdbRating", skip, genre=genre)[:24]]}
    elif path == "/search/multi":
        term = (q.get("query") or "").strip()
        if not term:
            res = {"page": 1, "results": []}
        else:
            with ThreadPoolExecutor(max_workers=3) as pool:
                f1 = pool.submit(_imdb_suggest, term)
                f2 = pool.submit(_cinemeta_cat, "movie", "top", 0, term)
                f3 = pool.submit(_cinemeta_cat, "series", "top", 0, term)
                imdb_it = f1.result()
                try:
                    cm_m = [_map_cinemeta(x, "movie") for x in f2.result()[:18]]
                except Exception:
                    cm_m = []
                try:
                    cm_s = [_map_cinemeta(x, "tv") for x in f3.result()[:18]]
                except Exception:
                    cm_s = []
            merged = {it["id"]: it for it in imdb_it}
            for cm in cm_m + cm_s:
                if not cm["id"]:
                    continue
                if cm["id"] in merged:
                    ex = merged[cm["id"]]
                    for fld in ("overview", "vote_average", "genres", "runtime", "tmdb_id"):
                        if cm.get(fld):
                            ex[fld] = cm[fld]
                    if not ex.get("poster_path") and cm.get("poster_path"):
                        ex["poster_path"] = cm["poster_path"]
                    if cm.get("cast") and not ex.get("cast"):
                        ex["cast"] = cm["cast"]
                else:
                    cm["_rank"] = 10
                    merged[cm["id"]] = cm
            ql = term.lower()
            ranked = sorted(merged.values(), key=lambda it: it.get("_rank", 0) + (50 if (it.get("title") or it.get("name") or "").lower() == ql else 0) + (40 if "media-amazon" in (it.get("poster_path") or "") else 10) + float(it.get("vote_average") or 0) * 3, reverse=True)
            for it in ranked:
                it.pop("_rank", None)
            res = {"page": 1, "results": ranked[:30]}
    else:
        ms = re.match(r"^/tv/([^/]+)/season/(\d+)$", path)
        md = re.match(r"^/(movie|tv)/([^/]+)$", path)
        if ms:
            tv_id, s_num = ms.group(1), int(ms.group(2))
            vids = (http_get_json(f"{CINEMETA_BASE}/meta/series/{tv_id}.json", timeout=10).get("meta") or {}).get("videos") or []
            eps = sorted(
                [{"episode_number": int(v.get("episode") or v.get("number") or 0), "name": v.get("name") or v.get("title") or f"Episode {v.get('episode')}", "overview": v.get("overview") or ""} for v in vids if int(v.get("season") or 0) == s_num],
                key=lambda x: x["episode_number"],
            )
            res = {"season_number": s_num, "episodes": eps}
        elif md:
            mtype, mid = md.group(1), md.group(2)
            meta = (http_get_json(f"{CINEMETA_BASE}/meta/{'series' if mtype == 'tv' else 'movie'}/{mid}.json", timeout=10).get("meta")) or {}
            mapped = _map_cinemeta(meta, mtype)
            if mtype == "tv":
                sc = {}
                for v in (meta.get("videos") or []):
                    sn = int(v.get("season") or 0)
                    if sn > 0:
                        sc[sn] = sc.get(sn, 0) + 1
                mapped["seasons"] = [{"season_number": s, "name": f"Season {s}", "episode_count": sc[s]} for s in sorted(sc)]
            res = mapped
        else:
            raise ValueError(f"Unsupported path: {path}")

    _lru_set(_cache, ck, res)
    return res


# ==================== 5. HTTP HANDLER (Range Streaming Proxy + All APIs) ====================


# ==================== ZERO-TOUCH AUTOMATIC TORRENTIO + PORTABLE NODE.JS INSTALLER ====================

def _parse_node_major(node_exe):
    try:
        cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        p = subprocess.run([node_exe, "-v"], capture_output=True, text=True, timeout=4, creationflags=cf)
        if p.returncode == 0:
            m = re.search(r"v(\d+)\.", p.stdout.strip())
            if m:
                return int(m.group(1))
    except Exception:
        pass
    return 0


class TorrentioRuntimeManager:
    """Fully self-bootstrapping Torrentio sidecar:
    1) Syncs bundled torrentio-module into writable %LOCALAPPDATA%\\EncoreHUB\\torrentio-module
    2) Auto-downloads portable Node.js LTS on Windows if Node >= 18 isn't already installed
    3) Auto-runs `npm install` (torrent-stream + ffmpeg-static) silently in background
    4) Hot-starts sidecar.js live — ZERO manual setup, ZERO CMD commands, ZERO restarts!
    """

    def __init__(self):
        self.lock = threading.Lock()
        self.proc = None
        self.port = 0
        self.installing = False
        self.phase = "idle"
        self.progress = 0
        self.message = "Initializing Torrentio engine..."
        self.last_error = ""
        self.node_bin = ""
        self.runtime_dir = os.path.join(DATA_DIR, "runtime")
        self.portable_node_dir = os.path.join(self.runtime_dir, "node")
        self.work_mod_dir = os.path.join(DATA_DIR, "torrentio-module")
        self.downloads_dir = os.path.join(DATA_DIR, "movie_downloads")
        self.config_path = os.path.join(DATA_DIR, "torrentio_config.json")
        os.makedirs(self.downloads_dir, exist_ok=True)
        os.makedirs(self.runtime_dir, exist_ok=True)
        atexit.register(self.stop)

    def _set_state(self, phase=None, progress=None, message=None, error=None, installing=None):
        with self.lock:
            if phase is not None:
                self.phase = phase
            if progress is not None:
                self.progress = int(progress)
            if message is not None:
                self.message = str(message)
            if error is not None:
                self.last_error = str(error)
            if installing is not None:
                self.installing = bool(installing)
        with _cache_lock:
            _cache.pop("__tstatus__", None)

    def _find_bundled_module_dir(self):
        exe_dir = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))
        candidates = [
            os.path.join(exe_dir, "torrentio-module"),
            os.path.join(ROOT_DIR, "torrentio-module"),
            os.path.join(os.getcwd(), "torrentio-module"),
            self.work_mod_dir,
        ]
        for d in candidates:
            if d and os.path.isfile(os.path.join(d, "sidecar.js")):
                return d
        return None

    def _sync_module_files(self):
        src_dir = self._find_bundled_module_dir()
        if not src_dir:
            raise RuntimeError("torrentio-module folder is missing next to EncoreHUB")
        os.makedirs(self.work_mod_dir, exist_ok=True)

        # If source folder already has node_modules (e.g. dev folder), run directly or sync into work_mod_dir
        src_has_deps = (
            os.path.isdir(os.path.join(src_dir, "node_modules", "torrent-stream"))
            and os.path.isdir(os.path.join(src_dir, "node_modules", "ffmpeg-static"))
        )
        if src_has_deps and os.path.abspath(src_dir) != os.path.abspath(self.work_mod_dir):
            # Prefer the pre-installed torrentio-module folder built by build_exe.bat directly (0ms boot!)
            self.work_mod_dir = src_dir
        elif os.path.abspath(src_dir) != os.path.abspath(self.work_mod_dir):
            # Copy source files cleanly while preserving existing node_modules/ and downloads/
            for rel in ("engine.js", "sidecar.js", "client-sdk.js", "package.json", "manifest.json", "config.json"):
                sp = os.path.join(src_dir, rel)
                if os.path.isfile(sp):
                    shutil.copy2(sp, os.path.join(self.work_mod_dir, rel))
            pub_src = os.path.join(src_dir, "public")
            pub_dst = os.path.join(self.work_mod_dir, "public")
            if os.path.isdir(pub_src):
                os.makedirs(pub_dst, exist_ok=True)
                for fn in os.listdir(pub_src):
                    sp = os.path.join(pub_src, fn)
                    if os.path.isfile(sp):
                        shutil.copy2(sp, os.path.join(pub_dst, fn))

        if not os.path.isfile(self.config_path):
            default_cfg = os.path.join(self.work_mod_dir, "config.json")
            if os.path.isfile(default_cfg):
                try:
                    shutil.copy2(default_cfg, self.config_path)
                except Exception:
                    pass

    def _find_node(self):
        exe_dir = os.path.dirname(os.path.abspath(sys.executable if getattr(sys, "frozen", False) else __file__))
        candidates = [
            os.path.join(exe_dir, "runtime", "node", "node.exe" if os.name == "nt" else "bin/node"),
            os.path.join(os.getcwd(), "runtime", "node", "node.exe" if os.name == "nt" else "bin/node"),
            os.path.join(self.portable_node_dir, "node.exe" if os.name == "nt" else "bin/node"),
            shutil.which("node"),
            r"C:\Program Files\nodejs\node.exe",
            r"C:\Program Files (x86)\nodejs\node.exe",
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Programs", "nodejs", "node.exe"),
            os.path.join(os.environ.get("NVM_SYMLINK", ""), "node.exe"),
        ]
        seen = set()
        for c in candidates:
            if not c:
                continue
            ac = os.path.abspath(c)
            if ac in seen or not os.path.isfile(ac):
                continue
            seen.add(ac)
            if _parse_node_major(ac) >= 18:
                return ac
        return None

    def _ensure_node(self):
        found = self._find_node()
        if found:
            self.node_bin = found
            return found

        if os.name != "nt":
            raise RuntimeError("Node.js 18+ not found in PATH — install nodejs via your package manager")

        self._set_state(phase="downloading_node", progress=10, message="Downloading portable Node.js LTS (first time only)...")

        versions_to_try = []
        try:
            idx_list = http_get_json("https://nodejs.org/dist/index.json", timeout=10)
            if isinstance(idx_list, list):
                for entry in idx_list:
                    if isinstance(entry, dict) and entry.get("lts") and "win-x64-zip" in (entry.get("files") or []):
                        ver = str(entry.get("version") or "").strip()
                        if ver.startswith("v"):
                            versions_to_try.append(ver)
                            if len(versions_to_try) >= 2:
                                break
        except Exception:
            pass
        for fb in ("v22.14.0", "v22.12.0", "v20.18.3"):
            if fb not in versions_to_try:
                versions_to_try.append(fb)

        zip_path = os.path.join(self.runtime_dir, "node_portable.zip")
        downloaded = False
        last_err = None

        for ver in versions_to_try:
            dl_url = f"https://nodejs.org/dist/{ver}/node-{ver}-win-x64.zip"
            self._set_state(message=f"Downloading portable Node.js {ver} (~30 MB)...")
            try:
                req = urllib.request.Request(dl_url, headers={"User-Agent": WEB_UA})
                with urllib.request.urlopen(req, timeout=90, context=_ssl_ctx) as resp:
                    total = int(resp.headers.get("Content-Length") or 0)
                    got = 0
                    with open(zip_path, "wb") as out_f:
                        while True:
                            chunk = resp.read(65536)
                            if not chunk:
                                break
                            out_f.write(chunk)
                            got += len(chunk)
                            if total > 0:
                                pct = 10 + int((got / total) * 38)
                                mb_got = got / (1024 * 1024)
                                mb_tot = total / (1024 * 1024)
                                self._set_state(progress=min(48, pct), message=f"Downloading Node.js {ver} ({mb_got:.1f} / {mb_tot:.1f} MB)...")
                if os.path.isfile(zip_path) and os.path.getsize(zip_path) > 10_000_000:
                    downloaded = True
                    break
            except Exception as e:
                last_err = e
                try:
                    os.remove(zip_path)
                except Exception:
                    pass

        if not downloaded:
            raise RuntimeError(f"Could not download portable Node.js ({last_err})")

        self._set_state(phase="extracting_node", progress=50, message="Extracting portable Node.js runtime...")
        tmp_extract = os.path.join(self.runtime_dir, "node_extract_tmp")
        try:
            if os.path.exists(tmp_extract):
                shutil.rmtree(tmp_extract, ignore_errors=True)
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(tmp_extract)
            top_entries = [os.path.join(tmp_extract, x) for x in os.listdir(tmp_extract)]
            inner_dir = next((p for p in top_entries if os.path.isdir(p) and os.path.isfile(os.path.join(p, "node.exe"))), tmp_extract)
            if os.path.exists(self.portable_node_dir):
                shutil.rmtree(self.portable_node_dir, ignore_errors=True)
            shutil.move(inner_dir, self.portable_node_dir)
        finally:
            try:
                os.remove(zip_path)
            except Exception:
                pass
            try:
                if os.path.exists(tmp_extract):
                    shutil.rmtree(tmp_extract, ignore_errors=True)
            except Exception:
                pass

        node_exe = os.path.join(self.portable_node_dir, "node.exe")
        if not os.path.isfile(node_exe):
            raise RuntimeError("Portable Node.js extraction failed")
        self.node_bin = node_exe
        return node_exe

    def _is_deps_installed(self):
        nm = os.path.join(self.work_mod_dir, "node_modules")
        return os.path.isdir(os.path.join(nm, "torrent-stream")) and os.path.isdir(os.path.join(nm, "ffmpeg-static"))

    def _ensure_dependencies(self, node_exe):
        if self._is_deps_installed():
            return
        self._set_state(phase="installing_deps", progress=58, message="Installing Torrentio P2P & FFmpeg HLSv2 engine (one-time setup)...")
        node_dir = os.path.dirname(os.path.abspath(node_exe))
        env = dict(os.environ)
        env["PATH"] = node_dir + os.pathsep + env.get("PATH", "")

        # Prefer invoking npm-cli.js directly via node.exe (avoids cmd.exe quoting issues with spaces in paths!)
        npm_cli_candidates = [
            os.path.join(node_dir, "node_modules", "npm", "bin", "npm-cli.js"),
            os.path.join(os.path.dirname(node_dir), "lib", "node_modules", "npm", "bin", "npm-cli.js"),
        ]
        npm_cli = next((p for p in npm_cli_candidates if os.path.isfile(p)), None)
        if npm_cli:
            cmd = [node_exe, npm_cli, "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"]
        else:
            npm_bin = os.path.join(node_dir, "npm.cmd" if os.name == "nt" else "npm")
            if not os.path.isfile(npm_bin):
                npm_bin = shutil.which("npm.cmd" if os.name == "nt" else "npm") or "npm"
            cmd = [npm_bin, "install", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"]

        cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        proc = subprocess.Popen(
            cmd,
            cwd=self.work_mod_dir,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            creationflags=cf,
        )
        # Smooth progress ramp while npm downloads torrent-stream + ffmpeg-static (~15-40s)
        prog = 60
        out_lines = []
        while proc.poll() is None:
            prog = min(88, prog + 2)
            self._set_state(progress=prog, message="Installing Torrentio P2P & FFmpeg HLSv2 (fetching packages)...")
            time.sleep(1.2)
        try:
            rem = proc.stdout.read() if proc.stdout else ""
            if rem:
                out_lines.append(rem.strip())
        except Exception:
            pass
        if proc.returncode != 0 or not self._is_deps_installed():
            tail = " ".join(out_lines)[-240:]
            raise RuntimeError(f"npm install failed (code {proc.returncode}): {tail or 'check internet connection'}")

    def _launch_sidecar(self, node_exe):
        global TORRENTIO_PORT
        self.stop()
        self._set_state(phase="starting", progress=92, message="Starting Torrentio P2P + GPU HLSv2 engine...")
        port = find_open_port(17070, max_tries=40)
        node_dir = os.path.dirname(os.path.abspath(node_exe))
        env = dict(os.environ)
        env["PATH"] = node_dir + os.pathsep + env.get("PATH", "")

        cmd = [
            node_exe,
            os.path.join(self.work_mod_dir, "sidecar.js"),
            "--host", "127.0.0.1",
            "--port", str(port),
            "--prefix", "/torrentio",
            "--downloads", self.downloads_dir,
            "--config", self.config_path,
        ]
        cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        self.proc = subprocess.Popen(
            cmd,
            cwd=self.work_mod_dir,
            env=env,
            stdout=subprocess.DEVNULL if getattr(sys, "frozen", False) else None,
            stderr=subprocess.DEVNULL if getattr(sys, "frozen", False) else None,
            creationflags=cf,
        )
        self.port = port

        # Wait up to 15s for sidecar HTTP health check before advertising port
        health_url = f"http://127.0.0.1:{port}/torrentio/api/health"
        for _ in range(50):
            if self.proc.poll() is not None:
                self.port = 0
                TORRENTIO_PORT = 0
                raise RuntimeError(f"Torrentio sidecar exited unexpectedly (code {self.proc.returncode})")
            try:
                with urllib.request.urlopen(health_url, timeout=0.8) as r:
                    if r.status == 200:
                        TORRENTIO_PORT = port
                        self._set_state(phase="ready", progress=100, message="Torrentio engine ready!", error="", installing=False)
                        return True
            except Exception:
                time.sleep(0.3)

        self.stop()
        raise RuntimeError("Torrentio sidecar timed out during startup")

    def ensure_running_async(self, force_retry=False):
        with self.lock:
            if self.installing:
                return False
            alive = bool(self.proc and self.proc.poll() is None and self.port > 0)
            if alive and not force_retry:
                return False
            self.installing = True
            self.last_error = ""
            self.phase = "checking"
            self.progress = 5
            self.message = "Checking Torrentio runtime..."
        with _cache_lock:
            _cache.pop("__tstatus__", None)

        def _worker():
            try:
                self._sync_module_files()
                node_exe = self._ensure_node()
                self._ensure_dependencies(node_exe)
                self._launch_sidecar(node_exe)
            except Exception as e:
                self._set_state(phase="error", progress=0, message="", error=str(e), installing=False)

        threading.Thread(target=_worker, daemon=True).start()
        return True

    def status(self):
        with self.lock:
            alive = bool(self.proc and self.proc.poll() is None and self.port > 0)
            return {
                "running": alive,
                "port": self.port if alive else 0,
                "installing": self.installing,
                "phase": "ready" if alive else self.phase,
                "progress": 100 if alive else self.progress,
                "message": "Torrentio engine ready" if alive else self.message,
                "nodeFound": bool(self.node_bin or self._find_node()),
                "installed": self._is_deps_installed(),
                "downloadsDir": self.downloads_dir,
                "error": "" if (alive or self.installing) else self.last_error,
            }

    def prepare_for_build(self, project_dir):
        """Run during build_exe.bat: ensures Node.js 18+ (local portable if missing) + torrent-stream + ffmpeg-static are pre-installed."""
        project_dir = os.path.abspath(project_dir)
        mod_dir = os.path.join(project_dir, "torrentio-module")
        if not os.path.isfile(os.path.join(mod_dir, "package.json")):
            raise RuntimeError(f"torrentio-module/package.json not found in {project_dir}")

        self.runtime_dir = os.path.join(project_dir, "runtime")
        self.portable_node_dir = os.path.join(self.runtime_dir, "node")
        self.work_mod_dir = mod_dir
        os.makedirs(self.runtime_dir, exist_ok=True)

        print("[Torrentio Build] Checking Node.js 18+ runtime...", flush=True)
        node_exe = self._find_node()
        if node_exe:
            print(f"[Torrentio Build] Using Node.js: {node_exe}", flush=True)
        else:
            print("[Torrentio Build] Node.js 18+ not found — downloading portable Node.js LTS...", flush=True)
            node_exe = self._ensure_node()
            print(f"[Torrentio Build] Portable Node.js ready: {node_exe}", flush=True)

        if self._is_deps_installed():
            print("[Torrentio Build] torrent-stream & ffmpeg-static already installed!", flush=True)
        else:
            print("[Torrentio Build] Installing torrent-stream & ffmpeg-static into torrentio-module...", flush=True)
            self._ensure_dependencies(node_exe)
            print("[Torrentio Build] Torrentio dependencies installed!", flush=True)

        # Verify require('torrent-stream') and require('ffmpeg-static') actually work
        cf = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        chk = subprocess.run(
            [node_exe, "-e", "require('torrent-stream'); const ff = require('ffmpeg-static'); console.log('VERIFIED:', ff);"],
            cwd=mod_dir,
            capture_output=True,
            text=True,
            timeout=15,
            creationflags=cf,
        )
        if chk.returncode != 0:
            raise RuntimeError(f"Torrentio module verification failed: {chk.stderr or chk.stdout}")
        print(f"[Torrentio Build] {chk.stdout.strip()}", flush=True)
        return True

    def stop(self):
        global TORRENTIO_PORT
        TORRENTIO_PORT = 0
        self.port = 0
        if self.proc and self.proc.poll() is None:
            try:
                self.proc.terminate()
                self.proc.wait(timeout=3)
            except Exception:
                try:
                    self.proc.kill()
                except Exception:
                    pass
        self.proc = None


class EncoreHubHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT_DIR, **kwargs)

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, POST, DELETE, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Range")
        super().end_headers()

    def do_OPTIONS(self):
        self.send_response(204)
        self.end_headers()

    def _send_json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self):
        ln = int(self.headers.get("Content-Length") or 0)
        if ln <= 0 or ln > 2 * 1024 * 1024:
            return {}
        return json.loads(self.rfile.read(ln).decode("utf-8", errors="replace"))

    def _serve_local_file_range(self, file_path):
        if not file_path or not os.path.isfile(file_path):
            self._send_json({"error": "File not found"}, 404)
            return
        size = os.path.getsize(file_path)
        ctype = mimetypes.guess_type(file_path)[0] or ("audio/webm" if file_path.endswith(".webm") else "audio/mp4")
        rng = self.headers.get("Range")
        start, end, status = 0, size - 1, 200
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng.strip())
            if m:
                start = int(m.group(1)) if m.group(1) else max(0, size - int(m.group(2) or 0))
                end = int(m.group(2)) if m.group(1) and m.group(2) else size - 1
                if start >= size or end < start:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.end_headers()
                    return
                end = min(end, size - 1)
                status = 206
        clen = end - start + 1
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(clen))
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        try:
            with open(file_path, "rb") as f:
                f.seek(start)
                rem = clen
                while rem > 0:
                    buf = f.read(min(65536, rem))
                    if not buf:
                        break
                    self.wfile.write(buf)
                    rem -= len(buf)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass

    def _open_upstream_chunk(self, url, ua, start_b, end_b, prefer_mode="query_range"):
        """Fetch a single <=1MB byte range from googlevideo/Piped using the proven range mode first."""
        sep = "&" if "?" in url else "?"
        base_hdrs = {
            "User-Agent": ua or WEB_UA,
            "Origin": "https://music.youtube.com",
            "Referer": "https://music.youtube.com/",
            "Accept": "*/*",
            "Accept-Encoding": "identity",
        }
        q_attempt = (f"{url}{sep}range={start_b}-{end_b}", base_hdrs)
        h_attempt = (url, {**base_hdrs, "Range": f"bytes={start_b}-{end_b}"})
        order = [q_attempt, h_attempt] if prefer_mode == "query_range" else [h_attempt, q_attempt]
        last_err = None
        for target_u, hdrs in order:
            try:
                req = urllib.request.Request(target_u, headers=hdrs)
                resp = urllib.request.urlopen(req, timeout=15, context=_ssl_ctx)
                if 200 <= resp.status < 300:
                    return resp
                resp.close()
            except Exception as e:
                last_err = e
                continue
        raise RuntimeError(f"Upstream chunk {start_b}-{end_b} failed: {last_err}")

    def _pipe_proxied_audio(self, key):
        entry = _lru_get(_stream_tokens, key, ttl=2400)
        if not entry:
            self._send_json({"error": "Stream expired"}, 404)
            return

        vid = entry.get("videoId") or ""

        # Fast-path: if offline_cache or stream_cache already has this song on disk, serve straight from disk (0ms, zero drops!)
        if vid:
            idx = _load_offline_index()
            off = idx.get(vid)
            if off and off.get("filePath") and os.path.isfile(off["filePath"]):
                self._serve_local_file_range(off["filePath"])
                return
            sc_fp = _find_stream_cache_file(vid)
            if sc_fp and os.path.isfile(sc_fp):
                self._serve_local_file_range(sc_fp)
                return

        url = entry["url"]
        ua = entry.get("userAgent") or WEB_UA
        mime = entry.get("mime") or "audio/mp4"
        prefer_mode = entry.get("rangeMode") or "query_range"
        total = int(entry.get("contentLength") or 0)
        if total <= 0:
            m_cl = re.search(r"[?&]clen=(\d+)", url)
            if m_cl:
                total = int(m_cl.group(1))

        # Parse browser Range header
        rng = self.headers.get("Range")
        req_start = 0
        req_end = (total - 1) if total > 0 else -1
        is_range = False
        if rng:
            m = re.match(r"bytes=(\d*)-(\d*)", rng.strip())
            if m:
                is_range = True
                s_str, e_str = m.group(1), m.group(2)
                if s_str:
                    req_start = int(s_str)
                    if e_str:
                        req_end = int(e_str)
                elif e_str and total > 0:
                    req_start = max(0, total - int(e_str))
                    req_end = total - 1

        if total > 0:
            if req_start >= total:
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{total}")
                self.end_headers()
                return
            if req_end < 0 or req_end >= total:
                req_end = total - 1

        STREAM_CHUNK = 1024 * 1024  # 1 MB atomic chunk per 206 response (eliminates mid-body truncation errors!)
        if is_range and total > 0:
            # Cap single HTTP 206 response to <= 1 MB — browser smoothly requests next Range when needed!
            chunk_end = min(req_start + STREAM_CHUNK - 1, req_end)
            try:
                resp = self._open_upstream_chunk(url, ua, req_start, chunk_end, prefer_mode)
                with resp:
                    data = resp.read(chunk_end - req_start + 1)
                if not data:
                    raise RuntimeError("Empty upstream chunk")
                actual_end = req_start + len(data) - 1
                up_ct = resp.headers.get("Content-Type") or ""
                out_ct = up_ct if up_ct.startswith("audio/") else mime
                self.send_response(206)
                self.send_header("Content-Type", out_ct)
                self.send_header("Accept-Ranges", "bytes")
                self.send_header("Content-Range", f"bytes {req_start}-{actual_end}/{total}")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                    pass
                return
            except Exception as e:
                if not getattr(sys, "frozen", False):
                    sys.stdout.write(f"[EncoreHUB] Direct chunk {req_start}-{chunk_end} failed ({e}) — switching seamlessly to local yt-dlp cache...\n")
                if vid:
                    yt_fb = _resolve_via_ytdlp_local_file(vid)
                    if yt_fb and yt_fb.get("localFile"):
                        self._serve_local_file_range(yt_fb["localFile"])
                        return
                self._send_json({"error": f"Audio chunk error: {e}"}, 502)
                return

        # Non-Range request: fetch & stream cleanly (or fall back to local yt-dlp cache)
        first_end = min(req_start + STREAM_CHUNK - 1, req_end) if req_end >= 0 else (req_start + STREAM_CHUNK - 1)
        try:
            first_resp = self._open_upstream_chunk(url, ua, req_start, first_end, prefer_mode)
        except Exception as e:
            if vid:
                yt_fb = _resolve_via_ytdlp_local_file(vid)
                if yt_fb and yt_fb.get("localFile"):
                    self._serve_local_file_range(yt_fb["localFile"])
                    return
            self._send_json({"error": f"Audio proxy error: {e}"}, 502)
            return

        if total <= 0:
            cr = first_resp.headers.get("Content-Range") or ""
            if "/" in cr and cr.rsplit("/", 1)[1].isdigit():
                total = int(cr.rsplit("/", 1)[1])
                entry["contentLength"] = total
                req_end = total - 1
        up_ct = first_resp.headers.get("Content-Type") or ""
        out_ct = up_ct if up_ct.startswith("audio/") else mime
        self.send_response(200)
        self.send_header("Content-Type", out_ct)
        self.send_header("Accept-Ranges", "bytes")
        if total > 0:
            self.send_header("Content-Length", str(total))
        self.end_headers()

        cursor = req_start
        resp_cur = first_resp
        try:
            while True:
                got = 0
                with resp_cur:
                    while True:
                        buf = resp_cur.read(65536)
                        if not buf:
                            break
                        if req_end >= 0 and cursor + len(buf) - 1 > req_end:
                            buf = buf[: (req_end - cursor + 1)]
                        self.wfile.write(buf)
                        got += len(buf)
                        cursor += len(buf)
                        if req_end >= 0 and cursor > req_end:
                            return
                if got == 0 or (req_end >= 0 and cursor > req_end) or (total <= 0 and got < STREAM_CHUNK):
                    return
                next_end = min(cursor + STREAM_CHUNK - 1, req_end) if req_end >= 0 else (cursor + STREAM_CHUNK - 1)
                resp_cur = self._open_upstream_chunk(url, ua, cursor, next_end, prefer_mode)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except Exception:
            return


    def _proxy_torrentio(self, method):
        port = TORRENTIO_PORT
        if not port:
            self._send_json({"ok": False, "offline": True, "error": "Torrentio engine is not running"}, 503)
            return
        body = None
        cl_hdr = self.headers.get("Content-Length")
        if cl_hdr and cl_hdr.isdigit():
            ln = int(cl_hdr)
            if 0 < ln <= 10 * 1024 * 1024:
                body = self.rfile.read(ln)
        fwd_headers = {}
        for h in ("Content-Type", "Range", "Accept", "Accept-Encoding", "If-None-Match", "If-Modified-Since"):
            v = self.headers.get(h)
            if v:
                fwd_headers[h] = v
        conn = None
        try:
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=45)
            conn.request(method, self.path, body=body, headers=fwd_headers)
            resp = conn.getresponse()
            self.send_response(resp.status, resp.reason)
            hop_by_hop = {"connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailers", "transfer-encoding", "upgrade", "access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers"}
            for k, v in resp.getheaders():
                if k.lower() not in hop_by_hop:
                    self.send_header(k, v)
            self.end_headers()
            if method != "HEAD":
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    try:
                        self.wfile.write(chunk)
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        break
        except Exception as e:
            try:
                self._send_json({"ok": False, "offline": True, "error": f"Torrentio proxy error: {e}"}, 502)
            except Exception:
                pass
        finally:
            if conn:
                try:
                    conn.close()
                except Exception:
                    pass

    def do_HEAD(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/torrentio" or parsed.path.startswith("/torrentio/"):
            self._proxy_torrentio("HEAD")
            return
        super().do_HEAD()

    def do_DELETE(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/torrentio" or parsed.path.startswith("/torrentio/"):
            self._proxy_torrentio("DELETE")
            return
        self._send_json({"error": "Not found"}, 404)

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/torrentio" or parsed.path.startswith("/torrentio/"):
            self._proxy_torrentio("GET")
            return
        q = dict(urllib.parse.parse_qsl(parsed.query, keep_blank_values=True))

        try:
            if parsed.path == "/api/torrentio/status":
                cached_st = _lru_get(_cache, "__tstatus__", ttl=0.7 if (TORRENTIO_MANAGER and TORRENTIO_MANAGER.installing) else 2.5)
                if cached_st is not None:
                    self._send_json(cached_st)
                    return
                info = TORRENTIO_STATUS_FN() if callable(TORRENTIO_STATUS_FN) else {
                    "running": bool(TORRENTIO_PORT),
                    "port": TORRENTIO_PORT,
                    "nodeFound": bool(TORRENTIO_PORT),
                    "installed": bool(TORRENTIO_PORT),
                }
                health = None
                if TORRENTIO_PORT:
                    try:
                        health = http_get_json(f"http://127.0.0.1:{TORRENTIO_PORT}/torrentio/api/health", timeout=1.4)
                    except Exception:
                        health = None
                health_ok = bool(health and (health.get("ok") is True or health.get("status") == "ok"))
                out_st = {
                    **info,
                    "ready": health_ok,
                    "health": health,
                    "mountPrefix": "/torrentio",
                    "directUrl": f"http://127.0.0.1:{TORRENTIO_PORT}/torrentio" if (TORRENTIO_PORT and health_ok) else "",
                    "lanUrl": SERVER_LAN_URL,
                }
                _lru_set(_cache, "__tstatus__", out_st, max_entries=260)
                self._send_json(out_st)
                return
            if parsed.path == "/api/tmdb":
                self._send_json(handle_tmdb(q))
                return

            if parsed.path == "/api/music/ytsearch":
                term = (q.get("q") or "").strip()
                lim = min(36, max(1, int(q.get("limit") or "24")))
                self._send_json({"tracks": innertube_search_songs(term, lim) if term else []})
                return

            if parsed.path == "/api/music/related":
                artist = (q.get("artist") or "").strip()
                title = (q.get("title") or "").strip()
                excl = (q.get("videoId") or "").strip()
                term = f"{artist} best songs" if artist and artist.lower() != "youtube music" else f"{title} similar songs"
                tracks = [t for t in innertube_search_songs(term, 14) if t["videoId"] != excl]
                self._send_json({"tracks": tracks[:12]})
                return

            if parsed.path == "/api/music/resolve":
                res = resolve_audio_stream(
                    q.get("videoId") or "", q.get("title") or "", q.get("artist") or "",
                    q.get("client") or "auto", q.get("cookies") or "none", q.get("force") == "1",
                )
                self._send_json(res, 200 if res.get("ok") else 502)
                return

            if parsed.path == "/api/music/prefetch":
                threading.Thread(
                    target=resolve_audio_stream,
                    args=(q.get("videoId") or "", q.get("title") or "", q.get("artist") or "", q.get("client") or "auto", q.get("cookies") or "none", False),
                    daemon=True,
                ).start()
                self._send_json({"ok": True})
                return

            if parsed.path == "/api/music/audio":
                self._pipe_proxied_audio(q.get("key") or "")
                return

            if parsed.path == "/api/music/file":
                idx = _load_offline_index()
                entry = idx.get((q.get("id") or "").strip())
                self._serve_local_file_range(entry.get("filePath") if entry else "")
                return

            if parsed.path == "/api/music/streamfile":
                fp = _find_stream_cache_file((q.get("id") or "").strip())
                self._serve_local_file_range(fp or "")
                return

            if parsed.path == "/api/music/state":
                with _state_lock:
                    snap = dict(_now_playing_state)
                self._send_json(snap)
                return

            if parsed.path == "/api/window/fullscreen":
                mode = (q.get("mode") or "toggle").lower()
                if callable(FULLSCREEN_HANDLER):
                    is_fs = FULLSCREEN_HANDLER(mode)
                    self._send_json({"ok": True, "fullscreen": bool(is_fs)})
                else:
                    self._send_json({"ok": False, "fullscreen": False})
                return

            if parsed.path == "/api/widget/open":
                style = re.sub(r"[^a-z0-9_-]", "", (q.get("style") or "popout").lower())
                if callable(WIDGET_OPENER):
                    ok = WIDGET_OPENER(style)
                    self._send_json({"ok": bool(ok), "mode": "native" if ok else "popup"})
                else:
                    self._send_json({"ok": False, "mode": "popup"})
                return

            if parsed.path == "/api/music/offline":
                idx = _load_offline_index()
                tracks, total, dirty = [], 0, False
                for vid, info in list(idx.items()):
                    fp = info.get("filePath")
                    if not fp or not os.path.isfile(fp):
                        idx.pop(vid, None)
                        dirty = True
                        continue
                    sz = os.path.getsize(fp)
                    total += sz
                    tracks.append({**info, "sizeBytes": sz, "offline": True})
                if dirty:
                    _save_offline_index(idx)
                self._send_json({"tracks": tracks, "totalBytes": total, "capBytes": MAX_OFFLINE_BYTES})
                return

            if parsed.path == "/api/music/lyrics":
                title = (q.get("title") or "").strip()
                artist = (q.get("artist") or "").strip()
                album = (q.get("album") or "").strip()
                dur = float(q.get("duration") or 0)
                vid = (q.get("videoId") or "").strip()
                skip = [s.strip() for s in (q.get("skip") or "").split(",") if s.strip()]
                ck = f"lrc:{vid}|{title.lower()}|{artist.lower()}|{album.lower()}|{','.join(skip)}"
                out = _lru_get(_cache, ck, ttl=3600)
                if out is None:
                    out = resolve_lyrics_cascade(title, artist, album, dur, vid, skip)
                    if out.get("syncedLyrics") or out.get("plainLyrics"):
                        _lru_set(_cache, ck, out)
                self._send_json(out)
                return

            if parsed.path == "/api/music/hdart":
                title = (q.get("title") or "").strip()
                artist = (q.get("artist") or "").strip()
                album = (q.get("album") or "").strip()
                ck = f"hdart:{title.lower()}|{artist.lower()}|{album.lower()}"
                out = _lru_get(_cache, ck, ttl=86400)
                if out is None:
                    out = {"art": "", "artThumb": "", "album": ""}
                    try:
                        d = http_get_json(f"{ITUNES_SEARCH_BASE}?{urllib.parse.urlencode({'term': f'{title} {artist} {album}'.strip(), 'entity': 'song', 'limit': '6'})}", timeout=5)
                        items = d.get("results") or []
                        alow = album.lower()
                        r = next((x for x in items if alow and alow in str(x.get("collectionName") or "").lower()), None) or (items[0] if items else None)
                        if r and (r.get("artworkUrl100") or r.get("artworkUrl60")):
                            raw = r.get("artworkUrl100") or r.get("artworkUrl60")
                            out = {
                                "art": re.sub(r"/\d+x\d+bb\.(jpg|png|webp)$", "/1000x1000bb.jpg", raw, flags=re.I),
                                "artThumb": re.sub(r"/\d+x\d+bb\.(jpg|png|webp)$", "/300x300bb.jpg", raw, flags=re.I),
                                "album": r.get("collectionName") or "",
                            }
                    except Exception:
                        pass
                    _lru_set(_cache, ck, out)
                self._send_json(out)
                return

            if parsed.path == "/api/music/art":
                u = (q.get("url") or "").strip()
                if not u.startswith("http"):
                    self.send_response(400)
                    self.end_headers()
                    return
                hit = _lru_get(_art_cache, u, ttl=86400)
                if hit is None:
                    try:
                        _, ct, raw = http_request(u, timeout=8)
                        hit = (raw, ct if "image" in ct else "image/jpeg")
                        _lru_set(_art_cache, u, hit, max_entries=100)
                    except Exception:
                        self.send_response(404)
                        self.end_headers()
                        return
                raw, ct = hit
                self.send_response(200)
                self.send_header("Content-Type", ct)
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
                return

            if parsed.path == "/api/music/ytdlp-status":
                st = _get_ytdlp_status()
                self._send_json({**st, "engine": "Innertube 5-Client + WebView2"})
                return

            if parsed.path == "/api/clear-cache":
                with _cache_lock:
                    _cache.clear()
                    _art_cache.clear()
                    _stream_tokens.clear()
                self._send_json({"ok": True})
                return
        except Exception as e:
            self._send_json({"error": str(e)}, 502)
            return

        super().do_GET()

    def do_POST(self):
        parsed = urllib.parse.urlsplit(self.path)
        if parsed.path == "/torrentio" or parsed.path.startswith("/torrentio/"):
            self._proxy_torrentio("POST")
            return
        try:
            if parsed.path == "/api/torrentio/setup":
                if TORRENTIO_MANAGER is not None:
                    started = TORRENTIO_MANAGER.ensure_running_async(force_retry=True)
                    self._send_json({"ok": True, "started": started, **TORRENTIO_MANAGER.status()})
                else:
                    self._send_json({"ok": False, "error": "Torrentio manager unavailable"}, 500)
                return
            if parsed.path == "/api/music/import-playlist":
                body = self._read_json()
                self._send_json(import_external_playlist(body.get("url") or ""))
                return
            if parsed.path == "/api/music/download":
                self._send_json(download_track_offline(self._read_json()))
                return
            if parsed.path == "/api/music/delete-offline":
                vid = str((self._read_json()).get("videoId") or "").strip()
                idx = _load_offline_index()
                if vid in idx:
                    fp = idx[vid].get("filePath")
                    if fp and os.path.isfile(fp):
                        try:
                            os.remove(fp)
                        except Exception:
                            pass
                    idx.pop(vid, None)
                    _save_offline_index(idx)
                self._send_json({"ok": True})
                return
            if parsed.path == "/api/music/ytdlp-update":
                global _ytdlp_version_cache
                dest = os.path.join(DATA_DIR, "yt-dlp.exe" if os.name == "nt" else "yt-dlp")
                dl_url = YTDLP_RELEASE_URL if os.name == "nt" else "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp"
                _, _, raw = http_request(dl_url, timeout=60)
                with open(dest, "wb") as f:
                    f.write(raw)
                if os.name != "nt":
                    os.chmod(dest, 0o755)
                _ytdlp_version_cache = None
                st = _get_ytdlp_status()
                self._send_json({"ok": True, "version": st["version"], "path": dest})
                return
            if parsed.path == "/api/music/state":
                body = self._read_json()
                with _state_lock:
                    for k in ("track", "playing", "currentTime", "duration", "domRgb", "vibRgb"):
                        if k in body:
                            _now_playing_state[k] = body[k]
                    _now_playing_state["updatedAt"] = time.time()
                    cmd = _now_playing_state.get("pendingCommand")
                    seq = _now_playing_state.get("commandSeq")
                    _now_playing_state["pendingCommand"] = None
                self._send_json({"ok": True, "command": cmd, "commandSeq": seq})
                return
            if parsed.path == "/api/music/command":
                body = self._read_json()
                with _state_lock:
                    _now_playing_state["pendingCommand"] = body
                    _now_playing_state["commandSeq"] += 1
                self._send_json({"ok": True})
                return
        except Exception as e:
            self._send_json({"error": str(e)}, 500)
            return
        self._send_json({"error": "Not found"}, 404)

    def log_message(self, format, *args):
        if not getattr(sys, "frozen", False):
            sys.stdout.write(f"[EncoreHUB] {self.address_string()} - {format % args}\n")


class ReusableThreadingHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True
    request_queue_size = 64


def find_open_port(start_port=18420, max_tries=25):
    for port in range(start_port, start_port + max_tries):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(("127.0.0.1", port))
                return port
            except OSError:
                continue
    raise RuntimeError("No available port found.")


def _init_torrentio_manager(auto_bootstrap=True):
    global TORRENTIO_MANAGER, TORRENTIO_STATUS_FN
    if TORRENTIO_MANAGER is None:
        TORRENTIO_MANAGER = TorrentioRuntimeManager()
        TORRENTIO_STATUS_FN = TORRENTIO_MANAGER.status
    if auto_bootstrap:
        TORRENTIO_MANAGER.ensure_running_async(force_retry=False)
    return TORRENTIO_MANAGER


def start_background_server(fixed_port=0, auto_torrentio=True):
    global SERVER_LAN_URL
    _init_torrentio_manager(auto_bootstrap=auto_torrentio)
    port = int(fixed_port) if fixed_port else find_open_port(18420)
    try:
        srv = ReusableThreadingHTTPServer(("0.0.0.0", port), EncoreHubHandler)
    except OSError:
        srv = ReusableThreadingHTTPServer(("127.0.0.1", port), EncoreHubHandler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    lan_url = f"http://{get_lan_ip()}:{port}"
    SERVER_LAN_URL = lan_url
    return srv, port, f"http://127.0.0.1:{port}", lan_url


def run_standalone_server(port=18420, auto_torrentio=True):
    global SERVER_LAN_URL
    socket.setdefaulttimeout(20)
    mgr = _init_torrentio_manager(auto_bootstrap=auto_torrentio)
    try:
        srv = ReusableThreadingHTTPServer(("0.0.0.0", int(port)), EncoreHubHandler)
    except OSError:
        srv = ReusableThreadingHTTPServer(("127.0.0.1", int(port)), EncoreHubHandler)
    SERVER_LAN_URL = f"http://{get_lan_ip()}:{int(port)}"
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        mgr.stop()
        srv.server_close()
