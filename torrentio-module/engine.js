/**
 * ENCOREHUB Drop-In Module: Torrentio + Stremio Core (`torrent-stream`) + Auto GPU/CPU FFmpeg HLSv2
 *
 * Works in 3 integration modes with ZERO code changes:
 *   1. Express middleware : app.use('/torrentio', createTorrentioModule({ ... }).middleware)
 *   2. Raw Node http      : if (await mod.handleRequest(req, res)) return;
 *   3. Standalone Sidecar : node torrentio-module/sidecar.js --port 7070
 *
 * Automatically adapts to any mount prefix (e.g. '/torrentio' or '/') and any server port.
 */
'use strict';

const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');
const { spawn, spawnSync } = require('child_process');
const torrentStream = require('torrent-stream');

let bundledFfmpegPath = null;
try {
  bundledFfmpegPath = require('ffmpeg-static');
  // Electron asarUnpack compatibility: if packaged inside app.asar, resolve unpacked binary
  if (bundledFfmpegPath && bundledFfmpegPath.includes('app.asar') && !bundledFfmpegPath.includes('app.asar.unpacked')) {
    const unpacked = bundledFfmpegPath.replace('app.asar', 'app.asar.unpacked');
    if (fs.existsSync(unpacked)) bundledFfmpegPath = unpacked;
  }
} catch {}

const PROVEN_TRACKERS = [
  'udp://tracker.opentrackr.org:1337/announce',
  'udp://open.stealth.si:80/announce',
  'udp://tracker.torrent.eu.org:451/announce',
  'udp://open.demonii.com:1337/announce',
  'udp://exodus.desync.com:6969/announce',
  'udp://tracker.qu.ax:6969/announce',
  'udp://tracker-udp.gbitt.info:80/announce',
  'udp://tracker.corpscorp.online:80/announce',
  'udp://tracker.bittor.pw:1337/announce',
  'udp://tracker.startwork.cv:1337/announce',
  'http://tracker2.dler.org:80/announce',
  'udp://tracker.dler.org:6969/announce',
  'http://tracker.dler.com:6969/announce',
  'udp://tracker.t-rb.org:6969/announce',
  'udp://tracker.ixuexi.click:6969/announce',
  'udp://tracker.edkj.club:6969/announce',
  'http://tracker.opentrackr.org:1337/announce'
];

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.ts', '.ogv', '.wmv', '.flv']);
const SUB_EXTS = new Set(['.srt', '.vtt', '.ass', '.ssa']);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.ts': 'video/mp2t',
  '.m3u8': 'application/vnd.apple.mpegurl',
  '.vtt': 'text/vtt; charset=utf-8',
  '.srt': 'text/plain; charset=utf-8'
};

