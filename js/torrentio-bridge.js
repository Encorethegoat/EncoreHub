(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const esc = (s) => (window.EncoreShell ? window.EncoreShell.escapeHtml(s) : String(s ?? ""));
  const toast = (m, o) => (window.EncoreShell ? window.EncoreShell.showToast(m, o) : null);

  const st = {
    priorityMode: localStorage.getItem("eh_movie_priority") || "torrentio-first",
    maxHeight: parseInt(localStorage.getItem("eh_torrentio_max_h") || "1080", 10),
    audioMode: localStorage.getItem("eh_torrentio_audio_mode") || "clean",
    lanBridgeUrl: (localStorage.getItem("eh_torrentio_lan_url") || "").trim(),
    status: { running: false, ready: false, health: null, lanUrl: "", error: "" },
    active: false,
    playToken: 0,
    media: null,
    season: 1,
    episode: 1,
    allStreams: [],
    qualityFilter: "all",
    activeStreamIdx: -1,
    source: null, // { type: 'torrent'|'offline'|'direct_url', infoHash, fileIdx, offlineRel, url, title }
    probe: null,
    hls: null,
    hlsSessionId: null,
    hlsOffset: 0,
    hlsBaseTime: null,
    durationSec: 0,
    hudSyncTimer: null,
    aspectCover: false,
    audioIdx: 0,
    playingMode: "direct", // 'direct' | 'hls'
    swarmTimer: null,
    dlPollTimer: null,
    hudIdleTimer: null,
    isScrubbing: false,
    subBlobUrl: null,
    callbacks: { onFallbackToWeb: null, onProgressUpdate: null, onDurationKnown: null },
    cachedOfflineFiles: []
  };

  function getTorrentioBase() {
    if (st.lanBridgeUrl) {
      const clean = st.lanBridgeUrl.replace(/\/+$/, "");
      return clean.endsWith("/torrentio") ? clean : `${clean}/torrentio`;
    }
    if (st.status && st.status.directUrl) {
      return st.status.directUrl.replace(/\/+$/, "");
    }
    return `${window.ENCORE_API_BASE || window.location.origin}/torrentio`;
  }

  function resolveTorrentioMediaUrl(relOrAbs) {
    if (!relOrAbs) return "";
    if (/^https?:\/\//i.test(relOrAbs)) return relOrAbs;
    const base = getTorrentioBase();
    const origin = base.replace(/\/torrentio\/?$/, "").replace(/\/+$/, "");
    return `${origin}${relOrAbs}`;
  }

  function apiUrl(subPath) {
    return `${getTorrentioBase()}${subPath}`;
  }

  async function tGet(subPath, timeoutMs = 12000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(apiUrl(subPath), { signal: ctrl.signal });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      return d;
    } finally {
      clearTimeout(t);
    }
  }

  async function tPost(subPath, body = {}, timeoutMs = 25000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(apiUrl(subPath), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || `HTTP ${r.status}`);
      return d;
    } finally {
      clearTimeout(t);
    }
  }

  function fmtClock(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    return h > 0 ? `${h}:${m < 10 ? "0" : ""}${m}:${r < 10 ? "0" : ""}${r}` : `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  function fmtBytes(b) {
    const n = Number(b) || 0;
    if (n <= 0) return "0 B";
    const u = ["B", "KB", "MB", "GB", "TB"];
    const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
    return `${(n / Math.pow(1024, i)).toFixed(i >= 2 ? 2 : 0)} ${u[i]}`;
  }

  function fmtSpeed(bps) {
    const n = Number(bps) || 0;
    if (n < 1024) return "0 KB/s";
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB/s`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB/s`;
  }

  function fmtEta(ms) {
    if (!ms || ms <= 0) return "";
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s left`;
    const m = Math.floor(sec / 60);
    if (m < 60) return `${m}m left`;
    return `${Math.floor(m / 60)}h ${m % 60}m left`;
  }

  // ==================== HEALTH & STATUS CHECK ====================
  async function checkHealth() {
    try {
      if (st.lanBridgeUrl) {
        const h = await tGet("/api/health", 3500);
        st.status = { running: true, ready: Boolean(h && (h.ok || h.status === "ok")), health: h, lanUrl: st.lanBridgeUrl, error: "" };
      } else if (window.EncoreAndroid) {
        // On Android without LAN PC URL, check Android local direct-HTTP Stremio addon bridge
        const r = await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/stremio/status`).then((x) => x.json()).catch(() => null);
        st.status = {
          running: Boolean(r && r.ready),
          ready: Boolean(r && r.ready),
          androidDirect: Boolean(r && r.ready),
          health: r || null,
          lanUrl: "",
          error: (r && r.error) || "Configure PC LAN URL or a direct-HTTP Stremio addon in Settings"
        };
      } else {
        const ctrl = new AbortController();
        const tm = setTimeout(() => ctrl.abort(), 1800);
        try {
          const r = await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/torrentio/status`, { signal: ctrl.signal }).then((x) => x.json());
          st.status = r || { running: false, ready: false };
        } finally { clearTimeout(tm); }
      }
    } catch (e) {
      st.status = { running: false, ready: false, error: e.message || "Unavailable" };
    }

    refreshBadgeCount();
    updateSettingsStatusUi();
    return st.status;
  }

  async function triggerAutoSetup() {
    if (st.lanBridgeUrl || window.EncoreAndroid) return false;
    try {
      const r = await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/torrentio/setup`, { method: "POST" }).then((x) => x.json());
      if (r && r.ok) {
        st.status = { ...st.status, ...r };
        updateSettingsStatusUi();
        toast("Auto-installing Torrentio engine in background...");
        return true;
      }
      toast(r?.error || "Could not start auto-installer");
    } catch (e) {
      toast(`Setup error: ${e.message}`);
    }
    return false;
  }

  let settingsPollTimer = null;
  function ensureSettingsSetupPoll() {
    clearInterval(settingsPollTimer);
    if (!st.status.installing) return;
    settingsPollTimer = setInterval(async () => {
      if (!$("settingsBackdrop") || !$("settingsBackdrop").classList.contains("open")) {
        clearInterval(settingsPollTimer);
        return;
      }
      await checkHealth();
      if (!st.status.installing) {
        clearInterval(settingsPollTimer);
        renderAddonsList();
      }
    }, 1500);
  }

  async function refreshBadgeCount() {
    const badge = $("moviesDlBadge");
    if (!badge) return;
    if (!st.status.ready || st.status.androidDirect) {
      badge.style.display = "none";
      return;
    }
    try {
      const [tl, lib] = await Promise.all([
        tGet("/api/torrent/list", 4000).catch(() => ({ torrents: [] })),
        tGet("/api/library", 4000).catch(() => ({ files: [] }))
      ]);
      st.cachedOfflineFiles = lib.files || [];
      const activeCount = (tl.torrents || []).filter((t) => !t.done && !t.paused).length;
      const totalCount = activeCount > 0 ? activeCount : st.cachedOfflineFiles.length;
      badge.textContent = String(totalCount);
      badge.classList.toggle("active-dl", activeCount > 0);
      badge.style.display = totalCount > 0 ? "inline-grid" : "none";
    } catch {}
  }

  // ==================== STREAM PARSER & SMART PRIORITY RANKER ====================
  function parseStreamMeta(raw, idx) {
    const name = String(raw.name || raw._addonName || "Torrentio");
    const desc = String(raw.title || raw.description || "");
    const combo = `${name} ${desc}`;

    let quality = "SD", qScore = 10, qBucket = "other";
    if (/\b(4k|2160p|uhd)\b/i.test(combo)) { quality = "4K"; qScore = 40; qBucket = "4k"; }
    else if (/\b1080p\b/i.test(combo)) { quality = "1080p"; qScore = 35; qBucket = "1080p"; }
    else if (/\b720p\b/i.test(combo)) { quality = "720p"; qScore = 25; qBucket = "720p"; }
    else if (/\b480p\b/i.test(combo)) { quality = "480p"; qScore = 15; qBucket = "other"; }

    const seedMatch = desc.match(/👤\s*(\d+)/) || desc.match(/seed(?:er)?s?:?\s*(\d+)/i);
    const seeders = seedMatch ? parseInt(seedMatch[1], 10) : 0;

    const sizeMatch = desc.match(/💾\s*([0-9.]+\s*[KMGT]B)/i) || desc.match(/\b([0-9.]+\s*(?:GB|MB))\b/i);
    const sizeText = sizeMatch ? sizeMatch[1] : "";
    let sizeGb = 0;
    if (sizeText) {
      const m = sizeText.match(/([0-9.]+)\s*(GB|MB)/i);
      if (m) sizeGb = m[2].toUpperCase() === "GB" ? parseFloat(m[1]) : parseFloat(m[1]) / 1024;
    }

    const tags = [];
    if (/\b(DV|Dolby\s*Vision)\b/i.test(combo)) tags.push("DV");
    if (/\bHDR10?\+?\b/i.test(combo)) tags.push("HDR");
    if (/\bAtmos\b/i.test(combo)) tags.push("Atmos");
    if (/\b(x265|HEVC|H\.?265)\b/i.test(combo)) tags.push("HEVC");
    else if (/\b(x264|H\.?264|AVC)\b/i.test(combo)) tags.push("H264");

    const isDirectHttp = typeof raw.url === "string" && /^https?:\/\//i.test(raw.url);
    const isMp4 = /\.mp4\b/i.test(desc) || /\.mp4\b/i.test(raw.url || "");
    const firstLine = (desc.split(/\r?\n/)[0] || name).trim().slice(0, 62);

    // Smart auto-pick score: fast startup first!
    // Direct HTTP > well-seeded 1080p (<=8GB) > well-seeded 4K (<=22GB) > 720p; penalize 0-seeder dead torrents heavily!
    let rank = 0;
    if (isDirectHttp) rank += 500 + qScore * 2;
    else {
      if (seeders >= 50) rank += 160;
      else if (seeders >= 15) rank += 120;
      else if (seeders >= 5) rank += 70;
      else if (seeders >= 1) rank += 20;
      else rank -= 200;

      if (qBucket === "1080p") rank += 75;
      else if (qBucket === "4k") rank += (sizeGb > 0 && sizeGb <= 18 ? 60 : 35);
      else if (qBucket === "720p") rank += 50;

      if (isMp4) rank += 28; // Direct Play candidate (0ms transcode!)
      if (sizeGb > 30) rank -= 45;
      rank += Math.min(40, Math.log10(seeders + 1) * 18);
    }

    return {
      raw, idx, name, desc, firstLine, quality, qBucket, seeders, sizeText, sizeGb,
      tags, isDirectHttp, isMp4, rank,
      infoHash: raw.infoHash ? String(raw.infoHash).toLowerCase() : "",
      fileIdx: Number.isInteger(raw.fileIdx) ? raw.fileIdx : null,
      sources: Array.isArray(raw.sources) ? raw.sources : [],
      url: raw.url || ""
    };
  }

  // ==================== OVERLAY, HUD & SUBTITLES ====================
  function setOverlay(show, title = "", sub = "") {
    const ov = $("tOverlay");
    if (!ov) return;
    ov.style.display = show ? "flex" : "none";
    if (title && $("tOverlayTitle")) $("tOverlayTitle").textContent = title;
    if (sub !== undefined && $("tOverlaySub")) $("tOverlaySub").textContent = sub;
  }

  function clearSubtitleTracks() {
    const v = $("torrentioVideo");
    if (!v) return;
    v.querySelectorAll("track").forEach((tr) => tr.remove());
    if (st.subBlobUrl) { try { URL.revokeObjectURL(st.subBlobUrl); } catch {} st.subBlobUrl = null; }
  }

  function attachSubtitleUrl(url, label = "Subtitles") {
    clearSubtitleTracks();
    const v = $("torrentioVideo");
    if (!v || !url) return;
    const track = document.createElement("track");
    track.kind = "subtitles";
    track.label = label;
    track.srclang = "en";
    track.src = url;
    track.default = true;
    v.appendChild(track);
    setTimeout(() => {
      if (v.textTracks && v.textTracks[0]) v.textTracks[0].mode = "showing";
    }, 120);
  }

  function srtToVtt(srtText) {
    const clean = String(srtText || "").replace(/\r+/g, "").trim();
    if (clean.startsWith("WEBVTT")) return clean;
    return "WEBVTT\n\n" + clean.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  }

  function populateTracksDropdowns(probe, torrentSubs = []) {
    const aSel = $("tAudioSel");
    if (aSel) {
      const aList = (probe && probe.audioStreams) || [];
      aSel.innerHTML = "";
      if (aList.length > 1) {
        aList.forEach((a, i) => {
          const opt = document.createElement("option");
          opt.value = String(i);
          opt.textContent = `Audio: ${(a.lang || "und").toUpperCase()} ${a.title ? a.title.slice(0, 14) : (a.codec || "")}`.trim();
          if (i === st.audioIdx) opt.selected = true;
          aSel.appendChild(opt);
        });
        aSel.style.display = "inline-block";
      } else {
        aSel.style.display = "none";
      }
    }

    const sSel = $("tSubSel");
    if (sSel) {
      sSel.innerHTML = `<option value="">Sub: Off</option>`;
      (torrentSubs || []).forEach((s) => {
        const opt = document.createElement("option");
        opt.value = `torrent:${st.source.infoHash}:${s.idx}`;
        opt.textContent = `SRT: ${(s.name || "Subtitle").slice(0, 22)}`;
        sSel.appendChild(opt);
      });
      ((probe && probe.subtitleStreams) || []).forEach((s) => {
        if (!s.isText && !s.textBased) return;
        const opt = document.createElement("option");
        opt.value = `embedded:${s.subIdx}`;
        opt.textContent = `MKV: ${(s.lang || "und").toUpperCase()} ${(s.title || s.codec || "").slice(0, 16)}`.trim();
        sSel.appendChild(opt);
      });
    }
  }

  function getLivePlaybackSec() {
    const v = $("torrentioVideo");
    if (!v) return st.hlsOffset || 0;
    const raw = Number(v.currentTime) || 0;
    if (st.playingMode === "hls") {
      const base = (st.hlsBaseTime !== null && Number.isFinite(st.hlsBaseTime)) ? st.hlsBaseTime : 0;
      const elapsed = Math.max(0, raw - base);
      return st.hlsOffset + elapsed;
    }
    return raw;
  }

  function getLiveDurationSec() {
    const v = $("torrentioVideo");
    if (st.durationSec > 10) return st.durationSec;
    if (v && Number.isFinite(v.duration) && v.duration > 10 && v.duration < 86400) {
      return st.playingMode === "hls" ? Math.max(v.duration, st.hlsOffset + v.duration) : v.duration;
    }
    return 0;
  }

  function getBufferedEndSec() {
    const v = $("torrentioVideo");
    if (!v || !v.buffered || !v.buffered.length) return getLivePlaybackSec();
    try {
      const endRaw = v.buffered.end(v.buffered.length - 1);
      if (st.playingMode === "hls") {
        const base = (st.hlsBaseTime !== null && Number.isFinite(st.hlsBaseTime)) ? st.hlsBaseTime : 0;
        return st.hlsOffset + Math.max(0, endRaw - base);
      }
      return endRaw;
    } catch { return getLivePlaybackSec(); }
  }

  function paintTimelineVisual(curSec, durSec) {
    const pct = durSec > 0 ? Math.max(0, Math.min(100, (curSec / durSec) * 100)) : 0;
    const bufSec = getBufferedEndSec();
    const bufPct = durSec > 0 ? Math.max(pct, Math.min(100, (bufSec / durSec) * 100)) : 0;
    if ($("tTimelineFill")) $("tTimelineFill").style.width = `${pct.toFixed(3)}%`;
    if ($("tTimelineThumb")) $("tTimelineThumb").style.left = `${pct.toFixed(3)}%`;
    if ($("tTimelineBuf")) $("tTimelineBuf").style.width = `${bufPct.toFixed(3)}%`;
  }

  function syncHudUi() {
    const v = $("torrentioVideo");
    if (!v || !st.active) return;
    const cur = getLivePlaybackSec();
    const dur = getLiveDurationSec();
    if ($("tPlayBtn")) $("tPlayBtn").textContent = v.paused ? "▶" : "❚❚";
    if (!st.isScrubbing) {
      if ($("tTimeLabel")) $("tTimeLabel").textContent = `${fmtClock(cur)} / ${fmtClock(dur)}`;
      paintTimelineVisual(cur, dur);
    }
    const endBadge = $("tHudEndBadge");
    if (endBadge) {
      if (dur > 30) {
        const remSec = Math.max(0, dur - cur);
        const endDate = new Date(Date.now() + remSec * 1000);
        const clk = endDate.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
        endBadge.textContent = `Ends ${clk}`;
        endBadge.style.display = "inline-flex";
      } else {
        endBadge.style.display = "none";
      }
    }
  }

  function pokeHud() {
    const hud = $("tHud");
    document.body.classList.remove("hud-idle");
    if (hud) hud.classList.add("visible");
    const ex = $("cinemaExitBtn");
    if (ex) ex.classList.add("hud-visible");
    clearTimeout(st.hudIdleTimer);
    st.hudIdleTimer = setTimeout(() => {
      const v = $("torrentioVideo");
      if (v && !v.paused && !st.isScrubbing) {
        if (hud) hud.classList.remove("visible");
        if (ex) ex.classList.remove("hud-visible");
        if (document.body.classList.contains("movie-cinema-full")) {
          document.body.classList.add("hud-idle");
        }
      }
    }, 2800);
  }

  // ==================== HLS & DIRECT ENGINE CONTROLS ====================
  function destroyHls() {
    if (st.hls) {
      try { st.hls.destroy(); } catch {}
      st.hls = null;
    }
    if (st.hlsSessionId) {
      const old = st.hlsSessionId;
      st.hlsSessionId = null;
      fetch(apiUrl(`/api/hls/${old}`), { method: "DELETE" }).catch(() => {});
    }
  }

  function stopPlayback() {
    st.playToken++;
    st.active = false;
    st.isScrubbing = false;
    st.hlsBaseTime = null;
    document.body.classList.remove("hud-idle");
    clearInterval(st.swarmTimer);
    st.swarmTimer = null;
    clearInterval(st.hudSyncTimer);
    st.hudSyncTimer = null;
    destroyHls();
    clearSubtitleTracks();
    const v = $("torrentioVideo");
    if (v) {
      try { v.pause(); } catch {}
      v.removeAttribute("src");
      try { v.load(); } catch {}
    }
    setOverlay(false);
    if ($("torrentioStage")) $("torrentioStage").style.display = "none";
    if ($("torrentioControls")) $("torrentioControls").style.display = "none";
    if ($("webIframeHost")) $("webIframeHost").style.display = "block";
    if ($("webServerControls")) $("webServerControls").style.display = "block";
    if ($("tvNavBtnsTorrentio")) $("tvNavBtnsTorrentio").style.display = "none";
  }

  async function startHlsAt(seekSec = 0, myToken = st.playToken) {
    if (!st.source) return;
    const v = $("torrentioVideo");
    st.playingMode = "hls";
    st.isScrubbing = false;
    st.hlsOffset = Math.max(0, Math.floor(seekSec));
    st.hlsBaseTime = null;
    paintTimelineVisual(st.hlsOffset, getLiveDurationSec());
    if ($("tTimeLabel")) $("tTimeLabel").textContent = `${fmtClock(st.hlsOffset)} / ${fmtClock(getLiveDurationSec())}`;
    setOverlay(true, `Starting FFmpeg HLSv2 at ${fmtClock(st.hlsOffset)}...`, "Auto-selecting GPU / CPU hardware transcoder");
    if ($("tModeBadge")) $("tModeBadge").textContent = "Starting HLS...";

    const prevId = st.hlsSessionId;
    if (st.hls) { try { st.hls.destroy(); } catch {} st.hls = null; }

    const body = {
      startSec: st.hlsOffset,
      audioIdx: st.audioIdx,
      maxHeight: st.maxHeight,
      audioMode: st.audioMode,
      previousSessionId: prevId
    };
    if (st.source.type === "torrent") {
      body.infoHash = st.source.infoHash;
      body.fileIdx = st.source.fileIdx;
    } else if (st.source.type === "offline") {
      body.offlineRel = st.source.offlineRel;
    }

    const res = await tPost("/api/hls/start", body, 45000);
    if (myToken !== st.playToken) {
      if (res.session && res.session.sessionId) fetch(apiUrl(`/api/hls/${res.session.sessionId}`), { method: "DELETE" }).catch(() => {});
      return;
    }

    st.hlsSessionId = res.session.sessionId;
    const pDur = (res.probe && (res.probe.durationSec || res.probe.duration)) || 0;
    if (pDur > 10) {
      st.probe = res.probe;
      st.durationSec = pDur;
      if (st.callbacks.onDurationKnown) st.callbacks.onDurationKnown(st.durationSec);
    }

    const m3u8Url = resolveTorrentioMediaUrl(res.session.playlistUrl);

    if ($("tModeBadge")) {
      $("tModeBadge").textContent = res.session.encoder === "copy" ? "HLS Remux" : `HLS · ${String(res.session.encoder || "CPU").replace("h264_", "").toUpperCase()}`;
    }

    if (window.Hls && window.Hls.isSupported()) {
      v.playbackRate = 1.0;
      v.defaultPlaybackRate = 1.0;
      try { v.preservesPitch = true; v.webkitPreservesPitch = true; } catch {}
      const hls = new window.Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 35,
        maxMaxBufferLength: 75,
        nudgeOffset: 0.1,
        nudgeMaxRetry: 5,
        maxAudioFramesDrift: 2,
        stretchShortVideoTrack: false,
        manifestLoadingTimeOut: 25000,
        fragLoadingTimeOut: 25000
      });
      st.hls = hls;
      hls.loadSource(m3u8Url);
      hls.attachMedia(v);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (myToken !== st.playToken) return;
        setOverlay(false);
        v.play().catch(() => {});
        syncHudUi();
      });
      hls.on(window.Hls.Events.FRAG_CHANGED, (_ev, data) => {
        if (myToken !== st.playToken) return;
        if (st.hlsBaseTime === null && data && data.frag && Number.isFinite(data.frag.start)) {
          // If MPEG-TS starts with a non-zero PTS (>2s), subtract it so timeline stays 100% accurate!
          st.hlsBaseTime = data.frag.start > 2 ? data.frag.start : 0;
        }
        syncHudUi();
      });
      hls.on(window.Hls.Events.ERROR, (_ev, data) => {
        if (myToken !== st.playToken) return;
        if (data.fatal) {
          if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
          else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          else setOverlay(true, "HLS stream interrupted", "Try picking another release below or switch to Web Fallback");
        }
      });
    } else if (v.canPlayType("application/vnd.apple.mpegurl")) {
      v.src = m3u8Url;
      v.onloadedmetadata = () => { setOverlay(false); v.play().catch(() => {}); };
    } else {
      throw new Error("hls.js is not loaded — check internet connection");
    }
  }

  async function startDirectUrl(url, resumeSec = 0, label = "Direct Play", myToken = st.playToken) {
    const v = $("torrentioVideo");
    destroyHls();
    st.playingMode = "direct";
    st.hlsOffset = 0;
    if ($("tModeBadge")) $("tModeBadge").textContent = label;
    setOverlay(true, "Buffering direct video stream...", label);

    if (/\.m3u8(\?|$)/i.test(url) && window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({ maxBufferLength: 35 });
      st.hls = hls;
      hls.loadSource(url);
      hls.attachMedia(v);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        if (myToken !== st.playToken) return;
        if (resumeSec > 5) try { v.currentTime = resumeSec; } catch {}
        setOverlay(false);
        v.play().catch(() => {});
      });
      return;
    }

    v.playbackRate = 1.0; v.defaultPlaybackRate = 1.0; try { v.preservesPitch = true; v.webkitPreservesPitch = true; } catch {}
    v.src = url;
    v.onloadedmetadata = () => {
      if (myToken !== st.playToken) return;
      if (Number.isFinite(v.duration) && v.duration > 10) {
        st.durationSec = v.duration;
        if (st.callbacks.onDurationKnown) st.callbacks.onDurationKnown(st.durationSec);
      }
      if (resumeSec > 5 && (!st.durationSec || resumeSec < st.durationSec - 5)) {
        try { v.currentTime = resumeSec; } catch {}
      }
      setOverlay(false);
      v.play().catch(() => {});
      syncHudUi();
    };
    v.onerror = () => {
      if (myToken !== st.playToken || !st.active) return;
      if (st.source && (st.source.type === "torrent" || st.source.type === "offline")) {
        // Auto-upgrade Direct Play failure (e.g. unsupported AC3/DTS/HEVC codec) to FFmpeg HLSv2!
        startHlsAt(getLivePlaybackSec() || resumeSec, myToken).catch((e) => {
          setOverlay(true, "Playback failed", e.message);
        });
      }
    };
  }

  async function seekToSecond(targetSec) {
    if (!st.active) return;
    const v = $("torrentioVideo");
    const dur = getLiveDurationSec();
    const clamped = Math.max(0, dur > 10 ? Math.min(targetSec, dur - 2) : targetSec);
    paintTimelineVisual(clamped, dur);
    if ($("tTimeLabel")) $("tTimeLabel").textContent = `${fmtClock(clamped)} / ${fmtClock(dur)}`;

    if (st.playingMode === "direct") {
      if (v) { try { v.currentTime = clamped; } catch {} }
      syncHudUi();
      if (st.callbacks.onProgressUpdate) st.callbacks.onProgressUpdate(clamped, dur, true);
      return;
    }

    // INSTANT 0ms HLS SEEK when target is already inside the active FFmpeg HLS playlist window!
    if (v && Number.isFinite(v.duration) && v.duration > 4) {
      const base = (st.hlsBaseTime !== null && Number.isFinite(st.hlsBaseTime)) ? st.hlsBaseTime : 0;
      const winStart = st.hlsOffset;
      const winEnd = st.hlsOffset + Math.max(0, v.duration - base) - 1.5;
      if (clamped >= winStart && clamped <= winEnd) {
        try { v.currentTime = base + (clamped - st.hlsOffset); } catch {}
        syncHudUi();
        if (st.callbacks.onProgressUpdate) st.callbacks.onProgressUpdate(clamped, dur, true);
        return;
      }
    }

    // Target is outside current FFmpeg window -> restart FFmpeg cleanly at exact target second!
    await startHlsAt(clamped, st.playToken).catch((e) => toast(`Seek failed: ${e.message}`));
    if (st.callbacks.onProgressUpdate) st.callbacks.onProgressUpdate(clamped, dur, true);
  }

  // ==================== START SPECIFIC TORRENTIO STREAM ====================
  async function playStreamCandidate(index, resumeSec = 0, allowAutoFallback = false) {
    const item = st.allStreams[index];
    if (!item) return false;
    const myToken = ++st.playToken;
    st.active = true;
    st.activeStreamIdx = index;
    st.audioIdx = 0;
    st.durationSec = 0;
    clearInterval(st.swarmTimer);
    destroyHls();
    clearSubtitleTracks();
    renderStreamsStrip();

    const title = st.media ? (st.media.title || st.media.name || "Video") : "Video";
    const fullLabel = st.media && st.media.media_type === "tv" ? `${title} S${st.season}E${st.episode}` : title;

    // Case A: Direct HTTPS stream from Stremio addon (e.g. Debrid / WebStreamr)
    if (item.isDirectHttp) {
      st.source = { type: "direct_url", url: item.url, title: fullLabel };
      if ($("tSwarmBadge")) $("tSwarmBadge").style.display = "none";
      if ($("tSaveOfflineBtn")) $("tSaveOfflineBtn").style.display = "none";
      await startDirectUrl(item.url, resumeSec, `Direct HTTPS · ${item.quality}`, myToken);
      return true;
    }

    // Case B: P2P Torrentio stream via local torrent-stream + FFmpeg HLSv2
    if (!item.infoHash) {
      if (allowAutoFallback && st.callbacks.onFallbackToWeb) st.callbacks.onFallbackToWeb("Stream had no playable hash");
      return false;
    }

    setOverlay(true, `Connecting to ${item.quality} swarm...`, `${item.seeders} seeders · ${item.sizeText || "fetching metadata"}`);
    if ($("tSwarmBadge")) { $("tSwarmBadge").style.display = "inline-flex"; $("tSwarmBadge").textContent = "Connecting..."; }
    if ($("tSaveOfflineBtn")) { $("tSaveOfflineBtn").style.display = "inline-flex"; $("tSaveOfflineBtn").textContent = "↓ Save"; $("tSaveOfflineBtn").classList.remove("saved"); }

    try {
      const imdbId = st.media?.external_ids?.imdb_id || (String(st.media?.id || "").startsWith("tt") ? st.media.id : "");
      const addRes = await tPost("/api/torrent/add", {
        infoHash: item.infoHash,
        trackers: item.sources,
        fileIdx: item.fileIdx,
        title: fullLabel,
        poster: st.media?.poster_path || "",
        mediaId: imdbId,
        mediaType: st.media?.media_type === "tv" ? "series" : "movie",
        mode: "stream"
      }, 15000);
      if (myToken !== st.playToken) return false;

      let tor = addRes.torrent;
      const startTs = Date.now();
      const timeoutMs = allowAutoFallback ? 12000 : 28000;

      while (!tor.ready) {
        if (myToken !== st.playToken) return false;
        if (Date.now() - startTs > timeoutMs) {
          throw new Error("Torrent swarm timed out finding peers");
        }
        setOverlay(
          true,
          `Connecting to ${item.quality} swarm...`,
          `${tor.numPeers || 0} peers (${tor.unchokedPeers || 0} active) · ${fmtSpeed(tor.downloadSpeed)}`
        );
        if ($("tSwarmBadge")) $("tSwarmBadge").textContent = `${tor.numPeers || 0} peers · ${fmtSpeed(tor.downloadSpeed)}`;
        await new Promise((r) => setTimeout(r, 900));
        const stRes = await tGet(`/api/torrent/status/${tor.infoHash}`, 6000);
        tor = stRes.torrent;
      }

      if (myToken !== st.playToken) return false;
      const fileIdx = Number.isInteger(tor.mainFileIdx) && tor.mainFileIdx >= 0 ? tor.mainFileIdx : 0;
      st.source = { type: "torrent", infoHash: tor.infoHash, fileIdx, title: fullLabel };

      // Live swarm stats ticker
      st.swarmTimer = setInterval(async () => {
        if (!st.active || !st.source || st.source.type !== "torrent") return;
        try {
          const r = await tGet(`/api/torrent/status/${st.source.infoHash}`, 4000);
          const t = r.torrent;
          if (!t) return;
          if ($("tSwarmBadge")) {
            $("tSwarmBadge").textContent = t.done
              ? "Offline Ready · 100%"
              : `${t.numPeers} peers · ${fmtSpeed(t.downloadSpeed)} · ${t.progress}%`;
          }
          if (t.mode === "download" && $("tSaveOfflineBtn")) {
            $("tSaveOfflineBtn").classList.add("saved");
            $("tSaveOfflineBtn").textContent = t.done ? "✓ Saved" : `↓ ${t.progress}%`;
          }
        } catch {}
      }, 2500);

      setOverlay(true, "Inspecting video & audio codecs...", "Detecting 4K HDR / HEVC / Atmos & subtitles");
      const probeRes = await tPost("/api/media/probe", { infoHash: tor.infoHash, fileIdx }, 25000);
      if (myToken !== st.playToken) return false;
      st.probe = probeRes.probe;
      const pDur2 = (st.probe && (st.probe.durationSec || st.probe.duration)) || 0;
      if (pDur2 > 10) {
        st.durationSec = pDur2;
        if (st.callbacks.onDurationKnown) st.callbacks.onDurationKnown(st.durationSec);
      }
      populateTracksDropdowns(st.probe, tor.subtitles || []);

      if (st.probe && st.probe.recommendedMode === "direct") {
        const directUrl = resolveTorrentioMediaUrl(tor.streamUrl);
        await startDirectUrl(directUrl, resumeSec, `Direct · ${item.quality}`, myToken);
      } else {
        await startHlsAt(resumeSec, myToken);
      }
      return true;
    } catch (err) {
      if (myToken !== st.playToken) return false;
      if (allowAutoFallback && st.callbacks.onFallbackToWeb) {
        stopPlayback();
        st.callbacks.onFallbackToWeb(err.message || "Torrentio stream failed");
      } else {
        setOverlay(true, "Stream could not start", `${err.message || "Try another release below"} — or click Web Servers`);
      }
      return false;
    }
  }

  // ==================== PRIORITY-FIRST ENTRYPOINT ====================
  function showTorrentioUi() {
    if ($("torrentioStage")) $("torrentioStage").style.display = "block";
    if ($("torrentioControls")) $("torrentioControls").style.display = "block";
    if ($("webIframeHost")) $("webIframeHost").style.display = "none";
    if ($("webServerControls")) $("webServerControls").style.display = "none";
    if ($("compatStrip")) $("compatStrip").style.display = "none";
    if ($("engTabTorrentio")) $("engTabTorrentio").classList.add("active");
    if ($("engTabWeb")) $("engTabWeb").classList.remove("active");
    if ($("playerShieldBtn")) $("playerShieldBtn").style.display = "none";
    if ($("playerRefBtn")) $("playerRefBtn").style.display = "none";
    if ($("playerExternalBtn")) $("playerExternalBtn").style.display = "none";
    if ($("tvNavBtnsTorrentio") && st.media && st.media.media_type === "tv") {
      $("tvNavBtnsTorrentio").style.display = "flex";
    }
  }

  function showWebUi() {
    if ($("torrentioStage")) $("torrentioStage").style.display = "none";
    if ($("torrentioControls")) $("torrentioControls").style.display = "none";
    if ($("webIframeHost")) $("webIframeHost").style.display = "block";
    if ($("webServerControls")) $("webServerControls").style.display = "block";
    if ($("engTabTorrentio")) $("engTabTorrentio").classList.remove("active");
    if ($("engTabWeb")) $("engTabWeb").classList.add("active");
    if ($("playerShieldBtn")) $("playerShieldBtn").style.display = "";
    if ($("playerRefBtn")) $("playerRefBtn").style.display = "";
    if ($("playerExternalBtn")) $("playerExternalBtn").style.display = "";
    if ($("tvNavBtnsTorrentio")) $("tvNavBtnsTorrentio").style.display = "none";
  }

  function renderStreamsStrip() {
    const box = $("tStreamsList");
    if (!box) return;
    box.innerHTML = "";
    const filtered = st.allStreams.filter((s) => st.qualityFilter === "all" || s.qBucket === st.qualityFilter);
    if ($("tStreamMeta")) {
      $("tStreamMeta").textContent = `${filtered.length} of ${st.allStreams.length} releases`;
    }
    if (!filtered.length) {
      box.innerHTML = `<div class="t-empty-inline">No ${st.qualityFilter.toUpperCase()} releases — switch filter to All.</div>`;
      return;
    }
    filtered.slice(0, 24).forEach((s) => {
      const btn = document.createElement("button");
      const active = s.idx === st.activeStreamIdx;
      btn.className = `t-stream-pill${active ? " active" : ""}`;
      const qCls = s.qBucket === "4k" ? "q4k" : (s.qBucket === "1080p" ? "q1080" : "q720");
      const extraTags = s.tags.slice(0, 2).map((t) => `<span class="t-tag">${esc(t)}</span>`).join("");
      btn.innerHTML = `
        <span class="t-qbadge ${qCls}">${esc(s.quality)}</span>
        ${extraTags}
        <span class="t-s-info tnum">${s.isDirectHttp ? "HTTPS" : `👤 ${s.seeders}`}${s.sizeText ? ` · ${esc(s.sizeText)}` : ""}</span>
      `;
      btn.title = `${s.name}\n${s.desc}`;
      btn.onclick = () => playStreamCandidate(s.idx, getLivePlaybackSec() > 5 ? getLivePlaybackSec() : 0, false);
      box.appendChild(btn);
    });
  }

  function findOfflineMatch(media, season, episode) {
    if (!st.cachedOfflineFiles.length || !media) return null;
    const title = (media.title || media.name || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const words = title.split(" ").filter((w) => w.length >= 3);
    if (!words.length) return null;
    const epRx = media.media_type === "tv"
      ? new RegExp(`s0?${season}[ ._-]*e0?${episode}\\b|${season}x0?${episode}\\b`, "i")
      : null;

    return st.cachedOfflineFiles.find((f) => {
      const hay = `${f.relPath || ""} ${f.name || ""}`.toLowerCase();
      if (epRx && !epRx.test(hay)) return false;
      const cleanHay = hay.replace(/[^a-z0-9]+/g, " ");
      return words.every((w) => cleanHay.includes(w));
    }) || null;
  }

  async function playOfflineFile(fileObj, resumeSec = 0, callbacks = null) {
    const myToken = ++st.playToken;
    st.active = true;
    st.isScrubbing = false;
    st.hlsBaseTime = null;
    if (callbacks && typeof callbacks === "object") st.callbacks = { ...st.callbacks, ...callbacks };
    st.source = { type: "offline", offlineRel: fileObj.relPath, title: fileObj.name };
    st.allStreams = [];
    st.activeStreamIdx = -1;
    st.audioIdx = 0;
    showTorrentioUi();
    if ($("tSwarmBadge")) { $("tSwarmBadge").style.display = "inline-flex"; $("tSwarmBadge").textContent = `Offline · ${fmtBytes(fileObj.size)}`; }
    if ($("tSaveOfflineBtn")) $("tSaveOfflineBtn").style.display = "none";
    if ($("tStreamsList")) $("tStreamsList").innerHTML = `<div class="t-empty-inline">Playing saved offline file: <strong>${esc(fileObj.name)}</strong> (${fmtBytes(fileObj.size)})</div>`;

    setOverlay(true, "Opening offline file...", fileObj.name);
    try {
      const probeRes = await tPost("/api/media/probe", { offlineRel: fileObj.relPath }, 15000);
      if (myToken !== st.playToken) return;
      st.probe = probeRes.probe;
      const pDur2 = (st.probe && (st.probe.durationSec || st.probe.duration)) || 0;
      if (pDur2 > 10) {
        st.durationSec = pDur2;
        if (st.callbacks.onDurationKnown) st.callbacks.onDurationKnown(st.durationSec);
      }
      populateTracksDropdowns(st.probe, []);
      if (st.probe && st.probe.recommendedMode === "direct") {
        const u = resolveTorrentioMediaUrl(fileObj.streamUrl);
        await startDirectUrl(u, resumeSec, "Offline Direct", myToken);
      } else {
        await startHlsAt(resumeSec, myToken);
      }
    } catch (e) {
      setOverlay(true, "Could not play offline file", e.message);
    }
  }

  async function tryPriorityPlay(media, season, episode, { resumeSec = 0, forceTorrentio = false, onFallbackToWeb, onProgressUpdate, onDurationKnown } = {}) {
    st.media = media;
    st.season = season || 1;
    st.episode = episode || 1;
    st.callbacks = { onFallbackToWeb, onProgressUpdate, onDurationKnown };

    if (!forceTorrentio && st.priorityMode === "web-only") {
      showWebUi();
      if (onFallbackToWeb) onFallbackToWeb("Web Servers mode selected");
      return false;
    }

    const health = await checkHealth();
    const allowFallback = st.priorityMode !== "torrentio-only";

    if (!health.ready) {
      showWebUi();
      const reason = health.installing
        ? `Torrentio installing (${health.progress || 0}%) — playing via Web Servers`
        : (health.error || "Torrentio engine offline");
      if (allowFallback && onFallbackToWeb) {
        onFallbackToWeb(reason);
      } else {
        toast(reason);
      }
      return false;
    }

    showTorrentioUi();
    setOverlay(true, "Searching Torrentio...", "Checking offline library & Stremio addons");

    // PRIORITY 0: Instant Offline Library Match!
    if (!health.androidDirect) {
      try {
        const lib = await tGet("/api/library", 4000);
        st.cachedOfflineFiles = lib.files || [];
        const match = findOfflineMatch(media, st.season, st.episode);
        if (match) {
          toast(`Playing offline copy: ${match.name}`);
          await playOfflineFile(match, resumeSec);
          return true;
        }
      } catch {}
    }

    // PRIORITY 1: Query Torrentio / Stremio Addons using IMDb ID
    const imdbId = media.external_ids?.imdb_id || (String(media.id || "").startsWith("tt") ? String(media.id) : "");
    if (!imdbId) {
      if (allowFallback && onFallbackToWeb) {
        stopPlayback();
        onFallbackToWeb("Title missing IMDb ID for Torrentio");
      }
      return false;
    }

    const sType = media.media_type === "tv" ? "series" : "movie";
    const sId = media.media_type === "tv" ? `${imdbId}:${st.season}:${st.episode}` : imdbId;

    try {
      const endpoint = health.androidDirect
        ? `${window.ENCORE_API_BASE || window.location.origin}/api/stremio/streams/${sType}/${encodeURIComponent(sId)}`
        : apiUrl(`/api/streams/${sType}/${encodeURIComponent(sId)}`);
      const sCtrl = new AbortController();
      const sTimer = setTimeout(() => sCtrl.abort(), 6500);
      let res;
      try { res = await fetch(endpoint, { signal: sCtrl.signal }).then((r) => r.json()); }
      finally { clearTimeout(sTimer); }
      const rawStreams = Array.isArray(res.streams) ? res.streams : [];
      const playable = rawStreams.filter((s) => (s.url && /^https?:\/\//i.test(s.url)) || (!health.androidDirect && s.infoHash));

      if (!playable.length) {
        if (allowFallback && onFallbackToWeb) {
          stopPlayback();
          onFallbackToWeb("No Torrentio streams found");
          return false;
        }
        setOverlay(true, "No Torrentio streams found", "Switch to Web Fallback or add another Stremio addon in Settings");
        return false;
      }

      st.allStreams = playable.map((s, i) => parseStreamMeta(s, i)).sort((a, b) => b.rank - a.rank);
      st.allStreams.forEach((s, i) => { s.idx = i; });
      st.qualityFilter = "all";
      document.querySelectorAll("#tQualityFilters .t-qf-btn").forEach((b) => b.classList.toggle("active", b.dataset.qf === "all"));
      renderStreamsStrip();

      return await playStreamCandidate(0, resumeSec, allowFallback);
    } catch (err) {
      if (allowFallback && onFallbackToWeb) {
        stopPlayback();
        onFallbackToWeb(err.message || "Torrentio query failed");
        return false;
      }
      setOverlay(true, "Torrentio error", err.message || "Could not fetch streams");
      return false;
    }
  }

  // ==================== DOWNLOADS & OFFLINE MOVIES TAB ====================
  function stopDownloadsPoll() {
    clearInterval(st.dlPollTimer);
    st.dlPollTimer = null;
  }

  async function renderDownloadsView(container, openOfflineInModal) {
    stopDownloadsPoll();
    const health = await checkHealth();
    if (!health.ready || health.androidDirect) {
      if (window.EncoreAndroid) {
        container.innerHTML = `
          <div class="dl-setup-card">
            <h3>Connect to PC Torrentio Engine</h3>
            <p class="dl-setup-msg">Enter your PC's LAN URL (shown in PC <strong>Settings → Movies &amp; Shield</strong>) inside phone Settings to stream 4K Torrentio &amp; access PC Offline Downloads over Wi-Fi.</p>
          </div>`;
        return;
      }

      const paintSetupCard = (h) => {
        const isInst = Boolean(h && h.installing);
        const pct = Math.max(4, Math.min(99, Number(h && h.progress) || 5));
        const msg = isInst
          ? (h.message || "Setting up portable Node.js & Torrentio engine...")
          : (h && h.error ? h.error : "Torrentio P2P + FFmpeg engine needs a one-time automatic setup.");

        container.innerHTML = `
          <div class="dl-setup-card">
            <div class="dl-setup-top">
              <h3>${isInst ? "Setting Up Torrentio Engine Automatically..." : "Torrentio Engine Ready to Install"}</h3>
              <span class="t-status-chip ${isInst ? "installing" : "warn"} tnum">${isInst ? `${pct}%` : "NOT RUNNING"}</span>
            </div>
            ${isInst ? `<div class="dl-prog-track"><div class="dl-prog-fill" style="width:${pct}%"></div></div>` : ""}
            <p class="dl-setup-msg">${esc(msg)}</p>
            <p class="m-muted" style="font-size:0.78rem;">First-time setup automatically downloads portable Node.js + FFmpeg inside EncoreHUB — no manual commands needed. You can keep watching via Web Servers or listening to Music while this finishes.</p>
            ${!isInst ? `<div class="dl-setup-actions"><button class="btn-play btn-sm" id="dlAutoInstallBtn">⚡ Auto-Install Torrentio Now</button></div>` : ""}
          </div>`;

        if ($("dlAutoInstallBtn")) {
          $("dlAutoInstallBtn").onclick = async () => {
            await triggerAutoSetup();
            renderDownloadsView(container, openOfflineInModal);
          };
        }
      };

      paintSetupCard(health);
      if (health.installing) {
        st.dlPollTimer = setInterval(async () => {
          const next = await checkHealth();
          if (next.ready) {
            stopDownloadsPoll();
            toast("Torrentio engine is live!");
            renderDownloadsView(container, openOfflineInModal);
            return;
          }
          paintSetupCard(next);
          if (!next.installing) stopDownloadsPoll();
        }, 1200);
      }
      return;
    }

    const paint = async () => {
      try {
        const [tl, lib] = await Promise.all([
          tGet("/api/torrent/list", 6000),
          tGet("/api/library", 6000)
        ]);
        const torrents = tl.torrents || [];
        const files = lib.files || [];
        st.cachedOfflineFiles = files;

        const totalOfflineBytes = files.reduce((acc, f) => acc + (Number(f.size) || 0), 0);
        const enc = tl.activeEncoder || (health.health && health.health.activeEncoder) || "auto";

        container.innerHTML = `
          <div class="dl-view-wrap">
            <div class="dl-view-head">
              <div>
                <h2 class="section-title" style="margin:0 0 4px;">Downloads &amp; Offline Movies</h2>
                <p class="m-muted" style="font-size:0.82rem;">Saved to <code>${esc(tl.downloadsDir || "movie_downloads")}</code> · Encoder: <strong>${esc(enc)}</strong> · Total Offline: <strong class="tnum">${fmtBytes(totalOfflineBytes)}</strong></p>
              </div>
              <div class="dl-head-actions">
                <span class="t-status-chip online tnum">${fmtSpeed(tl.downloadSpeed || 0)}</span>
                <button class="btn-ghost btn-sm" id="dlRefreshNowBtn">↻ Refresh</button>
              </div>
            </div>

            <div class="dl-section">
              <div class="dl-sec-label">Active Torrents (${torrents.length})</div>
              <div class="dl-list" id="dlActiveList"></div>
            </div>

            <div class="dl-section">
              <div class="dl-sec-label">Offline Library (${files.length})</div>
              <div class="dl-grid" id="dlOfflineGrid"></div>
            </div>
          </div>`;

        if ($("dlRefreshNowBtn")) $("dlRefreshNowBtn").onclick = paint;

        const actBox = $("dlActiveList");
        if (!torrents.length) {
          actBox.innerHTML = `<div class="dl-empty-inline">No active torrents right now. Start any movie or click <strong>↓ Download Movie</strong> inside the player.</div>`;
        } else {
          torrents.forEach((t) => {
            const row = document.createElement("div");
            row.className = "dl-item-card";
            row.innerHTML = `
              <div class="dl-item-top">
                <div class="dl-item-title">${esc(t.title || t.name)}</div>
                <span class="dl-item-pct tnum">${t.done ? "100% Complete" : `${t.progress}%`}</span>
              </div>
              <div class="dl-prog-track"><div class="dl-prog-fill" style="width:${Math.min(100, t.progress || 0)}%"></div></div>
              <div class="dl-item-bottom">
                <span class="dl-item-stats tnum">${t.paused ? "Paused" : fmtSpeed(t.downloadSpeed)} · ${t.numPeers} peers · ${fmtBytes(t.length)} ${fmtEta(t.timeRemaining)}</span>
                <div class="dl-item-btns">
                  <button class="btn-ghost btn-sm" data-act="toggle">${t.paused ? "▶ Resume" : "❚❚ Pause"}</button>
                  ${t.mode !== "download" && !t.done ? '<button class="btn-ghost btn-sm" data-act="full">↓ Keep Full</button>' : ""}
                  <button class="btn-ghost btn-sm dl-danger" data-act="del">✕ Remove</button>
                </div>
              </div>`;
            row.querySelector('[data-act="toggle"]').onclick = async () => {
              await tPost(`/api/torrent/${t.paused ? "resume" : "pause"}/${t.infoHash}`);
              paint();
            };
            const fullBtn = row.querySelector('[data-act="full"]');
            if (fullBtn) fullBtn.onclick = async () => { await tPost(`/api/torrent/download-full/${t.infoHash}`); toast("Saving full file offline"); paint(); };
            row.querySelector('[data-act="del"]').onclick = async () => {
              const rm = window.confirm(`Remove "${t.title || t.name}"? Click OK to also delete downloaded files from disk.`);
              await fetch(apiUrl(`/api/torrent/${t.infoHash}?deleteFiles=${rm ? "1" : "0"}`), { method: "DELETE" });
              paint();
            };
            actBox.appendChild(row);
          });
        }

        const offBox = $("dlOfflineGrid");
        if (!files.length) {
          offBox.innerHTML = `<div class="dl-empty-inline">No offline movies saved yet. Click <strong>↓ Save</strong> while watching any Torrentio stream to keep it permanently offline.</div>`;
        } else {
          files.forEach((f) => {
            const card = document.createElement("div");
            card.className = "dl-offline-card";
            const ext = (f.ext || "").replace(".", "").toUpperCase() || "VIDEO";
            card.innerHTML = `
              <div class="dl-off-head">
                <span class="t-qbadge q1080">${esc(ext)}</span>
                <span class="tnum m-muted" style="font-size:0.74rem;">${fmtBytes(f.size)}</span>
              </div>
              <div class="dl-off-name" title="${esc(f.name)}">${esc(f.name)}</div>
              <div class="dl-off-actions">
                <button class="btn-play btn-sm" data-act="play">▶ Play Offline</button>
                <button class="btn-ghost btn-sm dl-danger" data-act="rm" title="Delete from disk">✕</button>
              </div>`;
            card.querySelector('[data-act="play"]').onclick = () => {
              if (typeof openOfflineInModal === "function") openOfflineInModal(f);
            };
            card.querySelector('[data-act="rm"]').onclick = async () => {
              if (!window.confirm(`Permanently delete "${f.name}" from disk?`)) return;
              await fetch(apiUrl(`/api/library/file?file=${encodeURIComponent(f.relPath)}`), { method: "DELETE" });
              toast("Deleted offline video");
              paint();
            };
            offBox.appendChild(card);
          });
        }
      } catch (e) {
        container.innerHTML = `<div class="dl-empty-card">Could not read Torrentio downloads (${esc(e.message)}).</div>`;
      }
    };

    await paint();
    st.dlPollTimer = setInterval(paint, 3500);
  }

  // ==================== SETTINGS & STREMIO ADDONS MANAGER ====================
  function updateSettingsStatusUi() {
    const badge = $("torrentioSettingsBadge");
    const bar = $("torrentioEngineInfoBar");
    const btn = $("tAutoSetupBtn");
    if (!badge || !bar) return;
    if (st.status.ready) {
      const h = st.status.health || {};
      const enc = h.activeEncoder || (st.status.androidDirect ? "Direct HTTP" : "Ready");
      badge.textContent = `● READY · ${String(enc).replace("h264_", "").toUpperCase()}`;
      badge.className = "t-status-chip online tnum";
      const encList = Array.isArray(h.availableEncoders) ? h.availableEncoders.join(", ") : enc;
      const lanTxt = st.status.lanUrl ? ` · Phone LAN URL: ${st.status.lanUrl}` : "";
      bar.textContent = `Encoders: ${encList}${lanTxt}`;
      if (btn) btn.style.display = "none";
    } else if (st.status.installing) {
      badge.textContent = `◌ SETTING UP ${st.status.progress || 0}%`;
      badge.className = "t-status-chip installing tnum";
      bar.textContent = st.status.message || "Auto-installing portable Node.js & Torrentio engine...";
      if (btn) btn.style.display = "none";
      ensureSettingsSetupPoll();
    } else {
      badge.textContent = "○ FALLBACK MODE";
      badge.className = "t-status-chip warn tnum";
      bar.textContent = st.status.error || "Torrentio not started yet — click Auto-Install to set up automatically.";
      if (btn) btn.style.display = (!window.EncoreAndroid && !st.lanBridgeUrl) ? "inline-flex" : "none";
    }
  }

  async function renderAddonsList() {
    const box = $("tAddonsList");
    if (!box) return;
    if (!st.status.ready) {
      box.innerHTML = `<div class="rule-empty">Start Torrentio engine (or enter PC LAN URL) to manage Stremio addons.</div>`;
      return;
    }
    try {
      const cfg = st.status.androidDirect
        ? await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/stremio/config`).then((r) => r.json())
        : await tGet("/api/config", 5000);
      const addons = cfg.addons || [];
      box.innerHTML = "";
      if (!addons.length) {
        box.innerHTML = `<div class="rule-empty">No Stremio addons installed yet.</div>`;
        return;
      }
      addons.forEach((a, idx) => {
        const row = document.createElement("div");
        row.className = "rule-row";
        row.innerHTML = `
          <div>
            <strong>${esc(a.name || "Addon")} ${a.version ? `v${esc(a.version)}` : ""}</strong>
            <span class="rule-meta">${esc(a.baseUrl || "")}</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <button class="btn-ghost btn-sm" data-act="toggle">${a.enabled ? "ON" : "OFF"}</button>
            <button class="compat-dismiss" data-act="rm" title="Remove addon">×</button>
          </div>`;
        row.querySelector('[data-act="toggle"]').onclick = async () => {
          addons[idx].enabled = !addons[idx].enabled;
          await saveAddonsConfig({ ...cfg, addons });
          renderAddonsList();
        };
        row.querySelector('[data-act="rm"]').onclick = async () => {
          addons.splice(idx, 1);
          await saveAddonsConfig({ ...cfg, addons });
          renderAddonsList();
        };
        box.appendChild(row);
      });
    } catch {
      box.innerHTML = `<div class="rule-empty">Could not load addon configuration.</div>`;
    }
  }

  async function saveAddonsConfig(cfg) {
    if (st.status.androidDirect) {
      await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/stremio/config`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cfg)
      });
    } else {
      await tPost("/api/config", cfg);
    }
  }

  async function populateSettings() {
    if ($("moviePrioritySelect")) $("moviePrioritySelect").value = st.priorityMode;
    if ($("torrentioMaxHeightSelect")) $("torrentioMaxHeightSelect").value = String(st.maxHeight);
    if ($("torrentioAudioModeSelect")) $("torrentioAudioModeSelect").value = st.audioMode;
    if ($("torrentioLanUrlInput")) $("torrentioLanUrlInput").value = st.lanBridgeUrl;
    await checkHealth();
    renderAddonsList();
  }

  async function saveSettings() {
    if ($("moviePrioritySelect")) {
      st.priorityMode = $("moviePrioritySelect").value;
      localStorage.setItem("eh_movie_priority", st.priorityMode);
    }
    if ($("torrentioMaxHeightSelect")) {
      st.maxHeight = parseInt($("torrentioMaxHeightSelect").value, 10);
      localStorage.setItem("eh_torrentio_max_h", String(st.maxHeight));
    }
    if ($("torrentioAudioModeSelect")) {
      st.audioMode = $("torrentioAudioModeSelect").value === "dialogue" ? "dialogue" : "clean";
      localStorage.setItem("eh_torrentio_audio_mode", st.audioMode);
      syncAudioModeBtn();
    }
    if ($("torrentioLanUrlInput")) {
      st.lanBridgeUrl = $("torrentioLanUrlInput").value.trim().replace(/\/+$/, "");
      localStorage.setItem("eh_torrentio_lan_url", st.lanBridgeUrl);
    }
    await checkHealth();
    if (st.status.ready && !st.status.androidDirect) {
      try {
        const cfg = await tGet("/api/config", 4000);
        cfg.transcoder = { ...(cfg.transcoder || {}), maxHeight: st.maxHeight, audioMode: st.audioMode };
        await tPost("/api/config", cfg);
      } catch {}
    }
  }

  // ==================== WIRE PLAYER HUD EVENTS ====================
  function initTorrentioBridge() {
    const v = $("torrentioVideo");
    const stage = $("torrentioStage");
    if (stage) {
      stage.addEventListener("mousemove", pokeHud);
      stage.addEventListener("touchstart", pokeHud, { passive: true });
    }
    if (v) {
      v.addEventListener("click", () => { if (v.paused) v.play().catch(() => {}); else v.pause(); pokeHud(); });
      v.addEventListener("dblclick", () => { if (window.EncoreMovies && window.EncoreMovies.toggleCinemaFullscreen) window.EncoreMovies.toggleCinemaFullscreen(); });
      v.addEventListener("play", syncHudUi);
      v.addEventListener("pause", () => {
        syncHudUi();
        if (st.active && st.callbacks.onProgressUpdate) st.callbacks.onProgressUpdate(getLivePlaybackSec(), getLiveDurationSec(), true);
      });
      v.addEventListener("timeupdate", () => {
        syncHudUi();
        if (st.active && st.callbacks.onProgressUpdate) st.callbacks.onProgressUpdate(getLivePlaybackSec(), getLiveDurationSec(), false);
      });
    }

    if ($("tPlayBtn")) $("tPlayBtn").onclick = () => { if (!v) return; if (v.paused) v.play().catch(() => {}); else v.pause(); };
    if ($("tBack15Btn")) $("tBack15Btn").onclick = () => seekToSecond(getLivePlaybackSec() - 15);
    if ($("tFwd30Btn")) $("tFwd30Btn").onclick = () => seekToSecond(getLivePlaybackSec() + 30);

    // Custom Precision Timeline Bar (click + drag with window pointerup -> NEVER gets stuck!)
    const track = $("tTimelineTrack");
    const tip = $("tSeekTip");
    const hoverBar = $("tTimelineHover");
    let scrubTargetSec = 0;

    function ratioFromClientX(clientX) {
      const r = track.getBoundingClientRect();
      return r.width > 0 ? Math.max(0, Math.min(1, (clientX - r.left) / r.width)) : 0;
    }
    function positionTip(ratio, sec) {
      if (!tip) return;
      tip.textContent = fmtClock(sec);
      const clampedPct = Math.max(3, Math.min(97, ratio * 100));
      tip.style.left = `${clampedPct.toFixed(1)}%`;
      tip.classList.add("show");
    }

    if (track) {
      track.addEventListener("pointerdown", (e) => {
        const dur = getLiveDurationSec();
        if (!dur || !st.active) return;
        e.preventDefault();
        st.isScrubbing = true;
        track.classList.add("scrubbing");
        pokeHud();
        const ratio = ratioFromClientX(e.clientX);
        scrubTargetSec = ratio * dur;
        paintTimelineVisual(scrubTargetSec, dur);
        if ($("tTimeLabel")) $("tTimeLabel").textContent = `${fmtClock(scrubTargetSec)} / ${fmtClock(dur)}`;
        positionTip(ratio, scrubTargetSec);
        try { track.setPointerCapture(e.pointerId); } catch {}
      });

      const onMoveScrub = (e) => {
        const dur = getLiveDurationSec();
        if (!dur || !st.active) return;
        const ratio = ratioFromClientX(e.clientX);
        const sec = ratio * dur;
        if (hoverBar) hoverBar.style.width = `${(ratio * 100).toFixed(2)}%`;
        positionTip(ratio, sec);
        if (st.isScrubbing) {
          scrubTargetSec = sec;
          paintTimelineVisual(sec, dur);
          if ($("tTimeLabel")) $("tTimeLabel").textContent = `${fmtClock(sec)} / ${fmtClock(dur)}`;
          pokeHud();
        }
      };

      const onEndScrub = (e) => {
        if (!st.isScrubbing) return;
        st.isScrubbing = false;
        track.classList.remove("scrubbing");
        if (tip) tip.classList.remove("show");
        try { track.releasePointerCapture(e.pointerId); } catch {}
        seekToSecond(scrubTargetSec);
      };

      track.addEventListener("pointermove", onMoveScrub);
      track.addEventListener("pointerup", onEndScrub);
      track.addEventListener("pointercancel", () => {
        st.isScrubbing = false;
        track.classList.remove("scrubbing");
        if (tip) tip.classList.remove("show");
      });
      track.addEventListener("pointerleave", () => {
        if (!st.isScrubbing) {
          if (tip) tip.classList.remove("show");
          if (hoverBar) hoverBar.style.width = "0%";
        }
      });
    }

    // Fit / Fill aspect ratio toggle for ultrawide movies in fullscreen
    if ($("tAspectBtn") && v) {
      $("tAspectBtn").onclick = () => {
        st.aspectCover = !st.aspectCover;
        v.classList.toggle("aspect-cover", st.aspectCover);
        $("tAspectBtn").textContent = st.aspectCover ? "Fill" : "Fit";
        $("tAspectBtn").classList.toggle("saved", st.aspectCover);
        toast(st.aspectCover ? "Aspect: Fill Screen (Crop Letterbox)" : "Aspect: Fit Original");
      };
    }

    // Smooth 250ms HUD sync loop while active so timeline & buffer stay silky accurate
    if (v) {
      v.addEventListener("playing", () => {
        if (st.playingMode === "hls" && st.hlsBaseTime === null && Number.isFinite(v.currentTime)) {
          st.hlsBaseTime = v.currentTime > 2 ? v.currentTime : 0;
        }
        syncHudUi();
        clearInterval(st.hudSyncTimer);
        st.hudSyncTimer = setInterval(syncHudUi, 250);
      });
      v.addEventListener("progress", syncHudUi);
    }

    if ($("tAudioSel")) {
      $("tAudioSel").onchange = () => {
        st.audioIdx = parseInt($("tAudioSel").value, 10) || 0;
        if (st.active) startHlsAt(getLivePlaybackSec(), st.playToken).catch((e) => toast(e.message));
      };
    }

    if ($("tSubSel")) {
      $("tSubSel").onchange = () => {
        const val = $("tSubSel").value;
        if (!val) { clearSubtitleTracks(); return; }
        if (val.startsWith("torrent:")) {
          const [, hash, idx] = val.split(":");
          attachSubtitleUrl(apiUrl(`/api/subtitle/${hash}/${idx}`), "Torrent Subtitle");
        } else if (val.startsWith("embedded:") && st.source) {
          const subIdx = val.split(":")[1];
          const q = st.source.type === "torrent"
            ? `infoHash=${encodeURIComponent(st.source.infoHash)}&fileIdx=${st.source.fileIdx}&subIdx=${subIdx}`
            : `offlineRel=${encodeURIComponent(st.source.offlineRel)}&subIdx=${subIdx}`;
          toast("Extracting embedded MKV subtitles...");
          attachSubtitleUrl(apiUrl(`/api/media/embedded-sub?${q}`), "Embedded Subtitle");
        }
      };
    }

    if ($("tLocalSubBtn") && $("tLocalSubInput")) {
      $("tLocalSubBtn").onclick = () => $("tLocalSubInput").click();
      $("tLocalSubInput").onchange = async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const vtt = srtToVtt(await file.text());
        const blobUrl = URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }));
        clearSubtitleTracks();
        st.subBlobUrl = blobUrl;
        attachSubtitleUrl(blobUrl, file.name);
        toast(`Loaded subtitle: ${file.name}`);
      };
    }

    const triggerSaveOffline = async () => {
      if (!st.source || st.source.type !== "torrent") { toast("Start a Torrentio stream first to save offline"); return; }
      try {
        await tPost(`/api/torrent/download-full/${st.source.infoHash}`);
        if ($("tSaveOfflineBtn")) { $("tSaveOfflineBtn").classList.add("saved"); $("tSaveOfflineBtn").textContent = "↓ Saving..."; }
        toast("Downloading full movie to Offline Library!");
        refreshBadgeCount();
      } catch (e) { toast(`Download failed: ${e.message}`); }
    };
    if ($("tSaveOfflineBtn")) $("tSaveOfflineBtn").onclick = triggerSaveOffline;
    if ($("tDownloadFullBtn")) $("tDownloadFullBtn").onclick = triggerSaveOffline;

    if ($("tVolSlider") && v) {
      $("tVolSlider").oninput = () => { v.volume = Number($("tVolSlider").value); };
    }
    if ($("tFsBtn")) {
      $("tFsBtn").onclick = () => { if (window.EncoreMovies && window.EncoreMovies.toggleCinemaFullscreen) window.EncoreMovies.toggleCinemaFullscreen(); };
    }

    document.querySelectorAll("#tQualityFilters .t-qf-btn").forEach((b) => {
      b.onclick = () => {
        st.qualityFilter = b.dataset.qf;
        document.querySelectorAll("#tQualityFilters .t-qf-btn").forEach((x) => x.classList.toggle("active", x === b));
        renderStreamsStrip();
      };
    });

    const fallbackClick = () => {
      stopPlayback();
      showWebUi();
      if (st.callbacks.onFallbackToWeb) st.callbacks.onFallbackToWeb("Switched to Web Servers");
    };
    if ($("tFallbackNowBtn")) $("tFallbackNowBtn").onclick = fallbackClick;
    if ($("tSwitchWebBtn")) $("tSwitchWebBtn").onclick = fallbackClick;

    if ($("tAddonAddBtn")) {
      $("tAddonAddBtn").onclick = async () => {
        const inp = $("tAddonUrlInput");
        const raw = (inp && inp.value || "").trim();
        if (!raw) { toast("Paste a Stremio addon URL first"); return; }
        $("tAddonAddBtn").disabled = true;
        try {
          const check = st.status.androidDirect
            ? await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/stremio/verify?baseUrl=${encodeURIComponent(raw)}`).then((r) => r.json())
            : await tGet(`/api/addon-manifest?baseUrl=${encodeURIComponent(raw)}`, 10000);
          if (!check || !check.manifest) throw new Error(check?.error || "Invalid manifest");
          const cfg = st.status.androidDirect
            ? await fetch(`${window.ENCORE_API_BASE || window.location.origin}/api/stremio/config`).then((r) => r.json())
            : await tGet("/api/config", 5000);
          const addons = (cfg.addons || []).filter((a) => a.baseUrl !== check.baseUrl);
          addons.push({
            id: check.manifest.id || `addon_${Date.now()}`,
            name: check.manifest.name || "Custom Addon",
            version: check.manifest.version || "1.0.0",
            baseUrl: check.baseUrl,
            enabled: true
          });
          await saveAddonsConfig({ ...cfg, addons });
          inp.value = "";
          renderAddonsList();
          toast(`Installed addon: ${check.manifest.name}`);
        } catch (e) {
          toast(`Addon error: ${e.message}`);
        } finally {
          $("tAddonAddBtn").disabled = false;
        }
      };
    }


    function syncAudioModeBtn() {
      const b = $("tAudioModeBtn");
      if (!b) return;
      const isDlg = st.audioMode === "dialogue";
      b.textContent = isDlg ? "🔊 Dialogue+" : "🔊 Clean";
      b.classList.toggle("saved", isDlg);
      b.title = isDlg ? "Dialogue Boost active (click for Studio Clean Stereo)" : "Studio Clean Stereo active (click for Dialogue Boost)";
    }
    syncAudioModeBtn();
    if ($("tAudioModeBtn")) {
      $("tAudioModeBtn").onclick = () => {
        st.audioMode = st.audioMode === "dialogue" ? "clean" : "dialogue";
        localStorage.setItem("eh_torrentio_audio_mode", st.audioMode);
        syncAudioModeBtn();
        toast(st.audioMode === "dialogue" ? "Audio: Dialogue Boost (Clear Voices)" : "Audio: Studio Clean Stereo");
        if (st.active && st.source && (st.source.type === "torrent" || st.source.type === "offline")) {
          startHlsAt(getLivePlaybackSec(), st.playToken).catch((e) => toast(e.message));
        }
      };
    }
    if ($("tAutoSetupBtn")) {
      $("tAutoSetupBtn").onclick = async () => {
        await triggerAutoSetup();
        ensureSettingsSetupPoll();
      };
    }
    // Lazy health check: triggered when Movies workspace or Settings opens
  }

  function handleKeydown(e) {
    if (!st.active) return false;
    const v = $("torrentioVideo");
    if (!v) return false;
    const k = e.key.toLowerCase();
    if (e.code === "Space" || k === "k") {
      e.preventDefault();
      if (v.paused) v.play().catch(() => {}); else v.pause();
      pokeHud();
      return true;
    }
    if (e.key === "ArrowLeft") { e.preventDefault(); seekToSecond(getLivePlaybackSec() - 10); pokeHud(); return true; }
    if (e.key === "ArrowRight") { e.preventDefault(); seekToSecond(getLivePlaybackSec() + 10); pokeHud(); return true; }
    if (k === "j") { e.preventDefault(); seekToSecond(getLivePlaybackSec() - 15); pokeHud(); return true; }
    if (k === "l") { e.preventDefault(); seekToSecond(getLivePlaybackSec() + 30); pokeHud(); return true; }
    if (k === "f") {
      e.preventDefault();
      if (window.EncoreMovies && window.EncoreMovies.toggleCinemaFullscreen) window.EncoreMovies.toggleCinemaFullscreen();
      return true;
    }
    if (k === "m") {
      e.preventDefault();
      v.muted = !v.muted;
      toast(v.muted ? "Muted" : "Unmuted");
      pokeHud();
      return true;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      v.volume = Math.min(1, Number((v.volume + 0.1).toFixed(2)));
      if ($("tVolSlider")) $("tVolSlider").value = String(v.volume);
      pokeHud();
      return true;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      v.volume = Math.max(0, Number((v.volume - 0.1).toFixed(2)));
      if ($("tVolSlider")) $("tVolSlider").value = String(v.volume);
      pokeHud();
      return true;
    }
    return false;
  }

  window.EncoreTorrentio = {
    checkHealth,
    handleKeydown,
    tryPriorityPlay,
    playOfflineFile,
    stopPlayback,
    showWebUi,
    showTorrentioUi,
    renderDownloadsView,
    stopDownloadsPoll,
    populateSettings,
    saveSettings,
    isActive: () => st.active,
    getPriorityMode: () => st.priorityMode
  };

  window.addEventListener("DOMContentLoaded", initTorrentioBridge);
})();
