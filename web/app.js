(() => {
      jamSkipDebounceTimer = null;
      if (!jam.ws || jam.ws.readyState !== WebSocket.OPEN) return;
      if (gen < jamLatestSeenGen) return;
      jamSend({
        type: "track_change",
        gen,
        trackGen: gen,
        track,
        queueIndex,
        position,
        isPlaying: !audio.paused,
      });
    }, 240);
  }

  function isStaleJamGen(msg) {
    const g = Number((msg && (msg.gen ?? msg.trackGen)) || 0);
    if (!g) return false;
    if (g < jamLatestSeenGen) return true;
    jamLatestSeenGen = Math.max(jamLatestSeenGen, g);
    return false;
  }

(() => {
  const audioA = document.getElementById("audio-el-a");
  const audioB = document.getElementById("audio-el-b");
  let audio = audioA;
  let preloadAudio = audioB;
  let currentVolume = 0.85;
  let preloadedVideoId = null;
  let preloadedUrl = null;
  let preloadedCacheMode = false;
  let activeCacheFallbackUsed = false;
  let wantPlaying = false;
  let playRequestId = 0;
  let stallTimer = null;
  let isBuffering = false;
  const cacheOnlyIds = new Set();
  const hoverTimers = new WeakMap();
  const prefetchedAt = new Map();

  const state = {
    queue: [],
    originalQueue: [],
    playedIds: [],
    index: -1,
    isPlaying: false,
    shuffle: localStorage.getItem("bitu_shuffle") === "1",
    repeat: "off", // off | all | one
    view: "poster", // poster | stage | vinyl | deck
    contextTitle: "YouTube Music · Quick Picks",
    lyrics: { synced: [], plain: "", source: "" },
    sponsorSegments: [],
    skippedSet: new Set(),
    adblock: { enabled: true, skip_non_music: true, ads_blocked: 0, segments_skipped: 0 },
    library: { liked: [], playlists: [] },
    downloads: {
      settings: { download_dir: "", download_format: "best", ffmpeg_available: false },
      active: [],
      list: [],
    },
    isCloud: false,
    auth: { authenticated: false, source: "none", label: "YT Login" },
    account: { authenticated: false, user: null, token: localStorage.getItem("bitu_acct_token") || "", clientId: "", friends: [], lastOverlap: null },
    searchFilter: "songs",
    drawerMode: null,
  };

  const WAVE_BARS = 48;
  const waveHeights = Array.from({ length: WAVE_BARS }, (_, i) => {
    const v = Math.sin(i * 0.55) * 0.35 + Math.cos(i * 1.3) * 0.28 + 0.52;
    return Math.max(18, Math.min(96, Math.round(v * 82)));
  });

  const $ = (id) => document.getElementById(id);

  function fmtTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  function fmtSize(bytes) {
    if (!bytes || bytes <= 0) return "";
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), 2500);
  }

  function currentTrack() {
    return state.queue[state.index] || null;
  }

  // ---------------- Artist-Aware Balanced Shuffle Engine ----------------
  function extractArtists(track) {
    const raw = String((track && track.artist) || "").trim();
    const vid = (track && track.videoId) || Math.random().toString(36).slice(2, 8);
    if (!raw) return { primary: `unknown:${vid}`, all: [`unknown:${vid}`] };

    // Strip YouTube auto-generated suffixes like " - Topic", "VEVO", "Official"
    const cleaned = raw
      .toLowerCase()
      .replace(/\s*-\s*topic\b/g, "")
      .replace(/\bvevo\b/g, "")
      .replace(/\bofficial\s*(?:channel|music|audio)?\b/g, "")
      .trim();

    // Split primary + featured / collaborator credits so shared artists aren't back-to-back
    const parts = cleaned
      .split(/\s*(?:,|;|&|•|·|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\bx\b)\s*/i)
      .map((s) => s.replace(/^[\s"'()\[\]-]+|[\s"'()\[\]-]+$/g, "").trim())
      .filter((s) => s && s !== "youtube music" && s !== "various artists" && s !== "unknown");

    const unique = Array.from(new Set(parts));
    if (!unique.length) return { primary: `unknown:${vid}`, all: [`unknown:${vid}`] };
    return { primary: unique[0], all: unique };
  }

  function fyShuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = a[i];
      a[i] = a[j];
      a[j] = tmp;
    }
    return a;
  }

  function artistSpreadShuffle(tracks, anchorTrack = null, recentIds = []) {
    if (!Array.isArray(tracks) || tracks.length <= 1) return (tracks || []).slice();

    const recentSet = new Set(recentIds.slice(-40));
    const metaMap = new Map();
    const buckets = new Map();

    // Phase 1: Group tracks strictly by primary artist (never by song name)
    for (const t of tracks) {
      const meta = extractArtists(t);
      metaMap.set(t, meta);
      if (!buckets.has(meta.primary)) buckets.set(meta.primary, []);
      buckets.get(meta.primary).push(t);
    }

    // Phase 2: Balanced virtual-slot placement (Martin Fiedler style) with random phase per artist
    const slotted = [];
    for (const [, bucket] of buckets.entries()) {
      const fresh = fyShuffle(bucket.filter((t) => !recentSet.has(t.videoId)));
      const stale = fyShuffle(bucket.filter((t) => recentSet.has(t.videoId)));
      const ordered = fresh.concat(stale);

      const k = ordered.length;
      const phase = Math.random();
      for (let j = 0; j < k; j++) {
        const jitter = (Math.random() - 0.5) * (0.36 / k);
        const slot = (j + phase * 0.85) / k + jitter;
        slotted.push({ track: ordered[j], slot });
      }
    }
    slotted.sort((a, b) => a.slot - b.slot);

    // Phase 3: Local sliding-window de-clumping (separates primary & featured/collab artists)
    const pool = slotted.map((x) => x.track);
    const result = [];
    const anchorMeta = anchorTrack ? extractArtists(anchorTrack) : null;

    function conflictScore(candMeta, prevMetas) {
      let score = 0;
      const weights = [
        { p: 1000, s: 450 }, // distance 1 (back-to-back)
        { p: 150, s: 75 },   // distance 2
        { p: 36, s: 18 },    // distance 3
      ];
      for (let d = 0; d < weights.length && d < prevMetas.length; d++) {
        const pm = prevMetas[d];
        if (!pm) continue;
        if (candMeta.primary === pm.primary) {
          score += weights[d].p;
        } else {
          const sharesAny = candMeta.all.some((a) => pm.all.includes(a));
          if (sharesAny) score += weights[d].s;
        }
      }
      return score;
    }

    while (pool.length > 0) {
      const prevMetas = [];
      for (let back = 1; back <= 3; back++) {
        if (result.length - back >= 0) {
          prevMetas.push(metaMap.get(result[result.length - back]));
        } else if (back === result.length + 1 && anchorMeta) {
          prevMetas.push(anchorMeta);
        }
      }

      let bestIdx = 0;
      let bestTotal = Infinity;
      const firstScore = conflictScore(metaMap.get(pool[0]), prevMetas);
      if (firstScore === 0) {
        bestIdx = 0;
      } else {
        for (let i = 0; i < pool.length; i++) {
          const cScore = conflictScore(metaMap.get(pool[i]), prevMetas);
          // Slight positional tie-breaker preserves global balanced spread
          const total = cScore + i * 0.75;
          if (total < bestTotal) {
            bestTotal = total;
            bestIdx = i;
            if (cScore === 0) break;
          }
        }
      }
      result.push(pool.splice(bestIdx, 1)[0]);
    }

    return result;
  }

  function computeArtistShuffleStats(tracks) {
    if (!Array.isArray(tracks) || !tracks.length) {
      return { uniqueArtists: 0, backToBack: 0, maxRun: 0 };
    }
    const artistSet = new Set();
    let backToBack = 0;
    let maxRun = 1;
    let curRun = 1;
    let prevMeta = null;

    for (const t of tracks) {
      const m = extractArtists(t);
      if (!m.primary.startsWith("unknown:")) artistSet.add(m.primary);
      if (prevMeta) {
        if (m.primary === prevMeta.primary) {
          backToBack++;
          curRun++;
          if (curRun > maxRun) maxRun = curRun;
        } else {
          curRun = 1;
        }
      }
      prevMeta = m;
    }
    return { uniqueArtists: artistSet.size || tracks.length, backToBack, maxRun };
  }

  function recordPlayedTrack(track) {
    if (!track || !track.videoId) return;
    state.playedIds = state.playedIds.filter((id) => id !== track.videoId);
    state.playedIds.push(track.videoId);
    if (state.playedIds.length > 50) state.playedIds.shift();
  }

  function setQueue(rawTracks, startIdx = 0, ctxTitle = null) {
    const list = (rawTracks || []).slice();
    state.originalQueue = list.slice();
    if (ctxTitle !== null) state.contextTitle = ctxTitle;

    if (!list.length) {
      state.queue = [];
      state.index = -1;
      return;
    }
    const clamped = Math.max(0, Math.min(startIdx, list.length - 1));
    if (state.shuffle && list.length > 1) {
      const anchor = list[clamped];
      const rest = list.slice(0, clamped).concat(list.slice(clamped + 1));
      state.queue = [anchor].concat(artistSpreadShuffle(rest, anchor, state.playedIds));
      state.index = 0;
    } else {
      state.queue = list.slice();
      state.index = clamped;
    }
  }

  function syncShuffleRepeatUI() {
    document.querySelectorAll("#dock-shuffle, #deck-shuffle").forEach((el) => {
      if (!el) return;
      el.classList.toggle("active", state.shuffle);
      el.setAttribute("aria-pressed", String(state.shuffle));
    });
    const repTitle = `Repeat: ${state.repeat.toUpperCase()}`;
    document.querySelectorAll("#dock-repeat, #deck-repeat").forEach((el) => {
      if (!el) return;
      el.classList.toggle("active", state.repeat !== "off");
      el.title = repTitle;
    });
    const repOne = $("dock-repeat-one");
    if (repOne) repOne.classList.toggle("hidden", state.repeat !== "one");
  }

  function applyShuffleState(enabled, forceReshuffle = false) {
    const turningOn = enabled && !state.shuffle;
    state.shuffle = !!enabled;
    localStorage.setItem("bitu_shuffle", state.shuffle ? "1" : "0");

    const cur = currentTrack();
    if (state.queue.length > 1) {
      if (state.shuffle && (turningOn || forceReshuffle)) {
        if (!state.originalQueue.length) state.originalQueue = state.queue.slice();
        const pool = cur ? state.queue.filter((_, i) => i !== state.index) : state.queue.slice();
        const spread = artistSpreadShuffle(pool, cur, state.playedIds);
        state.queue = cur ? [cur].concat(spread) : spread;
        state.index = 0;
        const stats = computeArtistShuffleStats(state.queue);
        toast(
          stats.backToBack === 0
            ? `Artist Shuffle ON · ${stats.uniqueArtists} artists spaced`
            : `Artist Shuffle ON · ${stats.uniqueArtists} artists (${stats.backToBack} close)`
        );
      } else if (!state.shuffle && state.originalQueue.length) {
        // Restore original order keeping any dynamically extended tracks at the end
        const base = state.originalQueue.slice();
        const baseIds = new Set(base.map((t) => t.videoId));
        for (const t of state.queue) {
          if (!baseIds.has(t.videoId)) base.push(t);
        }
        state.queue = base;
        if (cur) {
          const restoredIdx = state.queue.findIndex((t) => t.videoId === cur.videoId);
          state.index = restoredIdx >= 0 ? restoredIdx : 0;
        }
        toast("Artist Shuffle OFF · Original order restored");
      } else {
        toast(state.shuffle ? "Artist Shuffle ON" : "Artist Shuffle OFF");
      }
    } else {
      toast(state.shuffle ? "Artist Shuffle ON" : "Artist Shuffle OFF");
    }

    syncShuffleRepeatUI();
    renderPosterView();
    renderCoverFlow();
    renderDeckUpNext();
    if (state.drawerMode === "queue") renderQueueDrawer();
    preloadedVideoId = null;
    prefetchUpcoming();
    broadcastJamState();
  }

  function reshuffleQueueNow() {
    if (state.queue.length <= 1) return toast("Need at least 2 tracks to shuffle");
    applyShuffleState(true, true);
  }


  function isDownloaded(videoId) {
    return state.downloads.list.some((d) => d.videoId === videoId && d.exists);
  }

  function isDownloading(videoId) {
    return state.downloads.active.some(
      (j) => j.videoId === videoId && ["queued", "downloading", "processing"].includes(j.status)
    );
  }

  // ---------------- Dynamic Ambient Color Extraction ----------------
  function applyAmbientFromArt(url) {
    const bgImg = $("ambient-img");
    bgImg.style.backgroundImage = `url("${url}")`;

    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const c = document.createElement("canvas");
        c.width = 24;
        c.height = 24;
        const ctx = c.getContext("2d");
        ctx.drawImage(img, 0, 0, 24, 24);
        const d = ctx.getImageData(0, 0, 24, 24).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < d.length; i += 4) {
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          if (lum > 35 && lum < 235) {
            r += d[i]; g += d[i + 1]; b += d[i + 2]; n++;
          }
        }
        if (n > 0) {
          r = Math.round(r / n);
          g = Math.round(g / n);
          b = Math.round(b / n);
          document.documentElement.style.setProperty("--accent-rgb", `${r}, ${g}, ${b}`);
          document.documentElement.style.setProperty("--accent", `rgb(${r}, ${g}, ${b})`);
        }
      } catch (_) {}
    };
    img.src = url;
  }

  // ---------------- Build Waveform Scrubber ----------------
  function initWaveform() {
    const wrap = $("deck-waveform");
    wrap.innerHTML = "";
    waveHeights.forEach((h, i) => {
      const bar = document.createElement("div");
      bar.className = "wbar";
      bar.style.height = `${h}%`;
      bar.dataset.idx = i;
      wrap.appendChild(bar);
    });
    wrap.addEventListener("click", (e) => {
      const rect = wrap.getBoundingClientRect();
      const pct = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      seekToPct(pct);
    });
  }

  function updateWaveform(pct) {
    const bars = $("deck-waveform").children;
    const filled = Math.round(pct * bars.length);
    for (let i = 0; i < bars.length; i++) {
      bars[i].classList.toggle("played", i < filled);
    }
  }


  // ---------------- Render Editorial Poster Theme ----------------
  function renderPosterView() {
    const t = currentTrack();
    const countEl = $("poster-count-label");
    if (countEl) countEl.textContent = `${state.queue.length} TRACKS IN QUEUE`;
    if (!t) return;

    const featImg = $("poster-feat-img");
    if (featImg) featImg.src = t.thumbnail;
    const featTitle = $("poster-feat-title");
    if (featTitle) featTitle.textContent = t.title;
    const featArtist = $("poster-feat-artist");
    if (featArtist) featArtist.textContent = t.artist;
    const cta = $("poster-feat-cta");
    if (cta) cta.textContent = state.isPlaying ? "PAUSE ↗" : "PLAY ↗";

    const leftBox = $("poster-flank-left");
    const rightBox = $("poster-flank-right");
    if (!leftBox || !rightBox) return;
    leftBox.innerHTML = "";
    rightBox.innerHTML = "";

    const makeStrip = (track, idx) => {
      const el = document.createElement("div");
      el.className = "poster-strip";
      el.title = `${track.title} — ${track.artist}`;
      el.innerHTML = `
        <img src="${track.thumbnail}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" />
        <div class="poster-strip-title">${escapeHtml(track.title)}</div>
      `;
      el.addEventListener("click", () => playIndex(idx, true));
      bindHoverPrefetch(el, track);
      return el;
    };

    const len = state.queue.length;
    if (len > 1) {
      const maxPerSide = Math.min(5, Math.floor((len - 1) / 2));
      const leftCount = maxPerSide;
      const rightCount = Math.min(5, len - 1 - leftCount);

      for (let d = leftCount; d >= 1; d--) {
        const idx = (state.index - d + len) % len;
        const strip = makeStrip(state.queue[idx], idx);
        strip.dataset.dist = String(d);
        leftBox.appendChild(strip);
      }
      for (let d = 1; d <= rightCount; d++) {
        const idx = (state.index + d) % len;
        const strip = makeStrip(state.queue[idx], idx);
        strip.dataset.dist = String(d);
        rightBox.appendChild(strip);
      }
    }
  }

  // ---------------- Render 3D Cover Flow Stage ----------------
  function renderCoverFlow() {
    const trackEl = $("coverflow-track");
    trackEl.innerHTML = "";
    state.queue.forEach((t, i) => {
      const diff = i - state.index;
      if (Math.abs(diff) > 3) return;
      const card = document.createElement("div");
      card.className = "cf-card";
      card.dataset.pos = Math.abs(diff) <= 2 ? String(diff) : "hidden";
      card.innerHTML = `
        <img src="${t.thumbnail}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" />
        <div class="cf-card-foot">
          <div class="cf-card-title">${escapeHtml(t.title)}</div>
          <div class="cf-card-artist">${escapeHtml(t.artist)}</div>
        </div>
      `;
      card.addEventListener("click", () => {
        if (i === state.index) togglePlay();
        else playIndex(i);
      });
      bindHoverPrefetch(card, t);
      trackEl.appendChild(card);
    });
  }

  // ---------------- Render Deck Up Next Strip ----------------
  function renderDeckUpNext() {
    const strip = $("deck-upnext-strip");
    strip.innerHTML = "";
    let totalSec = 0;
    state.queue.forEach((t, i) => {
      totalSec += t.duration || 200;
      const img = document.createElement("img");
      img.className = "upnext-thumb" + (i === state.index ? " active" : "");
      img.src = t.thumbnail;
      img.title = `${t.title} — ${t.artist}`;
      img.addEventListener("click", () => playIndex(i));
      bindHoverPrefetch(img, t);
      strip.appendChild(img);
    });
    const mins = Math.max(1, Math.round(totalSec / 60));
    $("deck-queue-meta").textContent = `${state.queue.length} tracks · ${mins} min`;
  }

  function updateDownloadButtonUI() {
    const t = currentTrack();
    const btn = $("btn-dl-track");
    if (!btn) return;
    const done = t ? isDownloaded(t.videoId) : false;
    const busy = t ? isDownloading(t.videoId) : false;
    btn.classList.toggle("downloaded", done);
    btn.classList.toggle("downloading", busy);
    btn.querySelector(".ico-dl").classList.toggle("hidden", done);
    btn.querySelector(".ico-dl-done").classList.toggle("hidden", !done);
    btn.title = done ? "Downloaded Locally (Saved on Disk)" : (busy ? "Downloading..." : "Download Track Locally");

    const activeCount = state.downloads.active.filter((j) =>
      ["queued", "downloading", "processing"].includes(j.status)
    ).length;
    const dlBadge = $("downloads-pill-label");
    if (dlBadge) {
      dlBadge.textContent = activeCount > 0 ? String(activeCount) : "";
      dlBadge.classList.toggle("hidden", activeCount <= 0);
    }
  }

  // ---------------- Sync All 3 Views with Current Track ----------------
  function updateTrackUI() {
    const t = currentTrack();
    if (!t) return;

    applyAmbientFromArt(t.thumbnail);

    $("dock-thumb").src = t.thumbnail;
    $("dock-title").textContent = t.title;
    $("dock-artist").textContent = t.artist;

    $("vinyl-year").textContent = t.year || "2026";
    $("vinyl-artist-big").textContent = (t.artist || "YT MUSIC").split(",")[0];
    $("vinyl-album-sub").textContent = t.album ? t.album.toUpperCase() : "YOUTUBE MUSIC · AD-FREE";
    $("vinyl-poster-img").src = t.thumbnail;
    $("vinyl-label-img").src = t.thumbnail;
    $("vinyl-track-title").textContent = t.title;
    $("vinyl-track-artist").textContent = t.artist;
    $("mini-thumb").src = t.thumbnail;
    $("mini-title").textContent = `${t.title} · ${t.artist}`;

    $("deck-context").textContent = `Now playing · ${state.contextTitle}`;
    $("deck-art").src = t.thumbnail;
    $("deck-title").textContent = t.title;
    $("deck-artist").textContent = t.artist;

    const isLiked = state.library.liked.some((x) => x.videoId === t.videoId);
    $("btn-like").classList.toggle("liked", isLiked);
    updateDownloadButtonUI();

    renderPosterView();
    renderCoverFlow();
    renderDeckUpNext();
    if (state.drawerMode === "queue") renderQueueDrawer();
  }

  function updatePlayStateUI() {
    const playing = state.isPlaying;
    document.querySelectorAll(".ico-play").forEach((el) => el.classList.toggle("hidden", playing));
    document.querySelectorAll(".ico-pause").forEach((el) => el.classList.toggle("hidden", !playing));
    $("dock-eq").classList.toggle("paused", !playing);
    $("vinyl-disc").classList.toggle("spinning", playing);
    const pCta = $("poster-feat-cta");
    if (pCta) {
      pCta.textContent = isBuffering ? "LOADING…" : (playing ? "PAUSE ↗" : "PLAY ↗");
    }
  }


  function clearStallWatchdog() {
    if (stallTimer) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  }

  function streamUrlFor(track, forceCache = false) {
    if (!track || !track.videoId) return "";
    if (isDownloaded(track.videoId)) {
      return `/api/downloads/file/${encodeURIComponent(track.videoId)}`;
    }
    const useCache = forceCache || (!state.isCloud && cacheOnlyIds.has(track.videoId));
    return useCache
      ? `/api/stream/${encodeURIComponent(track.videoId)}?cache=1`
      : `/api/stream/${encodeURIComponent(track.videoId)}`;
  }

  function prefetchTrack(t, warmFile = true) {
    if (!t || !t.videoId || isDownloaded(t.videoId)) return;
    const key = `${t.videoId}:${warmFile ? 1 : 0}`;
    const lastTs = prefetchedAt.get(key) || 0;
    if (Date.now() - lastTs < 60000) return;
    prefetchedAt.set(key, Date.now());
    const qs = warmFile ? "?warm_file=1" : "?warm_file=0";
    fetch(`/api/prefetch/${encodeURIComponent(t.videoId)}${qs}`, { method: "POST" }).catch(() => {});
  }

  function bindHoverPrefetch(el, track) {
    if (!el || !track || !track.videoId || isDownloaded(track.videoId)) return;
    el.addEventListener("mouseenter", () => {
      const prev = hoverTimers.get(el);
      if (prev) clearTimeout(prev);
      // Warm URL quickly on 150ms hover (zero heavy bandwidth waste on accidental fly-overs)
      hoverTimers.set(el, setTimeout(() => prefetchTrack(track, false), 150));
    });
    el.addEventListener("mouseleave", () => {
      const prev = hoverTimers.get(el);
      if (prev) {
        clearTimeout(prev);
        hoverTimers.delete(el);
      }
    });
  }

  function syncPreloadedNext() {
    const nextIdx = state.index + 1 < state.queue.length
      ? state.index + 1
      : (state.repeat === "all" && state.queue.length > 1 ? 0 : -1);
    const nextTrackObj = nextIdx >= 0 ? state.queue[nextIdx] : null;
    if (!nextTrackObj || !nextTrackObj.videoId) {
      preloadedVideoId = null;
      preloadedUrl = null;
      return;
    }
    const targetUrl = streamUrlFor(nextTrackObj, false);
    if (preloadedVideoId === nextTrackObj.videoId && preloadedUrl === targetUrl && !preloadAudio.error) return;
    preloadedVideoId = nextTrackObj.videoId;
    preloadedUrl = targetUrl;
    preloadedCacheMode = targetUrl.includes("cache=1");
    preloadAudio.pause();
    preloadAudio.preload = "auto";
    preloadAudio.volume = currentVolume;
    preloadAudio.src = targetUrl;
    preloadAudio.load();
  }

  function prefetchUpcoming() {
    if (state.index + 1 < state.queue.length) prefetchTrack(state.queue[state.index + 1], true);
    if (state.index + 2 < state.queue.length) prefetchTrack(state.queue[state.index + 2], false);
    syncPreloadedNext();
  }

  function escalateToCachePlayback(track, resumeAt = 0, reason = "fallback") {
    if (!track || state.isCloud || isDownloaded(track.videoId)) return false;
    if (activeCacheFallbackUsed) return false;
    activeCacheFallbackUsed = true;
    cacheOnlyIds.add(track.videoId);
    console.warn(`[stream] Escalating ${track.videoId} to yt-dlp cache mode (${reason})`);
    if (jam.connected) {
      jam.syncStatus = "degraded";
      updateJamPill();
      jamSend({ type: "client_telemetry", rttMs: jam.rttMs, status: "degraded" });
    }
    isBuffering = true;
    updatePlayStateUI();
    clearStallWatchdog();
    const myReq = ++playRequestId;
    const targetUrl = streamUrlFor(track, true);
    audio.pause();
    audio.src = targetUrl;
    audio.load();
    if (resumeAt > 0.5) {
      audio.addEventListener("loadedmetadata", () => {
        if (playRequestId !== myReq) return;
        try { audio.currentTime = resumeAt; } catch (_) {}
      }, { once: true });
    }
    if (wantPlaying) {
      audio.play()
        .then(() => {
          if (playRequestId !== myReq) return;
          state.isPlaying = true;
          updatePlayStateUI();
        })
        .catch((err) => {
          if (playRequestId !== myReq || err?.name === "AbortError") return;
          console.error("[stream] Cache playback play() failed:", err);
          state.isPlaying = false;
          isBuffering = false;
          updatePlayStateUI();
        });
    }
    return true;
  }

  function armStallWatchdog(track, reqId) {
    clearStallWatchdog();
    if (state.isCloud || isDownloaded(track.videoId) || activeCacheFallbackUsed) return;
    stallTimer = setTimeout(() => {
      if (playRequestId !== reqId || !wantPlaying) return;
      if (audio.readyState < 2 && (audio.currentTime || 0) < 0.1) {
        escalateToCachePlayback(track, 0, "stall-timeout-6s");
      }
    }, 6000);
  }

  // ---------------- Playback Engine (Dual <audio> Gapless + Disk-Cache + Auto yt-dlp Fallback) ----------------
  async function playIndex(idx, autoplay = true, skipJamEmit = false) {
    if (idx < 0 || idx >= state.queue.length) return;
    if (!skipJamEmit && jam.connected && jam.syncLock) {
      toast("Syncing room… wait a moment");
      return;
    }
    const useStrictJamBarrier = !skipJamEmit && jam.connected && jam.participants.length > 1 && autoplay;
    if (useStrictJamBarrier) {
      autoplay = false;
      setJamSyncLock(true, "Syncing laptops…");
    }
    const reqId = ++playRequestId;
    clearStallWatchdog();

    state.index = idx;
    state.skippedSet.clear();
    state.sponsorSegments = [];
    const t = currentTrack();
    recordPlayedTrack(t);
    recordPlayToCloud(t);
    wantPlaying = !!autoplay;
    isBuffering = !!autoplay;

    updateTrackUI();

    const targetUrl = streamUrlFor(t, false);
    // CRITICAL FIX: Only swap standby element if it actually has decoded audio frames & NO error!
    const canSwap = (
      t.videoId === preloadedVideoId
      && preloadAudio.getAttribute("src")
      && !preloadAudio.error
      && preloadAudio.readyState >= 2
    );

    if (canSwap) {
      const oldAudio = audio;
      oldAudio.pause();
      try { oldAudio.currentTime = 0; } catch (_) {}

      audio = preloadAudio;
      preloadAudio = oldAudio;
      activeCacheFallbackUsed = preloadedCacheMode || isDownloaded(t.videoId) || state.isCloud;
      preloadedVideoId = null;
      preloadedUrl = null;
      preloadedCacheMode = false;

      audio.volume = currentVolume;
      if (audio.currentTime > 0.2) {
        try { audio.currentTime = 0; } catch (_) {}
      }
      isBuffering = false;
    } else {
      activeCacheFallbackUsed = isDownloaded(t.videoId) || state.isCloud || cacheOnlyIds.has(t.videoId);
      audio.pause();
      audio.volume = currentVolume;
      audio.src = targetUrl;
      audio.load();
    }

    if (autoplay) {
      armStallWatchdog(t, reqId);
      try {
        await audio.play();
        if (reqId !== playRequestId) return;
        state.isPlaying = true;
        if (audio.readyState >= 2) {
          isBuffering = false;
          clearStallWatchdog();
        }
      } catch (err) {
        if (reqId !== playRequestId) return;
        if (err && err.name === "AbortError") return;
        console.warn("[stream] play() rejected:", err);
        if (!activeCacheFallbackUsed && !state.isCloud && !isDownloaded(t.videoId)) {
          escalateToCachePlayback(t, 0, err?.name || "play-rejected");
          return;
        }
        state.isPlaying = false;
        isBuffering = false;
      }
    } else {
      state.isPlaying = false;
      isBuffering = false;
    }

    updatePlayStateUI();
    pushStateToBackend();
    if (!skipJamEmit) emitJamPlayback('track');

    // Warm full file on disk for next track so Next/Skip is ~1-5ms
    if (state.index + 1 < state.queue.length) prefetchTrack(state.queue[state.index + 1], true);
    if (state.index + 2 < state.queue.length) prefetchTrack(state.queue[state.index + 2], false);
    if (!autoplay) syncPreloadedNext();

    fetchLyrics(t);
    fetchSponsorBlock(t.videoId);
    if (t.artistId) fetchArtistBio(t.artistId);
    refreshAdblockStats();

    if (state.queue.length - state.index <= 2 && state.contextTitle !== "Local Downloads") {
      extendQueueFromYTM(t.videoId);
    }
  }

  function togglePlay() {
    if (!currentTrack()) return;
    if (audio.paused) {
      wantPlaying = true;
      const t = currentTrack();
      const myReq = ++playRequestId;
      if (!audio.getAttribute("src")) {
        playIndex(state.index, true);
        return;
      }
      if (audio.error) {
        activeCacheFallbackUsed = false;
        escalateToCachePlayback(t, 0, "retry-after-error");
        return;
      }
      audio.play()
        .then(() => {
          if (myReq !== playRequestId) return;
          state.isPlaying = true;
          updatePlayStateUI();
        })
        .catch((err) => {
          if (myReq !== playRequestId || err?.name === "AbortError") return;
          console.warn("[stream] togglePlay failed:", err);
          if (!escalateToCachePlayback(t, 0, "toggle-retry")) {
            state.isPlaying = false;
            wantPlaying = false;
            updatePlayStateUI();
          }
        });
      state.isPlaying = true;
    } else {
      wantPlaying = false;
      isBuffering = false;
      clearStallWatchdog();
      audio.pause();
      state.isPlaying = false;
    }
    updatePlayStateUI();
    pushStateToBackend();
    broadcastJamState();
  }

  function nextTrack() {
    if (!state.queue.length) return;
    if (jam.connected && jam.syncLock) {
      toast("Syncing room… please wait");
      return;
    }
    if (state.repeat === "one") {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    const next = state.index + 1;
    if (next < state.queue.length) {
      playIndex(next);
    } else if (state.repeat === "all") {
      if (state.shuffle && state.queue.length > 1) {
        const last = currentTrack();
        state.queue = artistSpreadShuffle(state.queue, last, state.playedIds);
      }
      playIndex(0);
    }
  }

  function prevTrack() {
    if (!state.queue.length) return;
    if (jam.connected && jam.syncLock) {
      toast("Syncing room… please wait");
      return;
    }
    if (audio.currentTime > 3) {
      audio.currentTime = 0;
      return;
    }
    const prev = state.index - 1;
    if (prev >= 0) playIndex(prev);
    else playIndex(state.queue.length - 1);
  }

  function seekToPct(pct) {
    if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
    audio.currentTime = pct * audio.duration;
    pushStateToBackend();
    emitJamPlayback('seek', audio.currentTime);
  }

  function setVolume(val) {
    const v = Math.max(0, Math.min(1, parseFloat(val)));
    currentVolume = v;
    audio.volume = v;
    preloadAudio.volume = v;
    $("dock-vol").value = v;
    $("deck-vol").value = v;
  }

  // ---------------- Downloads Engine ----------------
  async function refreshDownloads(rerenderDrawer = false) {
    try {
      const r = await fetch("/api/downloads");
      const d = await r.json();
      state.downloads.settings = d.settings || state.downloads.settings;
      state.downloads.active = d.active || [];
      state.downloads.list = d.downloads || [];
      updateDownloadButtonUI();
      if (rerenderDrawer && state.drawerMode === "downloads") {
        renderDownloadsDrawer(true);
      }
    } catch (_) {}
  }

  async function downloadTrack(track) {
    if (!track || !track.videoId) return;
    if (state.isCloud) {
      toast(`Saving "${track.title}" to your device...`);
      const qs = new URLSearchParams({ title: track.title || "Track", artist: track.artist || "YouTube Music" });
      const a = document.createElement("a");
      a.href = `/api/downloads/direct/${encodeURIComponent(track.videoId)}?${qs}`;
      a.download = `${track.artist || "YouTube Music"} - ${track.title || "Track"}.m4a`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      return;
    }
    if (isDownloaded(track.videoId)) {
      toast("Already downloaded locally");
      return;
    }
    toast(`Downloading "${track.title}"...`);
    try {
      const r = await fetch("/api/downloads/start", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(track),
      });
      if (!r.ok) throw new Error("Failed");
      await refreshDownloads(true);
    } catch (_) {
      toast("Download failed to start");
    }
  }

  async function pickDownloadFolder() {
    toast("Opening folder picker...");
    try {
      const r = await fetch("/api/downloads/pick-folder", { method: "POST" });
      const d = await r.json();
      if (d.ok && d.download_dir) {
        state.downloads.settings.download_dir = d.download_dir;
        toast(`Save path set: ${d.download_dir}`);
        if (state.drawerMode === "downloads") renderDownloadsDrawer(false);
      }
    } catch (_) {
      toast("Could not open folder picker");
    }
  }

  async function saveDownloadSettings(newDir, newFmt) {
    try {
      const r = await fetch("/api/downloads/settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ download_dir: newDir, download_format: newFmt }),
      });
      const d = await r.json();
      if (!r.ok) {
        toast(d.detail || "Invalid folder path");
        return;
      }
      state.downloads.settings = d;
      toast("Download settings saved");
      if (state.drawerMode === "downloads") renderDownloadsDrawer(false);
    } catch (_) {
      toast("Failed to save settings");
    }
  }

  function renderDownloadsDrawer(preserveInput = false) {
    const body = $("drawer-body");
    if (state.isCloud) {
      const cur = currentTrack();
      body.innerHTML = `
        <div class="dl-card">
          <div class="dl-label">Cloud Mode · Direct Device Downloads</div>
          <p class="muted-note" style="font-size:12px;line-height:1.5;margin-bottom:10px">
            Running on Render cloud. Clicking any download icon saves the audio file straight to your browser or phone's Downloads folder.
          </p>
          ${cur ? `<button id="btn-cloud-dl-cur" class="dl-btn primary" style="width:100%">Download "${escapeHtml(cur.title)}"</button>` : ""}
        </div>
        <div class="dl-card">
          <div class="dl-label">Custom Folder Picker</div>
          <p class="muted-note" style="font-size:11.5px;line-height:1.45">
            Run <b>Run_Bituplayer_GUI.bat</b> locally on Windows/Linux/Mac to choose a custom folder and play offline from disk.
          </p>
        </div>
      `;
      const b = document.getElementById("btn-cloud-dl-cur");
      if (b && cur) b.addEventListener("click", () => downloadTrack(cur));
      return;
    }
    const existingInput = preserveInput ? document.getElementById("dl-path-input") : null;
    const focused = existingInput && document.activeElement === existingInput;
    const curVal = focused ? existingInput.value : (state.downloads.settings.download_dir || "");
    const fmt = state.downloads.settings.download_format || "best";
    const hasFfmpeg = !!state.downloads.settings.ffmpeg_available;

    body.innerHTML = `
      <div class="dl-card">
        <div class="dl-label">Download Folder</div>
        <div class="dl-path-row">
          <input id="dl-path-input" class="dl-path-input" type="text" value="${escapeHtml(curVal)}" placeholder="C:\\Users\\...\\Music\\Bituplayer" />
          <button id="btn-save-path" class="dl-btn primary">Save</button>
        </div>
        <div class="dl-btn-row">
          <button id="btn-browse-path" class="dl-btn">Browse Folder…</button>
          <button id="btn-open-path" class="dl-btn">Open Folder</button>
        </div>
        <div class="dl-label" style="margin-top:12px">Audio Format</div>
        <div class="dl-btn-row">
          <button class="dl-btn ${fmt === "best" ? "active" : ""}" data-fmt="best">M4A (Fast · Best)</button>
          <button class="dl-btn ${fmt === "mp3" ? "active" : ""}" data-fmt="mp3" title="${hasFfmpeg ? "FFmpeg detected" : "Requires FFmpeg on PATH; falls back to M4A"}">MP3 (320k${hasFfmpeg ? "" : " · needs FFmpeg"})</button>
        </div>
      </div>

      <div id="dl-active-wrap"></div>
      <div class="dl-label" style="margin:6px 4px">Saved Locally (${state.downloads.list.length})</div>
      <div id="dl-saved-list"></div>
    `;

    $("btn-browse-path").addEventListener("click", pickDownloadFolder);
    $("btn-open-path").addEventListener("click", () => {
      fetch("/api/downloads/open-folder", { method: "POST" }).catch(() => {});
    });
    $("btn-save-path").addEventListener("click", () => {
      const val = $("dl-path-input").value.trim();
      if (val) saveDownloadSettings(val, fmt);
    });
    body.querySelectorAll("[data-fmt]").forEach((b) => {
      b.addEventListener("click", () => {
        saveDownloadSettings($("dl-path-input").value.trim() || state.downloads.settings.download_dir, b.dataset.fmt);
      });
    });

    // Active jobs
    const activeWrap = $("dl-active-wrap");
    if (state.downloads.active.length) {
      activeWrap.innerHTML = `<div class="dl-label" style="margin:6px 4px">Active Downloads</div>`;
      state.downloads.active.forEach((j) => {
        const el = document.createElement("div");
        el.className = "dl-job";
        const pct = Math.round(j.progress || 0);
        const statusTxt = j.status === "error" ? `Error: ${j.error || "failed"}` : `${j.status} · ${pct}%`;
        el.innerHTML = `
          <div class="dl-job-top">
            <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600">${escapeHtml(j.title)}</span>
            <span style="color:rgba(255,255,255,0.65);font-size:11px;flex-shrink:0">${escapeHtml(statusTxt)}</span>
          </div>
          <div class="dl-prog-bar"><div class="dl-prog-fill" style="width:${j.status === "error" ? 100 : pct}%;background:${j.status === "error" ? "#ef4444" : "#22c55e"}"></div></div>
        `;
        activeWrap.appendChild(el);
      });
    }

    // Completed local files
    const savedBox = $("dl-saved-list");
    if (!state.downloads.list.length) {
      savedBox.innerHTML = `<p class="muted-note" style="padding:8px 4px">No downloaded songs yet. Hit the download arrow on any track to save it offline.</p>`;
    } else {
      state.downloads.list.forEach((d, idx) => {
        const row = document.createElement("div");
        row.className = "qrow";
        row.innerHTML = `
          <img src="${d.thumbnail}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" />
          <div class="srow-meta">
            <div class="srow-title">${escapeHtml(d.title)}</div>
            <div class="srow-artist">${escapeHtml(d.artist)} ${d.filesize ? "· " + fmtSize(d.filesize) : ""}</div>
          </div>
          <span class="dl-badge">${escapeHtml(d.format || "m4a")}</span>
          <button class="dl-del-btn" title="Remove & delete local file">&times;</button>
        `;
        row.addEventListener("click", (e) => {
          if (e.target.closest(".dl-del-btn")) return;
          if (!d.exists) return toast("File was moved or deleted from disk");
          const dlAvail = state.downloads.list.filter((x) => x.exists);
          const playIdx = dlAvail.findIndex((x) => x.videoId === d.videoId);
          setQueue(dlAvail, playIdx >= 0 ? playIdx : 0, "Local Downloads");
          playIndex(state.index, true);
        });
        row.querySelector(".dl-del-btn").addEventListener("click", async (e) => {
          e.stopPropagation();
          await fetch(`/api/downloads/${encodeURIComponent(d.videoId)}?delete_file=true`, { method: "DELETE" });
          toast("Deleted local file");
          await refreshDownloads(true);
        });
        savedBox.appendChild(row);
      });
    }
  }

  
  // ---------------- Internet-Ready Jamming v2 (NTP Clock Sync + Delta + Barrier + Fair Mix + QR + Chat) ----------------
  const jam = {
    ws: null,
    connected: false,
    reconnecting: false,
    manualLeave: false,
    reconnectAttempts: 0,
    reconnectTimer: null,
    code: "",
    clientId: localStorage.getItem("bitu_jam_cid") || (() => {
      const id = "pc_" + Math.random().toString(36).slice(2, 10);
      localStorage.setItem("bitu_jam_cid", id);
      return id;
    })(),
    color: "#f59e0b",
    name: localStorage.getItem("bitu_jam_name") || "Encore",
    serverUrl: localStorage.getItem("bitu_jam_server") || "https://bituplayer-ytmusic.onrender.com",
    mode: "open", // open | dj | broadcast
    locked: false,
    isHost: false,
    participants: [],
    skipVotes: { videoId: "", count: 0, needed: 1, voters: [] },
    chat: [],
    drawerTab: "room", // room | queue | vibe
    showQr: false,
    lastSeq: 0,
    rttMs: 0,
    clockOffsetSec: 0, // serverTime ~= Date.now()/1000 + clockOffsetSec
    syncStatus: "idle", // idle | synced | catchup | buffering | paused
    anchorServerTime: 0,
    anchorPos: 0,
    anchorPlaying: false,
    startAtTimer: null,
    lastHardSeekAt: 0,
    pingTimer: null,
    driftTimer: null,
    statusMsg: "",
    quickResults: [],
    syncLock: false,
    syncLockTimer: null,
    skipGen: 0,
    latestSeenGen: 0,
  };

  function setJamSyncLock(locked, reason = "") {
    jam.syncLock = !!locked;
    if (jam.syncLockTimer) {
      clearTimeout(jam.syncLockTimer);
      jam.syncLockTimer = null;
    }
    if (locked) {
      jam.syncStatus = "buffering";
      // Safety unlock after 4.5s in case a peer drops offline mid-barrier
      jam.syncLockTimer = setTimeout(() => {
        jam.syncLock = false;
        jam.syncLockTimer = null;
        updatePlayStateUI();
        updateJamPill();
      }, 4500);
      if (reason) toast(reason);
    }
    updatePlayStateUI();
    updateJamPill();
  }

  function isStaleJamGen(msg) {
    const g = Number((msg && (msg.gen ?? msg.trackGen)) || 0);
    if (!g) return false;
    if (g < jam.latestSeenGen) return true;
    jam.latestSeenGen = Math.max(jam.latestSeenGen, g);
    return false;
  }

  function scheduleLatestWinsJamTrackChange(track, queueIndex, position = 0) {
    if (!jam.connected || !jam.ws || jam.ws.readyState !== WebSocket.OPEN) return;
    jam.skipGen += 1;
    const gen = jam.skipGen;
    jam.latestSeenGen = Math.max(jam.latestSeenGen, gen);
    jamSend({
      type: "track_change",
      gen,
      trackGen: gen,
      track,
      queueIndex,
      position,
      isPlaying: true,
      originEvent: "t_" + Date.now(),
    });
  }

  function jamHttpBase() {
    let base = (jam.serverUrl || "https://bituplayer-ytmusic.onrender.com").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) base = "https://" + base;
    return base;
  }

  function jamWsBase() {
    return jamHttpBase().replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
  }

  function jamServerNow() {
    return Date.now() / 1000 + jam.clockOffsetSec;
  }

  function jamSend(payload) {
    if (jam.ws && jam.ws.readyState === 1) {
      jam.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  function spawnFloatingReaction(emoji, sender) {
    const layer = $("jam-reactions-layer");
    if (!layer) return;
    const el = document.createElement("div");
    el.className = "float-react";
    el.style.left = `${15 + Math.random() * 70}%`;
    el.innerHTML = `${escapeHtml(emoji)}<span>${escapeHtml(sender || "")}</span>`;
    layer.appendChild(el);
    setTimeout(() => el.remove(), 2300);
  }

  function updateJamPill() {
    const btn = $("btn-jam");
    if (btn) {
      btn.classList.toggle("jam-live", jam.connected);
      $("jam-pill-label").textContent = jam.connected
        ? `Jam · ${jam.code} · ${jam.participants.length}`
        : (jam.reconnecting ? "Jam · ..." : "Jam");
    }
    const dot = $("dock-jam-dot");
    if (dot) {
      dot.classList.toggle("hidden", !jam.connected);
      dot.classList.remove("catchup", "buffering", "degraded");
      if (jam.syncStatus === "catchup") dot.classList.add("catchup");
      else if (jam.syncStatus === "buffering") dot.classList.add("buffering");
      else if (jam.syncStatus === "degraded") dot.classList.add("degraded");
      dot.title = jam.connected
        ? `Jam ${jam.code} · ${jam.rttMs}ms RTT (${jam.syncStatus})`
        : "Not in a Jam";
    }
  }

  function sendJamPing() {
    jamSend({ type: "ping", t0: Date.now() / 1000 });
  }

  function runDriftCorrection() {
    if (!jam.connected || !jam.anchorPlaying || !currentTrack()) return;
    if (jam.syncStatus === "buffering") return;
    const targetPos = Math.max(0, jam.anchorPos + (jamServerNow() - jam.anchorServerTime));
    const curPos = audio.currentTime || 0;
    const drift = targetPos - curPos; // positive = behind, negative = ahead
    const absDrift = Math.abs(drift);

    if (absDrift < 0.15) {
      if (audio.playbackRate !== 1.0) audio.playbackRate = 1.0;
      if (jam.syncStatus !== "synced") { jam.syncStatus = "synced"; updateJamPill(); }
    } else if (absDrift <= 1.2) {
      // Pitch-safe gentle catch-up instead of choppy seeking
      const rate = drift > 0 ? 1.03 : 0.97;
      if (audio.playbackRate !== rate) audio.playbackRate = rate;
      if (jam.syncStatus !== "catchup") { jam.syncStatus = "catchup"; updateJamPill(); }
    } else if (Date.now() - jam.lastHardSeekAt > 1000 && Number.isFinite(audio.duration) && targetPos < audio.duration - 0.5) {
      jam.lastHardSeekAt = Date.now();
      audio.playbackRate = 1.0;
      try { audio.currentTime = targetPos; } catch (_) {}
      jam.syncStatus = "synced";
      updateJamPill();
    }
  }

  // Fair Mix: Round-robin interleave across listeners first, then artist-space each batch!
  function fairMixQueue(tracks, anchorTrack) {
    if (!Array.isArray(tracks) || tracks.length <= 1) return (tracks || []).slice();
    const byPerson = new Map();
    for (const t of tracks) {
      const key = t.addedById || t.addedBy || "__host__";
      if (!byPerson.has(key)) byPerson.set(key, []);
      byPerson.get(key).push(t);
    }
    const keys = fyShuffle(Array.from(byPerson.keys()));
    const buckets = keys.map((k) => artistSpreadShuffle(byPerson.get(k), null, state.playedIds));
    const interleaved = [];
    let added = true;
    while (added) {
      added = false;
      for (const b of buckets) {
        if (b.length) {
          interleaved.push(b.shift());
          added = true;
        }
      }
    }
    return artistSpreadShuffle(interleaved, anchorTrack, state.playedIds);
  }

  function addTrackToJam(track) {
    if (!track || !track.videoId) return;
    if (!jam.connected) return toast("Join or create a Jam room first");
    if (jam.mode === "broadcast" && !jam.isHost) return toast("Broadcast mode: queue is locked");
    jamSend({ type: "queue_add", track });
    toast(`Added "${track.title}" to Jam`);
  }

  function emitJamPlayback(kind, posOverride = null) {
    if (!jam.connected) return;
    if (jam.mode === "broadcast" && !jam.isHost) return;
    const pos = posOverride !== null ? posOverride : (audio.currentTime || 0);
    if (kind === "play") {
      jam.anchorPos = pos;
      jam.anchorServerTime = jamServerNow();
      jam.anchorPlaying = true;
      jamSend({ type: "play", position: pos, originEvent: "p_" + Date.now() });
    } else if (kind === "pause") {
      jam.anchorPos = pos;
      jam.anchorServerTime = jamServerNow();
      jam.anchorPlaying = false;
      audio.playbackRate = 1.0;
      jamSend({ type: "pause", position: pos, originEvent: "pa_" + Date.now() });
    } else if (kind === "seek") {
      jam.anchorPos = pos;
      jam.anchorServerTime = jamServerNow();
      jamSend({ type: "seek", position: pos, originEvent: "s_" + Date.now() });
    } else if (kind === "track") {
      jam.anchorPos = pos;
      jam.anchorServerTime = jamServerNow();
      jam.anchorPlaying = state.isPlaying;
      scheduleLatestWinsJamTrackChange(currentTrack(), state.index, pos);
    }
  }

  // Kept for backward compatibility with existing calls in app.js
  function broadcastJamState() {
    if (!jam.connected) return;
    emitJamPlayback(state.isPlaying ? "play" : "pause");
  }

  async function applyRemoteJamState(st) {
    if (!st) return;
    if (Array.isArray(st.queue) && st.queue.length) {
      state.queue = st.queue.slice();
      state.originalQueue = st.queue.slice();
    }
    const targetIdx = typeof st.queueIndex === "number" ? st.queueIndex : -1;
    const remoteTrack = st.track || (targetIdx >= 0 ? state.queue[targetIdx] : null);
    const cur = currentTrack();

    jam.anchorPos = Number(st.currentTime || 0);
    jam.anchorServerTime = Number(st.anchorServerTime || st.updatedAt || jamServerNow());
    jam.anchorPlaying = !!st.isPlaying;

    if (remoteTrack && (!cur || cur.videoId !== remoteTrack.videoId)) {
      if (targetIdx >= 0 && targetIdx < state.queue.length) {
        await playIndex(targetIdx, !!st.isPlaying, true);
      } else {
        state.queue.unshift(remoteTrack);
        state.originalQueue = state.queue.slice();
        await playIndex(0, !!st.isPlaying, true);
      }
    }
    if (st.isPlaying) {
      const projected = Math.max(0, jam.anchorPos + (jamServerNow() - jam.anchorServerTime));
      try { audio.currentTime = projected; } catch (_) {}
      wantPlaying = true;
      await audio.play().catch(() => {});
      state.isPlaying = true;
      jam.syncStatus = "synced";
    } else {
      wantPlaying = false;
      audio.playbackRate = 1.0;
      audio.pause();
      state.isPlaying = false;
      jam.syncStatus = "paused";
    }
    updatePlayStateUI();
    updateJamPill();
    renderPosterView();
    renderCoverFlow();
    renderDeckUpNext();
  }

  async function wakeAndCreateJamRoom(name, serverUrl, mode) {
    jam.name = (name || "Host").trim();
    jam.serverUrl = (serverUrl || "https://bituplayer-ytmusic.onrender.com").trim();
    jam.mode = mode || "open";
    localStorage.setItem("bitu_jam_name", jam.name);
    localStorage.setItem("bitu_jam_server", jam.serverUrl);

    jam.statusMsg = "Waking relay server…";
    if (state.drawerMode === "jam") renderJamDrawer();

    try {
      await fetch(`${jamHttpBase()}/api/health`, { method: "GET" }).catch(() => {});
      const r = await fetch(`${jamHttpBase()}/api/jam/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostName: jam.name,
          mode: jam.mode,
          state: {
            track: currentTrack(),
            queue: state.queue.slice(0, 40),
            queueIndex: state.index,
            isPlaying: state.isPlaying,
            currentTime: audio.currentTime || 0,
          },
        }),
      });
      const d = await r.json();
      if (!d.ok || !d.code) throw new Error("Failed to create room");
      jam.statusMsg = "";
      connectJamSocket(d.code, false);
    } catch (e) {
      jam.statusMsg = "Could not reach Jam server (retry in a moment)";
      toast("Could not reach Jam server");
      if (state.drawerMode === "jam") renderJamDrawer();
    }
  }

  function scheduleJamReconnect(code) {
    if (jam.manualLeave || !code) return;
    if (jam.reconnectTimer) clearTimeout(jam.reconnectTimer);
    const delay = Math.min(8000, 1000 * Math.pow(2, jam.reconnectAttempts));
    jam.reconnectAttempts++;
    jam.reconnecting = true;
    jam.statusMsg = `Reconnecting in ${Math.round(delay / 1000)}s…`;
    updateJamPill();
    if (state.drawerMode === "jam") renderJamDrawer();
    jam.reconnectTimer = setTimeout(() => {
      connectJamSocket(code, true);
    }, delay);
  }

  function connectJamSocket(code, isReconnect = false) {
    if (jam.ws) {
      try { jam.ws.onclose = null; jam.ws.close(); } catch (_) {}
      jam.ws = null;
    }
    if (jam.reconnectTimer) { clearTimeout(jam.reconnectTimer); jam.reconnectTimer = null; }
    const cleanCode = (code || "").trim().toUpperCase();
    if (!cleanCode) return toast("Enter a 6-character Jam code");

    jam.manualLeave = false;
    jam.code = cleanCode;
    const createFlag = (isReconnect && jam.isHost) ? 1 : 0;
    const wsUrl = `${jamWsBase()}/ws/jam/${encodeURIComponent(cleanCode)}?name=${encodeURIComponent(jam.name)}&client_id=${encodeURIComponent(jam.clientId)}&create=${createFlag}&mode=${encodeURIComponent(jam.mode)}`;
    const ws = new WebSocket(wsUrl);
    jam.ws = ws;

    ws.onopen = () => {
      jam.connected = true;
      jam.reconnecting = false;
      jam.reconnectAttempts = 0;
      jam.statusMsg = "";
      jam.lastSeq = 0;
      sendJamPing();
      updateJamPill();
      clearInterval(jam.pingTimer);
      clearInterval(jam.driftTimer);
      jam.pingTimer = setInterval(sendJamPing, 10000);
      clearInterval(jam.hbTimer);
      jam.hbTimer = setInterval(() => {
        if (jam.connected && state.isPlaying && currentTrack() && (jam.isHost || jam.mode === "open")) {
          jamSend({
            type: "heartbeat_snapshot",
            state: {
              track: currentTrack(),
              queueIndex: state.index,
              isPlaying: state.isPlaying,
              currentTime: audio.currentTime || 0,
            },
          });
        }
      }, 18000);
      jam.driftTimer = setInterval(runDriftCorrection, 500);
    };

    ws.onmessage = async (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }

      if (msg.seq && typeof msg.seq === "number") {
        if (msg.seq <= jam.lastSeq) return;
        jam.lastSeq = msg.seq;
      }

      if (msg.type === "pong") {
        const t2 = Date.now() / 1000;
        const t0 = Number(msg.t0 || t2);
        const rtt = Math.max(0, t2 - t0);
        jam.rttMs = Math.round(rtt * 1000);
        jam.clockOffsetSec = Number(msg.serverTime || t2) - (t0 + rtt / 2);
        updateJamPill();
        jamSend({ type: "client_telemetry", rttMs: jam.rttMs, status: jam.syncStatus });
      } else if (msg.type === "error") {
        toast(msg.message || "Jam error");
        jam.manualLeave = true;
        leaveJam(true);
      } else if (msg.type === "kicked") {
        toast(msg.message || "Removed by host");
        jam.manualLeave = true;
        leaveJam(true);
      } else if (msg.type === "welcome") {
        jam.isHost = !!msg.isHost;
        jam.color = msg.color || jam.color;
        jam.mode = msg.mode || "dj";
        jam.locked = !!msg.locked;
        jam.participants = msg.participants || [];
        jam.skipVotes = msg.skipVotes || jam.skipVotes;
        jam.chat = Array.isArray(msg.chat) ? msg.chat : [];
        if (isReconnect && jam.isHost && currentTrack() && !msg.state?.track) {
          jamSend({
            type: "restore",
            mode: jam.mode,
            state: {
              track: currentTrack(),
              queue: state.queue.slice(0, 40),
              queueIndex: state.index,
              isPlaying: state.isPlaying,
              currentTime: audio.currentTime || 0,
            },
          });
        } else if (msg.state && msg.state.track) {
          await applyRemoteJamState(msg.state);
        }
        updateJamPill();
        if (!isReconnect) toast(`Joined Jam ${msg.code}`);
        if (state.drawerMode === "jam") renderJamDrawer();
      } else if (msg.type === "participants") {
        jam.isHost = msg.hostId === jam.clientId;
        jam.mode = msg.mode || jam.mode;
        jam.locked = !!msg.locked;
        jam.participants = msg.participants || [];
        if (msg.skipVotes) jam.skipVotes = msg.skipVotes;
        updateJamPill();
        if (msg.notice) toast(msg.notice);
        if (state.drawerMode === "jam") renderJamDrawer();
      } else if (msg.type === "telemetry") {
        jam.participants = msg.participants || jam.participants;
        if (state.drawerMode === "jam" && jam.drawerTab === "room") renderJamDrawer();
      } else if (msg.type === "track_prepare") { if (isStaleJamGen(msg)) return;
        // Strict sync barrier: pause immediately, load track, reply client_ready once readyState >= 2
        setJamSyncLock(true);
        audio.pause();
        wantPlaying = false;
        state.isPlaying = false;
        updatePlayStateUI();
        if (msg.skipVotes) jam.skipVotes = msg.skipVotes;
        if (msg.participants) jam.participants = msg.participants;
        const tr = msg.track;
        const qIdx = typeof msg.queueIndex === "number" ? msg.queueIndex : 0;
        if (tr) {
          const ex = state.queue.findIndex((x) => x.videoId === tr.videoId);
          if (ex >= 0) state.index = ex;
          else {
            state.queue.splice(Math.min(qIdx, state.queue.length), 0, tr);
            state.index = Math.min(qIdx, state.queue.length - 1);
          }
          state.originalQueue = state.queue.slice();
          await playIndex(state.index, false, true);
          audio.currentTime = Number(msg.position || 0);
          const pid = msg.prepareId;
          const sendReady = () => jamSend({ type: "client_ready", prepareId: pid, gen: msg.gen || 0 });
          if (audio.readyState >= 2) sendReady();
          else {
            const onR = () => { audio.removeEventListener("canplay", onR); sendReady(); };
            audio.addEventListener("canplay", onR);
            setTimeout(() => { audio.removeEventListener("canplay", onR); sendReady(); }, 2600);
          }
        }
        if (state.drawerMode === "jam") renderJamDrawer();
      } else if (msg.type === "track_start") { if (isStaleJamGen(msg)) return;
        setJamSyncLock(false);
        if (jam.startAtTimer) clearTimeout(jam.startAtTimer);
        jam.anchorPos = Number(msg.position || 0);
        jam.anchorServerTime = Number(msg.startAt || jamServerNow());
        jam.anchorPlaying = !!msg.isPlaying;
        if (msg.participants) jam.participants = msg.participants;
        const waitMs = Math.max(0, (jam.anchorServerTime - jamServerNow()) * 1000);
        jam.startAtTimer = setTimeout(() => {
          audio.playbackRate = 1.0;
          try { audio.currentTime = jam.anchorPos; } catch (_) {}
          wantPlaying = true;
          audio.play().catch(() => {});
          state.isPlaying = true;
          jam.syncStatus = "synced";
          updatePlayStateUI();
          updateJamPill();
        }, waitMs);
      } else if (msg.type === "track_change") {
        jam.anchorPlaying = false;
        jam.anchorPos = Number(msg.position || 0);
        if (msg.track) {
          const ex = state.queue.findIndex((x) => x.videoId === msg.track.videoId);
          await playIndex(ex >= 0 ? ex : 0, false, true);
        }
        jam.syncStatus = "paused";
        updateJamPill();
      } else if (msg.type === "play") {
        jam.anchorPos = Number(msg.position || 0);
        jam.anchorServerTime = Number(msg.startAt || msg.serverTime || jamServerNow());
        jam.anchorPlaying = true;
        const waitMs = Math.max(0, (jam.anchorServerTime - jamServerNow()) * 1000);
        setTimeout(() => {
          audio.playbackRate = 1.0;
          try { audio.currentTime = jam.anchorPos; } catch (_) {}
          wantPlaying = true;
          audio.play().catch(() => {});
          state.isPlaying = true;
          jam.syncStatus = "synced";
          updatePlayStateUI();
          updateJamPill();
        }, waitMs);
      } else if (msg.type === "pause") {
        jam.anchorPos = Number(msg.position || 0);
        jam.anchorServerTime = Number(msg.serverTime || jamServerNow());
        jam.anchorPlaying = false;
        wantPlaying = false;
        audio.playbackRate = 1.0;
        audio.pause();
        try { audio.currentTime = jam.anchorPos; } catch (_) {}
        state.isPlaying = false;
        jam.syncStatus = "paused";
        updatePlayStateUI();
        updateJamPill();
      } else if (msg.type === "seek") {
        jam.anchorPos = Number(msg.position || 0);
        jam.anchorServerTime = Number(msg.serverTime || jamServerNow());
        try { audio.currentTime = jam.anchorPos; } catch (_) {}
        jam.syncStatus = "synced";
        updateJamPill();
      } else if (msg.type === "queue_add") {
        if (msg.track) {
          state.queue.push(msg.track);
          state.originalQueue = state.queue.slice();
          renderPosterView();
          renderCoverFlow();
          renderDeckUpNext();
          if (state.drawerMode === "queue") renderQueueDrawer();
          if (state.drawerMode === "jam") renderJamDrawer();
          toast(`${msg.by} added "${msg.track.title}"`);
        }
      } else if (msg.type === "queue_remove") {
        if (typeof msg.index === "number" && msg.index >= 0 && msg.index < state.queue.length) {
          state.queue.splice(msg.index, 1);
          if (typeof msg.queueIndex === "number") state.index = msg.queueIndex;
          state.originalQueue = state.queue.slice();
          renderPosterView();
          renderCoverFlow();
          renderDeckUpNext();
          if (state.drawerMode === "jam") renderJamDrawer();
        }
      } else if (msg.type === "queue_move") {
        if (msg.fromIndex >= 0 && msg.toIndex >= 0 && msg.fromIndex < state.queue.length && msg.toIndex < state.queue.length) {
          const [it] = state.queue.splice(msg.fromIndex, 1);
          state.queue.splice(msg.toIndex, 0, it);
          state.originalQueue = state.queue.slice();
          renderPosterView();
          renderCoverFlow();
          renderDeckUpNext();
          if (state.drawerMode === "jam") renderJamDrawer();
        }
      } else if (msg.type === "queue_replace" || msg.type === "queue_updated") {
        if (Array.isArray(msg.queue)) {
          state.queue = msg.queue.slice();
          state.originalQueue = msg.queue.slice();
          if (typeof msg.queueIndex === "number") state.index = msg.queueIndex;
          renderPosterView();
          renderCoverFlow();
          renderDeckUpNext();
          if (state.drawerMode === "queue") renderQueueDrawer();
          if (state.drawerMode === "jam") renderJamDrawer();
        }
        if (msg.label) toast(msg.label);
      } else if (msg.type === "skip_votes") {
        jam.skipVotes = msg.skipVotes || jam.skipVotes;
        if (state.drawerMode === "jam") renderJamDrawer();
      } else if (msg.type === "heartbeat" && msg.state) {
        const stH = msg.state;
        if (stH.track && currentTrack() && stH.track.videoId === currentTrack().videoId && stH.isPlaying) {
          jam.anchorPos = Number(stH.currentTime || 0);
          jam.anchorServerTime = Number(msg.serverTime || jamServerNow());
          jam.anchorPlaying = true;
          runDriftCorrection();
        }
      } else if (msg.type === "state_sync") {
        await applyRemoteJamState(msg.state);
      } else if (msg.type === "reaction") {
        spawnFloatingReaction(msg.emoji, msg.sender);
      } else if (msg.type === "chat_msg" && msg.msg) {
        jam.chat.push(msg.msg);
        if (jam.chat.length > 30) jam.chat.shift();
        if (state.drawerMode === "jam" && jam.drawerTab === "vibe") renderJamDrawer();
      } else if (msg.type === "notice" && msg.message) {
        toast(msg.message);
      }
    };

    ws.onclose = () => {
      clearInterval(jam.pingTimer);
      clearInterval(jam.driftTimer);
      jam.connected = false;
      audio.playbackRate = 1.0;
      if (!jam.manualLeave && jam.code) {
        scheduleJamReconnect(jam.code);
      } else {
        jam.reconnecting = false;
        jam.code = "";
        jam.participants = [];
        jam.syncLock = false; if (jam.syncLockTimer) { clearTimeout(jam.syncLockTimer); jam.syncLockTimer = null; } jam.syncStatus = "idle";
        updateJamPill();
        if (state.drawerMode === "jam") renderJamDrawer();
      }
    };
  }

  function leaveJam(silent = false) {
    jam.manualLeave = true;
    jam.reconnecting = false;
    if (jam.reconnectTimer) { clearTimeout(jam.reconnectTimer); jam.reconnectTimer = null; }
    if (jam.startAtTimer) { clearTimeout(jam.startAtTimer); jam.startAtTimer = null; }
    clearInterval(jam.pingTimer);
    clearInterval(jam.driftTimer);
    if (jam.ws) {
      try { jam.ws.close(); } catch (_) {}
      jam.ws = null;
    }
    jam.connected = false;
    jam.code = "";
    jam.participants = [];
    jam.syncLock = false; if (jam.syncLockTimer) { clearTimeout(jam.syncLockTimer); jam.syncLockTimer = null; } jam.syncStatus = "idle";
    audio.playbackRate = 1.0;
    updateJamPill();
    if (!silent) toast("Left Jam session");
    if (state.drawerMode === "jam") renderJamDrawer();
  }

  function renderJamDrawer() {
    const body = $("drawer-body");
    if (!jam.connected) {
      body.innerHTML = `
        ${jam.statusMsg ? `<div class="jam-status-banner">${escapeHtml(jam.statusMsg)}</div>` : ""}
        <div class="dl-card">
          <div class="dl-label">Your Display Name</div>
          <div class="dl-path-row">
            <input id="jam-name-in" class="dl-path-input" value="${escapeHtml(jam.name)}" placeholder="Your name" />
          </div>
          <div class="dl-label">Jam Relay Server</div>
          <div class="dl-path-row">
            <input id="jam-server-in" class="dl-path-input" value="${escapeHtml(jam.serverUrl)}" placeholder="https://bituplayer-ytmusic.onrender.com" />
          </div>
          <div class="dl-label">Default Room Mode</div>
          <div class="jam-mode-bar" id="jam-create-modes">
            <button class="jam-mode-btn ${jam.mode === "open" ? "active" : ""}" data-cmode="open">Open</button>
            <button class="jam-mode-btn ${jam.mode === "dj" ? "active" : ""}" data-cmode="dj">DJ Queue</button>
            <button class="jam-mode-btn ${jam.mode === "broadcast" ? "active" : ""}" data-cmode="broadcast">Broadcast</button>
          </div>
          <button id="btn-jam-create" class="dl-btn primary" style="width:100%">Create Jam Room</button>
        </div>

        <div class="dl-card">
          <div class="dl-label">Join a Friend's Jam</div>
          <div class="dl-path-row">
            <input id="jam-code-in" class="dl-path-input" placeholder="6-CHAR CODE" style="text-transform:uppercase;letter-spacing:2px;font-weight:700" maxlength="8" />
            <button id="btn-jam-join" class="dl-btn primary">Join</button>
          </div>
        </div>
      `;
      body.querySelectorAll("[data-cmode]").forEach((b) => {
        b.addEventListener("click", () => {
          jam.mode = b.dataset.cmode;
          renderJamDrawer();
        });
      });
      $("btn-jam-create").addEventListener("click", () => {
        wakeAndCreateJamRoom($("jam-name-in").value, $("jam-server-in").value, jam.mode);
      });
      $("btn-jam-join").addEventListener("click", () => {
        jam.name = ($("jam-name-in").value || "Listener").trim();
        jam.serverUrl = ($("jam-server-in").value || "https://bituplayer-ytmusic.onrender.com").trim();
        localStorage.setItem("bitu_jam_name", jam.name);
        localStorage.setItem("bitu_jam_server", jam.serverUrl);
        connectJamSocket($("jam-code-in").value, false);
      });
      return;
    }

    const shareUrl = `${jamHttpBase()}/mobile?jam=${encodeURIComponent(jam.code)}`;
    const qrSrc = `/api/jam/qr?data=${encodeURIComponent(shareUrl)}`;

    const tabsHtml = `
      <div class="jam-tabs">
        <button class="jam-tab ${jam.drawerTab === "room" ? "active" : ""}" data-jtab="room">Room</button>
        <button class="jam-tab ${jam.drawerTab === "queue" ? "active" : ""}" data-jtab="queue">Queue</button>
        <button class="jam-tab ${jam.drawerTab === "vibe" ? "active" : ""}" data-jtab="vibe">Vibe</button>
      </div>
    `;

    let innerHtml = "";
    if (jam.drawerTab === "room") {
      innerHtml = `
        <div class="dl-card">
          <div class="dl-label">Live Room · ${jam.rttMs}ms RTT</div>
          <div class="jam-code-box">
            <span class="jam-code-val">${escapeHtml(jam.code)}</span>
            <div style="display:flex;gap:5px">
              <button id="btn-jam-copy" class="dl-btn primary">Copy</button>
              <button id="btn-jam-qr" class="dl-btn">${jam.showQr ? "Hide QR" : "QR"}</button>
            </div>
          </div>
          ${jam.showQr ? `<div class="jam-qr-box"><img src="${qrSrc}" alt="Jam QR Code" /><div class="jam-qr-cap">${escapeHtml(shareUrl)}</div></div>` : ""}
          ${jam.isHost ? `
            <div class="dl-label" style="margin-top:6px">Room Mode</div>
            <div class="jam-mode-bar">
              <button class="jam-mode-btn ${jam.mode === "open" ? "active" : ""}" data-mode="open">Open</button>
              <button class="jam-mode-btn ${jam.mode === "dj" ? "active" : ""}" data-mode="dj">DJ Queue</button>
              <button class="jam-mode-btn ${jam.mode === "broadcast" ? "active" : ""}" data-mode="broadcast">Broadcast</button>
            </div>
            <div class="dl-btn-row">
              <button id="btn-jam-lock" class="dl-btn ${jam.locked ? "active" : ""}">${jam.locked ? "Unlock Room" : "Lock Room"}</button>
              <button id="btn-jam-resync" class="dl-btn">Resync</button>
              <button id="btn-jam-editname" class="dl-btn">Name</button>
              <button id="btn-jam-leave" class="dl-btn" style="color:#f87171">Leave</button>
            </div>
          ` : `
            <div class="dl-btn-row" style="justify-content:space-between;align-items:center">
              <span style="font-size:11px;color:rgba(255,255,255,0.6)">Mode: <b>${escapeHtml(jam.mode.toUpperCase())}</b></span>
              <button id="btn-jam-resync" class="dl-btn">Resync</button>
              <button id="btn-jam-editname" class="dl-btn">Name</button>
              <button id="btn-jam-leave" class="dl-btn" style="color:#f87171">Leave</button>
            </div>
          `}
        </div>
        <div class="dl-label" style="margin:6px 4px">Listening (${jam.participants.length})</div>
        <div id="jam-members-list">
          ${jam.participants.map((p) => {
            const stIcon = p.status === "degraded" ? "⚠" : (p.status === "buffering" ? "⧗" : (p.status === "paused" ? "❚❚" : "▶"));
            return `
              <div class="jam-member">
                <div class="jam-member-left">
                  <span class="jam-color-dot" style="background:${escapeHtml(p.color || "#f59e0b")}"></span>
                  <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(p.name)}</span>
                  ${p.isHost ? '<span class="jam-host-tag">Host</span>' : ""}
                </div>
                <div class="jam-member-meta">
                  <span>${stIcon} ${p.rttMs ? `${p.rttMs}ms` : ""}</span>
                  ${jam.isHost && !p.isHost ? `
                    <button class="jam-mini-act" data-host="${escapeHtml(p.id)}" title="Make Host">Crown</button>
                    <button class="jam-mini-act danger" data-kick="${escapeHtml(p.id)}" title="Remove">×</button>
                  ` : ""}
                </div>
              </div>
            `;
          }).join("")}
        </div>
      `;
    } else if (jam.drawerTab === "queue") {
      const canAdd = jam.isHost || jam.mode !== "broadcast";
      const canManage = jam.isHost || jam.mode === "open";
      const sv = jam.skipVotes || { count: 0, needed: 1, voters: [] };
      const iVoted = (sv.voters || []).includes(jam.clientId);
      innerHtml = `
        <div class="dl-card" style="padding:10px">
          <div class="dl-btn-row" style="margin-bottom:${canAdd ? "8px" : "0"}">
            ${canManage ? `<button id="btn-jam-fairmix" class="dl-btn primary" style="flex:1">Fair Mix (People + Artists)</button>` : ""}
            <button id="btn-jam-voteskip" class="dl-btn ${iVoted ? "active" : ""}">Skip ${sv.count}/${sv.needed}</button>
          </div>
          ${canAdd ? `
            <div class="dl-path-row" style="margin-bottom:0">
              <input id="jam-qsearch-in" class="dl-path-input" placeholder="Quick search & add to Jam…" />
              <button id="btn-jam-qsearch" class="dl-btn">Find</button>
            </div>
            <div id="jam-qsearch-res" style="margin-top:6px"></div>
          ` : `<p class="muted-note" style="font-size:11px">Broadcast mode: only host can add tracks.</p>`}
        </div>
        <div class="dl-label" style="margin:4px">Shared Queue (${state.queue.length})</div>
        <div id="jam-shared-q">
          ${state.queue.map((t, i) => {
            const isCur = i === state.index;
            const col = t.addedByColor || "rgba(255,255,255,0.22)";
            const canDel = !isCur && (canManage || t.addedById === jam.clientId);
            return `
              <div class="jam-q-row ${isCur ? "active" : ""}" style="border-left-color:${escapeHtml(col)}" data-qidx="${i}">
                <img src="${t.thumbnail}" alt="" onerror="this.src='/assets/logo.png'" />
                <div class="srow-meta">
                  <div class="srow-title">${escapeHtml(t.title)}</div>
                  <div class="srow-artist">${escapeHtml(t.artist)}</div>
                  ${t.addedBy ? `<div class="jam-q-added">Added by ${escapeHtml(t.addedBy)}</div>` : ""}
                </div>
                ${canDel ? `<button class="jam-mini-act danger" data-qrem="${i}" title="Remove">×</button>` : ""}
              </div>
            `;
          }).join("")}
        </div>
      `;
    } else {
      innerHtml = `
        <div class="dl-card">
          <div class="dl-label">Quick Reactions</div>
          <div class="jam-react-bar" style="margin-top:4px">
            ${["🔥", "❤️", "⚡", "🎧", "😭", "⏭"].map((e) => `<button class="jam-react-btn" data-emoji="${e}">${e}</button>`).join("")}
          </div>
        </div>
        <div class="dl-label" style="margin:4px">Mini-Chat (ephemeral · last 30)</div>
        <div id="jam-chat-list" class="jam-chat-list">
          ${jam.chat.length
            ? jam.chat.map((m) => `<div class="jam-chat-msg"><b style="color:${escapeHtml(m.color || "#f59e0b")}">${escapeHtml(m.sender)}:</b>${escapeHtml(m.text)}</div>`).join("")
            : `<span class="muted-note" style="font-size:11.5px">No messages yet. Say hi!</span>`}
        </div>
        <div class="dl-path-row">
          <input id="jam-chat-in" class="dl-path-input" placeholder="Send a quick note…" maxlength="240" />
          <button id="btn-jam-chat-send" class="dl-btn primary">Send</button>
        </div>
      `;
    }

    body.innerHTML = tabsHtml + innerHtml;

    body.querySelectorAll("[data-jtab]").forEach((b) => {
      b.addEventListener("click", () => {
        jam.drawerTab = b.dataset.jtab;
        renderJamDrawer();
      });
    });

    if (jam.drawerTab === "room") {
      $("btn-jam-copy")?.addEventListener("click", () => {
        navigator.clipboard?.writeText(`${jam.code} · ${shareUrl}`).catch(() => {});
        toast(`Copied code & invite link: ${jam.code}`);
      });
      $("btn-jam-qr")?.addEventListener("click", () => {
        jam.showQr = !jam.showQr;
        renderJamDrawer();
      });
      $("btn-jam-resync")?.addEventListener("click", () => {
        jam.syncStatus = "buffering";
        updateJamPill();
        jamSend({ type: "resync_request" });
        toast("Resyncing with room…");
      });
      $("btn-jam-editname")?.addEventListener("click", () => openUsernameModal(true));
      $("btn-jam-leave")?.addEventListener("click", () => leaveJam(false));
      $("btn-jam-lock")?.addEventListener("click", () => jamSend({ type: "set_locked", locked: !jam.locked }));
      body.querySelectorAll("[data-mode]").forEach((b) => {
        b.addEventListener("click", () => jamSend({ type: "set_mode", mode: b.dataset.mode }));
      });
      body.querySelectorAll("[data-host]").forEach((b) => {
        b.addEventListener("click", () => jamSend({ type: "transfer_host", targetId: b.dataset.host }));
      });
      body.querySelectorAll("[data-kick]").forEach((b) => {
        b.addEventListener("click", () => jamSend({ type: "kick", targetId: b.dataset.kick }));
      });
    } else if (jam.drawerTab === "queue") {
      $("btn-jam-fairmix")?.addEventListener("click", () => {
        const cur = currentTrack();
        const played = state.index >= 0 ? state.queue.slice(0, state.index + 1) : [];
        const upcoming = state.index >= 0 ? state.queue.slice(state.index + 1) : state.queue.slice();
        const mixed = played.concat(fairMixQueue(upcoming, cur));
        jamSend({ type: "queue_replace", queue: mixed, queueIndex: state.index, label: "Fair Mix applied" });
      });
      $("btn-jam-voteskip")?.addEventListener("click", () => jamSend({ type: "vote_skip" }));
      const runQSearch = async () => {
        const q = ($("jam-qsearch-in")?.value || "").trim();
        if (!q) return;
        const r = await fetch(`/api/search?q=${encodeURIComponent(q)}&filter=songs`);
        const d = await r.json();
        const resBox = $("jam-qsearch-res");
        if (!resBox) return;
        resBox.innerHTML = (d.tracks || []).slice(0, 5).map((t, i) => `
          <div class="jam-q-row" data-addidx="${i}">
            <img src="${t.thumbnail}" alt="" onerror="this.src='/assets/logo.png'" />
            <div class="srow-meta">
              <div class="srow-title">${escapeHtml(t.title)}</div>
              <div class="srow-artist">${escapeHtml(t.artist)}</div>
            </div>
            <button class="srow-jam-btn">+ Add</button>
          </div>
        `).join("");
        resBox.querySelectorAll("[data-addidx]").forEach((row) => {
          row.addEventListener("click", () => {
            addTrackToJam(d.tracks[Number(row.dataset.addidx)]);
          });
        });
      };
      $("btn-jam-qsearch")?.addEventListener("click", runQSearch);
      $("jam-qsearch-in")?.addEventListener("keydown", (e) => { if (e.key === "Enter") runQSearch(); });

      body.querySelectorAll("[data-qrem]").forEach((b) => {
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          jamSend({ type: "queue_remove", index: Number(b.dataset.qrem) });
        });
      });
      body.querySelectorAll("[data-qidx]").forEach((row) => {
        row.addEventListener("click", (e) => {
          if (e.target.closest("[data-qrem]")) return;
          if (jam.isHost || jam.mode === "open") {
            playIndex(Number(row.dataset.qidx), true);
          }
        });
      });
    } else {
      body.querySelectorAll(".jam-react-btn").forEach((b) => {
        b.addEventListener("click", () => jamSend({ type: "reaction", emoji: b.dataset.emoji }));
      });
      const sendChat = () => {
        const inp = $("jam-chat-in");
        const txt = (inp?.value || "").trim();
        if (!txt) return;
        jamSend({ type: "chat_send", text: txt });
        inp.value = "";
      };
      $("btn-jam-chat-send")?.addEventListener("click", sendChat);
      $("jam-chat-in")?.addEventListener("keydown", (e) => { if (e.key === "Enter") sendChat(); });
      const cl = $("jam-chat-list");
      if (cl) cl.scrollTop = cl.scrollHeight;
    }
  }

  // ---------------- YouTube Session / Cookie Login ----------------
  async function refreshAuthStatus() {
    try {
      const r = await fetch("/api/health");
      const d = await r.json();
      state.isCloud = !!d.is_cloud;
      if (d.auth) state.auth = d.auth;
      const btn = $("btn-auth");
      if (btn) {
        btn.classList.toggle("auth-ok", !!state.auth.authenticated);
        $("auth-pill-label").textContent = state.auth.authenticated ? "YT On" : "Login";
      }
      if (state.drawerMode === "auth") renderAuthDrawer();
    } catch (_) {}
  }

  function renderAuthDrawer() {
    const body = $("drawer-body");
    const ok = !!state.auth.authenticated;
    body.innerHTML = `
      <div class="dl-card">
        <div class="dl-label">Session Status</div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
          <span style="font-size:13px;font-weight:700;color:${ok ? "#4ade80" : "#fbbf24"}">${escapeHtml(state.auth.label || "Guest + Auto-Fallback")}</span>
          ${ok && state.auth.source !== "render_secret" ? `<button id="btn-auth-logout" class="dl-btn" style="color:#f87171">Disconnect</button>` : ""}
        </div>
        <p class="muted-note" style="font-size:11.5px;line-height:1.45">
          ${ok
            ? "Authenticated YouTube session active. Cloud bot checks are bypassed."
            : "Zero-setup auto-fallback is active (iOS/TV clients + Piped/Invidious mirrors). For 100% reliability on Render, paste cookies.txt below once."}
        </p>
      </div>

      ${!state.isCloud ? `
      <div class="dl-card">
        <div class="dl-label">1-Click PC Browser Cookie Sync</div>
        <p class="muted-note" style="font-size:11.5px;margin-bottom:8px">Pull your existing YouTube login directly from your browser:</p>
        <div class="dl-btn-row">
          <button class="dl-btn" data-bsync="chrome">Chrome</button>
          <button class="dl-btn" data-bsync="edge">Edge</button>
          <button class="dl-btn" data-bsync="brave">Brave</button>
          <button class="dl-btn" data-bsync="firefox">Firefox</button>
        </div>
      </div>` : ""}

      <div class="dl-card">
        <div class="dl-label">Upload or Paste cookies.txt (Render & PC)</div>
        <p class="muted-note" style="font-size:11px;line-height:1.45;margin-bottom:8px">
          1. Open <b>music.youtube.com</b> in an incognito tab & sign in (use a secondary account).<br/>
          2. Export cookies with <i>Get cookies.txt LOCALLY</i> extension.<br/>
          3. Upload the file or paste below (or add as Render Secret File <b>cookies.txt</b>).
        </p>
        <input id="auth-file-in" type="file" accept=".txt" style="width:100%;font-size:11px;margin-bottom:8px;color:#ccc" />
        <textarea id="auth-cookies-txt" class="dl-textarea" placeholder="# Netscape HTTP Cookie File&#10;.youtube.com	TRUE	/	TRUE	..."></textarea>
        <button id="btn-auth-save" class="dl-btn primary" style="width:100%">Save YouTube Cookies</button>
      </div>
    `;

    const fileIn = $("auth-file-in");
    if (fileIn) {
      fileIn.addEventListener("change", async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        $("auth-cookies-txt").value = await f.text();
      });
    }

    $("btn-auth-save").addEventListener("click", async () => {
      const txt = $("auth-cookies-txt").value.trim();
      if (!txt) return toast("Paste or upload cookies.txt first");
      try {
        const r = await fetch("/api/auth/cookies", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cookies_text: txt }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.detail || "Invalid cookies");
        toast("YouTube cookies saved! Playback unlocked.");
        await refreshAuthStatus();
      } catch (e) {
        toast(e.message || "Failed to save cookies");
      }
    });

    const outBtn = document.getElementById("btn-auth-logout");
    if (outBtn) {
      outBtn.addEventListener("click", async () => {
        await fetch("/api/auth/logout", { method: "POST" });
        toast("Disconnected YouTube cookies");
        await refreshAuthStatus();
      });
    }

    body.querySelectorAll("[data-bsync]").forEach((b) => {
      b.addEventListener("click", async () => {
        const br = b.dataset.bsync;
        try {
          const r = await fetch("/api/auth/browser-sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ browser: br }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.detail || "Sync failed");
          toast(`Synced with ${br.toUpperCase()}!`);
          await refreshAuthStatus();
        } catch (e) {
          toast(e.message || "Browser sync failed");
        }
      });
    });
  }


  // ---------------- v8.0 Google Account, Friends, Sync & Blends ----------------
  function acctHeaders(extra = {}) {
    const h = Object.assign({ "Content-Type": "application/json" }, extra);
    if (state.account.token) h["Authorization"] = `Bearer ${state.account.token}`;
    return h;
  }

  function updateAccountPill() {
    const btn = $("btn-account");
    const lbl = $("acct-pill-label");
    if (!btn || !lbl) return;
    const ok = !!state.account.authenticated && !!state.account.user;
    btn.classList.toggle("acct-ok", ok);
    lbl.textContent = ok ? (state.account.user.name.split(" ")[0] || "Account") : "Sign In";
  }

  async function refreshAccountState() {
    try {
      const [cfgR, meR] = await Promise.all([
        fetch("/api/auth/config"),
        fetch("/api/me", { headers: acctHeaders() }),
      ]);
      const cfg = await cfgR.json();
      const me = await meR.json();
      state.account.clientId = cfg.clientId || "";
      state.account.authenticated = !!me.authenticated;
      state.account.user = me.user || null;
      if (state.account.authenticated) {
        const fr = await fetch("/api/friends", { headers: acctHeaders() });
        if (fr.ok) {
          const fd = await fr.json();
          state.account.friends = fd.friends || [];
        }
      } else {
        state.account.friends = [];
      }
      updateAccountPill();
      if (state.drawerMode === "account") renderAccountDrawer();
    } catch (_) {}
  }

  async function syncLibraryToCloud() {
    if (!state.account.authenticated) return;
    try {
      await fetch("/api/playlists/sync", {
        method: "POST",
        headers: acctHeaders(),
        body: JSON.stringify({
          liked: state.library.liked || [],
          playlists: state.library.playlists || [],
        }),
      });
    } catch (_) {}
  }

  function recordPlayToCloud(track) {
    if (!state.account.authenticated || !track || !track.videoId) return;
    fetch("/api/history/play", {
      method: "POST",
      headers: acctHeaders(),
      body: JSON.stringify({
        videoId: track.videoId,
        title: track.title || "",
        artist: track.artist || "",
      }),
    }).catch(() => {});
  }

  function ensureGisScript() {
    return new Promise((resolve) => {
      if (window.google && window.google.accounts && window.google.accounts.id) {
        resolve(true);
        return;
      }
      if (document.getElementById("gis-script")) {
        setTimeout(() => resolve(!!(window.google && window.google.accounts && window.google.accounts.id)), 800);
        return;
      }
      const s = document.createElement("script");
      s.id = "gis-script";
      s.src = "https://accounts.google.com/gsi/client";
      s.async = true;
      s.defer = true;
      s.onload = () => resolve(true);
      s.onerror = () => resolve(false);
      document.head.appendChild(s);
    });
  }

  async function signInWithGoogleToken(idToken) {
    const r = await fetch("/api/auth/google", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id_token: idToken }),
    });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || "Google sign-in failed");
    state.account.token = d.token || "";
    if (state.account.token) localStorage.setItem("bitu_acct_token", state.account.token);
    state.account.authenticated = true;
    state.account.user = d.user;
    await syncLibraryToCloud();
    await refreshAccountState();
    toast(`Signed in as ${d.user.name}`);
  }

  function renderAccountDrawer() {
    const body = $("drawer-body");
    const acc = state.account;

    if (!acc.authenticated || !acc.user) {
      body.innerHTML = `
        <div class="dl-card">
          <div class="dl-label">Google Account & Social Blends</div>
          <p class="muted-note" style="font-size:12px;line-height:1.5;margin-bottom:10px">
            Sign in with Google to save friends, sync playlists, generate <b>Blended Playlists</b>, and see <b>Playlist Match %</b> + <b>Listening Match %</b>.
          </p>
          ${acc.clientId ? `<div id="gis-btn-slot" style="margin-bottom:10px"></div>` : `
            <p class="muted-note" style="font-size:11px;color:#fbbf24;margin-bottom:8px">
              Set <b>GOOGLE_CLIENT_ID</b> on Render (or paste a Google ID token below for local dev).
            </p>
          `}
          <input id="acct-manual-token" class="dl-path-input" style="width:100%;margin-bottom:8px" placeholder="Paste Google ID token (dev fallback)…" />
          <button id="btn-acct-token-login" class="dl-btn primary" style="width:100%">Sign In with Token</button>
        </div>
      `;
      if (acc.clientId) {
        ensureGisScript().then((ok) => {
          if (!ok) return;
          const slot = document.getElementById("gis-btn-slot");
          if (!slot) return;
          window.google.accounts.id.initialize({
            client_id: acc.clientId,
            callback: (resp) => {
              if (resp && resp.credential) {
                signInWithGoogleToken(resp.credential).catch((e) => toast(e.message));
              }
            },
          });
          window.google.accounts.id.renderButton(slot, { theme: "filled_black", size: "large", width: 290 });
        });
      }
      $("btn-acct-token-login")?.addEventListener("click", async () => {
        const tok = ($("acct-manual-token")?.value || "").trim();
        if (!tok) return toast("Paste a Google ID token first");
        try { await signInWithGoogleToken(tok); } catch (e) { toast(e.message); }
      });
      return;
    }

    const u = acc.user;
    const friends = acc.friends || [];
    body.innerHTML = `
      <div class="dl-card">
        <div class="acct-profile-row">
          <img class="acct-avatar" src="${escapeHtml(u.picture || "/assets/logo.png")}" alt="" onerror="this.src='/assets/logo.png'" />
          <div style="min-width:0;flex:1">
            <div style="font-size:13.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${escapeHtml(u.name)}</div>
            <div style="font-size:11px;color:rgba(255,255,255,0.55)">${escapeHtml(u.email)}</div>
          </div>
          <button id="btn-acct-logout" class="dl-btn" style="color:#f87171">Out</button>
        </div>
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
          <span class="acct-code-pill">${escapeHtml(u.friendCode)}</span>
          <button id="btn-acct-copy" class="dl-btn">Copy Code</button>
          <button id="btn-acct-sync" class="dl-btn primary">Sync Now</button>
        </div>
        <div class="dl-btn-row">
          ${["private", "friends", "blend"].map((p) => `<button class="dl-btn ${u.privacy === p ? "active" : ""}" data-priv="${p}">Privacy: ${p}</button>`).join("")}
        </div>
      </div>

      <div class="dl-card">
        <div class="dl-label">Add Friend by Code</div>
        <div class="dl-path-row" style="margin-bottom:0">
          <input id="acct-fcode-in" class="dl-path-input" placeholder="BITU-XXXXX" style="text-transform:uppercase" />
          <button id="btn-acct-fadd" class="dl-btn primary">Add</button>
        </div>
      </div>

      <div class="dl-label" style="margin:6px 4px">Friends & Taste Overlap (${friends.length})</div>
      <div id="acct-friends-list">
        ${friends.length ? friends.map((f) => {
          const ov = f.overlap || {};
          return `
            <div class="acct-friend-card">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
                <div style="min-width:0">
                  <div style="font-size:13px;font-weight:700">${escapeHtml(f.name)}</div>
                  <div style="font-size:10.5px;color:rgba(255,255,255,0.5)">${escapeHtml(f.friendCode)} · ${escapeHtml(f.privacy)}</div>
                </div>
                <div style="display:flex;gap:4px">
                  <button class="dl-btn primary" data-blend="${escapeHtml(f.id)}">Blend</button>
                  <button class="dl-btn" data-fpl="${escapeHtml(f.id)}">Lists</button>
                </div>
              </div>
              <div class="acct-overlap-bar">
                <span>Playlist: <b>${ov.playlistMatchPct ?? 0}%</b></span>
                <span>Listening: <b>${ov.listeningMatchPct ?? 0}%</b></span>
                <span>Shared: <b>${ov.sharedSongsCount ?? 0}</b></span>
              </div>
            </div>
          `;
        }).join("") : `<p class="muted-note" style="font-size:12px;padding:4px">Share your code above to add friends and compare overlap %.</p>`}
      </div>
      <div id="acct-friend-pl-box"></div>
    `;

    $("btn-acct-copy")?.addEventListener("click", () => {
      navigator.clipboard?.writeText(u.friendCode).catch(() => {});
      toast("Copied friend code");
    });
    $("btn-acct-sync")?.addEventListener("click", async () => {
      await syncLibraryToCloud();
      await refreshAccountState();
      toast("Playlists synced to account");
    });
    $("btn-acct-logout")?.addEventListener("click", async () => {
      await fetch("/api/auth/google/logout", { method: "POST" });
      state.account.token = "";
      localStorage.removeItem("bitu_acct_token");
      state.account.authenticated = false;
      state.account.user = null;
      updateAccountPill();
      renderAccountDrawer();
      toast("Signed out");
    });
    body.querySelectorAll("[data-priv]").forEach((b) => {
      b.addEventListener("click", async () => {
        await fetch("/api/me/privacy", {
          method: "POST",
          headers: acctHeaders(),
          body: JSON.stringify({ privacy: b.dataset.priv }),
        });
        await refreshAccountState();
      });
    });
    $("btn-acct-fadd")?.addEventListener("click", async () => {
      const code = ($("acct-fcode-in")?.value || "").trim();
      if (!code) return;
      const r = await fetch("/api/friends/add", {
        method: "POST",
        headers: acctHeaders(),
        body: JSON.stringify({ friend_code: code }),
      });
      const d = await r.json();
      if (!r.ok) return toast(d.detail || "Could not add friend");
      toast(`Added ${d.friend.name}`);
      await refreshAccountState();
    });
    body.querySelectorAll("[data-blend]").forEach((b) => {
      b.addEventListener("click", async () => {
        const fid = b.dataset.blend;
        const r = await fetch("/api/blend/create", {
          method: "POST",
          headers: acctHeaders(),
          body: JSON.stringify({ friend_ids: [fid], save: true }),
        });
        const d = await r.json();
        if (!r.ok) return toast(d.detail || "Blend failed");
        await loadLibrary();
        if (d.playlist?.tracks?.length) {
          setQueue(d.playlist.tracks, 0, d.playlist.name);
          playIndex(0, true);
        }
        toast(`Created "${d.playlist.name}" (${d.playlist.tracks.length} tracks)`);
      });
    });
    body.querySelectorAll("[data-fpl]").forEach((b) => {
      b.addEventListener("click", async () => {
        const fid = b.dataset.fpl;
        const r = await fetch(`/api/friends/${encodeURIComponent(fid)}/playlists`, { headers: acctHeaders() });
        const d = await r.json();
        const box = $("acct-friend-pl-box");
        if (!box) return;
        if (!r.ok) {
          box.innerHTML = `<div class="dl-card"><span class="muted-note">${escapeHtml(d.detail || "Private")}</span></div>`;
          return;
        }
        const pls = d.playlists || [];
        box.innerHTML = `<div class="dl-card"><div class="dl-label">${escapeHtml(d.friend.name)}'s Playlists</div>${pls.length ? pls.map((pl, idx) => `<div class="qrow" data-fplplay="${idx}"><div class="srow-meta"><div class="srow-title">${escapeHtml(pl.name)}</div><div class="srow-artist">${(pl.tracks || []).length} tracks</div></div></div>`).join("") : `<span class="muted-note">No synced playlists</span>`}</div>`;
        box.querySelectorAll("[data-fplplay]").forEach((row) => {
          row.addEventListener("click", () => {
            const pl = pls[Number(row.dataset.fplplay)];
            if (pl?.tracks?.length) {
              setQueue(pl.tracks, 0, `${d.friend.name} · ${pl.name}`);
              playIndex(0, true);
            }
          });
        });
      });
    });
  }

  // ---------------- Lyrics & Artist Info ----------------
  function parseLrc(lrcText) {
    if (!lrcText) return [];
    const lines = [];
    const re = /\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)/;
    for (const raw of lrcText.split("\n")) {
      const m = raw.match(re);
      if (m) {
        const time = parseInt(m[1], 10) * 60 + parseFloat(m[2]);
        lines.push({ time, text: m[3].trim() || "♪" });
      }
    }
    return lines;
  }

  async function fetchLyrics(t) {
    $("vinyl-lyrics-box").innerHTML = `<p class="muted-note">Loading lyrics...</p>`;
    try {
      const qs = new URLSearchParams({ title: t.title, artist: t.artist });
      const res = await fetch(`/api/lyrics/${encodeURIComponent(t.videoId)}?${qs}`);
      const data = await res.json();
      state.lyrics = {
        synced: parseLrc(data.synced),
        plain: data.plain || "",
        source: data.source || "YouTube Music",
      };
      renderLyricsInto($("vinyl-lyrics-box"));
      if (state.drawerMode === "lyrics") renderLyricsInto($("drawer-body"));
    } catch (_) {
      $("vinyl-lyrics-box").innerHTML = `<p class="muted-note">Lyrics unavailable for this track.</p>`;
    }
  }

  function renderLyricsInto(container) {
    if (state.lyrics.synced.length) {
      container.innerHTML = "";
      state.lyrics.synced.forEach((line, idx) => {
        const p = document.createElement("div");
        p.className = "lyric-line";
        p.dataset.lidx = idx;
        p.textContent = line.text;
        p.addEventListener("click", () => { audio.currentTime = line.time; });
        container.appendChild(p);
      });
    } else if (state.lyrics.plain) {
      container.innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.7">${escapeHtml(state.lyrics.plain)}</pre>`;
    } else {
      container.innerHTML = `<p class="muted-note">No lyrics found for this YouTube Music track.</p>`;
    }
  }

  function syncActiveLyric(curTime) {
    if (!state.lyrics.synced.length) return;
    let activeIdx = -1;
    for (let i = 0; i < state.lyrics.synced.length; i++) {
      if (curTime >= state.lyrics.synced[i].time) activeIdx = i;
      else break;
    }
    document.querySelectorAll(".lyric-line").forEach((el) => {
      el.classList.toggle("active", Number(el.dataset.lidx) === activeIdx);
    });
  }

  async function fetchArtistBio(artistId) {
    try {
      const r = await fetch(`/api/artist/${encodeURIComponent(artistId)}`);
      const d = await r.json();
      $("vinyl-bio-box").innerHTML = d.description
        ? `<p style="margin-bottom:10px;font-weight:700">${escapeHtml(d.name)} ${d.subscribers ? `· ${escapeHtml(d.subscribers)}` : ""}</p><p>${escapeHtml(d.description)}</p>`
        : `<p class="muted-note">No artist bio available.</p>`;
    } catch (_) {}
  }

  // ---------------- AdBlock & SponsorBlock ----------------
  async function fetchSponsorBlock(videoId) {
    try {
      const r = await fetch(`/api/sponsorblock/${encodeURIComponent(videoId)}`);
      const d = await r.json();
      state.sponsorSegments = d.segments || [];
    } catch (_) {
      state.sponsorSegments = [];
    }
  }

  async function refreshAdblockStats() {
    try {
      const r = await fetch("/api/adblock");
      state.adblock = await r.json();
      const total = (state.adblock.ads_blocked || 0) + (state.adblock.segments_skipped || 0);
      $("adblock-label").textContent = state.adblock.enabled ? `Ad-Free · ${total}` : "AdBlock Off";
      $("btn-adblock").classList.toggle("adblock-on", state.adblock.enabled);
      $("menu-toggle-sb").textContent = `SponsorBlock Non-Music Skip: ${state.adblock.skip_non_music ? "ON" : "OFF"}`;
    } catch (_) {}
  }

  async function extendQueueFromYTM(videoId) {
    try {
      const r = await fetch(`/api/upnext/${encodeURIComponent(videoId)}`);
      const d = await r.json();
      const existing = new Set(state.queue.map((x) => x.videoId));
      const newTracks = [];
      for (const t of (d.tracks || [])) {
        if (!existing.has(t.videoId)) {
          newTracks.push(t);
          existing.add(t.videoId);
        }
      }
      if (newTracks.length > 0) {
        state.originalQueue = state.originalQueue.concat(newTracks);
        if (state.shuffle) {
          const played = state.queue.slice(0, state.index + 1);
          const upcoming = state.queue.slice(state.index + 1).concat(newTracks);
          state.queue = played.concat(artistSpreadShuffle(upcoming, currentTrack(), state.playedIds));
        } else {
          state.queue = state.queue.concat(newTracks);
        }
        renderPosterView();
        renderCoverFlow();
        renderDeckUpNext();
        if (state.drawerMode === "queue") renderQueueDrawer();
      }
    } catch (_) {}
  }

  // ---------------- Audio Events (Dual <audio> Guarded Handlers) ----------------
  function handleActiveTimeUpdate(el) {
    if (el !== audio) return;
    const cur = audio.currentTime || 0;
    const dur = Number.isFinite(audio.duration) ? audio.duration : (currentTrack()?.duration || 0);
    const pct = dur > 0 ? Math.min(1, cur / dur) : 0;

    if (cur > 0.05 && (isBuffering || stallTimer)) {
      isBuffering = false;
      clearStallWatchdog();
      updatePlayStateUI();
    }

    $("dock-seek-fill").style.width = `${pct * 100}%`;
    const dtEl = $("dock-time");
    if (dtEl) dtEl.textContent = `${fmtTime(cur)} / ${fmtTime(dur)}`;
    $("mini-prog-fill").style.width = `${pct * 100}%`;
    $("mini-elapsed").textContent = fmtTime(cur);
    $("mini-remain").textContent = `-${fmtTime(Math.max(0, dur - cur))}`;
    $("deck-elapsed").textContent = fmtTime(cur);
    $("deck-remain").textContent = `-${fmtTime(Math.max(0, dur - cur))}`;
    updateWaveform(pct);
    syncActiveLyric(cur);

    // Preload next track into standby element once active track is playing smoothly
    if (cur > 0.5 && !preloadedVideoId) {
      syncPreloadedNext();
    }

    if (state.adblock.enabled && state.adblock.skip_non_music && state.sponsorSegments.length) {
      for (const seg of state.sponsorSegments) {
        const key = `${seg.start}-${seg.end}`;
        if (!state.skippedSet.has(key) && cur >= seg.start && cur < seg.end - 0.5) {
          state.skippedSet.add(key);
          audio.currentTime = seg.end;
          toast(`Skipped ${seg.category.replace("_", " ")} segment`);
          fetch("/api/adblock", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ segments_skipped_inc: 1 }),
          }).then(refreshAdblockStats).catch(() => {});
          break;
        }
      }
    }
  }

  function handleAudioError(el) {
    if (!el.getAttribute("src")) return;
    const code = el.error ? el.error.code : 0;

    // Silent cache fallback if standby element errored
    if (el === preloadAudio) {
      if (preloadedVideoId && !preloadedCacheMode && !state.isCloud) {
        cacheOnlyIds.add(preloadedVideoId);
        preloadedCacheMode = true;
        preloadedUrl = `/api/stream/${encodeURIComponent(preloadedVideoId)}?cache=1`;
        preloadAudio.src = preloadedUrl;
        preloadAudio.load();
      }
      return;
    }

    if (el !== audio) return;
    clearStallWatchdog();
    const t = currentTrack();
    if (!t) return;

    console.error(`[stream] <audio> error code=${code} on ${t.videoId} (cacheFallback=${activeCacheFallbackUsed})`);

    // Escalate straight to backend yt-dlp disk-cache engine (same engine as working Downloads!)
    if (!activeCacheFallbackUsed && !isDownloaded(t.videoId) && !state.isCloud) {
      const resumeAt = audio.currentTime || 0;
      if (escalateToCachePlayback(t, resumeAt, `media-error-${code}`)) return;
    }

    wantPlaying = false;
    state.isPlaying = false;
    isBuffering = false;
    updatePlayStateUI();
    toast(state.isCloud && !state.auth.authenticated
      ? "Cloud IP blocked by YouTube — open YT Login to paste cookies.txt"
      : `Stream failed (code ${code}) — click Download or check server log`);
  }

  [audioA, audioB].forEach((el) => {
    el.addEventListener("timeupdate", () => handleActiveTimeUpdate(el));
    el.addEventListener("ended", () => { if (el === audio) nextTrack(); });
    el.addEventListener("error", () => handleAudioError(el));
    el.addEventListener("waiting", () => {
      if (el !== audio || !wantPlaying) return;
      isBuffering = true;
      updatePlayStateUI();
    });
    el.addEventListener("canplay", () => {
      if (el !== audio) return;
      isBuffering = false;
      clearStallWatchdog();
      updatePlayStateUI();
    });
    el.addEventListener("play", () => {
      if (el !== audio) return;
      state.isPlaying = true;
      updatePlayStateUI();
    });
    el.addEventListener("playing", () => {
      if (el !== audio) return;
      state.isPlaying = true;
      isBuffering = false;
      clearStallWatchdog();
      updatePlayStateUI();
      syncPreloadedNext();
    });
    el.addEventListener("pause", () => {
      if (el !== audio) return;
      // Only reflect paused state if user/end actually wanted pause (ignore transient src swap pauses)
      if (!wantPlaying) {
        state.isPlaying = false;
        isBuffering = false;
        updatePlayStateUI();
      }
    });
  });

  // ---------------- Search (with direct Download button per result) ----------------
  let searchTimer = null;
  async function runSearch(q) {
    if (!q.trim()) {
      $("search-popover").classList.add("hidden");
      return;
    }
    $("search-popover").classList.remove("hidden");
    $("search-status").textContent = "Searching YT Music...";
    try {
      const res = await fetch(`/api/search?q=${encodeURIComponent(q)}&filter=${state.searchFilter}`);
      const data = await res.json();
      const tracks = data.tracks || [];
      $("search-status").textContent = `${tracks.length} results`;
      tracks.slice(0, 3).forEach((tr, i) => prefetchTrack(tr, i === 0));
      const box = $("search-results");
      box.innerHTML = "";
      if (!tracks.length) {
        box.innerHTML = `<div style="padding:14px;color:rgba(255,255,255,0.6);font-size:13px">No YouTube Music results found.</div>`;
        return;
      }
      tracks.forEach((t, idx) => {
        const saved = isDownloaded(t.videoId);
        const row = document.createElement("div");
        row.className = "srow";
        row.innerHTML = `
          <img src="${t.thumbnail}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" />
          <div class="srow-meta">
            <div class="srow-title">${escapeHtml(t.title)}</div>
            <div class="srow-artist">${escapeHtml(t.artist)}</div>
          </div>
          <div class="srow-dur">${t.duration ? fmtTime(t.duration) : ""}</div>
          <button class="srow-jam-btn" title="Add to Jam Queue">+Jam</button>
          <button class="srow-dl-btn ${saved ? "done" : ""}" title="${saved ? "Downloaded" : "Download locally"}">
            ${saved
              ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="20 6 9 17 4 12"/></svg>'
              : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>'}
          </button>
        `;
        row.querySelector(".srow-jam-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          addTrackToJam(t);
        });
        row.querySelector(".srow-dl-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          downloadTrack(t);
        });
        bindHoverPrefetch(row, t);
        row.addEventListener("click", () => {
          setQueue(tracks, idx, data.title || `Search · ${q}`);
          $("search-popover").classList.add("hidden");
          playIndex(state.index, true);
        });
        box.appendChild(row);
      });
    } catch (_) {
      $("search-status").textContent = "Search failed";
    }
  }

  $("search-input").addEventListener("input", (e) => {
    const val = e.target.value;
    $("search-clear").classList.toggle("hidden", !val);
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => runSearch(val), 320);
  });
  $("search-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      clearTimeout(searchTimer);
      runSearch(e.target.value);
    }
  });
  $("search-clear").addEventListener("click", () => {
    $("search-input").value = "";
    $("search-clear").classList.add("hidden");
    $("search-popover").classList.add("hidden");
  });
  document.querySelectorAll(".stab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".stab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.searchFilter = btn.dataset.filter;
      runSearch($("search-input").value);
    });
  });

  // ---------------- Drawers (Queue / Lyrics / Library / Downloads) ----------------
  function openDrawer(mode, title) {
    if (state.drawerMode === mode && !$("side-drawer").classList.contains("hidden")) {
      $("side-drawer").classList.add("hidden");
      state.drawerMode = null;
      return;
    }
    state.drawerMode = mode;
    $("drawer-title").textContent = title;
    $("side-drawer").classList.remove("hidden");
    if (mode === "queue") renderQueueDrawer();
    else if (mode === "lyrics") renderLyricsInto($("drawer-body"));
    else if (mode === "library") renderLibraryDrawer();
    else if (mode === "downloads") {
      refreshDownloads(false).then(() => renderDownloadsDrawer(false));
    } else if (mode === "jam") {
      renderJamDrawer();
    } else if (mode === "auth") {
      renderAuthDrawer();
    } else if (mode === "account") {
      renderAccountDrawer();
    }
  }

  function renderQueueDrawer() {
    const body = $("drawer-body");
    const stats = computeArtistShuffleStats(state.queue);
    const statusText = state.shuffle
      ? `${stats.uniqueArtists} artists · ${stats.backToBack === 0 ? "0 back-to-back" : `${stats.backToBack} close`}`
      : `${state.queue.length} tracks · Original order`;

    body.innerHTML = `
      <div class="queue-toolbar">
        <div class="queue-tb-actions">
          <button id="q-btn-shuffle" class="queue-tb-btn ${state.shuffle ? "active" : ""}" title="Toggle Artist-Aware Shuffle">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 3h5v5M4 20 21 3M21 16v5h-5M15 15l6 6M4 4l5 5"/></svg>
            <span>Artist Shuffle ${state.shuffle ? "ON" : "OFF"}</span>
          </button>
          <button id="q-btn-reshuffle" class="queue-tb-btn icon-only" title="Re-spread tracks by artist">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2v6h-6"/><path d="M3 12a9 9 0 0 1 15-6.7L21 8"/><path d="M3 22v-6h6"/><path d="M21 12a9 9 0 0 1-15 6.7L3 16"/></svg>
            <span>Mix</span>
          </button>
        </div>
        <div class="queue-tb-meta">
          <span>${escapeHtml(statusText)}</span>
          ${state.shuffle ? '<span class="queue-tb-pill">ARTIST-SPACED</span>' : ""}
        </div>
      </div>
      <div id="q-list-wrap"></div>
    `;

    $("q-btn-shuffle").addEventListener("click", () => applyShuffleState(!state.shuffle));
    $("q-btn-reshuffle").addEventListener("click", reshuffleQueueNow);

    const wrap = $("q-list-wrap");
    state.queue.forEach((t, i) => {
      const row = document.createElement("div");
      const cls = i === state.index ? " active" : (i < state.index ? " played" : "");
      row.className = "qrow" + cls;
      row.innerHTML = `
        <span class="qrow-idx">${i === state.index ? "▸" : i + 1}</span>
        <img src="${t.thumbnail}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" />
        <div class="srow-meta">
          <div class="srow-title">${escapeHtml(t.title)}</div>
          <div class="srow-artist">${escapeHtml(t.artist)}</div>
        </div>
      `;
      row.addEventListener("click", () => playIndex(i));
      bindHoverPrefetch(row, t);
      wrap.appendChild(row);
    });
  }

  async function loadLibrary() {
    try {
      const r = await fetch("/api/library");
      state.library = await r.json();
    } catch (_) {}
  }

  function renderLibraryDrawer() {
    const body = $("drawer-body");
    body.innerHTML = `
      <div class="dl-card">
        <div class="dl-label">Import Playlist (Spotify / YouTube)</div>
        <div class="dl-path-row">
          <input id="import-pl-url" class="dl-path-input" placeholder="Paste Spotify or YT Music playlist URL..." />
          <button id="btn-import-pl" class="dl-btn primary">Import</button>
        </div>
        <div id="import-pl-status" style="font-size:11px;color:rgba(255,255,255,0.55)">Matches Spotify tracks on YouTube Music automatically.</div>
      </div>
      <div style="display:flex;gap:8px;margin-bottom:12px">
        <input id="new-pl-name" placeholder="New playlist name..." style="flex:1;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.16);border-radius:10px;padding:7px 10px;color:#fff;font-size:12px;outline:none" />
        <button id="btn-create-pl" class="pill-chip" style="height:32px;font-size:12px">+ Create</button>
      </div>
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:rgba(255,255,255,0.55);margin:10px 4px 6px">Liked Songs (${state.library.liked.length})</div>
      <div id="lib-liked-list"></div>
      <div style="font-size:11px;text-transform:uppercase;letter-spacing:1px;color:rgba(255,255,255,0.55);margin:14px 4px 6px">Playlists (${state.library.playlists.length})</div>
      <div id="lib-pl-list"></div>
    `;
    $("btn-import-pl").addEventListener("click", async () => {
      const url = $("import-pl-url").value.trim();
      if (!url) return toast("Paste a Spotify or YouTube playlist link");
      const btn = $("btn-import-pl");
      const statusEl = $("import-pl-status");
      btn.disabled = true;
      btn.textContent = "Importing...";
      statusEl.textContent = "Fetching & matching tracks on YouTube Music...";
      try {
        const r = await fetch("/api/library/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url }),
        });
        const d = await r.json();
        if (!r.ok) throw new Error(d.detail || "Import failed");
        await loadLibrary();
        renderLibraryDrawer();
        toast(`Imported ${d.importedCount} tracks from ${d.source === "spotify" ? "Spotify" : "YouTube"}!`);
      } catch (e) {
        statusEl.textContent = e.message || "Import failed";
        toast(e.message || "Import failed");
        btn.disabled = false;
        btn.textContent = "Import";
      }
    });
    $("btn-create-pl").addEventListener("click", async () => {
      const name = $("new-pl-name").value.trim();
      if (!name) return;
      await fetch("/api/library/playlists", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      await loadLibrary();
      syncLibraryToCloud();
      renderLibraryDrawer();
      toast(`Created "${name}"`);
    });

    const likedBox = $("lib-liked-list");
    state.library.liked.forEach((t, i) => {
      const row = document.createElement("div");
      row.className = "qrow";
      row.innerHTML = `<img src="${t.thumbnail}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" /><div class="srow-meta"><div class="srow-title">${escapeHtml(t.title)}</div><div class="srow-artist">${escapeHtml(t.artist)}</div></div>`;
      row.addEventListener("click", () => {
        setQueue(state.library.liked, i, "Liked Songs");
        playIndex(state.index, true);
      });
      likedBox.appendChild(row);
    });

    const plBox = $("lib-pl-list");
    state.library.playlists.forEach((pl) => {
      const row = document.createElement("div");
      row.className = "qrow";
      row.innerHTML = `<div class="srow-meta"><div class="srow-title">${escapeHtml(pl.name)}</div><div class="srow-artist">${pl.tracks.length} tracks</div></div>`;
      row.addEventListener("click", () => {
        if (!pl.tracks.length) return toast("Playlist is empty");
        setQueue(pl.tracks, 0, pl.name);
        playIndex(state.index, true);
      });
      plBox.appendChild(row);
    });
  }

  // ---------------- View Switching & Controls ----------------
  document.querySelectorAll(".vbtn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".vbtn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.view = btn.dataset.view;
      document.querySelectorAll(".view-panel").forEach((p) => p.classList.remove("active"));
      $(`view-${state.view}`).classList.add("active");
      $("pill-dock-wrap").classList.toggle("hidden", state.view === "deck");
    });
  });

  document.querySelectorAll("[data-act='play']").forEach((b) => b.addEventListener("click", togglePlay));
  document.querySelectorAll("[data-act='next']").forEach((b) => b.addEventListener("click", nextTrack));
  document.querySelectorAll("[data-act='prev']").forEach((b) => b.addEventListener("click", prevTrack));

  $("dock-seek-hit").addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    seekToPct(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  });
  $("mini-prog-track").addEventListener("click", (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    seekToPct(Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)));
  });

  $("dock-vol").addEventListener("input", (e) => setVolume(e.target.value));
  $("deck-vol").addEventListener("input", (e) => setVolume(e.target.value));
  $("btn-vol-toggle").addEventListener("click", () => $("vol-popover").classList.toggle("hidden"));

  function toggleShuffle() {
    applyShuffleState(!state.shuffle);
  }
  function cycleRepeat() {
    const order = ["off", "all", "one"];
    state.repeat = order[(order.indexOf(state.repeat) + 1) % order.length];
    syncShuffleRepeatUI();
    toast(`Repeat: ${state.repeat.toUpperCase()}`);
  }
  $("deck-shuffle").addEventListener("click", toggleShuffle);
  $("dock-shuffle").addEventListener("click", toggleShuffle);
  $("deck-repeat").addEventListener("click", cycleRepeat);
  $("dock-repeat").addEventListener("click", cycleRepeat);

  $("btn-lyrics-drawer").addEventListener("click", () => openDrawer("lyrics", "Lyrics"));
  $("btn-queue-drawer").addEventListener("click", () => openDrawer("queue", "Up Next"));
  $("btn-library").addEventListener("click", () => openDrawer("library", "Library"));
  $("btn-downloads").addEventListener("click", () => openDrawer("downloads", "Downloads"));
  $("btn-jam").addEventListener("click", () => openDrawer("jam", "Jam Session"));
  $("btn-auth").addEventListener("click", () => openDrawer("auth", "YouTube Login"));
  $("btn-account").addEventListener("click", () => openDrawer("account", "Account & Blends"));
  $("drawer-close").addEventListener("click", () => {
    $("side-drawer").classList.add("hidden");
    state.drawerMode = null;
  });

  $("btn-dl-track").addEventListener("click", () => downloadTrack(currentTrack()));
  $("menu-dl-now").addEventListener("click", () => {
    $("more-menu").classList.add("hidden");
    downloadTrack(currentTrack());
  });
  $("menu-dl-folder").addEventListener("click", () => {
    $("more-menu").classList.add("hidden");
    pickDownloadFolder();
  });

  $("btn-like").addEventListener("click", async () => {
    const t = currentTrack();
    if (!t) return;
    const r = await fetch("/api/library/like", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(t),
    });
    const d = await r.json();
    await loadLibrary();
    syncLibraryToCloud();
    $("btn-like").classList.toggle("liked", d.liked);
    toast(d.liked ? "Saved to Liked Songs" : "Removed from Liked Songs");
  });

  $("btn-more").addEventListener("click", (e) => {
    e.stopPropagation();
    $("more-menu").classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => {
    if (!e.target.closest("#more-menu") && !e.target.closest("#btn-more")) {
      $("more-menu").classList.add("hidden");
    }
    if (!e.target.closest(".search-wrap")) {
      $("search-popover").classList.add("hidden");
    }
    if (!e.target.closest(".vol-pop-wrap")) {
      $("vol-popover").classList.add("hidden");
    }
  });

  $("menu-jam-add").addEventListener("click", () => {
    $("more-menu").classList.add("hidden");
    addTrackToJam(currentTrack());
  });
  $("menu-radio").addEventListener("click", async () => {
    $("more-menu").classList.add("hidden");
    const t = currentTrack();
    if (!t) return;
    toast("Building YouTube Music Radio...");
    const r = await fetch(`/api/upnext/${encodeURIComponent(t.videoId)}`);
    const d = await r.json();
    if (d.tracks?.length) {
      setQueue(d.tracks, 0, `Radio · ${t.title}`);
      updateTrackUI();
      prefetchUpcoming();
      toast(`Queued ${d.tracks.length} radio tracks`);
    }
  });

  $("menu-add-pl").addEventListener("click", async () => {
    $("more-menu").classList.add("hidden");
    const t = currentTrack();
    if (!t) return;
    if (!state.library.playlists.length) {
      openDrawer("library", "Library");
      return toast("Create a playlist first");
    }
    const pl = state.library.playlists[0];
    await fetch(`/api/library/playlists/${pl.id}/add`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(t),
    });
    await loadLibrary();
    toast(`Added to "${pl.name}"`);
  });

  async function openWidget() {
    const r = await fetch("/api/widget/open", { method: "POST" });
    const d = await r.json();
    if (!d.native) window.open("/widget", "bituplayer_widget", "width=540,height=340");
  }
  $("btn-widget").addEventListener("click", openWidget);
  $("menu-open-widget").addEventListener("click", () => { $("more-menu").classList.add("hidden"); openWidget(); });

  $("btn-adblock").addEventListener("click", async () => {
    await fetch("/api/adblock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: !state.adblock.enabled }),
    });
    await refreshAdblockStats();
    toast(state.adblock.enabled ? "Ad-Blocker Active" : "Ad-Blocker Paused");
  });
  $("menu-toggle-sb").addEventListener("click", async () => {
    $("more-menu").classList.add("hidden");
    await fetch("/api/adblock", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ skip_non_music: !state.adblock.skip_non_music }),
    });
    await refreshAdblockStats();
    toast(`SponsorBlock Skip ${state.adblock.skip_non_music ? "ON" : "OFF"}`);
  });

  document.querySelectorAll(".etab").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".etab").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mode = btn.dataset.etab;
      $("vinyl-lyrics-box").classList.toggle("hidden", mode !== "lyrics");
      $("vinyl-bio-box").classList.toggle("hidden", mode !== "bio");
    });
  });

  $("coverflow-viewport").addEventListener("wheel", (e) => {
    e.preventDefault();
    if (e.deltaY > 12 || e.deltaX > 12) nextTrack();
    else if (e.deltaY < -12 || e.deltaX < -12) prevTrack();
  }, { passive: false });

  document.addEventListener("keydown", (e) => {
    if (e.target.tagName === "INPUT") return;
    if (e.code === "Space") { e.preventDefault(); togglePlay(); }
    else if (e.code === "ArrowRight") nextTrack();
    else if (e.code === "ArrowLeft") prevTrack();
    else if (e.code === "KeyS" && !e.ctrlKey && !e.metaKey) toggleShuffle();
  });

  $("btn-home").addEventListener("click", loadHome);

  if ($("poster-featured")) {
    $("poster-featured").addEventListener("click", (e) => {
      if (e.target.closest("#poster-feat-cta")) {
        e.stopPropagation();
      }
      togglePlay();
    });
  }
  document.querySelectorAll(".pf-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".pf-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mode = btn.dataset.pfilter;
      if (mode === "liked") {
        if (!state.library.liked.length) return toast("No liked songs yet");
        setQueue(state.library.liked, 0, "Liked Songs");
        playIndex(state.index, true);
      } else if (mode === "downloads") {
        const avail = state.downloads.list.filter((x) => x.exists);
        if (!avail.length) return toast("No downloaded songs yet");
        setQueue(avail, 0, "Local Downloads");
        playIndex(state.index, true);
      } else if (mode === "radio") {
        const cur = currentTrack();
        if (!cur) return;
        toast("Loading YT Music Radio...");
        const r = await fetch(`/api/upnext/${encodeURIComponent(cur.videoId)}`);
        const d = await r.json();
        if (d.tracks?.length) {
          setQueue(d.tracks, 0, `Radio · ${cur.title}`);
          playIndex(state.index, true);
        }
      } else if (mode === "home") {
        loadHome();
      } else {
        renderPosterView();
      }
    });
  });


  // ---------------- Sync with Widget & Poll Active Downloads ----------------
  function pushStateToBackend() {
    fetch("/api/state", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        track: currentTrack(),
        queue: state.queue.slice(0, 16),
        queueIndex: state.index,
        isPlaying: state.isPlaying,
        currentTime: audio.currentTime || 0,
        duration: Number.isFinite(audio.duration) ? audio.duration : (currentTrack()?.duration || 0),
        volume: audio.volume,
        shuffle: state.shuffle,
        repeat: state.repeat,
        contextTitle: state.contextTitle,
      }),
    }).catch(() => {});
  }

  setInterval(() => {
    if (state.isCloud) return;
    if (state.isPlaying) pushStateToBackend();
    if (state.downloads.active.some((j) => ["queued", "downloading", "processing"].includes(j.status))) {
      refreshDownloads(true);
    }
    fetch("/api/commands")
      .then((r) => r.json())
      .then((d) => {
        for (const c of (d.commands || [])) {
          if (c.action === "play") togglePlay();
          else if (c.action === "next") nextTrack();
          else if (c.action === "prev") prevTrack();
          else if (c.action === "seek" && typeof c.pct === "number") seekToPct(c.pct);
          else if (c.action === "volume" && typeof c.val === "number") setVolume(c.val);
          else if (c.action === "index" && typeof c.index === "number") playIndex(c.index, true);
        }
      })
      .catch(() => {});
  }, 850);


  function setGateStep(step) {
    const loginPane = $("mp-step-login");
    const userPane = $("mp-step-username");
    const dot1 = $("mp-step-dot-1");
    const dot2 = $("mp-step-dot-2");
    if (!loginPane || !userPane) return;
    const isUser = step === 2;
    loginPane.classList.toggle("hidden", isUser);
    userPane.classList.toggle("hidden", !isUser);
    dot1?.classList.toggle("active", !isUser);
    dot1?.classList.toggle("done", isUser);
    dot2?.classList.toggle("active", isUser);
    if (isUser) {
      setTimeout(() => $("um-input")?.focus(), 40);
    }
  }

  function renderGateGoogleButton() {
    const slot = $("mp-gis-slot");
    const hint = $("mp-gis-hint");
    if (!slot) return;
    if (!state.account.clientId) {
      slot.innerHTML = "";
      if (hint) {
        hint.textContent = "Google Client ID not configured on this server yet. Set GOOGLE_CLIENT_ID in Render Environment to enable 1-click Google Sign-In, or continue as Guest below.";
        hint.classList.remove("hidden");
      }
      return;
    }
    if (hint) hint.classList.add("hidden");
    ensureGisScript().then((ok) => {
      if (!ok) return;
      slot.innerHTML = "";
      window.google.accounts.id.initialize({
        client_id: state.account.clientId,
        callback: async (resp) => {
          if (resp && resp.credential) {
            try {
              await signInWithGoogleToken(resp.credential);
              const inp = $("um-input");
              if (inp && !inp.value.trim() && state.account.user?.name) {
                inp.value = state.account.user.name.split(" ")[0].slice(0, 24);
              }
              setGateStep(2);
            } catch (e) {
              toast(e.message || "Google sign-in failed");
            }
          }
        },
      });
      window.google.accounts.id.renderButton(slot, {
        theme: "filled_black",
        size: "large",
        shape: "pill",
        width: 310,
      });
    });
  }

  function openUsernameModal(force = false) {
    const saved = localStorage.getItem("bitu_jam_name") || "";
    const onboarded = localStorage.getItem("bitu_onboarded") === "1";
    if (saved && onboarded && !force) {
      jam.name = saved;
      return;
    }
    const modal = $("username-modal");
    const input = $("um-input");
    const submit = $("um-submit");
    const guestBtn = $("mp-guest-btn");
    const backBtn = $("mp-back-login");
    if (!modal || !input || !submit) return;

    input.value = saved || (state.account.user?.name ? state.account.user.name.split(" ")[0] : "");
    modal.classList.remove("hidden");

    if (force && saved) {
      setGateStep(2);
    } else if (state.account.authenticated) {
      setGateStep(2);
    } else {
      setGateStep(1);
      renderGateGoogleButton();
    }

    if (guestBtn) {
      guestBtn.onclick = () => setGateStep(2);
    }
    if (backBtn) {
      backBtn.onclick = () => {
        setGateStep(1);
        renderGateGoogleButton();
      };
    }

    const finish = () => {
      const val = (input.value || "").trim().slice(0, 24) || "Encore";
      jam.name = val;
      localStorage.setItem("bitu_jam_name", val);
      localStorage.setItem("bitu_onboarded", "1");
      modal.classList.add("hidden");
      toast(`Welcome, ${val}`);
      if (state.drawerMode === "jam") renderJamDrawer();
    };
    submit.onclick = finish;
    input.onkeydown = (e) => { if (e.key === "Enter") finish(); };
  }

  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function loadHome() {
    try {
      const r = await fetch("/api/home");
      const d = await r.json();
      if (d.tracks?.length) {
        setQueue(d.tracks, 0, d.title || "YouTube Music · Quick Picks");
        updateTrackUI();
        prefetchTrack(state.queue[0], true);
        prefetchTrack(state.queue[1], true);
      }
    } catch (_) {
      toast("Could not load YouTube Music home");
    }
  }

  initWaveform();
  syncShuffleRepeatUI();
  openUsernameModal(false);
  setVolume(0.85);
  loadLibrary();
  refreshDownloads(false);
  refreshAccountState();
  refreshAuthStatus();
  refreshAdblockStats();
  loadHome();
  const urlJamCode = new URLSearchParams(location.search).get("jam");
  if (urlJamCode) {
    openDrawer("jam", "Jam Session");
    connectJamSocket(urlJamCode, false);
  }
})();