function createTorrentioModule(options = {}) {
  const MODULE_DIR = __dirname;
  const PUBLIC_DIR = options.publicDir || path.join(MODULE_DIR, 'public');
  const CONFIG_PATH = options.configPath || path.join(MODULE_DIR, 'config.json');
  const MANIFEST_PATH = options.manifestPath || path.join(MODULE_DIR, 'manifest.json');
  const DEFAULT_DOWNLOADS_DIR = path.resolve(options.downloadsDir || path.join(MODULE_DIR, 'downloads'));
  const HLS_CACHE_ROOT = path.resolve(options.hlsCacheDir || path.join(MODULE_DIR, '.hls-cache'));
  const MOUNT_PREFIX = String(options.prefix || '').replace(/\/+$/, '');

  fs.mkdirSync(DEFAULT_DOWNLOADS_DIR, { recursive: true });
  try { fs.rmSync(HLS_CACHE_ROOT, { recursive: true, force: true }); } catch {}
  fs.mkdirSync(HLS_CACHE_ROOT, { recursive: true });

  // Ring log buffer
  const recentLogs = [];
  function addLog(level, msg) {
    const line = `[${new Date().toLocaleTimeString()}] [Torrentio:${level}] ${msg}`;
    recentLogs.push(line);
    if (recentLogs.length > 150) recentLogs.shift();
    if (options.verbose !== false) {
      if (level === 'ERR') console.error(line);
      else console.log(line);
    }
  }

  // FFmpeg & GPU Encoder Detection
  function resolveFfmpegPath() {
    if (options.ffmpegPath && fs.existsSync(options.ffmpegPath)) return options.ffmpegPath;
    try {
      const sys = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 3000, windowsHide: true });
      if (sys.status === 0) return 'ffmpeg';
    } catch {}
    if (bundledFfmpegPath && fs.existsSync(bundledFfmpegPath)) return bundledFfmpegPath;
    return null;
  }

  const FFMPEG_BIN = resolveFfmpegPath();

  function testEncoderAsync(encoderName) {
    return new Promise((resolve) => {
      if (!FFMPEG_BIN) return resolve(false);
      let done = false;
      const finish = (ok) => { if (!done) { done = true; clearTimeout(timer); resolve(ok); } };
      let proc;
      try {
        proc = spawn(
          FFMPEG_BIN,
          ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=256x144:d=0.1', '-pix_fmt', 'yuv420p', '-c:v', encoderName, '-f', 'null', '-'],
          { stdio: 'ignore', windowsHide: true }
        );
      } catch {
        return finish(false);
      }
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} finish(false); }, 2800);
      proc.on('error', () => finish(false));
      proc.on('close', (code) => finish(code === 0));
    });
  }

  const AVAILABLE_ENCODERS = FFMPEG_BIN ? ['libx264'] : [];
  let BEST_ENCODER = AVAILABLE_ENCODERS[0] || 'libx264';

  // Probe hardware GPU encoders asynchronously so sidecar binds its HTTP port in <100ms!
  if (FFMPEG_BIN) {
    (async () => {
      const hwCandidates = process.platform === 'darwin'
        ? ['h264_videotoolbox']
        : ['h264_nvenc', 'h264_qsv', 'h264_amf'];
      for (const enc of hwCandidates) {
        if (await testEncoderAsync(enc)) {
          if (!AVAILABLE_ENCODERS.includes(enc)) AVAILABLE_ENCODERS.unshift(enc);
          BEST_ENCODER = AVAILABLE_ENCODERS[0];
          addLog('INFO', `Detected GPU encoder: ${enc}`);
          break; // Stop immediately on first working hardware encoder!
        }
      }
    })();
  }

  // TTL cache for Cinemeta & Torrentio
  const apiCache = new Map();
  const CACHE_TTL_MS = 5 * 60 * 1000;
  function getCache(key) {
    const e = apiCache.get(key);
    if (!e) return null;
    if (Date.now() > e.expiresAt) { apiCache.delete(key); return null; }
    return e.value;
  }
  function setCache(key, value) {
    if (apiCache.size > 300) apiCache.delete(apiCache.keys().next().value);
    apiCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  }

  function normalizeBase(rawUrl) {
    let clean = String(rawUrl || '').trim();
    if (!clean) return '';
    clean = clean.replace(/^stremio:\/\//i, 'https://').replace(/\/manifest\.json$/i, '').replace(/\/+$/, '');
    return /^https?:\/\//i.test(clean) ? clean : '';
  }

  function loadConfig() {
    const fallback = {
      addons: [{ id: 'com.stremio.torrentio.addon', name: 'Torrentio', version: '0.0.15', baseUrl: 'https://torrentio.strem.fun', enabled: true }],
      catalogBaseUrl: 'https://v3-cinemeta.strem.io',
      downloadsDir: DEFAULT_DOWNLOADS_DIR,
      transcoder: { encoder: 'auto', maxHeight: 1080 }
    };
    try {
      const parsed = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      return {
        ...fallback,
        ...parsed,
        addons: Array.isArray(parsed.addons) && parsed.addons.length ? parsed.addons : fallback.addons,
        transcoder: { ...fallback.transcoder, ...(parsed.transcoder || {}) }
      };
    } catch {
      return fallback;
    }
  }

  function saveConfig(cfg) {
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  }

  function getDownloadsDir() {
    if (options.downloadsDir) {
      fs.mkdirSync(DEFAULT_DOWNLOADS_DIR, { recursive: true });
      return DEFAULT_DOWNLOADS_DIR;
    }
    const cfg = loadConfig();
    const dir = path.resolve(MODULE_DIR, cfg.downloadsDir || './downloads');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function pickEncoderForConfig() {
    const cfg = loadConfig();
    const pref = cfg.transcoder && cfg.transcoder.encoder;
    if (pref && pref !== 'auto' && AVAILABLE_ENCODERS.includes(pref)) return pref;
    return BEST_ENCODER;
  }

  function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Range');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Range, Accept-Ranges, Content-Length');
  }

  function sendJson(res, status, data) {
    setCors(res);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
  }

  function readBody(req, limit = 500000) {
    // Support Express body-parser if already parsed onto req.body
    if (req.body && typeof req.body === 'object') {
      return Promise.resolve(req.body);
    }
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk.toString();
        if (body.length > limit) { req.destroy(); reject(new Error('Payload too large')); }
      });
      req.on('end', () => {
        if (!body.trim()) return resolve({});
        try { resolve(JSON.parse(body)); }
        catch (err) { reject(new Error('Invalid JSON body')); }
      });
      req.on('error', reject);
    });
  }

  function fetchUpstreamJson(targetUrl, redirectCount = 0) {
    return new Promise((resolve, reject) => {
      if (redirectCount > 5) return reject(new Error('Too many redirects'));
      const parsed = new URL(targetUrl);
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.get(
        {
          hostname: parsed.hostname,
          port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
          path: parsed.pathname + parsed.search,
          timeout: 15000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
            'Accept': 'application/json, text/plain, */*',
            'Accept-Encoding': 'gzip, deflate'
          }
        },
        (res) => {
          if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
            const nextUrl = new URL(res.headers.location, targetUrl).toString();
            res.resume();
            return resolve(fetchUpstreamJson(nextUrl, redirectCount + 1));
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            let buf = Buffer.concat(chunks);
            const enc = (res.headers['content-encoding'] || '').toLowerCase();
            try {
              if (enc === 'gzip') buf = zlib.gunzipSync(buf);
              else if (enc === 'deflate') buf = zlib.inflateSync(buf);
            } catch {
              return reject(new Error('Failed to decompress upstream response'));
            }
            const text = buf.toString('utf8');
            if (res.statusCode >= 400) return reject(new Error(`Upstream HTTP ${res.statusCode}`));
            try { resolve(JSON.parse(text)); }
            catch { reject(new Error(`Invalid JSON from ${parsed.hostname}`)); }
          });
        }
      );
      req.on('timeout', () => req.destroy(new Error('Upstream request timed out')));
      req.on('error', reject);
    });
  }

  async function cachedFetchJson(targetUrl) {
    const hit = getCache(targetUrl);
    if (hit) return { data: hit, cached: true };
    const data = await fetchUpstreamJson(targetUrl);
    setCache(targetUrl, data);
    return { data, cached: false };
  }

  /* -------------------- TORRENT-STREAM ENGINE -------------------- */
  const engines = new Map();

  function extractInfoHash(input) {
    const raw = String(input || '').trim();
    const btih = raw.match(/xt=urn:btih:([a-fA-F0-9]{40}|[a-zA-Z2-7]{32})/i);
    if (btih) return btih[1].toLowerCase();
    if (/^[a-fA-F0-9]{40}$/.test(raw)) return raw.toLowerCase();
    return '';
  }

  function sanitizeTrackers(extra = []) {
    const set = new Set(PROVEN_TRACKERS);
    for (const t of extra) {
      if (typeof t !== 'string') continue;
      const cleaned = t.startsWith('tracker:') ? t.slice('tracker:'.length).trim() : t.trim();
      if (/^(udp|http|https):\/\//i.test(cleaned)) set.add(cleaned);
    }
    return Array.from(set);
  }

  function buildMagnet(infoHash, name, trackers) {
    const dn = name ? `&dn=${encodeURIComponent(name)}` : '';
    const tr = trackers.map((u) => `&tr=${encodeURIComponent(u)}`).join('');
    return `magnet:?xt=urn:btih:${infoHash}${dn}${tr}`;
  }

  function pickBestVideoIndex(files, preferredIdx) {
    if (!Array.isArray(files) || !files.length) return -1;
    if (Number.isInteger(preferredIdx) && preferredIdx >= 0 && preferredIdx < files.length) return preferredIdx;
    let bestIdx = -1, bestSize = -1;
    files.forEach((f, idx) => {
      const ext = path.extname(f.name || '').toLowerCase();
      if (VIDEO_EXTS.has(ext) && f.length > bestSize) { bestSize = f.length; bestIdx = idx; }
    });
    if (bestIdx >= 0) return bestIdx;
    files.forEach((f, idx) => { if (f.length > bestSize) { bestSize = f.length; bestIdx = idx; } });
    return bestIdx;
  }

  function calcFileProgress(engine, file) {
    try {
      if (!engine.torrent || !engine.bitfield || !engine.torrent.pieceLength) return 0;
      const pieceLen = engine.torrent.pieceLength;
      const startPiece = Math.floor(file.offset / pieceLen);
      const endPiece = Math.floor((file.offset + Math.max(1, file.length) - 1) / pieceLen);
      const total = Math.max(1, endPiece - startPiece + 1);
      let have = 0;
      for (let i = startPiece; i <= endPiece; i++) if (engine.bitfield.get(i)) have++;
      return Number(((have / total) * 100).toFixed(1));
    } catch { return 0; }
  }

  function getSwarmSpeed(fnOrVal) {
    try { return typeof fnOrVal === 'function' ? Number(fnOrVal()) || 0 : Number(fnOrVal) || 0; }
    catch { return 0; }
  }

  function serializeEngine(hash, basePath = '') {
    const entry = engines.get(hash);
    if (!entry) return null;
    const { engine, meta } = entry;
    const filesRaw = Array.isArray(engine.files) ? engine.files : [];

    const files = filesRaw.map((f, idx) => {
      const ext = path.extname(f.name || '').toLowerCase();
      return {
        idx, name: f.name, path: f.path, length: f.length,
        progress: calcFileProgress(engine, f),
        isVideo: VIDEO_EXTS.has(ext), isSubtitle: SUB_EXTS.has(ext)
      };
    });

    const mainFileIdx = pickBestVideoIndex(filesRaw, meta.fileIdx);
    const mainFile = mainFileIdx >= 0 ? files[mainFileIdx] : null;
    const subtitles = files.filter((f) => f.isSubtitle);

    const wires = engine.swarm && Array.isArray(engine.swarm.wires) ? engine.swarm.wires : [];
    const unchoked = wires.filter((w) => !w.peerChoking).length;
    const downloadSpeed = engine.swarm ? getSwarmSpeed(engine.swarm.downloadSpeed) : 0;
    const uploadSpeed = engine.swarm ? getSwarmSpeed(engine.swarm.uploadSpeed) : 0;
    const downloaded = engine.swarm ? Number(engine.swarm.downloaded || 0) : 0;
    const totalLen = (mainFile && mainFile.length) || (engine.torrent && engine.torrent.length) || 0;
    const progress = mainFile ? mainFile.progress : (totalLen > 0 ? Math.min(100, Number(((downloaded / totalLen) * 100).toFixed(1))) : 0);
    const remainingBytes = Math.max(0, totalLen - Math.floor((progress / 100) * totalLen));
    const etaMs = downloadSpeed > 1024 ? Math.floor((remainingBytes / downloadSpeed) * 1000) : null;

    return {
      infoHash: hash,
      name: (engine.torrent && engine.torrent.name) || meta.title || hash,
      title: meta.title || (engine.torrent && engine.torrent.name) || hash,
      poster: meta.poster || '',
      mediaId: meta.mediaId || '',
      mediaType: meta.mediaType || '',
      mode: meta.mode || 'stream',
      ready: Boolean(entry.ready && files.length > 0),
      paused: Boolean(entry.paused),
      done: Boolean(entry.done || progress >= 100),
      error: entry.lastError || null,
      progress, downloaded, length: totalLen, downloadSpeed, uploadSpeed,
      numPeers: wires.length, unchokedPeers: unchoked,
      queuedPeers: engine.swarm ? Number(engine.swarm.queued || 0) : 0,
      trackerCount: entry.trackers.length,
      timeRemaining: etaMs,
      mainFileIdx, files, subtitles,
      streamUrl: mainFileIdx >= 0 ? `${basePath}/api/stream/${hash}/${mainFileIdx}` : null,
      downloadUrl: mainFileIdx >= 0 ? `${basePath}/api/file/${hash}/${mainFileIdx}` : null,
      addedAt: entry.addedAt
    };
  }

  function prioritizeFiles(entry) {
    const { engine, meta } = entry;
    if (!Array.isArray(engine.files) || !engine.files.length) return;
    const targetIdx = pickBestVideoIndex(engine.files, meta.fileIdx);
    if (targetIdx < 0) return;
    engine.files.forEach((f, idx) => {
      const ext = path.extname(f.name || '').toLowerCase();
      try {
        if (idx === targetIdx || SUB_EXTS.has(ext)) f.select();
        else f.deselect();
      } catch {}
    });
  }

  function startOrGetEngine({ magnet, infoHash, trackers = [], fileIdx = null, title = '', poster = '', mediaId = '', mediaType = '', mode = 'stream' }) {
    const hash = (infoHash ? String(infoHash).toLowerCase() : extractInfoHash(magnet));
    if (!hash) throw new Error('A valid 40-character infoHash or magnet link is required.');

    const cleanTrackers = sanitizeTrackers(trackers);
    const magnetUri = magnet && magnet.startsWith('magnet:') ? magnet : buildMagnet(hash, title, cleanTrackers);

    let entry = engines.get(hash);
    if (entry) {
      entry.meta.title = title || entry.meta.title;
      entry.meta.poster = poster || entry.meta.poster;
      if (Number.isInteger(fileIdx)) entry.meta.fileIdx = fileIdx;
      if (mode === 'download') entry.meta.mode = 'download';
      if (entry.paused && entry.engine.swarm) { entry.engine.swarm.resume(); entry.paused = false; }
      if (entry.ready) prioritizeFiles(entry);
      return entry;
    }

    const destDir = path.join(getDownloadsDir(), hash);
    fs.mkdirSync(destDir, { recursive: true });
    addLog('INFO', `Starting torrent (${mode}): ${title || hash}`);

    const engine = torrentStream(magnetUri, {
      connections: 55, uploads: 4, tmp: getDownloadsDir(), path: destDir,
      verify: true, dht: true, tracker: true, trackers: cleanTrackers
    });

    entry = {
      engine, hash, trackers: cleanTrackers,
      meta: { title: title || '', poster: poster || '', mediaId: mediaId || '', mediaType: mediaType || '', fileIdx: Number.isInteger(fileIdx) ? fileIdx : null, mode: mode === 'download' ? 'download' : 'stream' },
      ready: false, paused: false, done: false, lastError: null, addedAt: Date.now()
    };
    engines.set(hash, entry);

    engine.on('ready', () => {
      entry.ready = true;
      addLog('INFO', `Ready: ${(engine.torrent && engine.torrent.name) || hash} (${engine.files.length} files)`);
      prioritizeFiles(entry);
    });
    engine.on('idle', () => {
      const s = serializeEngine(hash);
      if (s && s.progress >= 99.5) { entry.done = true; addLog('INFO', `Complete: ${s.name}`); }
    });
    engine.on('error', (err) => {
      entry.lastError = err ? (err.message || String(err)) : 'Unknown engine error';
      addLog('ERR', `Engine error (${hash.slice(0, 8)}): ${entry.lastError}`);
    });
    return entry;
  }

  /* -------------------- PROBE & HLSv2 TRANSCODER -------------------- */
  const probeCache = new Map();
  const hlsSessions = new Map();

  function parseFfmpegProbeText(stderrText, fileName) {
    let durationSec = 0;
    const durMatch = stderrText.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) durationSec = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseFloat(durMatch[3]);

    const videoStreams = [], audioStreams = [], subtitleStreams = [];
    let currentStream = null;
    for (const line of stderrText.split(/\r?\n/)) {
      const m = line.match(/^\s*Stream #(\d+):(\d+)(?:\(([^)]+)\))?(?:\[[^\]]+\])?:\s*(Video|Audio|Subtitle):\s*(.+)$/);
      if (m) {
        const streamIdx = parseInt(m[2], 10);
        const lang = (m[3] || 'und').trim();
        const kind = m[4];
        const details = m[5];
        const codec = (details.split(/[,\s(]/)[0] || '').toLowerCase();
        if (kind === 'Video') {
          const resMatch = details.match(/\b(\d{3,4})x(\d{3,4})\b/);
          const is10Bit = /10le|10be|p010|main 10|hdr|bt2020/i.test(details);
          currentStream = { kind: 'video', streamIdx, codec, width: resMatch ? parseInt(resMatch[1], 10) : 0, height: resMatch ? parseInt(resMatch[2], 10) : 0, is10Bit, details };
          videoStreams.push(currentStream);
        } else if (kind === 'Audio') {
          let channels = 2;
          if (/\b7\.1\b|\b8 channels\b/i.test(details)) channels = 8;
          else if (/\b6\.1\b|\b7 channels\b/i.test(details)) channels = 7;
          else if (/\b5\.1\b|\b6 channels\b|\b5\.0\b/i.test(details)) channels = 6;
          else if (/\bquad\b|\b4\.0\b|\b4 channels\b/i.test(details)) channels = 4;
          else if (/\bmono\b|\b1 channels\b/i.test(details)) channels = 1;
          else if (/\bstereo\b|\b2\.0\b|\b2 channels\b/i.test(details)) channels = 2;
          const srMatch = details.match(/\b(\d{4,6})\s*Hz\b/i);
          const sampleRate = srMatch ? parseInt(srMatch[1], 10) : 48000;
          currentStream = { kind: 'audio', streamIdx, audioIdx: audioStreams.length, codec, lang, channels, sampleRate, title: '', details };
          audioStreams.push(currentStream);
        } else if (kind === 'Subtitle') {
          const isText = /^(subrip|srt|ass|ssa|webvtt|mov_text|text)$/i.test(codec);
          currentStream = { kind: 'subtitle', streamIdx, subIdx: subtitleStreams.length, codec, lang, title: '', isText, textBased: isText };
          subtitleStreams.push(currentStream);
        }
        continue;
      }
      if (currentStream && /^\s*title\s*:\s*(.+)$/i.test(line)) {
        currentStream.title = line.replace(/^\s*title\s*:\s*/i, '').trim();
      }
    }

    const ext = path.extname(fileName || '').toLowerCase();
    const v0 = videoStreams[0] || null;
    const a0 = audioStreams[0] || null;
    const videoBrowserFriendly = Boolean(v0 && v0.codec === 'h264' && !v0.is10Bit);
    // CRITICAL: Surround (>2 channels) in Direct Play causes missing center dialogue & muffled/booming audio on stereo PC speakers/headphones!
    const audioBrowserFriendly = Boolean(!a0 || (/^(aac|mp3|opus|vorbis|flac)$/i.test(a0.codec) && (a0.channels || 2) <= 2));
    const containerBrowserFriendly = ext === '.mp4' || ext === '.m4v' || ext === '.webm';

    let recommendedMode = 'hls-transcode';
    if (containerBrowserFriendly && videoBrowserFriendly && audioBrowserFriendly && audioStreams.length <= 1) recommendedMode = 'direct';
    else if (videoBrowserFriendly) recommendedMode = 'hls-remux';

    const durClean = Number.isFinite(durationSec) ? Math.floor(durationSec) : 0;
    return { durationSec: durClean, duration: durClean, videoStreams, audioStreams, subtitleStreams, videoBrowserFriendly, audioBrowserFriendly, recommendedMode };
  }

  function probeMediaInput(inputUrlOrPath, fileName) {
    if (probeCache.has(inputUrlOrPath)) return Promise.resolve(probeCache.get(inputUrlOrPath));
    return new Promise((resolve) => {
      if (!FFMPEG_BIN) return resolve({ durationSec: 0, videoStreams: [], audioStreams: [], subtitleStreams: [], recommendedMode: 'direct', noFfmpeg: true });
      const args = ['-hide_banner'];
      if (/^https?:\/\//i.test(inputUrlOrPath)) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-rw_timeout', '15000000');
      args.push('-analyzeduration', '4000000', '-probesize', '8000000', '-i', inputUrlOrPath);
      let stderr = '';
      const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 18000);
      proc.stderr.on('data', (c) => { stderr += c.toString(); });
      proc.on('close', () => {
        clearTimeout(timer);
        const info = parseFfmpegProbeText(stderr, fileName);
        if (info.durationSec > 0 || info.videoStreams.length > 0) probeCache.set(inputUrlOrPath, info);
        resolve(info);
      });
      proc.on('error', () => { clearTimeout(timer); resolve({ durationSec: 0, videoStreams: [], audioStreams: [], subtitleStreams: [], recommendedMode: 'hls-transcode' }); });
    });
  }

  function stopHlsSession(sessionId) {
    const sess = hlsSessions.get(sessionId);
    if (!sess) return;
    hlsSessions.delete(sessionId);
    try { if (sess.proc && !sess.proc.killed) sess.proc.kill('SIGKILL'); } catch {}
    setTimeout(() => { try { fs.rmSync(sess.dir, { recursive: true, force: true }); } catch {} }, 400);
  }

  function buildVideoEncodeArgs(encoder, maxHeight) {
    const scaleExpr = maxHeight > 0 ? `scale=-2:'min(${maxHeight},ih)'` : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
    const vf = `${scaleExpr},format=yuv420p`;
    if (encoder === 'h264_nvenc') return ['-vf', vf, '-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'll', '-rc', 'vbr', '-cq', '23', '-b:v', '6M', '-maxrate', '10M', '-bufsize', '16M', '-g', '96'];
    if (encoder === 'h264_qsv') return ['-vf', vf, '-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '23', '-g', '96'];
    if (encoder === 'h264_amf') return ['-vf', vf, '-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'cqp', '-qp_i', '23', '-qp_p', '23', '-g', '96'];
    if (encoder === 'h264_videotoolbox') return ['-vf', vf, '-c:v', 'h264_videotoolbox', '-b:v', '6M', '-g', '96'];
    return ['-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency', '-crf', '23', '-maxrate', '7M', '-bufsize', '14M', '-g', '96'];
  }

  function waitForPlaylistReady(filePath, timeoutMs, isAborted) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (isAborted()) return reject(new Error('FFmpeg exited before producing first HLS segment'));
        try {
          if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').includes('.ts')) return resolve(true);
        } catch {}
        if (Date.now() - start > timeoutMs) return reject(new Error('Timed out waiting for first HLS segment'));
        setTimeout(check, 300);
      };
      check();
    });
  }

  async function startHlsTranscodeSession({ inputUrlOrPath, fileName, probeInfo, startSec = 0, audioIdx = 0, maxHeight = 1080, audioMode = 'clean', forceTranscode = false, previousSessionId = null, basePath = '' }) {
    if (!FFMPEG_BIN) throw new Error('FFmpeg not available.');
    if (previousSessionId) stopHlsSession(previousSessionId);
    if (hlsSessions.size >= 2) stopHlsSession(hlsSessions.keys().next().value);

    const sessionId = crypto.randomBytes(8).toString('hex');
    const dir = path.join(HLS_CACHE_ROOT, sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const playlistPath = path.join(dir, 'index.m3u8');
    const segPattern = path.join(dir, 'seg_%05d.ts');

    const v0 = probeInfo && probeInfo.videoStreams && probeInfo.videoStreams[0];
    const aList = (probeInfo && probeInfo.audioStreams) || [];
    const selAudio = aList[Math.max(0, audioIdx)] || aList[0] || null;
    const isSurround = Boolean(selAudio && (selAudio.channels || 2) > 2);
    const isDolby = Boolean(selAudio && /^(ac3|eac3)$/i.test(selAudio.codec || ''));

    const canCopyVideo = Boolean(!forceTranscode && probeInfo && probeInfo.videoBrowserFriendly && (maxHeight === 0 || !v0 || v0.height <= maxHeight));
    const encoder = pickEncoderForConfig();
    const mode = canCopyVideo ? 'hls-remux (video copy + clean AAC)' : `hls-transcode (${encoder})`;

    const args = ['-hide_banner', '-loglevel', 'warning', '-fflags', '+genpts+discardcorrupt'];
    if (/^https?:\/\//i.test(inputUrlOrPath)) args.push('-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5');
    if (isDolby) args.push('-drc_scale', '0');
    if (startSec > 0) args.push('-ss', String(Math.floor(startSec)));
    args.push('-i', inputUrlOrPath, '-map', '0:v:0');
    if (!probeInfo || !probeInfo.audioStreams || probeInfo.audioStreams.length > 0) args.push('-map', `0:a:${Math.max(0, audioIdx)}?`);

    if (canCopyVideo) {
      args.push('-c:v', 'copy');
      if (v0 && v0.codec === 'h264') args.push('-bsf:v', 'h264_mp4toannexb');
    } else {
      args.push(...buildVideoEncodeArgs(encoder, maxHeight));
    }

    // Studio-clean stereo downmix + anti-clipping limiter + exact 48kHz timestamp lock (fixes static noise & pitch-warped/deepened voices!)
    let audioFilter;
    if (isSurround && audioMode === 'dialogue') {
      // Normalized center-dialogue priority mix (< operator prevents clipping on all 5.1/5.1(side)/7.1 layouts)
      audioFilter = 'pan=stereo|FL<1.0*FL+1.2*FC+0.35*BL+0.35*SL|FR<1.0*FR+1.2*FC+0.35*BR+0.35*SR,aresample=48000:async=1:first_pts=0,alimiter=limit=0.92:attack=5:release=50';
    } else if (isSurround) {
      // Normalized matrix downmix (rematrix_maxval=1.0 prevents >0dBFS channel summing distortion) + limiter
      audioFilter = 'aresample=48000:async=1:first_pts=0:rematrix_maxval=1.0,alimiter=limit=0.92:attack=5:release=50';
    } else {
      audioFilter = 'aresample=48000:async=1:first_pts=0,alimiter=limit=0.95:attack=5:release=50';
    }

    args.push(
      '-af', audioFilter,
      '-c:a', 'aac', '-profile:a', 'aac_low', '-ac', '2', '-b:a', '256k', '-ar', '48000',
      '-max_muxing_queue_size', '2048', '-avoid_negative_ts', 'make_zero', '-muxdelay', '0', '-muxpreload', '0', '-output_ts_offset', '0',
      '-f', 'hls', '-hls_time', '4', '-hls_list_size', '0', '-hls_playlist_type', 'event',
      '-hls_flags', 'independent_segments+append_list', '-hls_segment_filename', segPattern, playlistPath
    );

    addLog('INFO', `HLS [${sessionId}] ${mode} @ ${Math.floor(startSec)}s (${fileName})`);
    let exited = false, errTail = '';
    const proc = spawn(FFMPEG_BIN, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    proc.stderr.on('data', (c) => { errTail = (errTail + c.toString()).slice(-500); });
    proc.on('exit', () => { exited = true; });

    hlsSessions.set(sessionId, { id: sessionId, proc, dir, createdAt: Date.now(), lastAccess: Date.now(), startSec: Math.floor(startSec), encoder: canCopyVideo ? 'copy' : encoder, mode });
    try {
      await waitForPlaylistReady(playlistPath, 30000, () => exited && !fs.existsSync(playlistPath));
    } catch (err) {
      stopHlsSession(sessionId);
      throw new Error(`${err.message}${errTail ? ` (${errTail.trim().slice(-150)})` : ''}`);
    }
    return { sessionId, playlistUrl: `${basePath}/api/hls/${sessionId}/index.m3u8`, startSec: Math.floor(startSec), encoder: canCopyVideo ? 'copy' : encoder, mode };
  }

  const reaperTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, sess] of hlsSessions.entries()) {
      if (now - sess.lastAccess > 10 * 60 * 1000) stopHlsSession(id);
    }
  }, 60 * 1000);
  reaperTimer.unref();

  function extractEmbeddedSubtitleVtt(inputUrlOrPath, subIdx) {
    return new Promise((resolve, reject) => {
      if (!FFMPEG_BIN) return reject(new Error('FFmpeg not available'));
      const proc = spawn(FFMPEG_BIN, ['-hide_banner', '-loglevel', 'error', '-i', inputUrlOrPath, '-map', `0:s:${subIdx}`, '-f', 'webvtt', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const chunks = [];
      let errTxt = '';
      const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} }, 25000);
      proc.stdout.on('data', (c) => chunks.push(c));
      proc.stderr.on('data', (c) => { errTxt += c.toString(); });
      proc.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0 && chunks.length) return resolve(Buffer.concat(chunks).toString('utf8'));
        reject(new Error(errTxt.trim() || 'Could not extract subtitle'));
      });
    });
  }

  function srtToVtt(srtText) {
    return 'WEBVTT\n\n' + String(srtText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  }

  function scanOfflineLibrary(basePath = '') {
    const root = getDownloadsDir();
    const items = [];
    function walk(dir) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch { return; }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.isFile() && VIDEO_EXTS.has(path.extname(ent.name).toLowerCase())) {
          try {
            const st = fs.statSync(full);
            if (st.size < 1024 * 1024) continue;
            const rel = path.relative(root, full).split(path.sep).join('/');
            items.push({
              name: ent.name, relPath: rel, size: st.size, mtime: st.mtimeMs,
              streamUrl: `${basePath}/api/library/video?file=${encodeURIComponent(rel)}`,
              downloadUrl: `${basePath}/api/library/download?file=${encodeURIComponent(rel)}`
            });
          } catch {}
        }
      }
    }
    walk(root);
    items.sort((a, b) => b.mtime - a.mtime);
    return items;
  }

  function streamRangeFromSource(req, res, { totalSize, mimeType, filename, asAttachment = false, createStream }) {
    setCors(res);
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('Content-Type', mimeType);
    if (asAttachment && filename) res.setHeader('Content-Disposition', `attachment; filename="${filename.replace(/"/g, '')}"`);
    if (req.method === 'HEAD') { res.setHeader('Content-Length', totalSize); res.writeHead(200); res.end(); return; }

    const rangeHeader = req.headers.range;
    if (rangeHeader) {
      const m = rangeHeader.match(/bytes=(\d*)-(\d*)/);
      if (!m) { res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` }); res.end(); return; }
      const start = m[1] ? parseInt(m[1], 10) : 0;
      const end = m[2] ? Math.min(parseInt(m[2], 10), totalSize - 1) : totalSize - 1;
      if (start >= totalSize || end < start) { res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` }); res.end(); return; }
      res.writeHead(206, { 'Content-Range': `bytes ${start}-${end}/${totalSize}`, 'Content-Length': end - start + 1 });
      const s = createStream({ start, end });
      s.on('error', () => { if (!res.writableEnded) res.end(); });
      req.on('close', () => { try { s.destroy(); } catch {} });
      s.pipe(res);
      return;
    }
    res.writeHead(200, { 'Content-Length': totalSize });
    const s = createStream({});
    s.on('error', () => { if (!res.writableEnded) res.end(); });
    req.on('close', () => { try { s.destroy(); } catch {} });
    s.pipe(res);
  }

  function serveStatic(res, relPath) {
    const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, '');
    const full = path.join(PUBLIC_DIR, safePath);
    if (!full.startsWith(PUBLIC_DIR)) return false;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return false;
    const ext = path.extname(full).toLowerCase();
    setCors(res);
    res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
    fs.createReadStream(full).pipe(res);
    return true;
  }

  function getLocalLoopbackBase(req, basePath) {
    const port = (req.socket && req.socket.localPort) || options.port || 7000;
    return `http://127.0.0.1:${port}${basePath}`;
  }

  /* -------------------- UNIFIED REQUEST HANDLER -------------------- */
  // Returns `true` if handled, `false` if not matched (so host server can fall through)
  async function handleRequest(req, res) {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    let pathname = decodeURIComponent(parsed.pathname || '/');
    const query = Object.fromEntries(parsed.searchParams.entries());

    // Express sets req.baseUrl (e.g. '/torrentio') and strips it from req.url.
    // Raw Node http leaves prefix in req.url, so strip MOUNT_PREFIX if configured.
    let basePath = (req.baseUrl || '').replace(/\/+$/, '');
    if (!basePath && MOUNT_PREFIX) {
      if (pathname !== MOUNT_PREFIX && !pathname.startsWith(MOUNT_PREFIX + '/')) {
        return false; // Not for this module
      }
      basePath = MOUNT_PREFIX;
      pathname = pathname.slice(MOUNT_PREFIX.length) || '/';
    }

    if (req.method === 'OPTIONS') {
      setCors(res);
      res.writeHead(204);
      res.end();
      return true;
    }

    try {
      if (req.method === 'GET' && pathname === '/stats.json') {
        const out = {};
        for (const h of engines.keys()) out[h] = serializeEngine(h, basePath);
        sendJson(res, 200, out);
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/health') {
        let totalDown = 0;
        for (const h of engines.keys()) { const s = serializeEngine(h, basePath); if (s) totalDown += s.downloadSpeed; }
        sendJson(res, 200, {
          ok: true, status: 'ok', runtime: `Node.js ${process.version}`, engine: 'torrent-stream + HLSv2',
          basePath, ffmpegPath: FFMPEG_BIN, availableEncoders: AVAILABLE_ENCODERS,
          activeEncoder: pickEncoderForConfig(), downloadsDir: getDownloadsDir(),
          activeTorrents: engines.size, activeHlsSessions: hlsSessions.size, downloadSpeed: totalDown
        });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/logs') {
        sendJson(res, 200, { logs: recentLogs });
        return true;
      }

      if (req.method === 'GET' && pathname === '/manifest.json') {
        sendJson(res, 200, JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8')));
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/config') {
        sendJson(res, 200, loadConfig());
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/config') {
        const incoming = await readBody(req);
        const prev = loadConfig();
        const addons = Array.isArray(incoming.addons)
          ? incoming.addons.map((a) => ({ id: String(a.id || ''), name: String(a.name || 'Custom Addon').slice(0, 80), version: String(a.version || ''), baseUrl: normalizeBase(a.baseUrl), enabled: Boolean(a.enabled !== false) })).filter((a) => a.baseUrl)
          : prev.addons;
        const nextCfg = {
          addons: addons.length ? addons : prev.addons,
          catalogBaseUrl: normalizeBase(incoming.catalogBaseUrl) || prev.catalogBaseUrl,
          downloadsDir: String(incoming.downloadsDir || prev.downloadsDir || './downloads').trim(),
          transcoder: { ...prev.transcoder, ...(incoming.transcoder || {}) }
        };
        saveConfig(nextCfg);
        apiCache.clear();
        sendJson(res, 200, { saved: true, config: nextCfg });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/addon-manifest') {
        const base = normalizeBase(query.baseUrl);
        if (!base) { sendJson(res, 400, { error: 'Invalid addon URL' }); return true; }
        const { data } = await cachedFetchJson(`${base}/manifest.json`);
        sendJson(res, 200, { manifest: data, baseUrl: base });
        return true;
      }

      const catMatch = pathname.match(/^\/api\/catalog\/(movie|series)\/([a-zA-Z0-9_-]+)$/);
      if (req.method === 'GET' && catMatch) {
        const [, type, cid] = catMatch;
        const base = normalizeBase(loadConfig().catalogBaseUrl) || 'https://v3-cinemeta.strem.io';
        const extras = [];
        if (query.search && query.search.trim()) extras.push(`search=${encodeURIComponent(query.search.trim())}`);
        if (query.genre && query.genre.trim()) extras.push(`genre=${encodeURIComponent(query.genre.trim())}`);
        if (query.skip && parseInt(query.skip, 10) > 0) extras.push(`skip=${parseInt(query.skip, 10)}`);
        const upstream = extras.length ? `${base}/catalog/${type}/${cid}/${extras.join('&')}.json` : `${base}/catalog/${type}/${cid}.json`;
        const { data, cached } = await cachedFetchJson(upstream);
        sendJson(res, 200, { metas: data.metas || [], cached });
        return true;
      }

      const metaMatch = pathname.match(/^\/api\/meta\/(movie|series)\/([^/]+)$/);
      if (req.method === 'GET' && metaMatch) {
        const [, type, id] = metaMatch;
        const base = normalizeBase(loadConfig().catalogBaseUrl) || 'https://v3-cinemeta.strem.io';
        const { data, cached } = await cachedFetchJson(`${base}/meta/${type}/${encodeURIComponent(id)}.json`);
        sendJson(res, 200, { meta: data.meta || null, cached });
        return true;
      }

      const streamMatch = pathname.match(/^\/api\/streams\/(movie|series|anime)\/(.+)$/);
      if (req.method === 'GET' && streamMatch) {
        const [, type, id] = streamMatch;
        const targets = (loadConfig().addons || []).filter((a) => a.enabled && normalizeBase(a.baseUrl));
        if (!targets.length) { sendJson(res, 400, { error: 'No enabled addons' }); return true; }
        const results = await Promise.all(targets.map(async (addon) => {
          const base = normalizeBase(addon.baseUrl);
          try {
            const { data, cached } = await cachedFetchJson(`${base}/stream/${type}/${encodeURIComponent(id)}.json`);
            const streams = Array.isArray(data.streams) ? data.streams : [];
            return { addonName: addon.name, baseUrl: base, cached, count: streams.length, streams: streams.map((s) => ({ ...s, _addonName: addon.name })), error: null };
          } catch (err) {
            return { addonName: addon.name, baseUrl: base, cached: false, count: 0, streams: [], error: err.message };
          }
        }));
        const allStreams = results.flatMap((r) => r.streams);
        sendJson(res, 200, { type, id, total: allStreams.length, sources: results.map(({ streams, ...rest }) => rest), streams: allStreams });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/torrent/add') {
        const body = await readBody(req);
        const entry = startOrGetEngine({
          magnet: body.magnet, infoHash: body.infoHash, trackers: Array.isArray(body.trackers) ? body.trackers : [],
          fileIdx: Number.isInteger(body.fileIdx) ? body.fileIdx : null, title: body.title || '', poster: body.poster || '',
          mediaId: body.mediaId || '', mediaType: body.mediaType || '', mode: body.mode === 'download' ? 'download' : 'stream'
        });
        sendJson(res, 200, { ok: true, torrent: serializeEngine(entry.hash, basePath) });
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/torrent/list') {
        const torrents = [];
        let totalDown = 0;
        for (const h of engines.keys()) { const s = serializeEngine(h, basePath); if (s) { torrents.push(s); totalDown += s.downloadSpeed; } }
        torrents.sort((a, b) => b.addedAt - a.addedAt);
        sendJson(res, 200, { torrents, downloadSpeed: totalDown, downloadsDir: getDownloadsDir(), activeEncoder: pickEncoderForConfig() });
        return true;
      }

      const statusMatch = pathname.match(/^\/api\/torrent\/status\/([a-fA-F0-9]{40})$/);
      if (req.method === 'GET' && statusMatch) {
        const s = serializeEngine(statusMatch[1].toLowerCase(), basePath);
        if (!s) sendJson(res, 404, { error: 'Torrent not active' });
        else sendJson(res, 200, { torrent: s });
        return true;
      }

      const actMatch = pathname.match(/^\/api\/torrent\/(pause|resume|download-full)\/([a-fA-F0-9]{40})$/);
      if (req.method === 'POST' && actMatch) {
        const [, act, rawHash] = actMatch;
        const hash = rawHash.toLowerCase();
        const entry = engines.get(hash);
        if (!entry) { sendJson(res, 404, { error: 'Torrent not found' }); return true; }
        if (act === 'pause' && entry.engine.swarm) { entry.engine.swarm.pause(); entry.paused = true; }
        else if (act === 'resume' && entry.engine.swarm) { entry.engine.swarm.resume(); entry.paused = false; }
        else if (act === 'download-full') { entry.meta.mode = 'download'; if (entry.engine.swarm) entry.engine.swarm.resume(); entry.paused = false; prioritizeFiles(entry); }
        sendJson(res, 200, { ok: true, torrent: serializeEngine(hash, basePath) });
        return true;
      }

      const delMatch = pathname.match(/^\/api\/torrent\/([a-fA-F0-9]{40})$/);
      if (req.method === 'DELETE' && delMatch) {
        const hash = delMatch[1].toLowerCase();
        const deleteFiles = query.deleteFiles === '1' || query.deleteFiles === 'true';
        const entry = engines.get(hash);
        if (entry) { await new Promise((r) => entry.engine.destroy(() => r())); engines.delete(hash); }
        if (deleteFiles) { try { fs.rmSync(path.join(getDownloadsDir(), hash), { recursive: true, force: true }); } catch {} }
        sendJson(res, 200, { ok: true, deletedFiles: deleteFiles });
        return true;
      }

      const mediaMatch = pathname.match(/^\/api\/(stream|file)\/([a-fA-F0-9]{40})\/(\d+)$/);
      if ((req.method === 'GET' || req.method === 'HEAD') && mediaMatch) {
        const [, kind, rawHash, idxStr] = mediaMatch;
        const entry = engines.get(rawHash.toLowerCase());
        if (!entry || !entry.engine.files) { sendJson(res, 404, { error: 'Torrent not ready' }); return true; }
        const file = entry.engine.files[parseInt(idxStr, 10)];
        if (!file) { sendJson(res, 404, { error: 'File index not found' }); return true; }
        const ext = path.extname(file.name || '').toLowerCase();
        streamRangeFromSource(req, res, {
          totalSize: file.length, mimeType: kind === 'file' ? 'application/octet-stream' : (MIME_TYPES[ext] || 'video/mp4'),
          filename: file.name, asAttachment: kind === 'file', createStream: (opts) => file.createReadStream(opts)
        });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/media/probe') {
        const body = await readBody(req);
        const loopback = getLocalLoopbackBase(req, basePath);
        let targetInput = '', fileName = '';
        if (body.infoHash && Number.isInteger(body.fileIdx)) {
          const entry = engines.get(String(body.infoHash).toLowerCase());
          if (!entry || !entry.engine.files || !entry.engine.files[body.fileIdx]) { sendJson(res, 404, { error: 'Torrent file not ready' }); return true; }
          fileName = entry.engine.files[body.fileIdx].name;
          targetInput = `${loopback}/api/stream/${entry.hash}/${body.fileIdx}`;
        } else if (body.offlineRel) {
          const root = getDownloadsDir();
          const full = path.resolve(root, String(body.offlineRel));
          if (!full.startsWith(root) || !fs.existsSync(full)) { sendJson(res, 404, { error: 'Offline file not found' }); return true; }
          fileName = path.basename(full); targetInput = full;
        } else { sendJson(res, 400, { error: 'Provide infoHash+fileIdx or offlineRel' }); return true; }
        const probe = await probeMediaInput(targetInput, fileName);
        sendJson(res, 200, { ok: true, fileName, probe });
        return true;
      }

      if (req.method === 'POST' && pathname === '/api/hls/start') {
        const body = await readBody(req);
        const loopback = getLocalLoopbackBase(req, basePath);
        let targetInput = '', fileName = '';
        if (body.infoHash && Number.isInteger(body.fileIdx)) {
          const entry = engines.get(String(body.infoHash).toLowerCase());
          if (!entry || !entry.engine.files || !entry.engine.files[body.fileIdx]) { sendJson(res, 404, { error: 'Torrent file not ready' }); return true; }
          fileName = entry.engine.files[body.fileIdx].name;
          targetInput = `${loopback}/api/stream/${entry.hash}/${body.fileIdx}`;
        } else if (body.offlineRel) {
          const root = getDownloadsDir();
          const full = path.resolve(root, String(body.offlineRel));
          if (!full.startsWith(root) || !fs.existsSync(full)) { sendJson(res, 404, { error: 'Offline file not found' }); return true; }
          fileName = path.basename(full); targetInput = full;
        } else { sendJson(res, 400, { error: 'Provide infoHash+fileIdx or offlineRel' }); return true; }
        const probe = await probeMediaInput(targetInput, fileName);
        const cfg = loadConfig();
        const maxHeight = body.maxHeight !== undefined ? parseInt(body.maxHeight, 10) : (cfg.transcoder.maxHeight || 1080);
        const audioMode = body.audioMode === 'dialogue' || (cfg.transcoder && cfg.transcoder.audioMode === 'dialogue') ? 'dialogue' : 'clean';
        const session = await startHlsTranscodeSession({
          inputUrlOrPath: targetInput, fileName, probeInfo: probe, startSec: Number(body.startSec) || 0,
          audioIdx: Number(body.audioIdx) || 0, maxHeight: Number.isFinite(maxHeight) ? maxHeight : 1080,
          audioMode, forceTranscode: Boolean(body.forceTranscode), previousSessionId: body.previousSessionId || null, basePath
        });
        sendJson(res, 200, { ok: true, probe, session });
        return true;
      }

      const hlsStopMatch = pathname.match(/^\/api\/hls\/([a-f0-9]+)$/);
      if (req.method === 'DELETE' && hlsStopMatch) {
        stopHlsSession(hlsStopMatch[1]);
        sendJson(res, 200, { ok: true });
        return true;
      }

      const hlsFileMatch = pathname.match(/^\/api\/hls\/([a-f0-9]+)\/([a-zA-Z0-9_.-]+)$/);
      if (req.method === 'GET' && hlsFileMatch) {
        const [, sessId, fname] = hlsFileMatch;
        const sess = hlsSessions.get(sessId);
        if (!sess) { sendJson(res, 404, { error: 'HLS session expired' }); return true; }
        sess.lastAccess = Date.now();
        const full = path.join(sess.dir, path.basename(fname));
        if (!fs.existsSync(full)) { sendJson(res, 404, { error: 'Segment not ready' }); return true; }
        const ext = path.extname(full).toLowerCase();
        setCors(res);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream', 'Cache-Control': ext === '.m3u8' ? 'no-cache, no-store' : 'public, max-age=60' });
        fs.createReadStream(full).pipe(res);
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/media/embedded-sub') {
        const subIdx = parseInt(query.subIdx || '0', 10);
        const loopback = getLocalLoopbackBase(req, basePath);
        let targetInput = '';
        if (query.infoHash && query.fileIdx !== undefined) targetInput = `${loopback}/api/stream/${String(query.infoHash).toLowerCase()}/${parseInt(query.fileIdx, 10)}`;
        else if (query.offlineRel) {
          const root = getDownloadsDir();
          const full = path.resolve(root, String(query.offlineRel));
          if (!full.startsWith(root) || !fs.existsSync(full)) { sendJson(res, 404, { error: 'File not found' }); return true; }
          targetInput = full;
        } else { sendJson(res, 400, { error: 'Missing params' }); return true; }
        const vtt = await extractEmbeddedSubtitleVtt(targetInput, subIdx);
        setCors(res);
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
        res.end(vtt);
        return true;
      }

      const subMatch = pathname.match(/^\/api\/subtitle\/([a-fA-F0-9]{40})\/(\d+)$/);
      if (req.method === 'GET' && subMatch) {
        const [, rawHash, idxStr] = subMatch;
        const entry = engines.get(rawHash.toLowerCase());
        if (!entry || !entry.engine.files) { sendJson(res, 404, { error: 'Torrent not active' }); return true; }
        const file = entry.engine.files[parseInt(idxStr, 10)];
        if (!file) { sendJson(res, 404, { error: 'Subtitle not found' }); return true; }
        const chunks = [];
        const s = file.createReadStream();
        s.on('data', (c) => chunks.push(c));
        s.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          setCors(res);
          res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8' });
          res.end(file.name.toLowerCase().endsWith('.vtt') ? raw : srtToVtt(raw));
        });
        s.on('error', (err) => sendJson(res, 500, { error: err.message }));
        return true;
      }

      if (req.method === 'GET' && pathname === '/api/library') {
        sendJson(res, 200, { downloadsDir: getDownloadsDir(), files: scanOfflineLibrary(basePath) });
        return true;
      }

      if ((req.method === 'GET' || req.method === 'HEAD') && (pathname === '/api/library/video' || pathname === '/api/library/download')) {
        const rel = String(query.file || '').trim();
        const root = getDownloadsDir();
        const full = path.resolve(root, rel);
        if (!full.startsWith(root) || !fs.existsSync(full) || !fs.statSync(full).isFile()) { sendJson(res, 404, { error: 'Offline file not found' }); return true; }
        const st = fs.statSync(full);
        const ext = path.extname(full).toLowerCase();
        const isDl = pathname === '/api/library/download';
        streamRangeFromSource(req, res, { totalSize: st.size, mimeType: isDl ? 'application/octet-stream' : (MIME_TYPES[ext] || 'video/mp4'), filename: path.basename(full), asAttachment: isDl, createStream: (opts) => fs.createReadStream(full, opts) });
        return true;
      }

      if (req.method === 'DELETE' && pathname === '/api/library/file') {
        const rel = String(query.file || '').trim();
        const root = getDownloadsDir();
        const full = path.resolve(root, rel);
        if (!full.startsWith(root) || !fs.existsSync(full)) { sendJson(res, 404, { error: 'File not found' }); return true; }
        fs.unlinkSync(full);
        sendJson(res, 200, { ok: true });
        return true;
      }

      // Frontend static assets (index.html, app.js, styles.css, client-sdk.js)
      if (req.method === 'GET') {
        if (pathname === '' || pathname === '/' || pathname === '/index.html') {
          return serveStatic(res, 'index.html');
        }
        if (pathname === '/client-sdk.js') {
          const sdkPath = path.join(MODULE_DIR, 'client-sdk.js');
          if (fs.existsSync(sdkPath)) {
            setCors(res);
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            fs.createReadStream(sdkPath).pipe(res);
            return true;
          }
        }
        if (serveStatic(res, pathname.replace(/^\/+/, ''))) return true;
      }

      // Only send 404 if the route was under /api/ or owned by MOUNT_PREFIX
      if (pathname.startsWith('/api/') || MOUNT_PREFIX || req.baseUrl) {
        sendJson(res, 404, { error: 'Torrentio route not found', pathname });
        return true;
      }
      return false;
    } catch (err) {
      addLog('ERR', `Route error (${pathname}): ${err && err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: (err && err.message) || 'Internal error' });
      return true;
    }
  }

  // Express-compatible middleware: app.use('/torrentio', mod.middleware)
  function middleware(req, res, next) {
    handleRequest(req, res)
      .then((handled) => { if (!handled && typeof next === 'function') next(); })
      .catch((err) => { if (typeof next === 'function') next(err); else if (!res.headersSent) sendJson(res, 500, { error: err.message }); });
  }

  async function shutdown() {
    clearInterval(reaperTimer);
    for (const id of Array.from(hlsSessions.keys())) stopHlsSession(id);
    try { fs.rmSync(HLS_CACHE_ROOT, { recursive: true, force: true }); } catch {}
    await Promise.all(
      Array.from(engines.values()).map((entry) => new Promise((resolve) => {
        try { entry.engine.destroy(() => resolve()); } catch { resolve(); }
      }))
    );
    engines.clear();
  }

  return {
    middleware,
    handleRequest,
    shutdown,
    getHealth: () => ({ ffmpegPath: FFMPEG_BIN, availableEncoders: AVAILABLE_ENCODERS, activeEncoder: pickEncoderForConfig(), downloadsDir: getDownloadsDir(), activeTorrents: engines.size })
  };
}

module.exports = { createTorrentioModule };
