(() => {
  "use strict";

  const DEFAULT_FIREBASE_URL = "https://jammer-4723e-default-rtdb.asia-southeast1.firebasedatabase.app";
  const ROOM_ALPHA = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const SPEEDS = [0.75, 1.0, 1.25, 1.5];
  const SLEEP_MINS = [0, 15, 30, 60];
  const SOFT_DRIFT_SEC = 0.30;
  const HARD_DRIFT_SEC = 1.20;
  const QUICK_CHIPS = [
    "Kendrick Lamar", "Seedhe Maut", "Arctic Monkeys", "The Weeknd",
    "Travis Scott", "A$AP Rocky", "Daft Punk", "Lo-Fi Study"
  ];

  const PLAY_SVG = `<polygon points="7,4 20,12 7,20"/>`;
  const PAUSE_SVG = `<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>`;

  function loadJson(key, fb) {
    try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fb; }
    catch { return fb; }
  }
  function apiBase() { return window.ENCORE_API_BASE || ""; }
  function artProxy(url) {
    if (!url) return "assets/logo.png";
    if (url.startsWith("../") || url.startsWith("data:") || url.startsWith("file:") || url.startsWith("/api/")) return url;
    return `${apiBase()}/api/music/art?url=${encodeURIComponent(url)}`;
  }
  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${(s % 60) < 10 ? "0" : ""}${s % 60}`;
  }
  function extractVideoId(raw) {
    if (!raw) return "";
    const s = String(raw).trim();
    if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
    const ytPref = s.match(/^yt_([A-Za-z0-9_-]{11})$/);
    if (ytPref) return ytPref[1];
    for (const p of [/[?&]v=([A-Za-z0-9_-]{11})/, /youtu\.be\/([A-Za-z0-9_-]{11})/, /\/embed\/([A-Za-z0-9_-]{11})/, /\/vi\/([A-Za-z0-9_-]{11})\//]) {
      const m = s.match(p);
      if (m) return m[1];
    }
    return "";
  }
  function cleanStr(s) {
    return String(s || "").toLowerCase()
      .replace(/\((?:feat|ft|with|official|audio|video|lyrics?)[^)]*\)/gi, "")
      .replace(/\[[^\]]*\]/g, "").replace(/[^a-z0-9\s]/g, "").replace(/\s+/g, " ").trim();
  }
  function tracksMatch(a, b) {
    if (!a || !b) return false;
    const vA = extractVideoId(a.videoId || a.url || a.id);
    const vB = extractVideoId(b.videoId || b.url || b.id);
    if (vA && vB) return vA === vB;
    const tA = cleanStr(a.title || a.name), tB = cleanStr(b.title || b.name);
    return Boolean(tA && tB && tA === tB);
  }
  function generateWaveHeights(seedStr, count = 42) {
    let h = 2166136261;
    const s = String(seedStr || "encore");
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
    const out = [];
    for (let i = 0; i < count; i++) {
      h ^= h << 13; h ^= h >>> 17; h ^= h << 5;
      out.push(Math.round(22 + ((h >>> 0) / 4294967295) * 62 + Math.sin(((i + 1) / (count + 1)) * Math.PI) * 16));
    }
    return out;
  }
  const APK_WAVE_42 = [
    18,32,54,40,76,94,62,38,24,48,68,84,46,30,58,88,72,36,26,52,
    92,68,42,28,64,84,52,34,46,74,60,32,24,56,78,44,30,64,48,26,40,22
  ];
  function apkSurface(rgb, base, ratio, lo, hi) {
    const clamp = (v, a, b) => Math.max(a, Math.min(b, Math.round(v)));
    return `rgb(${clamp(base[0] + rgb[0] * ratio, lo, hi)},${clamp(base[1] + rgb[1] * ratio, lo, hi)},${clamp(base[2] + rgb[2] * ratio, lo, hi + 4)})`;
  }
  function mixDark(rgb, ratio) {
    const b = [10, 10, 13];
    return `rgb(${Math.round(b[0] * (1 - ratio) + rgb[0] * ratio)},${Math.round(b[1] * (1 - ratio) + rgb[1] * ratio)},${Math.round(b[2] * (1 - ratio) + rgb[2] * ratio)})`;
  }
  function boostVibrant(rgb) {
    const [r, g, b] = rgb, mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx - mn < 18) return [214, 192, 92];
    const k = Math.min(235 / Math.max(mx, 1), 1.35);
    return [Math.min(255, Math.round(r * k)), Math.min(255, Math.round(g * k)), Math.min(255, Math.round(b * k))];
  }

  const paletteCache = new Map();
  function applyPalette(dom, vib) {
    const st = document.documentElement.style;
    st.setProperty("--dom-r", dom[0]); st.setProperty("--dom-g", dom[1]); st.setProperty("--dom-b", dom[2]);
    st.setProperty("--vib-r", vib[0]); st.setProperty("--vib-g", vib[1]); st.setProperty("--vib-b", vib[2]);
    if (!document.body.classList.contains("music-light")) {
      st.setProperty("--deep", apkSurface(dom, [10, 10, 13], 0.08, 8, 28));
      st.setProperty("--surf", apkSurface(dom, [18, 18, 23], 0.13, 16, 44));
      st.setProperty("--surf2", apkSurface(dom, [26, 26, 32], 0.17, 24, 58));
    }
    state.domRgb = dom;
    state.vibRgb = vib;
    broadcastWidgetState(false);
  }
  function extractAlbumPalette(artUrl) {
    if (!artUrl || artUrl.startsWith("../")) { applyPalette([202, 176, 72], [230, 196, 64]); return; }
    if (paletteCache.has(artUrl)) { const p = paletteCache.get(artUrl); applyPalette(p.dom, p.vib); return; }
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const c = document.createElement("canvas"); c.width = 32; c.height = 32;
        const ctx = c.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 32, 32);
        const d = ctx.getImageData(0, 0, 32, 32).data;
        let rs = 0, gs = 0, bs = 0, ws = 0;
        for (let i = 0; i < d.length; i += 4) {
          const r = d[i], g = d[i + 1], b = d[i + 2];
          const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
          const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
          if (lum < 0.08 || lum > 0.94) continue;
          const w = 0.25 + (mx ? (mx - mn) / mx : 0) * 2.2;
          rs += r * w; gs += g * w; bs += b * w; ws += w;
        }
        const dom = ws > 0 ? [Math.round(rs / ws), Math.round(gs / ws), Math.round(bs / ws)] : [188, 166, 72];
        const vib = boostVibrant(dom);
        paletteCache.set(artUrl, { dom, vib });
        if (paletteCache.size > 80) paletteCache.delete(paletteCache.keys().next().value);
        applyPalette(dom, vib);
      } catch { applyPalette([188, 166, 72], [228, 198, 72]); }
    };
    img.src = artProxy(artUrl);
  }
  function parseLrc(lrcText, plainText) {
    const lines = [];
    if (lrcText && lrcText.trim()) {
      const re = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;
      for (const raw of lrcText.split(/\r?\n/)) {
        const ts = []; let m;
        while ((m = re.exec(raw)) !== null) ts.push(+m[1] * 60 + +m[2] + (m[3] ? +m[3].padEnd(3, "0") : 0) / 1000);
        const text = raw.replace(re, "").trim();
        if (text && ts.length) ts.forEach((t) => lines.push({ time: t, text }));
      }
      lines.sort((a, b) => a.time - b.time);
      if (lines.length) return { synced: true, lines };
    }
    if (plainText && plainText.trim()) {
      return { synced: false, lines: plainText.split(/\r?\n/).map((t) => t.trim()).filter(Boolean).map((text) => ({ time: -1, text })) };
    }
    return { synced: false, lines: [] };
  }

  const state = {
    view: "discover",
    libTab: "offline",
    track: null,
    playing: false,
    currentTime: 0,
    duration: 0,
    volume: Number(localStorage.getItem("em_vol") || "0.9"),
    queue: [],
    queueIdx: -1,
    discoverTracks: [],
    offlineTracks: [],
    favorites: loadJson("em_favorites", []),
    importedPlaylists: loadJson("em_imported_playlists", []),
    activePlaylistId: null,
    recentlyPlayed: loadJson("em_recent_tracks", []),
    recentSearches: loadJson("em_recent_searches", []).filter((x) => typeof x === "string" && x.trim().length >= 3),
    speedIdx: 1,
    sleepIdx: 0,
    sleepDeadline: 0,
    sleepTimerId: null,
    domRgb: [202, 176, 72],
    vibRgb: [230, 196, 64],
    lyrics: { synced: false, lines: [], source: "", autoSynced: false },
    lyricSkippedSources: [],
    lyricOffsets: loadJson("em_lyric_offsets", {}),
    lyricsToken: 0,
    activeLyricIdx: -1,
    shareSelected: new Set(),
    shareTheme: "album",
    autoSaveOffline: localStorage.getItem("em_auto_save") !== "false",
    autoSaveTimer: null,
    ytdlpClient: localStorage.getItem("em_ytdlp_client") || "auto",
    ytdlpCookies: localStorage.getItem("em_ytdlp_cookies") || "none",
    firebaseUrl: localStorage.getItem("em_firebase_url") || DEFAULT_FIREBASE_URL,
    profile: loadJson("em_profile", null),
    statsByAccount: loadJson("em_stats_accounts", {}),
    lastStatTick: 0,
    loadToken: 0,
    resolveAbort: null,
    searchAbort: null,
    recoveringStream: false,
    recoveryCount: 0,
    recoveryTrackId: "",
    lastRecoveryAt: 0,
    switchingAudioSrc: false,
    lastGoodTime: 0,
    lastPlayedBars: -1,
    lastPlaying: null,
    lastMembersKey: "",
    jam: {
      clientId: localStorage.getItem("em_client_id") || ("pc_" + Math.random().toString(36).slice(2, 10)),
      name: localStorage.getItem("em_jam_name") || "Encore",
      roomCode: "", hostId: "", role: "lobby", mode: "host", seq: 0, members: {},
      roomDoc: null,
      clockOffsetMs: 0, sse: null, sseOk: false, lastEventAt: 0,
      driftTimer: null, heartbeatTimer: null, pollTimer: null, presenceTimer: null,
      lastHardSeekAt: 0, lastNavKey: "", lastNavVid: "", lastNavAt: 0,
      resolvingKey: "", vidCache: {}, suppressUntil: 0, target: null
    }
  };
  localStorage.setItem("em_client_id", state.jam.clientId);

  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.EncoreShell.escapeHtml(s);
  const toast = (m, o) => window.EncoreShell.showToast(m, o);

  // ==================== WAVEFORM & AUDIO ENGINE ====================
  function buildWaveformBars(container, seedId, count = 42) {
    if (!container) return;
    container.innerHTML = "";
    const heights = count === 42 ? APK_WAVE_42 : generateWaveHeights(seedId, count);
    heights.forEach((pct) => {
      const b = document.createElement("div");
      b.className = "wf-bar";
      b.style.height = `${pct}%`;
      container.appendChild(b);
    });
  }

  function attachScrubber(el) {
    if (!el || el.dataset.scrubBound) return;
    el.dataset.scrubBound = "1";
    let dragging = false, raf = false, lx = 0;
    const apply = () => {
      raf = false;
      const dur = getDuration();
      if (!dur || dur <= 0) return;
      const rect = el.getBoundingClientRect();
      seekToTime(Math.max(0, Math.min(1, (lx - rect.left) / Math.max(1, rect.width))) * dur);
    };
    const sched = (x) => { lx = x; if (!raf) { raf = true; requestAnimationFrame(apply); } };
    el.addEventListener("pointerdown", (e) => { dragging = true; el.setPointerCapture(e.pointerId); sched(e.clientX); });
    el.addEventListener("pointermove", (e) => { if (dragging) sched(e.clientX); });
    el.addEventListener("pointerup", () => { dragging = false; });
    el.addEventListener("pointercancel", () => { dragging = false; });
  }

  function getCurrentTime() {
    const a = $("audioEngine");
    return a ? (Number(a.currentTime) || 0) : 0;
  }

  function getDuration() {
    const a = $("audioEngine");
    return (a && Number.isFinite(a.duration) && a.duration > 0) ? a.duration : (state.track?.duration || 0);
  }

  function syncPlayingUI(isPlaying) {
    if (state.lastPlaying === isPlaying) return;
    state.lastPlaying = isPlaying;
    const svgInner = isPlaying ? PAUSE_SVG : PLAY_SVG;
    $("npPlayIcon").innerHTML = svgInner;
    $("miniPlayIcon").innerHTML = svgInner;
    document.querySelectorAll(".st-play-svg").forEach((s) => { s.innerHTML = svgInner; });
    $("npVinylDisc").classList.toggle("spinning", isPlaying);
    document.querySelectorAll(".eq-bars").forEach((b) => b.classList.toggle("paused", !isPlaying));
    if (window.EncoreStages && window.EncoreStages.onPlayStateChange) window.EncoreStages.onPlayStateChange(isPlaying);
  }

  function updateProgressUI(cur, dur) {
    state.currentTime = cur;
    state.duration = dur;
    if (cur > 0.5) state.lastGoodTime = cur;

    const ratio = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
    const pct = (ratio * 100).toFixed(2) + "%";
    $("miniProgressFill").style.width = pct;
    $("miniTime").textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    $("npElapsed").textContent = fmtTime(cur);
    $("npRemaining").textContent = `-${fmtTime(Math.max(0, dur - cur))}`;

    const bars = $("npWaveformBars").children;
    const played = Math.round(ratio * bars.length);
    if (played !== state.lastPlayedBars) {
      state.lastPlayedBars = played;
      for (let i = 0; i < bars.length; i++) bars[i].classList.toggle("played", i < played);
    }

    updateActiveLyric(cur);
    if (window.EncoreStages && window.EncoreStages.onProgress) window.EncoreStages.onProgress(cur, dur, ratio);
  }

  function updateMediaSession(track, artSrc) {
    if (!("mediaSession" in navigator) || !track) return;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: track.title,
        artist: track.artist,
        album: track.album || "EncoreHUB",
        artwork: [{ src: artSrc, sizes: "512x512", type: "image/jpeg" }]
      });
      navigator.mediaSession.setActionHandler("play", () => togglePlay(true));
      navigator.mediaSession.setActionHandler("pause", () => togglePlay(false));
      navigator.mediaSession.setActionHandler("previoustrack", prevTrack);
      navigator.mediaSession.setActionHandler("nexttrack", nextTrack);
      navigator.mediaSession.setActionHandler("seekbackward", () => seekRelative(-5));
      navigator.mediaSession.setActionHandler("seekforward", () => seekRelative(5));
    } catch {}
  }

  function prefetchNextInQueue() {
    if (!state.queue.length || state.queueIdx < 0) return;
    const nextIdx = (state.queueIdx + 1) % state.queue.length;
    const nextT = state.queue[nextIdx];
    if (!nextT || nextIdx === state.queueIdx) return;
    const qs = new URLSearchParams({
      videoId: nextT.videoId || "",
      title: nextT.title || "",
      artist: nextT.artist || "",
      client: state.ytdlpClient,
      cookies: state.ytdlpCookies
    });
    fetch(`${apiBase()}/api/music/prefetch?${qs.toString()}`).catch(() => {});
  }

  async function populateRelatedQueueIfShort(track) {
    if (state.queue.length >= 6 || !track) return;
    try {
      const qs = new URLSearchParams({ videoId: track.videoId || "", title: track.title || "", artist: track.artist || "" });
      const d = await fetch(`${apiBase()}/api/music/related?${qs.toString()}`).then((r) => r.json());
      const related = (d && d.tracks) || [];
      if (!related.length) return;
      const seen = new Set(state.queue.map((t) => t.videoId || t.id));
      related.forEach((t) => {
        if (!seen.has(t.videoId)) { seen.add(t.videoId); state.queue.push(t); }
      });
      renderNowPlayingQueue();
      if (window.EncoreStages && window.EncoreStages.onTrackChange && state.track) {
        window.EncoreStages.onTrackChange(state.track, artProxy(state.track.art), state.queue, state.queueIdx);
      }
      prefetchNextInQueue();
    } catch {}
  }

  async function playTrack(track, { queueList = null, manual = true, fromJam = false, autoPlay = true, forceResolve = false, resumeAt = 0, isRecovery = false } = {}) {
    if (!track) return;
    const myToken = ++state.loadToken;
    const nextTrackId = track.videoId || track.id || track.title || "";
    if (!isRecovery) {
      state.recoveringStream = false;
      if (nextTrackId !== state.recoveryTrackId) {
        state.recoveryTrackId = nextTrackId;
        state.recoveryCount = 0;
      }
    }

    // Save active search to Recent Searches on explicit click
    const curQ = ($("musicSearchInput") && $("musicSearchInput").value || "").trim();
    if (manual && curQ.length >= 3 && $("musicSearchResultsWrap").style.display !== "none") {
      saveRecentSearch(curQ);
    }

    // If user manually clicks a song while attached as a Jam LISTENER, detach cleanly with Undo!
    if (manual && !fromJam && state.jam.roomCode && !canControlJam()) {
      const prevCode = state.jam.roomCode, prevName = state.jam.name;
      leaveJamRoom({ silent: true });
      toast(`Detached from Jam ${prevCode} to play your song`, {
        undoLabel: "REJOIN",
        onUndo: () => joinJamRoom(prevCode, prevName)
      });
    }

    if (Array.isArray(queueList) && queueList.length) {
      state.queue = queueList.slice();
      state.queueIdx = state.queue.findIndex((t) => tracksMatch(t, track));
      if (state.queueIdx < 0) { state.queue.unshift(track); state.queueIdx = 0; }
    } else if (state.queue.some((t) => tracksMatch(t, track))) {
      state.queueIdx = state.queue.findIndex((t) => tracksMatch(t, track));
    } else {
      state.queue = [track, ...state.queue.slice(0, 24)];
      state.queueIdx = 0;
    }

    state.track = { ...track };
    state.lastGoodTime = resumeAt || 0;
    state.playing = Boolean(autoPlay);
    state.lastStatTick = performance.now();

    // Instant optimistic UI
    document.body.classList.add("has-mini-player");
    $("miniPlayer").style.display = "block";
    const artSrc = artProxy(state.track.art || state.track.artThumb);
    $("npTitle").textContent = state.track.title || "Loading...";
    $("npArtist").textContent = state.track.album ? `${state.track.artist} · ${state.track.album}` : (state.track.artist || "YouTube Music");
    $("npSleeveImg").src = artSrc;
    $("npVinylLabelImg").src = artSrc;
    $("miniTitle").textContent = state.track.title || "Loading...";
    $("miniArtist").textContent = state.track.artist || "YouTube Music";
    $("miniArt").src = artSrc;
    $("lrcTrackTitle").textContent = state.track.title || "Synced Lyrics";
    $("lrcTrackArtist").textContent = state.track.album ? `${state.track.artist} · ${state.track.album}` : (state.track.artist || "");
    $("npSourcePill").textContent = "RESOLVING FULL AUDIO (YT-DLP)...";

    buildWaveformBars($("npWaveformBars"), state.track.videoId || state.track.id, 42);
    state.lastPlayedBars = -1;
    syncPlayingUI(Boolean(autoPlay));
    syncFavoriteBtn();
    renderNowPlayingQueue();
    extractAlbumPalette(state.track.art || state.track.artThumb);
    recordRecentTrack(state.track);
    if (!forceResolve) recordStreamStat(state.track);
    highlightActiveRows();

    if (window.EncoreStages && window.EncoreStages.onTrackChange) {
      window.EncoreStages.onTrackChange(state.track, artSrc, state.queue, state.queueIdx);
    }

    if (!forceResolve) {
      loadLyricsForTrack(state.track);
      upgradeHdArt(state.track, myToken);
    }

    if (state.resolveAbort) state.resolveAbort.abort();
    state.resolveAbort = new AbortController();

    try {
      const qs = new URLSearchParams({
        videoId: state.track.videoId || extractVideoId(state.track.url || state.track.id) || "",
        title: state.track.title || "",
        artist: state.track.artist || "",
        client: state.ytdlpClient,
        cookies: state.ytdlpCookies,
        force: forceResolve ? "1" : "0"
      });
      const res = await fetch(`${apiBase()}/api/music/resolve?${qs.toString()}`, { signal: state.resolveAbort.signal });
      const data = await res.json();
      if (myToken !== state.loadToken) return;
      if (!res.ok || !data.ok || !data.streamUrl) {
        throw new Error(data.error || `Resolve failed (HTTP ${res.status})`);
      }

      if (data.videoId) state.track.videoId = data.videoId;
      if (data.duration > 0) state.track.duration = data.duration;
      if (data.album && !state.track.album) {
        state.track.album = data.album;
        $("npArtist").textContent = `${state.track.artist} · ${state.track.album}`;
        $("lrcTrackArtist").textContent = `${state.track.artist} · ${state.track.album}`;
      }

      $("npSourcePill").textContent = data.offline
        ? "OFFLINE CACHE · FULL AUDIO"
        : `INNERTUBE (${data.client || "FULL"}) · FULL AUDIO`;

      const audio = $("audioEngine");
      state.switchingAudioSrc = true;
      audio.src = `${apiBase()}${data.streamUrl}`;
      audio.volume = state.volume;
      try { audio.preservesPitch = true; audio.webkitPreservesPitch = true; } catch {}
      audio.playbackRate = SPEEDS[state.speedIdx];
      setTimeout(() => { if (myToken === state.loadToken) state.switchingAudioSrc = false; }, 400);

      const seekTarget = fromJam && state.jam.target ? computeLiveTargetPos() : resumeAt;
      const shouldPlay = fromJam && state.jam.target ? Boolean(state.jam.target.playing) : Boolean(autoPlay);

      const applySeek = () => {
        if (myToken !== state.loadToken) return;
        const pos = fromJam && state.jam.target ? computeLiveTargetPos() : seekTarget;
        if (pos > 0.3 && Number.isFinite(audio.duration) && audio.duration > 1) {
          try {
            audio.currentTime = Math.min(pos, Math.max(0, audio.duration - 0.5));
            state.jam.lastHardSeekAt = Date.now();
          } catch {}
        }
      };
      audio.addEventListener("loadedmetadata", applySeek, { once: true });

      if (shouldPlay) {
        await audio.play();
        applySeek();
        state.playing = true;
        syncPlayingUI(true);
      } else {
        audio.pause();
        state.playing = false;
        syncPlayingUI(false);
      }

      updateMediaSession(state.track, artProxy(state.track.art || state.track.artThumb));
      if (!fromJam && state.jam.roomCode && canControlJam()) pushJamState();

      // Background pre-fetch next song + auto-radio queue so transitions are instant!
      prefetchNextInQueue();
      populateRelatedQueueIfShort(state.track);
    } catch (err) {
      state.switchingAudioSrc = false;
      if (err && err.name === "AbortError") return;
      state.recoveringStream = false;
      state.playing = false;
      syncPlayingUI(false);
      $("npSourcePill").textContent = "ENGINE ERROR";
      toast(`Playback error: ${err.message || "stream failed"}`);
    }
  }

  async function upgradeHdArt(track, token) {
    if (!track || !track.title) return;
    try {
      const qs = new URLSearchParams({ title: track.title, artist: track.artist, album: track.album || "" });
      const d = await fetch(`${apiBase()}/api/music/hdart?${qs.toString()}`).then((r) => r.json());
      if (token !== state.loadToken || !state.track || !tracksMatch(state.track, track)) return;
      if (d && d.art) {
        state.track.art = d.art;
        state.track.artThumb = d.artThumb || d.art;
        if (d.album && !state.track.album) {
          state.track.album = d.album;
          $("npArtist").textContent = `${state.track.artist} · ${state.track.album}`;
          $("lrcTrackArtist").textContent = `${state.track.artist} · ${state.track.album}`;
        }
        const src = artProxy(state.track.art);
        $("npSleeveImg").src = src; $("npVinylLabelImg").src = src; $("miniArt").src = src;
        extractAlbumPalette(state.track.art);
        updateMediaSession(state.track, src);
        if (window.EncoreStages && window.EncoreStages.onTrackChange) {
          window.EncoreStages.onTrackChange(state.track, src, state.queue, state.queueIdx);
        }
      }
    } catch {}
  }

  function togglePlay(forcePlay = null) {
    const audio = $("audioEngine");
    if (!state.track) {
      if (state.discoverTracks.length) playTrack(state.discoverTracks[0], { queueList: state.discoverTracks });
      return;
    }
    const want = forcePlay === null ? audio.paused : Boolean(forcePlay);
    state.playing = want;
    syncPlayingUI(want);
    if (want) {
      state.lastStatTick = performance.now();
      audio.play().catch(() => { state.playing = false; syncPlayingUI(false); });
    } else {
      flushListeningSeconds();
      audio.pause();
    }
    if (state.jam.roomCode && canControlJam()) pushJamState();
  }

  function pauseIfPlaying() {
    const a = $("audioEngine");
    if (a && !a.paused) { togglePlay(false); return true; }
    return false;
  }

  function nextTrack() {
    if (!state.queue.length) return;
    const idx = (state.queueIdx + 1) % state.queue.length;
    playTrack(state.queue[idx], { queueList: state.queue, manual: false });
  }

  function prevTrack() {
    const a = $("audioEngine");
    if (a && a.currentTime > 3) { seekToTime(0); return; }
    if (!state.queue.length) return;
    const idx = (state.queueIdx - 1 + state.queue.length) % state.queue.length;
    playTrack(state.queue[idx], { queueList: state.queue, manual: false });
  }

  function seekRelative(delta) {
    const dur = getDuration();
    if (!dur) return;
    seekToTime(Math.max(0, Math.min(dur, getCurrentTime() + delta)));
  }

  function seekToTime(sec) {
    const a = $("audioEngine");
    const dur = getDuration();
    if (!a || !dur) return;
    const clamped = Math.max(0, Math.min(sec, Math.max(0, dur - 0.4)));
    try { a.currentTime = clamped; } catch {}
    updateProgressUI(clamped, dur);
    if (state.jam.roomCode && canControlJam()) pushJamState();
  }

  // ==================== FAVORITES, OFFLINE DOWNLOAD, SPEED & SLEEP ====================
  function isFav(track) { return Boolean(track && state.favorites.some((f) => tracksMatch(f, track))); }
  function syncFavoriteBtn() {
    const liked = isFav(state.track);
    $("npFavBtn").classList.toggle("np-like-active", liked);
    $("npFavBtn").querySelector("span").textContent = liked ? "Liked" : "Like";
  }
  function toggleFavorite() {
    if (!state.track) return;
    const idx = state.favorites.findIndex((f) => tracksMatch(f, state.track));
    if (idx >= 0) state.favorites.splice(idx, 1);
    else state.favorites.unshift({ ...state.track });
    localStorage.setItem("em_favorites", JSON.stringify(state.favorites.slice(0, 200)));
    syncFavoriteBtn();
    $("libLikedCount").textContent = String(state.favorites.length);
    if (state.view === "library" && state.libTab === "liked") renderLibraryList();
  }
  function cycleSpeed() {
    state.speedIdx = (state.speedIdx + 1) % SPEEDS.length;
    const spd = SPEEDS[state.speedIdx];
    try { $("audioEngine").preservesPitch = true; $("audioEngine").webkitPreservesPitch = true; } catch {}
    $("audioEngine").playbackRate = spd;
    $("npSpeedBtn").textContent = `${spd}x`;
    toast(`Playback speed: ${spd}x`);
  }
  function cycleSleepTimer() {
    state.sleepIdx = (state.sleepIdx + 1) % SLEEP_MINS.length;
    clearInterval(state.sleepTimerId);
    const mins = SLEEP_MINS[state.sleepIdx];
    if (mins === 0) {
      $("npSleepBtn").textContent = "Sleep: Off"; $("npSleepBtn").classList.remove("active");
      toast("Sleep timer off"); return;
    }
    state.sleepDeadline = Date.now() + mins * 60 * 1000;
    $("npSleepBtn").classList.add("active");
    const tick = () => {
      const rem = Math.max(0, Math.ceil((state.sleepDeadline - Date.now()) / 1000));
      if (rem <= 0) {
        clearInterval(state.sleepTimerId); state.sleepIdx = 0;
        $("npSleepBtn").textContent = "Sleep: Off"; $("npSleepBtn").classList.remove("active");
        pauseIfPlaying(); toast("Sleep timer finished"); return;
      }
      $("npSleepBtn").textContent = `Sleep: ${fmtTime(rem)}`;
    };
    tick();
    state.sleepTimerId = setInterval(tick, 1000);
    toast(`Sleep timer: ${mins}m`);
  }

  async function downloadTrackOffline(track) {
    if (!track) return;
    toast(`Downloading "${track.title}" offline...`);
    try {
      const res = await fetch(`${apiBase()}/api/music/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...track, clientMode: state.ytdlpClient, cookieBrowser: state.ytdlpCookies })
      });
      const d = await res.json();
      if (!res.ok || !d.ok) throw new Error(d.error || "Download failed");
      toast(d.alreadyCached ? "Already cached offline" : `Saved "${track.title}" offline!`);
      loadOfflineLibrary();
    } catch (err) { toast(`Offline save error: ${err.message}`); }
  }

  // ==================== HOME / DISCOVER & SEARCH ====================
  function updateGreeting() {
    const h = new Date().getHours();
    $("musicGreeting").textContent = h < 12 ? "GOOD MORNING" : (h < 18 ? "GOOD AFTERNOON" : "GOOD EVENING");
  }
  function renderQuickChips() {
    const wrap = $("musicQuickChips"); wrap.innerHTML = "";
    QUICK_CHIPS.forEach((chip) => {
      const b = document.createElement("button"); b.className = "qchip"; b.textContent = chip;
      b.onclick = () => { $("musicSearchInput").value = chip; $("musicSearchClear").style.display = "block"; searchMusic(chip, { saveHistory: true }); };
      wrap.appendChild(b);
    });
  }
  function renderRecentSearches() {
    const wrap = $("musicRecentSearches"); wrap.innerHTML = "";
    state.recentSearches.slice(0, 5).forEach((q) => {
      const b = document.createElement("button");
      b.className = "recent-pill";
      b.innerHTML = `<span>${esc(q)}</span><span class="rp-x" title="Remove">×</span>`;
      b.onclick = (e) => {
        if (e.target.classList.contains("rp-x")) {
          state.recentSearches = state.recentSearches.filter((x) => x !== q);
          localStorage.setItem("em_recent_searches", JSON.stringify(state.recentSearches));
          renderRecentSearches();
          return;
        }
        $("musicSearchInput").value = q;
        $("musicSearchClear").style.display = "block";
        searchMusic(q, { saveHistory: false });
      };
      wrap.appendChild(b);
    });
  }
  function saveRecentSearch(q) {
    state.recentSearches = [q, ...state.recentSearches.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
    localStorage.setItem("em_recent_searches", JSON.stringify(state.recentSearches));
    renderRecentSearches();
  }
  function recordRecentTrack(track) {
    state.recentlyPlayed = state.recentlyPlayed.filter((t) => !tracksMatch(t, track));
    state.recentlyPlayed.unshift({ ...track });
    state.recentlyPlayed = state.recentlyPlayed.slice(0, 18);
    localStorage.setItem("em_recent_tracks", JSON.stringify(state.recentlyPlayed));
    renderJumpBackIn();
  }
  function makeAlbumCard(track, list) {
    const d = document.createElement("div"); d.className = "m-album-card";
    d.innerHTML = `<img class="m-album-art" src="${artProxy(track.artThumb || track.art || (track.videoId ? `https://i.ytimg.com/vi/${track.videoId}/hqdefault.jpg` : ""))}" alt="" loading="lazy" onerror="this.onerror=null;this.src='assets/logo.png'"/><div class="m-album-title">${esc(track.title)}</div><div class="m-album-sub">${esc(track.artist)}</div>`;
    d.onclick = () => playTrack(track, { queueList: list, manual: true });
    return d;
  }
  function makeTrackRow(track, idx, list, { allowDeleteOffline = false } = {}) {
    const active = state.track && tracksMatch(state.track, track);
    const row = document.createElement("div");
    row.className = `m-track-row${active ? " active" : ""}`;
    row.dataset.vid = track.videoId || "";
    const idxHtml = active
      ? `<div class="eq-bars${state.playing ? "" : " paused"}"><span></span><span></span><span></span></div>`
      : `<span class="tnum">${idx + 1}</span>`;
    row.innerHTML = `
      <div class="m-tr-idx">${idxHtml}</div>
      <img class="m-tr-art" src="${artProxy(track.artThumb || track.art)}" alt="" loading="lazy"/>
      <div class="m-tr-meta">
        <div class="m-tr-title">${esc(track.title)}</div>
        <div class="m-tr-sub">${esc(track.artist)}${track.album ? " · " + esc(track.album) : ""}</div>
      </div>
      <div class="m-tr-dur tnum">${track.duration ? fmtTime(track.duration) : ""}</div>
      <div class="m-tr-actions">
        ${allowDeleteOffline
          ? `<button class="m-tr-act-btn del-btn" title="Remove Offline Copy">×</button>`
          : `<button class="m-tr-act-btn stage-btn" title="Play in Ambient Stage">▶</button>`}
      </div>`;
    row.onclick = (e) => {
      if (e.target.closest(".del-btn")) {
        e.stopPropagation();
        fetch(`${apiBase()}/api/music/delete-offline`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ videoId: track.videoId })
        }).then(() => { toast(`Removed "${track.title}"`); loadOfflineLibrary(); });
        return;
      }
      playTrack(track, { queueList: list, manual: true });
      if (e.target.closest(".stage-btn") && window.EncoreStages) window.EncoreStages.open("ambient");
    };
    return row;
  }
  function highlightActiveRows() {
    const curVid = state.track ? state.track.videoId : "";
    document.querySelectorAll(".m-track-row").forEach((r) => {
      const act = Boolean(curVid && r.dataset.vid === curVid);
      r.classList.toggle("active", act);
      const idxEl = r.querySelector(".m-tr-idx");
      if (idxEl) {
        if (act) idxEl.innerHTML = `<div class="eq-bars${state.playing ? "" : " paused"}"><span></span><span></span><span></span></div>`;
        else if (idxEl.querySelector(".eq-bars")) idxEl.textContent = "•";
      }
    });
    document.querySelectorAll(".m-qp-card").forEach((c) => c.classList.toggle("playing", Boolean(curVid && c.dataset.vid === curVid)));
  }
  function renderJumpBackIn() {
    const sec = $("mJumpBackSec"), shelf = $("mJumpBackShelf");
    if (!state.recentlyPlayed.length) { sec.style.display = "none"; return; }
    sec.style.display = "block";
    shelf.innerHTML = "";
    state.recentlyPlayed.slice(0, 10).forEach((t) => shelf.appendChild(makeAlbumCard(t, state.recentlyPlayed)));
  }
  function renderNowPlayingQueue() {
    const list = $("npQueueList");
    $("npQueueCount").textContent = `${state.queue.length} tracks`;
    list.innerHTML = "";
    state.queue.slice(0, 24).forEach((t, i) => {
      const row = document.createElement("div");
      row.className = `np-q-item${i === state.queueIdx ? " active" : ""}`;
      row.innerHTML = `<span>${esc(t.title)} · <small style="opacity:0.68">${esc(t.artist)}</small></span><span class="tnum">${t.duration ? fmtTime(t.duration) : ""}</span>`;
      row.onclick = () => playTrack(t, { queueList: state.queue, manual: true });
      list.appendChild(row);
    });
  }

  async function loadHomeFeed() {
    updateGreeting(); renderQuickChips(); renderRecentSearches(); renderJumpBackIn();
    const top = $("mTopTracksList");
    top.innerHTML = `<div class="shimmer-row"></div><div class="shimmer-row"></div><div class="shimmer-row"></div>`;
    try {
      const [r1, r2] = await Promise.all([
        fetch(`${apiBase()}/api/music/ytsearch?q=${encodeURIComponent("Kendrick Lamar The Weeknd")}&limit=14`).then((r) => r.json()),
        fetch(`${apiBase()}/api/music/ytsearch?q=${encodeURIComponent("Seedhe Maut Travis Scott")}&limit=12`).then((r) => r.json())
      ]);
      const seen = new Set();
      const tracks = [...(r1.tracks || []), ...(r2.tracks || [])].filter((t) => {
        if (seen.has(t.videoId)) return false; seen.add(t.videoId); return true;
      });
      state.discoverTracks = tracks;
      const qp = $("mQuickPicksGrid"), curated = $("mCuratedShelf");
      qp.innerHTML = ""; curated.innerHTML = ""; top.innerHTML = "";
      tracks.slice(0, 6).forEach((t) => {
        const c = document.createElement("div"); c.className = "m-qp-card"; c.dataset.vid = t.videoId || "";
        c.innerHTML = `<img class="m-qp-art" src="${artProxy(t.artThumb || t.art)}" alt="" loading="lazy"/><div class="m-qp-info"><div class="m-qp-title">${esc(t.title)}</div><div class="m-qp-artist">${esc(t.artist)}</div></div>`;
        c.onclick = () => playTrack(t, { queueList: tracks, manual: true });
        qp.appendChild(c);
      });
      tracks.slice(6, 16).forEach((t) => curated.appendChild(makeAlbumCard(t, tracks)));
      tracks.slice(0, 16).forEach((t, i) => top.appendChild(makeTrackRow(t, i, tracks)));
      highlightActiveRows();
    } catch {
      top.innerHTML = `<div class="empty-state">Could not load online catalog. Check internet or play Offline Cached tracks.</div>`;
    }
  }

  async function searchMusic(query, { saveHistory = false } = {}) {
    if (state.searchAbort) state.searchAbort.abort();
    state.searchAbort = new AbortController();
    switchView("discover");
    $("musicDiscoverContent").style.display = "none";
    $("musicSearchResultsWrap").style.display = "block";
    $("musicSearchHeading").textContent = `YouTube results for "${query}"`;
    const list = $("musicSearchList");
    list.innerHTML = `<div class="shimmer-row"></div><div class="shimmer-row"></div><div class="shimmer-row"></div><div class="shimmer-row"></div>`;
    if (saveHistory && query.trim().length >= 3) saveRecentSearch(query.trim());

    try {
      const res = await fetch(`${apiBase()}/api/music/ytsearch?q=${encodeURIComponent(query)}&limit=26`, { signal: state.searchAbort.signal });
      const data = await res.json();
      const tracks = data.tracks || [];
      list.innerHTML = "";
      if (!tracks.length) { list.innerHTML = `<div class="empty-state">No songs found for "${esc(query)}".</div>`; return; }
      tracks.forEach((t, i) => list.appendChild(makeTrackRow(t, i, tracks)));
    } catch (err) {
      if (err && err.name === "AbortError") return;
      list.innerHTML = `<div class="empty-state">Search error.</div>`;
    }
  }

  function saveImportedPlaylists() {
    localStorage.setItem("em_imported_playlists", JSON.stringify(state.importedPlaylists));
    if ($("libPlaylistsCount")) $("libPlaylistsCount").textContent = String(state.importedPlaylists.length);
  }

  async function runPlaylistImport() {
    const inp = $("importPlaylistInput");
    const btn = $("importPlaylistSubmitBtn");
    const url = (inp && inp.value || "").trim();
    if (!url) { toast("Paste a Spotify or YouTube Music playlist URL"); return; }
    btn.disabled = true;
    btn.textContent = "Importing...";
    try {
      const res = await fetch(`${apiBase()}/api/music/import-playlist`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url })
      });
      const data = await res.json();
      if (!res.ok || !data.ok || !Array.isArray(data.tracks) || !data.tracks.length) {
        throw new Error(data.error || "Could not read playlist tracks");
      }
      const pl = {
        id: data.id || `pl_${Date.now()}`,
        name: data.name || "Imported Playlist",
        source: data.source || "Playlist",
        cover: data.cover || (data.tracks[0] && data.tracks[0].art) || "",
        importedAt: Date.now(),
        tracks: data.tracks
      };
      state.importedPlaylists = [pl, ...state.importedPlaylists.filter((x) => x.id !== pl.id)];
      saveImportedPlaylists();
      inp.value = "";
      $("importPlaylistPanel").style.display = "none";

      // Switch straight to Playlists tab and open the newly imported playlist
      state.libTab = "playlists";
      state.activePlaylistId = pl.id;
      document.querySelectorAll(".lib-tab-btn[data-libtab]").forEach((x) => x.classList.toggle("active", x.dataset.libtab === "playlists"));
      renderLibraryList();
      toast(`Imported "${pl.name}" (${pl.tracks.length} tracks from ${pl.source})`);
    } catch (err) {
      toast(`Import failed: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = "Import";
    }
  }

  async function loadOfflineLibrary() {
    $("libLikedCount").textContent = String(state.favorites.length);
    if ($("libPlaylistsCount")) $("libPlaylistsCount").textContent = String(state.importedPlaylists.length);
    try {
      const d = await fetch(`${apiBase()}/api/music/offline`).then((r) => r.json());
      state.offlineTracks = d.tracks || [];
      $("libOfflineCount").textContent = String(state.offlineTracks.length);
      const mb = (d.totalBytes || 0) / (1024 * 1024);
      const capMb = (d.capBytes || 2048 * 1024 * 1024) / (1024 * 1024);
      $("libStorageText").textContent = `${mb.toFixed(1)} MB / ${Math.round(capMb)} MB`;
      $("libStorageFill").style.width = `${Math.min(100, (mb / capMb) * 100).toFixed(1)}%`;
    } catch {}
    renderLibraryList();
  }

  function renderLibraryList() {
    const list = $("libTracksList");
    list.innerHTML = "";
    const isOffline = state.libTab === "offline";
    $("libStorageCard").style.display = isOffline ? "block" : "none";

    if (state.libTab === "playlists") {
      if (!state.importedPlaylists.length) {
        list.innerHTML = `<div class="empty-state">No imported playlists yet. Click <strong>+ Import Playlist</strong> above and paste any public Spotify or YouTube Music link.</div>`;
        return;
      }

      if (state.activePlaylistId) {
        const pl = state.importedPlaylists.find((x) => x.id === state.activePlaylistId);
        if (pl) {
          const head = document.createElement("div");
          head.className = "imported-pl-head";
          const srcCls = (pl.source || "").toLowerCase().includes("spotify") ? "spotify" : "ytm";
          head.innerHTML = `
            <div class="imported-pl-head-left">
              <img class="imported-pl-art" src="${artProxy(pl.cover)}" alt="" onerror="this.onerror=null;this.src='assets/logo.png'"/>
              <div class="imported-pl-info">
                <div class="imported-pl-name">${esc(pl.name)}</div>
                <div class="imported-pl-meta"><span class="pl-src-tag ${srcCls}">${esc(pl.source)}</span><span>${pl.tracks.length} tracks</span></div>
              </div>
            </div>
            <div class="imported-pl-head-actions">
              <button class="btn-ghost btn-sm" id="plBackBtn">← All Playlists</button>
              <button class="btn-play btn-sm" id="plPlayAllBtn">▶ Play All</button>
              <button class="btn-ghost btn-sm" id="plShuffleBtn">Shuffle</button>
              <button class="btn-ghost btn-sm" id="plDelBtn" style="color:#f87171;">Delete</button>
            </div>`;
          list.appendChild(head);
          head.querySelector("#plBackBtn").onclick = () => { state.activePlaylistId = null; renderLibraryList(); };
          head.querySelector("#plPlayAllBtn").onclick = () => { if (pl.tracks.length) playTrack(pl.tracks[0], { queueList: pl.tracks, manual: true }); };
          head.querySelector("#plShuffleBtn").onclick = () => {
            if (!pl.tracks.length) return;
            const shuf = pl.tracks.slice().sort(() => Math.random() - 0.5);
            playTrack(shuf[0], { queueList: shuf, manual: true });
            toast(`Shuffling "${pl.name}"`);
          };
          head.querySelector("#plDelBtn").onclick = () => {
            state.importedPlaylists = state.importedPlaylists.filter((x) => x.id !== pl.id);
            state.activePlaylistId = null;
            saveImportedPlaylists();
            renderLibraryList();
            toast(`Deleted "${pl.name}"`);
          };
          pl.tracks.forEach((t, i) => list.appendChild(makeTrackRow(t, i, pl.tracks)));
          return;
        }
        state.activePlaylistId = null;
      }

      const grid = document.createElement("div");
      grid.className = "imported-pl-grid";
      state.importedPlaylists.forEach((pl) => {
        const card = document.createElement("div");
        card.className = "imported-pl-card";
        const srcCls = (pl.source || "").toLowerCase().includes("spotify") ? "spotify" : "ytm";
        card.innerHTML = `
          <img class="imported-pl-art" src="${artProxy(pl.cover)}" alt="" loading="lazy" onerror="this.onerror=null;this.src='assets/logo.png'"/>
          <div class="imported-pl-info">
            <div class="imported-pl-name">${esc(pl.name)}</div>
            <div class="imported-pl-meta"><span class="pl-src-tag ${srcCls}">${esc(pl.source)}</span><span>${pl.tracks.length} songs</span></div>
          </div>`;
        card.onclick = () => { state.activePlaylistId = pl.id; renderLibraryList(); };
        grid.appendChild(card);
      });
      list.appendChild(grid);
      return;
    }

    const items = isOffline ? state.offlineTracks : state.favorites;
    if (!items.length) {
      list.innerHTML = `<div class="empty-state">${isOffline
        ? 'No offline songs cached yet. Click "Offline" in Now Playing to save any full song.'
        : 'No liked songs yet. Click "Like" in Now Playing to build your favorites.'}</div>`;
      return;
    }
    items.forEach((t, i) => list.appendChild(makeTrackRow(t, i, items, { allowDeleteOffline: isOffline })));
  }

  // ==================== 6-TIER ALBUM-AWARE SYNCED LYRICS & PNG SHARE STUDIO ====================
  function getTrackOffsetKey(track) { return track ? (track.videoId || `${cleanStr(track.title)}|${cleanStr(track.artist)}`) : ""; }
  function getLyricOffsetSec() { const k = getTrackOffsetKey(state.track); return k ? Number(state.lyricOffsets[k] || 0) : 0; }
  function adjustLyricOffset(delta) {
    const k = getTrackOffsetKey(state.track); if (!k) return;
    const next = Math.round((getLyricOffsetSec() + delta) * 10) / 10;
    state.lyricOffsets[k] = next;
    localStorage.setItem("em_lyric_offsets", JSON.stringify(state.lyricOffsets));
    $("lrcOffVal").textContent = `${next >= 0 ? "+" : ""}${next.toFixed(1)}s`;
    state.activeLyricIdx = -1;
    updateActiveLyric(getCurrentTime());
  }

  async function loadLyricsForTrack(track, { resetSkipped = true } = {}) {
    const myLrcToken = ++state.lyricsToken;
    if (resetSkipped) state.lyricSkippedSources = [];
    state.lyrics = { synced: false, lines: [], source: "", autoSynced: false };
    state.activeLyricIdx = -1;
    state.shareSelected.clear();
    const off = getLyricOffsetSec();
    $("lrcOffVal").textContent = `${off >= 0 ? "+" : ""}${off.toFixed(1)}s`;
    $("lrcSourceBadge").style.display = "none";
    $("lyricsFollowList").innerHTML = `<div class="empty-state">Matching album lyrics across LRCLIB, NetEase, KuGou &amp; YT Captions...</div>`;
    if (window.EncoreStages && window.EncoreStages.renderLyrics) window.EncoreStages.renderLyrics(state.lyrics);

    try {
      const qs = new URLSearchParams({
        title: track.title || "",
        artist: track.artist || "",
        album: track.album || "",
        duration: String(track.duration || getDuration() || 0),
        videoId: track.videoId || ""
      });
      if (state.lyricSkippedSources.length) qs.set("skip", state.lyricSkippedSources.join(","));
      const d = await fetch(`${apiBase()}/api/music/lyrics?${qs.toString()}`).then((r) => r.json());
      if (myLrcToken !== state.lyricsToken || !state.track || cleanStr(state.track.title) !== cleanStr(track.title)) return;

      const parsed = parseLrc(d.syncedLyrics, d.plainLyrics);
      parsed.source = d.source || "";
      parsed.autoSynced = Boolean(d.autoSynced);
      state.lyrics = parsed;

      const badge = $("lrcSourceBadge");
      if (parsed.lines.length && parsed.source) {
        badge.textContent = `${parsed.source} · ${parsed.autoSynced ? "AUTO-SYNCED" : (parsed.synced ? "SYNCED" : "PLAIN")}`;
        badge.style.display = "inline-block";
      } else badge.style.display = "none";

      renderLyricsViews();
      if (window.EncoreStages && window.EncoreStages.renderLyrics) window.EncoreStages.renderLyrics(state.lyrics);
      updateActiveLyric(getCurrentTime());
    } catch {
      $("lyricsFollowList").innerHTML = `<div class="empty-state">No lyrics found across third-party sources.</div>`;
    }
  }

  function renderLyricsViews() {
    const follow = $("lyricsFollowList"), shareList = $("shareLinesList");
    follow.innerHTML = ""; shareList.innerHTML = "";
    if (!state.lyrics.lines.length) {
      follow.innerHTML = `<div class="empty-state">No lyrics found for this track.</div>`;
      shareList.innerHTML = `<div class="empty-state">No lyrics available.</div>`;
      renderShareCanvas(); return;
    }
    state.lyrics.lines.forEach((line, idx) => {
      const div = document.createElement("div"); div.className = "lrc-line"; div.textContent = line.text;
      if (line.time >= 0) div.onclick = () => seekToTime(line.time);
      follow.appendChild(div);
      const sb = document.createElement("button"); sb.className = "share-line-item"; sb.textContent = line.text;
      sb.onclick = () => {
        if (state.shareSelected.has(idx)) { state.shareSelected.delete(idx); sb.classList.remove("selected"); }
        else { if (state.shareSelected.size >= 5) { toast("Max 5 lines"); return; } state.shareSelected.add(idx); sb.classList.add("selected"); }
        $("shareSelCount").textContent = String(state.shareSelected.size);
        renderShareCanvas();
      };
      shareList.appendChild(sb);
    });
    for (let i = 0; i < Math.min(3, state.lyrics.lines.length); i++) {
      state.shareSelected.add(i); if (shareList.children[i]) shareList.children[i].classList.add("selected");
    }
    $("shareSelCount").textContent = String(state.shareSelected.size);
    renderShareCanvas();
  }

  function updateActiveLyric(curSec) {
    if (!state.lyrics.synced || !state.lyrics.lines.length) return;
    const adj = curSec + getLyricOffsetSec() + 0.15;
    let active = -1;
    for (let i = 0; i < state.lyrics.lines.length; i++) {
      if (state.lyrics.lines[i].time <= adj) active = i; else break;
    }
    if (active === state.activeLyricIdx) return;
    state.activeLyricIdx = active;
    const nodes = $("lyricsFollowList").children;
    for (let i = 0; i < nodes.length; i++) nodes[i].classList.toggle("active", i === active);
    if (active >= 0 && nodes[active] && state.view === "lyrics") nodes[active].scrollIntoView({ behavior: "smooth", block: "center" });
    if (window.EncoreStages && window.EncoreStages.onActiveLyric) window.EncoreStages.onActiveLyric(active);
  }

  function wrapCanvasText(ctx, text, maxW) {
    const words = text.split(/\s+/), out = []; let cur = "";
    for (const w of words) {
      const test = cur ? `${cur} ${w}` : w;
      if (ctx.measureText(test).width > maxW && cur) { out.push(cur); cur = w; } else cur = test;
    }
    if (cur) out.push(cur); return out;
  }

  function renderShareCanvas() {
    const canvas = $("shareCardCanvas"); if (!canvas) return;
    const ctx = canvas.getContext("2d"), W = 1080, H = 1350;
    const t = state.track || { title: "Encoremusic", artist: "EncoreHUB", art: "" };
    const g = ctx.createLinearGradient(0, 0, W, H);
    let ink = "#ffffff", subInk = "rgba(255,255,255,0.74)";
    if (state.shareTheme === "album") { g.addColorStop(0, `rgb(${state.domRgb[0]},${state.domRgb[1]},${state.domRgb[2]})`); g.addColorStop(1, mixDark(state.domRgb, 0.25)); }
    else if (state.shareTheme === "dark") { g.addColorStop(0, "#1c1c24"); g.addColorStop(1, "#0a0a0e"); }
    else { g.addColorStop(0, "#f8f4ea"); g.addColorStop(1, "#ece4d3"); ink = "#161512"; subInk = "rgba(22,21,18,0.65)"; }
    ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
    const drawText = () => {
      ctx.fillStyle = ink; ctx.font = "800 44px Inter, sans-serif"; ctx.fillText((t.title || "").slice(0, 26), 270, 148);
      ctx.fillStyle = subInk; ctx.font = "600 32px Inter, sans-serif"; ctx.fillText((t.artist || "").slice(0, 32), 270, 198);
      const idxs = Array.from(state.shareSelected).sort((a, b) => a - b);
      const chosen = idxs.length ? idxs.map((i) => state.lyrics.lines[i]?.text).filter(Boolean) : ["Select up to 5 lyric lines."];
      ctx.fillStyle = ink; ctx.font = "800 54px Inter, sans-serif";
      let y = 370;
      for (const line of chosen) { for (const wl of wrapCanvasText(ctx, line, W - 160)) { if (y > H - 180) break; ctx.fillText(wl, 80, y); y += 72; } y += 28; }
      ctx.fillStyle = subInk; ctx.font = "700 28px Inter, sans-serif"; ctx.fillText("ENCOREMUSIC · ENCOREHUB PC", 80, H - 72);
    };
    const img = new Image(); img.crossOrigin = "anonymous";
    img.onload = () => {
      ctx.save(); const x = 80, y = 80, sz = 160, r = 24;
      ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + sz, y, x + sz, y + sz, r); ctx.arcTo(x + sz, y + sz, x, y + sz, r);
      ctx.arcTo(x, y + sz, x, y, r); ctx.arcTo(x, y, x + sz, y, r); ctx.closePath(); ctx.clip();
      ctx.drawImage(img, x, y, sz, sz); ctx.restore(); drawText();
    };
    img.onerror = drawText; img.src = artProxy(t.art);
  }

  // ==================== FIREBASE JAM ROOMS v3 (NATIVE HTML5 AUDIO SYNC) ====================
  function fbBase() { return (state.firebaseUrl || DEFAULT_FIREBASE_URL).replace(/\/+$/, ""); }
  function genRoomCode() { let o = ""; for (let i = 0; i < 6; i++) o += ROOM_ALPHA[Math.floor(Math.random() * ROOM_ALPHA.length)]; return o; }
  function canControlJam() { return state.jam.role === "host" || state.jam.mode === "collab"; }
  function serverNowMs() { return Date.now() + state.jam.clockOffsetMs; }

  async function calibrateClockOffset() {
    let bestRtt = Infinity, bestOffset = state.jam.clockOffsetMs;
    const syncUrl = `${fbBase()}/_clock_sync/${state.jam.clientId}.json`;
    for (let i = 0; i < 3; i++) {
      try {
        const t0 = Date.now();
        const res = await fetch(syncUrl, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ t: { ".sv": "timestamp" } }) });
        const t1 = Date.now();
        if (!res.ok) continue;
        const d = await res.json();
        if (Number.isFinite(Number(d?.t)) && Number(d.t) > 1e12) {
          const rtt = Math.max(0, t1 - t0);
          if (rtt < bestRtt) { bestRtt = rtt; bestOffset = Math.round(Number(d.t) - (t0 + rtt / 2)); }
        }
      } catch {}
    }
    if (bestRtt < Infinity) state.jam.clockOffsetMs = bestOffset;
    fetch(syncUrl, { method: "DELETE" }).catch(() => {});
  }

  function applyFirebaseDelta(evType, pathStr, data) {
    if (!state.jam.roomDoc || typeof state.jam.roomDoc !== "object") state.jam.roomDoc = {};
    const parts = String(pathStr || "/").split("/").filter(Boolean);
    if (!parts.length) {
      if (evType === "put") state.jam.roomDoc = (data && typeof data === "object") ? data : {};
      else if (data && typeof data === "object") Object.entries(data).forEach(([k, v]) => { if (v === null) delete state.jam.roomDoc[k]; else state.jam.roomDoc[k] = v; });
      return;
    }
    let cur = state.jam.roomDoc;
    for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== "object") cur[parts[i]] = {}; cur = cur[parts[i]]; }
    const leaf = parts[parts.length - 1];
    if (evType === "put") { if (data === null) delete cur[leaf]; else cur[leaf] = data; }
    else if (data && typeof data === "object") { if (!cur[leaf] || typeof cur[leaf] !== "object") cur[leaf] = {}; Object.entries(data).forEach(([k, v]) => { if (v === null) delete cur[leaf][k]; else cur[leaf][k] = v; }); }
  }

  function normalizeJamRoom(room) {
    if (!room || typeof room !== "object") return null;
    const pb = room.playback || room.playbackState || room.sync || room.state || room;
    const rawT = room.track || room.currentTrack || room.song || room.nowPlaying || (pb && pb.track) || (room.state && room.state.track) || (room.title ? room : null);
    let track = null;
    if (rawT && (rawT.title || rawT.name || rawT.trackName || rawT.videoId || rawT.ytId || rawT.url)) {
      const vid = extractVideoId(rawT.videoId || rawT.ytId || rawT.youtubeId || rawT.vid || rawT.url || rawT.uri || rawT.id || room.videoId || "");
      let title = String(rawT.title || rawT.name || rawT.trackName || "").trim();
      let artist = String(rawT.artist || rawT.artists || rawT.author || rawT.artistName || "").trim();
      if (!artist && title.includes(" — ")) { const [tp, ap] = title.split(" — ", 2); title = tp.trim(); artist = ap.trim(); }
      track = { videoId: vid, title, artist, album: String(rawT.album || ""), art: rawT.art || rawT.artUrl || rawT.cover || rawT.thumbnail || "" };
    }
    let playing = false;
    if (typeof pb.playing === "boolean") playing = pb.playing;
    else if (typeof pb.isPlaying === "boolean") playing = pb.isPlaying;
    else if (typeof pb.paused === "boolean") playing = !pb.paused;
    else if (typeof pb.state === "string") playing = pb.state.toLowerCase() === "playing";
    let pos = Number(pb.position ?? pb.positionSec ?? pb.currentTime ?? pb.time ?? pb.pos ?? pb.progress ?? room.position ?? 0);
    if (!Number.isFinite(pos) || pos < 0) pos = 0;
    if (pos > 10000) pos /= 1000;
    let updatedAt = Number(pb.updatedAt ?? pb.timestamp ?? pb.ts ?? pb.serverTime ?? room.updatedAt ?? 0);
    if (updatedAt > 0 && updatedAt < 1e11) updatedAt *= 1000;
    if (!Number.isFinite(updatedAt) || updatedAt <= 0) updatedAt = serverNowMs();
    return {
      hostId: room.hostId || room.host || "", mode: room.mode || "host", seq: Number(room.seq || 0),
      members: (room.members && typeof room.members === "object") ? room.members : {},
      track, playing, basePos: pos, baseServerMs: updatedAt, rate: Number(pb.playbackRate ?? pb.rate ?? 1.0) || 1.0
    };
  }

  function computeLiveTargetPos() {
    const t = state.jam.target; if (!t) return 0;
    let pos = Number(t.basePos || 0);
    if (t.playing && t.baseServerMs) pos += Math.min(7200, Math.max(0, (serverNowMs() - t.baseServerMs) / 1000)) * (t.rate || 1.0);
    const dur = getDuration();
    if (dur > 1 && pos > dur) pos = dur - 0.5;
    return Math.max(0, pos);
  }

  function jamTrackKey(track) { return !track ? "" : (track.videoId ? `vid:${track.videoId}` : `ta:${cleanStr(track.title)}|${cleanStr(track.artist)}`); }

  function ensureJamTrackSynced(norm, force = false) {
    if (!norm || !norm.track || !state.jam.roomCode) return;
    if (state.track && tracksMatch(state.track, norm.track)) return;
    const tKey = jamTrackKey(norm.track), now = Date.now();
    if (!force && tKey === state.jam.lastNavKey && now - state.jam.lastNavAt < 5000) return;
    state.jam.lastNavKey = tKey;
    state.jam.lastNavAt = now;
    playTrack(norm.track, { manual: false, fromJam: true, autoPlay: Boolean(norm.playing) });
  }

  function runDriftWatchdog() {
    if (!state.jam.roomCode || canControlJam() || !state.jam.target || !state.jam.target.track) return;
    if (state.recoveringStream || state.switchingAudioSrc) return;
    const t = state.jam.target;
    if (!state.track || !tracksMatch(state.track, t.track)) { ensureJamTrackSynced(t, false); return; }

    const audio = $("audioEngine");
    if (!audio || !audio.src) return;
    if (t.playing && audio.paused) {
      state.playing = true; syncPlayingUI(true);
      audio.play().catch(() => {});
    } else if (!t.playing && !audio.paused) {
      state.playing = false; syncPlayingUI(false);
      audio.pause();
    }

    const dur = getDuration();
    if (!dur || dur <= 0) return;
    const targetPos = computeLiveTargetPos();
    const drift = getCurrentTime() - targetPos, absDrift = Math.abs(drift), now = Date.now();
    if (absDrift > HARD_DRIFT_SEC) {
      if (now - state.jam.lastHardSeekAt > 1800) {
        state.jam.lastHardSeekAt = now;
        try { audio.preservesPitch = true; audio.webkitPreservesPitch = true; } catch {}
      audio.playbackRate = SPEEDS[state.speedIdx];
        try { audio.currentTime = Math.min(targetPos, Math.max(0, dur - 0.4)); } catch {}
      }
    } else if (t.playing && absDrift > SOFT_DRIFT_SEC) {
      try { audio.preservesPitch = true; audio.webkitPreservesPitch = true; } catch {}
      audio.playbackRate = drift < 0 ? 1.03 : 0.97;
    } else {
      try { audio.preservesPitch = true; audio.webkitPreservesPitch = true; } catch {}
      audio.playbackRate = SPEEDS[state.speedIdx];
    }
  }

  function startJamLoops(code) {
    stopJamLoops();
    state.jam.driftTimer = setInterval(runDriftWatchdog, 850);
    state.jam.heartbeatTimer = setInterval(() => { if (state.jam.roomCode && canControlJam() && state.track) pushJamState(); }, 3500);
    state.jam.presenceTimer = setInterval(() => {
      if (!state.jam.roomCode) return;
      fetch(`${fbBase()}/rooms/${code}/members/${state.jam.clientId}/lastSeen.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(serverNowMs()) }).catch(() => {});
    }, 10000);
    state.jam.pollTimer = setInterval(async () => {
      if (!state.jam.roomCode || (state.jam.role === "host" && state.jam.mode !== "collab")) return;
      try {
        const d = await fetch(`${fbBase()}/rooms/${code}.json`).then((r) => r.json());
        if (d && typeof d === "object") { state.jam.lastEventAt = Date.now(); state.jam.roomDoc = d; applyIncomingJamRoom(d, false); }
      } catch {}
    }, 2500);
  }
  function stopJamLoops() {
    clearInterval(state.jam.driftTimer); state.jam.driftTimer = null;
    clearInterval(state.jam.heartbeatTimer); state.jam.heartbeatTimer = null;
    clearInterval(state.jam.pollTimer); state.jam.pollTimer = null;
    clearInterval(state.jam.presenceTimer); state.jam.presenceTimer = null;
  }

  async function createJamRoom(customName = null) {
    if (customName) state.jam.name = customName;
    localStorage.setItem("em_jam_name", state.jam.name);
    leaveJamRoom({ silent: true });
    const code = genRoomCode();
    await calibrateClockOffset();
    const nowMs = serverNowMs();
    const pos = getCurrentTime();
    const tObj = state.track ? { ...state.track, url: state.track.videoId ? `https://music.youtube.com/watch?v=${state.track.videoId}` : "", cover: state.track.art || "", thumbnail: state.track.art || "" } : null;
    const payload = {
      hostId: state.jam.clientId, mode: "host", seq: 1, updatedAt: nowMs,
      track: tObj,
      playback: { playing: state.playing, isPlaying: state.playing, paused: !state.playing, position: pos, currentTime: pos, time: pos, updatedAt: nowMs, timestamp: nowMs, playbackRate: 1.0, track: tObj },
      members: { [state.jam.clientId]: { name: state.jam.name, role: "host", platform: "YTM", joinedAt: nowMs, lastSeen: nowMs } }
    };
    try {
      const res = await fetch(`${fbBase()}/rooms/${code}.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      state.jam.roomCode = code; state.jam.hostId = state.jam.clientId; state.jam.role = "host"; state.jam.mode = "host"; state.jam.seq = 1;
      state.jam.roomDoc = payload; state.jam.members = payload.members;
      openJamSSE(code); startJamLoops(code); syncJamUI(); toast(`Created Jam Room ${code}`);
    } catch (err) { toast(`Jam error: ${err.message}`); }
  }

  async function joinJamRoom(rawCode, customName = null) {
    const code = String(rawCode || "").trim().toUpperCase();
    if (code.length < 4) { toast("Enter a valid room code"); return; }
    if (customName) state.jam.name = customName;
    localStorage.setItem("em_jam_name", state.jam.name);
    leaveJamRoom({ silent: true });
    try {
      await calibrateClockOffset();
      const data = await fetch(`${fbBase()}/rooms/${code}.json`).then((r) => r.json());
      if (!data || (!data.hostId && !data.members && !data.track && !data.song && !data.playback)) { toast(`Room ${code} not found`); return; }
      const isHost = data.hostId === state.jam.clientId;
      const nowMs = serverNowMs();
      const myMember = { name: state.jam.name, role: isHost ? "host" : "listener", platform: "YTM", joinedAt: nowMs, lastSeen: nowMs };
      await fetch(`${fbBase()}/rooms/${code}/members/${state.jam.clientId}.json`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(myMember) });
      data.members = { ...(data.members || {}), [state.jam.clientId]: myMember };
      state.jam.roomCode = code; state.jam.hostId = data.hostId || data.host || ""; state.jam.role = isHost ? "host" : "listener";
      state.jam.mode = data.mode || "host"; state.jam.seq = Number(data.seq || 0);
      state.jam.roomDoc = data; state.jam.members = data.members; state.jam.lastEventAt = Date.now();
      openJamSSE(code); startJamLoops(code); syncJamUI(); applyIncomingJamRoom(data, true);
      toast(`Joined Jam Room ${code}`);
    } catch (err) { toast(`Join error: ${err.message}`); }
  }

  function openJamSSE(code) {
    if (state.jam.sse) { try { state.jam.sse.close(); } catch {} }
    try {
      const es = new EventSource(`${fbBase()}/rooms/${code}.json`);
      es.onopen = () => { state.jam.sseOk = true; };
      es.onerror = () => { state.jam.sseOk = false; };
      const onDelta = (evType) => (ev) => {
        state.jam.sseOk = true; state.jam.lastEventAt = Date.now();
        try { const m = JSON.parse(ev.data); if (m) { applyFirebaseDelta(evType, m.path || "/", m.data); applyIncomingJamRoom(state.jam.roomDoc, false); } } catch {}
      };
      es.addEventListener("put", onDelta("put")); es.addEventListener("patch", onDelta("patch"));
      state.jam.sse = es;
    } catch {}
  }

  function applyIncomingJamRoom(rawRoom, forceSync = false) {
    if (!rawRoom || !state.jam.roomCode) return;
    const norm = normalizeJamRoom(rawRoom); if (!norm) return;
    if (norm.hostId) state.jam.hostId = norm.hostId;
    state.jam.mode = norm.mode;
    if (norm.members && Object.keys(norm.members).length) state.jam.members = norm.members;
    syncJamUI();

    if (!forceSync && state.jam.role === "host" && state.jam.mode !== "collab") return;
    if (!forceSync && Date.now() < state.jam.suppressUntil) return;
    if (!forceSync && canControlJam() && norm.seq > 0 && norm.seq <= state.jam.seq) return;
    if (norm.seq > state.jam.seq) state.jam.seq = norm.seq;
    state.jam.target = norm;
    if (!norm.track) return;

    if (!state.track || !tracksMatch(state.track, norm.track)) { ensureJamTrackSynced(norm, forceSync); return; }

    const audio = $("audioEngine");
    const targetPos = computeLiveTargetPos();
    if (audio && audio.src) {
      if (forceSync || Math.abs(getCurrentTime() - targetPos) > HARD_DRIFT_SEC) {
        state.jam.lastHardSeekAt = Date.now();
        const dur = getDuration();
        if (dur > 1) { try { audio.currentTime = Math.min(targetPos, Math.max(0, dur - 0.4)); } catch {} }
      }
      if (norm.playing && audio.paused) { state.playing = true; syncPlayingUI(true); audio.play().catch(() => {}); }
      else if (!norm.playing && !audio.paused) { state.playing = false; syncPlayingUI(false); audio.pause(); }
    }
  }

  async function pushJamState() {
    if (!state.jam.roomCode || !canControlJam()) return;
    const nowMs = serverNowMs(), pos = getCurrentTime();
    state.jam.seq += 1; state.jam.suppressUntil = Date.now() + 900;
    const tObj = state.track ? { ...state.track, url: state.track.videoId ? `https://music.youtube.com/watch?v=${state.track.videoId}` : "", cover: state.track.art || "", thumbnail: state.track.art || "" } : null;
    const patch = {
      mode: state.jam.mode, seq: state.jam.seq, updatedAt: nowMs,
      track: tObj,
      playback: { playing: state.playing, isPlaying: state.playing, paused: !state.playing, position: pos, currentTime: pos, time: pos, updatedAt: nowMs, timestamp: nowMs, playbackRate: 1.0, track: tObj }
    };
    applyFirebaseDelta("patch", "/", patch);
    state.jam.target = normalizeJamRoom(state.jam.roomDoc);
    fetch(`${fbBase()}/rooms/${state.jam.roomCode}.json`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(patch) }).catch(() => {});
  }

  async function forceResyncJam() {
    if (!state.jam.roomCode) return;
    toast("Calibrating clock & syncing...");
    await calibrateClockOffset();
    try {
      const d = await fetch(`${fbBase()}/rooms/${state.jam.roomCode}.json`).then((r) => r.json());
      if (d && typeof d === "object") { state.jam.roomDoc = d; state.jam.lastNavKey = ""; applyIncomingJamRoom(d, true); }
      toast("Synced with Jam Room");
    } catch { toast("Re-sync failed"); }
  }

  function leaveJamRoom({ silent = false } = {}) {
    const prev = state.jam.roomCode, pname = state.jam.name;
    stopJamLoops();
    if (state.jam.sse) { try { state.jam.sse.close(); } catch {} state.jam.sse = null; }
    if (prev) fetch(`${fbBase()}/rooms/${prev}/members/${state.jam.clientId}.json`, { method: "DELETE" }).catch(() => {});
    state.jam.roomCode = ""; state.jam.hostId = ""; state.jam.role = "lobby"; state.jam.members = {};
    state.jam.roomDoc = null; state.jam.target = null; state.jam.lastNavKey = ""; state.lastMembersKey = "";
    const a = $("audioEngine"); if (a) a.playbackRate = SPEEDS[state.speedIdx];
    syncJamUI();
    if (!silent && prev) toast(`Left Jam Room ${prev}`, { undoLabel: "REJOIN", onUndo: () => joinJamRoom(prev, pname) });
  }

  function syncJamUI() {
    const inRoom = Boolean(state.jam.roomCode);
    const isHostOrCollab = inRoom && (state.jam.role === "host" || state.jam.mode === "collab");
    const roleText = !inRoom ? "LOBBY" : (state.jam.role === "host" ? "HOST" : (state.jam.mode === "collab" ? "COLLAB" : "LISTENER"));

    $("jamMainCard").classList.toggle("is-host", isHostOrCollab);
    $("jamMainCard").classList.toggle("is-listener", inRoom && !isHostOrCollab);
    $("jamRoleBadge").textContent = roleText;
    $("jamRoleBadge").className = "jam-role-badge " + (!inRoom ? "lobby" : (isHostOrCollab ? "host" : "listener"));

    const topPill = $("topJamPill");
    topPill.style.display = inRoom ? "inline-block" : "none";
    topPill.textContent = `${roleText} · ${state.jam.roomCode}`;
    topPill.className = "jam-pill-mini" + (inRoom && !isHostOrCollab ? " listener" : "");
    $("topJamResyncBtn").style.display = inRoom ? "inline-block" : "none";

    $("jamLobbyControls").style.display = inRoom ? "none" : "block";
    $("jamActiveControls").style.display = inRoom ? "block" : "none";
    $("jamActiveCode").textContent = state.jam.roomCode || "------";
    $("jamModeToggleBtn").textContent = `Mode: ${state.jam.mode === "collab" ? "Collab" : "Host-Only"}`;
    $("jamModeToggleBtn").style.display = state.jam.role === "host" ? "inline-block" : "none";

    const entries = Object.entries(state.jam.members || {}).filter(([, v]) => v != null);
    const mk = entries.map(([k, v]) => `${k}:${typeof v === "string" ? v : (v.name || "M")}:${typeof v === "object" ? (v.role || "") : ""}`).sort().join("|");
    if (mk !== state.lastMembersKey) {
      state.lastMembersKey = mk;
      $("jamMemberCount").textContent = String(entries.length);
      const list = $("jamMembersList"); list.innerHTML = "";
      if (!entries.length) list.innerHTML = `<div class="empty-state">Create or join a room to listen together.</div>`;
      else entries.forEach(([id, info]) => {
        const r = document.createElement("div"); r.className = "jam-member-row";
        const nm = typeof info === "string" ? info : (info.name || info.displayName || "Member");
        const isH = (typeof info === "object" && (info.role === "host" || info.isHost)) || id === state.jam.hostId;
        const plat = (typeof info === "object" && info.platform) ? ` (${info.platform})` : "";
        r.innerHTML = `<span>${esc(nm)}${esc(plat)}${id === state.jam.clientId ? " · You" : ""}</span><span class="jam-role-badge ${isH ? "host" : "listener"}">${isH ? "HOST" : "LISTENER"}</span>`;
        list.appendChild(r);
      });
    }
    if (window.EncoreStages && window.EncoreStages.syncFloatingJammer) window.EncoreStages.syncFloatingJammer(state.jam, roleText, isHostOrCollab);
  }

  // ==================== WRAPPED STATS ====================
  function getAccStats() {
    if (!state.profile || !state.profile.id) return null;
    if (!state.statsByAccount[state.profile.id]) state.statsByAccount[state.profile.id] = { totalSeconds: 0, totalStreams: 0, artists: {}, songs: {} };
    return state.statsByAccount[state.profile.id];
  }
  function saveStats() { localStorage.setItem("em_stats_accounts", JSON.stringify(state.statsByAccount)); }
  function recordStreamStat(t) {
    const acc = getAccStats(); if (!acc || !t) return;
    acc.totalStreams += 1;
    const ar = t.artist || "Unknown Artist";
    if (!acc.artists[ar]) acc.artists[ar] = { seconds: 0, streams: 0 };
    acc.artists[ar].streams += 1;
    const sk = t.videoId || t.id || t.title;
    if (!acc.songs[sk]) acc.songs[sk] = { title: t.title, artist: ar, seconds: 0, plays: 0 };
    acc.songs[sk].plays += 1;
    saveStats();
  }
  function flushListeningSeconds() {
    if (!state.playing || !state.track || !state.lastStatTick) return;
    const now = performance.now(), sec = (now - state.lastStatTick) / 1000;
    state.lastStatTick = now;
    if (sec <= 0 || sec > 120) return;
    const acc = getAccStats(); if (!acc) return;
    acc.totalSeconds += sec;
    const ar = state.track.artist || "Unknown Artist";
    if (!acc.artists[ar]) acc.artists[ar] = { seconds: 0, streams: 0 };
    acc.artists[ar].seconds += sec;
    const sk = state.track.videoId || state.track.id || state.track.title;
    if (!acc.songs[sk]) acc.songs[sk] = { title: state.track.title, artist: ar, seconds: 0, plays: 0 };
    acc.songs[sk].seconds += sec;
    saveStats();
  }
  function renderStatsView() {
    const ok = Boolean(state.profile && state.profile.id);
    $("statsGate").style.display = ok ? "none" : "flex";
    $("statsDashboard").style.display = ok ? "block" : "none";
    if (!ok) return;
    const acc = getAccStats();
    $("statsUserHeading").textContent = `${state.profile.name}'s Listening Stats`;
    $("statTotalMins").textContent = String(Math.round((acc.totalSeconds || 0) / 60));
    $("statTotalStreams").textContent = String(acc.totalStreams || 0);
    const artists = Object.entries(acc.artists || {}).sort((a, b) => (b[1].seconds || b[1].streams) - (a[1].seconds || a[1].streams));
    $("statTopArtistName").textContent = artists.length ? artists[0][0] : "—";
    $("statTopArtistMins").textContent = artists.length ? `${Math.max(1, Math.round(artists[0][1].seconds / 60))} mins · ${artists[0][1].streams} plays` : "0 mins";
    const aL = $("statTopArtistsList"); aL.innerHTML = "";
    const maxV = artists.length ? Math.max(1, artists[0][1].seconds || artists[0][1].streams) : 1;
    artists.slice(0, 6).forEach(([name, inf]) => {
      const pct = Math.max(8, Math.round(((inf.seconds || inf.streams) / maxV) * 100));
      const d = document.createElement("div"); d.className = "artist-bar-row";
      d.innerHTML = `<div class="artist-bar-head"><span>${esc(name)}</span><span class="tnum">${Math.round(inf.seconds / 60)}m · ${inf.streams}</span></div><div class="artist-bar-track"><div class="artist-bar-fill" style="width:${pct}%"></div></div>`;
      aL.appendChild(d);
    });
    const songs = Object.values(acc.songs || {}).sort((a, b) => (b.plays * 10 + b.seconds) - (a.plays * 10 + a.seconds));
    const sL = $("statTopSongsList"); sL.innerHTML = "";
    songs.slice(0, 8).forEach((s, i) => {
      const r = document.createElement("div"); r.className = "top-song-row";
      r.innerHTML = `<span><strong>#${i + 1}</strong> ${esc(s.title)} <small style="opacity:0.65">· ${esc(s.artist)}</small></span><span class="tnum">${s.plays}×</span>`;
      sL.appendChild(r);
    });
  }

  // ==================== YT-DLP STATUS CHECK ====================
  async function refreshYtDlpStatus() {
    try {
      const d = await fetch(`${apiBase()}/api/music/ytdlp-status`).then((r) => r.json());
      const pill = $("engineStatusPill"), txt = $("engineStatusText"), setTxt = $("settingsYtDlpVersion");
      if (d.installed) {
        if (pill) pill.classList.remove("warn");
        if (txt) txt.textContent = "INNERTUBE · WV2";
        if (setTxt) setTxt.textContent = `yt-dlp ${d.version || "ready"} (${state.ytdlpClient.toUpperCase()})`;
      } else {
        if (pill) pill.classList.remove("warn");
        if (txt) txt.textContent = "INNERTUBE · WV2";
        if (setTxt) setTxt.textContent = "Innertube 5-Client active (auto-downloads yt-dlp if needed)";
      }
    } catch {}
  }

  // ==================== CROSS-WINDOW DESKTOP MINI-WIDGETS SYNC (7 APK STYLES) ====================
  let widgetBc = null;
  try { widgetBc = new BroadcastChannel("encorehub_music_sync"); } catch {}
  let lastWidgetPostMs = 0;

  function handleWidgetCommand(cmd) {
    if (!cmd || !cmd.action) return;
    if (cmd.action === "toggle") togglePlay();
    else if (cmd.action === "next") nextTrack();
    else if (cmd.action === "prev") prevTrack();
    else if (cmd.action === "focus") { window.focus(); window.EncoreShell.switchWorkspace("music"); switchView("nowplaying"); }
  }
  if (widgetBc) widgetBc.onmessage = (e) => { if (e.data && e.data.type === "cmd") handleWidgetCommand(e.data.cmd); };

  function broadcastWidgetState(force = false) {
    const payload = {
      track: state.track,
      playing: state.playing,
      currentTime: getCurrentTime(),
      duration: getDuration(),
      domRgb: state.domRgb,
      vibRgb: state.vibRgb
    };
    if (widgetBc) { try { widgetBc.postMessage({ type: "state", payload }); } catch {} }
    const now = Date.now();
    if (state.widgetOpened && (force || now - lastWidgetPostMs > 2000)) {
      lastWidgetPostMs = now;
      fetch(`${apiBase()}/api/music/state`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then((r) => r.json()).then((res) => {
        if (res && res.command) handleWidgetCommand(res.command);
      }).catch(() => {});
    }
  }

  function scheduleAutoSaveCurrent(track) {
    clearTimeout(state.autoSaveTimer);
    if (!state.autoSaveOffline || !track || !track.videoId) return;
    if (state.offlineTracks.some((o) => o.videoId === track.videoId)) return;
    const snap = { ...track };
    state.autoSaveTimer = setTimeout(() => {
      if (!state.autoSaveOffline || !state.track || state.track.videoId !== snap.videoId) return;
      fetch(`${apiBase()}/api/music/download`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...snap, clientMode: state.ytdlpClient, cookieBrowser: state.ytdlpCookies })
      }).then((r) => r.json()).then((d) => {
        if (d && d.ok && !d.alreadyCached) loadOfflineLibrary();
      }).catch(() => {});
    }, 3000);
  }

  const WIDGET_STYLES = [
    { id: "popout",    name: "Pop-Out Card",         desc: "Warm rounded card with circular cover popping out the top & waveform pill" },
    { id: "vinyl",     name: "Vinyl Sleeve Peek",    desc: "Rounded cover on the left with grooved black vinyl disc peeking out right" },
    { id: "cassette",  name: "Cassette Tape Deck",   desc: "Translucent cassette shell with paper label, twin animated reels & keys" },
    { id: "tp7",       name: "Field Recorder TP-7",  desc: "Matte-slate industrial chassis with dark OLED readout & orange Play button" },
    { id: "crt",       name: "CRT Oscilloscope",     desc: "Phosphor-green (#39FF88) oscilloscope terminal with live animated waveform" },
    { id: "polaroid",  name: "Polaroid Instant Film",desc: "Off-white instant film frame with italic serif caption & dark pill controls" },
    { id: "dotmatrix", name: "Dot-Matrix Glyph Strip",desc: "Compact Nothing-style matte-black pill bar with red live indicator" }
  ];

  function renderWidgetsGallery() {
    const grid = $("widgetsGallery");
    if (!grid) return;
    grid.innerHTML = "";
    WIDGET_STYLES.forEach((w) => {
      const card = document.createElement("div");
      card.className = "wg-card";
      card.innerHTML = `
        <div class="wg-preview">
          <iframe src="widget.html?style=${w.id}&preview=1" style="width:360px;height:300px;border:none;transform:scale(0.56);transform-origin:center;pointer-events:none;background:transparent;"></iframe>
        </div>
        <div class="wg-foot">
          <div><div class="wg-name">${esc(w.name)}</div><div class="wg-desc">${esc(w.desc)}</div></div>
          <button class="btn-play btn-sm">Pop Out</button>
        </div>
      `;
      card.querySelector("button").onclick = async () => {
        state.widgetOpened = true;
        broadcastWidgetState(true);
        if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.open_widget === "function") {
          try {
            const ok = await window.pywebview.api.open_widget(w.id);
            if (ok) { toast(`Launched ${w.name} widget`); return; }
          } catch {}
        }
        try {
          const d = await fetch(`${apiBase()}/api/widget/open?style=${w.id}`).then((r) => r.json());
          if (d && d.ok) { toast(`Launched ${w.name} widget`); return; }
        } catch {}
        window.open(`/widget.html?style=${w.id}`, `encore_wg_${w.id}`, "width=360,height=320");
      };
      grid.appendChild(card);
    });
  }

  // ==================== ROUTER & INIT ====================
  function switchView(viewName) {
    state.view = viewName;
    document.querySelectorAll("#musicViews .mview").forEach((s) => s.classList.remove("active"));
    const target = $(`mview-${viewName}`);
    if (target) target.classList.add("active");
    document.querySelectorAll("#musicRailNav .rail-btn[data-mtab]").forEach((b) => b.classList.toggle("active", b.dataset.mtab === viewName));
    if (viewName === "library") loadOfflineLibrary();
    if (viewName === "stats") renderStatsView();
    if (viewName === "lyrics") renderShareCanvas();
    if (viewName === "widgets") renderWidgetsGallery();
  }

  function init() {
    const audio = $("audioEngine");
    audio.volume = state.volume;
    $("miniVolume").value = String(state.volume);

    audio.addEventListener("play", () => { state.playing = true; state.recoveringStream = false; state.switchingAudioSrc = false; state.lastStatTick = performance.now(); syncPlayingUI(true); broadcastWidgetState(true); if (state.track) scheduleAutoSaveCurrent(state.track); });
    audio.addEventListener("pause", () => { flushListeningSeconds(); state.playing = false; syncPlayingUI(false); broadcastWidgetState(true); });
    audio.addEventListener("ended", () => {
      flushListeningSeconds();
      if (!state.jam.roomCode || canControlJam()) nextTrack();
    });
    audio.addEventListener("loadedmetadata", () => updateProgressUI(audio.currentTime || 0, getDuration()));
    audio.addEventListener("timeupdate", () => { updateProgressUI(audio.currentTime || 0, getDuration()); broadcastWidgetState(false); });

    // Strict bounded mid-song recovery: max 2 attempts per track, 3.5s cooldown, ignores aborts & src swaps -> ZERO infinite loops!
    audio.addEventListener("error", () => {
      if (!state.track || state.switchingAudioSrc || state.recoveringStream) return;
      const errCode = audio.error ? audio.error.code : 0;
      if (errCode === 1) return; // MEDIA_ERR_ABORTED (normal when switching tracks or seeking)
      if (state.lastGoodTime < 2) return;
      const now = Date.now();
      if (now - state.lastRecoveryAt < 3500) return;
      if (state.recoveryCount >= 2) {
        state.playing = false;
        syncPlayingUI(false);
        $("npSourcePill").textContent = "STREAM INTERRUPTED";
        toast("Stream interrupted — tap Play or skip track");
        return;
      }
      state.recoveringStream = true;
      state.recoveryCount += 1;
      state.lastRecoveryAt = now;
      const resumePos = state.lastGoodTime || 0;
      toast("Switching to backup audio cache...");
      playTrack(state.track, {
        queueList: state.queue,
        manual: false,
        fromJam: Boolean(state.jam.roomCode && !canControlJam()),
        forceResolve: true,
        resumeAt: resumePos,
        autoPlay: true,
        isRecovery: true
      });
    });

    setInterval(() => { if (state.playing) flushListeningSeconds(); }, 10000);
    window.addEventListener("beforeunload", () => { flushListeningSeconds(); stopJamLoops(); if (state.jam.sse) state.jam.sse.close(); });

    $("musicRailNav").addEventListener("click", (e) => {
      const btn = e.target.closest("button"); if (!btn) return;
      if (btn.dataset.openStage && window.EncoreStages) { window.EncoreStages.open(btn.dataset.openStage); return; }
      if (btn.dataset.mtab) switchView(btn.dataset.mtab);
    });
    document.querySelectorAll("[data-open-stage]").forEach((b) => {
      b.onclick = () => { if (window.EncoreStages) window.EncoreStages.open(b.dataset.openStage); };
    });

    if ($("engineStatusPill")) $("engineStatusPill").onclick = () => $("settingsBtn").click();
    $("mRefreshHomeBtn").onclick = loadHomeFeed;
    $("mPlayAllTopBtn").onclick = () => { if (state.discoverTracks.length) playTrack(state.discoverTracks[0], { queueList: state.discoverTracks, manual: true }); };

    // Library Tabs & Playlist Importer
    document.querySelectorAll(".lib-tab-btn[data-libtab]").forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll(".lib-tab-btn[data-libtab]").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        state.libTab = b.dataset.libtab;
        state.activePlaylistId = null;
        renderLibraryList();
      };
    });
    if ($("libImportToggleBtn")) {
      $("libImportToggleBtn").onclick = () => {
        const panel = $("importPlaylistPanel");
        const show = panel.style.display === "none";
        panel.style.display = show ? "block" : "none";
        if (show) $("importPlaylistInput").focus();
      };
    }
    if ($("importPlaylistCancelBtn")) $("importPlaylistCancelBtn").onclick = () => { $("importPlaylistPanel").style.display = "none"; };
    if ($("importPlaylistSubmitBtn")) $("importPlaylistSubmitBtn").onclick = runPlaylistImport;
    if ($("importPlaylistInput")) $("importPlaylistInput").addEventListener("keydown", (e) => { if (e.key === "Enter") runPlaylistImport(); });
    const syncAutoSaveBtn = () => {
      const b = $("libAutoSaveBtn");
      if (!b) return;
      b.classList.toggle("active", state.autoSaveOffline);
      const t = $("libAutoSaveText");
      if (t) t.textContent = state.autoSaveOffline ? "Auto-Save: ON" : "Auto-Save: OFF";
      else b.textContent = state.autoSaveOffline ? "Auto-Save: ON" : "Auto-Save: OFF";
    };
    syncAutoSaveBtn();
    $("libAutoSaveBtn").onclick = () => {
      state.autoSaveOffline = !state.autoSaveOffline;
      localStorage.setItem("em_auto_save", String(state.autoSaveOffline));
      syncAutoSaveBtn();
      toast(state.autoSaveOffline ? "Auto-Save Offline Cache ON" : "Auto-Save Offline Cache OFF");
      if (state.autoSaveOffline && state.playing && state.track) scheduleAutoSaveCurrent(state.track);
    };
    $("libRefreshBtn").onclick = loadOfflineLibrary;

    // Search
    let searchTimer;
    $("musicSearchInput").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        clearTimeout(searchTimer);
        const q = $("musicSearchInput").value.trim();
        if (q) searchMusic(q, { saveHistory: true });
      }
    });
    $("musicSearchInput").addEventListener("input", (e) => {
      const q = e.target.value.trim();
      $("musicSearchClear").style.display = q ? "block" : "none";
      clearTimeout(searchTimer);
      if (!q) { $("musicSearchResultsWrap").style.display = "none"; $("musicDiscoverContent").style.display = "block"; return; }
      searchTimer = setTimeout(() => searchMusic(q, { saveHistory: false }), 360);
    });
    $("musicSearchClear").onclick = () => {
      $("musicSearchInput").value = ""; $("musicSearchClear").style.display = "none";
      $("musicSearchResultsWrap").style.display = "none"; $("musicDiscoverContent").style.display = "block";
    };
    $("musicCloseSearchBtn").onclick = () => $("musicSearchClear").click();

    // Now Playing & Mini-Player
    attachScrubber($("npWaveformBars"));
    attachScrubber($("miniProgressTrack"));
    $("npPlayBtn").onclick = () => togglePlay();
    $("npNextBtn").onclick = nextTrack;
    $("npPrevBtn").onclick = prevTrack;
    $("npLyricsBtn").onclick = () => switchView("lyrics");
    $("npJamBtn").onclick = () => switchView("jam");
    $("npFavBtn").onclick = toggleFavorite;
    $("npSpeedBtn").onclick = cycleSpeed;
    $("npSleepBtn").onclick = cycleSleepTimer;
    $("npDownloadBtn").onclick = () => downloadTrackOffline(state.track);

    $("miniPlayBtn").onclick = () => togglePlay();
    $("miniNextBtn").onclick = nextTrack;
    $("miniPrevBtn").onclick = prevTrack;
    $("miniTrackClick").onclick = () => { window.EncoreShell.switchWorkspace("music"); switchView("nowplaying"); };
    $("miniVolume").addEventListener("input", (e) => {
      state.volume = Number(e.target.value);
      audio.volume = state.volume;
      localStorage.setItem("em_vol", String(state.volume));
    });

    // Lyrics Controls
    $("lrcOffMinus").onclick = () => adjustLyricOffset(-0.5);
    $("lrcOffPlus").onclick = () => adjustLyricOffset(0.5);
    $("lrcNextSourceBtn").onclick = () => {
      if (!state.track) return;
      if (state.lyrics.source) state.lyricSkippedSources.push(state.lyrics.source.toLowerCase());
      else state.lyricSkippedSources = [];
      if (state.lyricSkippedSources.length >= 5) { state.lyricSkippedSources = []; toast("Reset lyrics source cycle"); }
      else toast("Trying next third-party lyrics source...");
      loadLyricsForTrack(state.track, { resetSkipped: false });
    };
    document.querySelectorAll(".lrc-tab").forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll(".lrc-tab").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        $("lyricsFollowPane").style.display = b.dataset.lrcmode === "follow" ? "block" : "none";
        $("lyricsSharePane").style.display = b.dataset.lrcmode === "share" ? "grid" : "none";
        if (b.dataset.lrcmode === "share") renderShareCanvas();
      };
    });
    document.querySelectorAll(".share-theme-btn").forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll(".share-theme-btn").forEach((x) => x.classList.remove("active"));
        b.classList.add("active"); state.shareTheme = b.dataset.stheme; renderShareCanvas();
      };
    });
    $("shareDownloadBtn").onclick = () => {
      const a = document.createElement("a");
      a.download = `Encoremusic_${(state.track?.title || "lyrics").replace(/[^a-z0-9]+/gi, "_")}.png`;
      a.href = $("shareCardCanvas").toDataURL("image/png");
      a.click(); toast("Downloaded 1080×1350 PNG");
    };
    $("shareCopyBtn").onclick = () => {
      $("shareCardCanvas").toBlob(async (blob) => {
        try { await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]); toast("Copied PNG to clipboard"); }
        catch { toast("Use Download 1080×1350 PNG"); }
      }, "image/png");
    };

    // Jam Controls
    $("jamNameInput").value = state.jam.name;
    $("jamCreateBtn").onclick = () => createJamRoom($("jamNameInput").value.trim() || "Encore");
    $("jamJoinBtn").onclick = () => joinJamRoom($("jamCodeInput").value, $("jamNameInput").value.trim() || "Encore");
    $("jamCopyCodeBtn").onclick = () => { if (state.jam.roomCode) { navigator.clipboard?.writeText(state.jam.roomCode).catch(() => {}); toast(`Copied ${state.jam.roomCode}`); } };
    $("jamModeToggleBtn").onclick = () => {
      if (state.jam.role !== "host") return;
      state.jam.mode = state.jam.mode === "host" ? "collab" : "host";
      syncJamUI(); pushJamState(); toast(`Mode: ${state.jam.mode === "collab" ? "Collab" : "Host-Only"}`);
    };
    $("jamResyncBtn").onclick = forceResyncJam;
    $("jamLeaveBtn").onclick = () => leaveJamRoom({ silent: false });
    $("topJamPill").onclick = () => switchView("jam");
    $("topJamResyncBtn").onclick = forceResyncJam;

    // Settings yt-dlp Update Button
    $("updateYtDlpBtn").onclick = async () => {
      const btn = $("updateYtDlpBtn");
      btn.disabled = true; btn.textContent = "Downloading...";
      try {
        const res = await fetch(`${apiBase()}/api/music/ytdlp-update`, { method: "POST" });
        const d = await res.json();
        if (!res.ok || !d.ok) throw new Error(d.error || "Update failed");
        toast(`yt-dlp updated to ${d.version || "latest"}!`);
        refreshYtDlpStatus();
      } catch (err) { toast(`Update error: ${err.message}`); }
      finally { btn.disabled = false; btn.textContent = "Update yt-dlp.exe"; }
    };

    // Stats Controls
    $("statsSignInBtn").onclick = () => {
      const name = $("statsProfileName").value.trim() || "Encore";
      const email = $("statsProfileEmail").value.trim();
      state.profile = { id: (email || name).toLowerCase().replace(/[^a-z0-9]+/g, "_"), name, email };
      localStorage.setItem("em_profile", JSON.stringify(state.profile));
      renderStatsView(); toast(`Welcome, ${name}`);
    };
    $("statsSignOutBtn").onclick = () => { state.profile = null; localStorage.removeItem("em_profile"); renderStatsView(); };
    $("statsResetBtn").onclick = () => {
      if (state.profile && window.confirm("Reset listening stats?")) {
        state.statsByAccount[state.profile.id] = { totalSeconds: 0, totalStreams: 0, artists: {}, songs: {} };
        saveStats(); renderStatsView(); toast("Stats reset");
      }
    };

    buildWaveformBars($("npWaveformBars"), "encore", 42);
    syncJamUI();
    refreshYtDlpStatus();
    loadHomeFeed();
    loadOfflineLibrary();
    if (window.EncoreStages && window.EncoreStages.init) window.EncoreStages.init();
  }

  window.EncoreMusic = {
    init, switchView, playTrack, togglePlay, pauseIfPlaying, nextTrack, prevTrack,
    seekRelative, seekToTime, attachScrubber, buildWaveformBars, fmtTime, artProxy,
    createJamRoom, joinJamRoom, forceResyncJam, leaveJamRoom,
    getState: () => ({
      track: state.track, playing: state.playing, queue: state.queue,
      queueIdx: state.queueIdx, lyrics: state.lyrics, activeLyricIdx: state.activeLyricIdx, jam: state.jam
    }),
    populateSettings: () => {
      $("firebaseUrlInput").value = state.firebaseUrl;
      $("ytdlpClientSelect").value = state.ytdlpClient;
      $("ytdlpCookiesSelect").value = state.ytdlpCookies;
      refreshYtDlpStatus();
    },
    saveSettings: () => {
      const fb = $("firebaseUrlInput").value.trim();
      state.firebaseUrl = fb || DEFAULT_FIREBASE_URL;
      state.ytdlpClient = $("ytdlpClientSelect").value || "auto";
      state.ytdlpCookies = $("ytdlpCookiesSelect").value || "none";
      localStorage.setItem("em_firebase_url", state.firebaseUrl);
      localStorage.setItem("em_ytdlp_client", state.ytdlpClient);
      localStorage.setItem("em_ytdlp_cookies", state.ytdlpCookies);
      refreshYtDlpStatus();
    }
  };

  window.addEventListener("DOMContentLoaded", init);
})();
