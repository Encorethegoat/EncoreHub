(() => {
  "use strict";

  const _nativeOpen = window.open.bind(window);
  window.open = function () {
    console.warn("[EncoreHUB Ad-Shield] Blocked automatic popup/redirect attempt.");
    return null;
  };

  const TMDB_DIRECT_BASE = "https://api.themoviedb.org/3";
  const IMG_POSTER = "https://image.tmdb.org/t/p/w342";
  const IMG_BACKDROP = "https://image.tmdb.org/t/p/w1280";
  const CACHE_TTL = 15 * 60 * 1000;

  const SANDBOX_MODES = {
    strict: "allow-scripts allow-same-origin allow-forms allow-presentation allow-fullscreen",
    balanced: "allow-scripts allow-same-origin allow-forms allow-presentation allow-fullscreen allow-popups",
    relaxed: null
  };
  const MODE_CYCLE = ["strict", "balanced", "relaxed"];
  const REF_CYCLE = ["origin", "strict-origin-when-cross-origin", "no-referrer"];

  const KNOWN_AD_OR_SANDBOX_SENSITIVE = new Set([
    "vidlink", "vidsrc-embed", "videasy", "111movies", "vidzee", "vidsrc",
    "2embed", "mapple", "primesrc", "multiembed", "autoembed", "vixsrc",
    "vidlove", "vidfast", "filmu", "vidcore", "vaplayer", "vares",
    "vidking", "vidbolt", "vidnest", "vidsrcsu", "vidgod", "vidsrcme", "1embed"
  ]);

  function loadJson(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch { return fallback; }
  }

  function initialDefaultMode() {
    const saved = localStorage.getItem("eh_default_mode");
    if (saved && MODE_CYCLE.includes(saved)) return saved;
    if (localStorage.getItem("eh_strict_shield") === "false") return "relaxed";
    return "relaxed";
  }

  const state = {
    tab: "home",
    apiKey: localStorage.getItem("eh_tmdb_key") || "",
    preferredServer: localStorage.getItem("eh_server") || "",
    defaultMode: initialDefaultMode(),
    defaultRef: localStorage.getItem("eh_default_ref") || "origin",
    askBeforeRelax: localStorage.getItem("eh_ask_before_relax") !== "false",
    showCompatStrip: localStorage.getItem("eh_show_compat_strip") !== "false",
    serverPrefs: loadJson("eh_server_prefs", {}),
    sessionOverrides: {},
    watchlist: loadJson("eh_watchlist", []),
    history: loadJson("eh_history", []),
    watchProgress: loadJson("eh_watch_progress", {}),
    currentMedia: null,
    currentServerId: "",
    currentStreamUrl: "",
    currentEffectiveMode: "strict",
    currentEffectiveRef: "origin",
    compatDismissedForKey: "",
    pendingConfirm: null,
    season: 1,
    episode: 1,
    episodesList: [],
    heroItem: null,
    searchAbort: null
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.EncoreShell.escapeHtml(s);
  const toast = (m) => window.EncoreShell.showToast(m);

  window.addEventListener("beforeunload", (e) => {
    if ($("playerBackdrop").classList.contains("open") && state.currentEffectiveMode !== "strict") {
      e.preventDefault();
      e.returnValue = "";
      return "";
    }
  });

  function resolveImg(path, base) {
    if (!path) return "";
    return path.startsWith("http") ? path : `${base}${path}`;
  }

  function getServers() { return window.SHARED_STREAM_SERVERS || []; }
  function getServerById(id) {
    const servers = getServers();
    return servers.find((s) => s.id === id) || servers[0] || null;
  }
  function isAdFreeServer(server) {
    if (!server) return false;
    if (/no\s*ads/i.test(server.name || "")) return true;
    return !KNOWN_AD_OR_SANDBOX_SENSITIVE.has(server.id);
  }
  function getDefaultServerId() {
    const servers = getServers();
    if (state.preferredServer && servers.some((s) => s.id === state.preferredServer)) return state.preferredServer;
    return window.SHARED_STREAM_DEFAULT_SERVER || (servers[0] && servers[0].id) || "cinezo";
  }
  function getEffectiveSettings(serverId) {
    const saved = state.serverPrefs[serverId];
    const sess = state.sessionOverrides[serverId];
    const mode = (sess && sess.mode) || (saved && saved.mode) || state.defaultMode;
    const ref = (sess && sess.ref) || (saved && saved.ref) || state.defaultRef;
    return { mode, ref, hasSavedRule: Boolean(saved) };
  }
  function savePrefs() {
    localStorage.setItem("eh_default_mode", state.defaultMode);
    localStorage.setItem("eh_default_ref", state.defaultRef);
    localStorage.setItem("eh_ask_before_relax", String(state.askBeforeRelax));
    localStorage.setItem("eh_show_compat_strip", String(state.showCompatStrip));
    localStorage.setItem("eh_server_prefs", JSON.stringify(state.serverPrefs));
  }
  function modeLabel(m) { return m === "strict" ? "Strict" : (m === "balanced" ? "Balanced" : "Relaxed"); }

  function syncShieldUI(effectiveMode = state.currentEffectiveMode, effectiveRef = state.currentEffectiveRef) {
    const badge = $("shieldStatusBadge");
    const railBtn = $("railShieldBtn");
    const playerBtn = $("playerShieldBtn");
    const refBtn = $("playerRefBtn");
    const statusTag = $("serverStatusTag");

    badge.className = "shield-badge" + (state.defaultMode === "strict" ? "" : ` ${state.defaultMode}`);
    badge.innerHTML = `<span class="dot"></span> Shield: ${modeLabel(state.defaultMode)}`;

    railBtn.classList.remove("shield-on", "shield-balanced", "shield-relaxed");
    if (state.defaultMode === "strict") railBtn.classList.add("shield-on");
    else if (state.defaultMode === "balanced") railBtn.classList.add("shield-balanced");
    else railBtn.classList.add("shield-relaxed");
    railBtn.title = `Default Shield: ${modeLabel(state.defaultMode)} (click to cycle)`;

    playerBtn.className = "btn-shield" + (effectiveMode === "strict" ? " active" : ` ${effectiveMode}`);
    if (effectiveMode === "strict") playerBtn.textContent = "Shield: Strict";
    else if (effectiveMode === "balanced") playerBtn.textContent = "Shield: Balanced";
    else playerBtn.textContent = "Shield: Relaxed";

    refBtn.textContent = `Ref: ${effectiveRef}`;

    statusTag.className = `server-status-tag ${effectiveMode}`;
    const s = getServerById(state.currentServerId);
    const saved = Boolean(state.serverPrefs[state.currentServerId]);
    statusTag.textContent = s ? `${modeLabel(effectiveMode)}${saved ? " · Saved" : ""}` : "";

    updateCompatStrip();
  }

  function updateCompatStrip() {
    const strip = $("compatStrip");
    const key = `${state.currentMedia?.id || ""}:${state.currentServerId}:${state.currentEffectiveMode}`;
    const show = state.showCompatStrip && state.currentMedia && state.currentEffectiveMode !== "relaxed" && state.compatDismissedForKey !== key;
    strip.style.display = show ? "flex" : "none";
    if (show) {
      const m = state.currentMedia;
      const tmdbId = m.tmdb_id || (String(m.id).startsWith("tt") ? "" : m.id);
      const server = getServerById(state.currentServerId);
      if (!tmdbId && server && !server.imdbRequired) {
        $("compatStripText").innerHTML = `This title only has an IMDb ID — if <strong>${esc(server.name)}</strong> is blank, try <strong>VidSrc Embed</strong> or <strong>PrimeSrc</strong>.`;
      } else if (state.currentEffectiveMode === "balanced") {
        $("compatStripText").innerHTML = `Still seeing <strong>"Please Disable Sandbox"</strong>? Step up to full Relaxed mode.`;
      } else {
        $("compatStripText").innerHTML = `Showing <strong>"Please Disable Sandbox"</strong>, ads check, or a blank screen?`;
      }
    }
  }

  function mountIframe(url, mode, refPolicy) {
    const host = $("webIframeHost") || $("videoWrap");
    const iframe = document.createElement("iframe");
    iframe.id = "playerIframe";
    iframe.allowFullscreen = true;
    iframe.setAttribute("allow", "autoplay; fullscreen; encrypted-media; picture-in-picture");
    iframe.setAttribute("referrerpolicy", refPolicy || "origin");
    const sandboxVal = SANDBOX_MODES[mode];
    if (sandboxVal) iframe.setAttribute("sandbox", sandboxVal);
    iframe.src = url;
    host.innerHTML = "";
    host.appendChild(iframe);
  }

  function clearIframe() {
    const host = $("webIframeHost");
    if (host) {
      host.innerHTML = `<iframe id="playerIframe" src="about:blank" allowfullscreen></iframe>`;
    }
  }

  // ==================== WATCH TIMELINE SAVER & AUTO-RESUME ENGINE ====================
  const RESUME_PARAM_MAP = {
    videasy: "progress",
    vidking: "progress",
    cinezo: "progress",
    cinesrc: "progress",
    vidcore: "progress",
    vidzee: "progress",
    vidnest: "progress",
    "111movies": "progress",
    vidsrcsu: "progress",
    vidlink: "startAt",
    vidfast: "startAt",
    vixsrc: "startAt"
  };

  let liveWatchSec = 0;
  let liveWatchDur = 0;
  let hasExactTelemetry = false;
  let lastExactMsgAt = 0;
  let lastSavedAt = 0;
  let watchTickTimer = null;

  function fmtWatchSec(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    if (h > 0) return `${h}:${m < 10 ? "0" : ""}${m}:${r < 10 ? "0" : ""}${r}`;
    return `${m}:${r < 10 ? "0" : ""}${r}`;
  }

  function parseManualTimestamp(input) {
    const clean = String(input || "").trim();
    if (!clean) return -1;
    if (/^\d+$/.test(clean)) return parseInt(clean, 10) * 60; // plain number = minutes
    const parts = clean.split(":").map((p) => parseInt(p.trim(), 10));
    if (parts.some((n) => Number.isNaN(n) || n < 0)) return -1;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return -1;
  }

  function watchKey(media, season = null, episode = null) {
    if (!media) return "";
    const type = media.media_type || (media.first_air_date ? "tv" : "movie");
    const id = media.external_ids?.imdb_id || media.id;
    if (!id) return "";
    return type === "tv" ? `tv:${id}:s${season || 1}:e${episode || 1}` : `movie:${id}`;
  }

  function getSavedProgress(media, season = null, episode = null) {
    const k = watchKey(media, season, episode);
    if (!k) return null;
    const rec = state.watchProgress[k];
    return (rec && Number.isFinite(rec.currentTime) && rec.currentTime >= 0) ? rec : null;
  }

  function saveWatchProgressMap() {
    // Keep up to 160 most recently watched entries
    const entries = Object.entries(state.watchProgress);
    if (entries.length > 160) {
      entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
      state.watchProgress = Object.fromEntries(entries.slice(0, 160));
    }
    localStorage.setItem("eh_watch_progress", JSON.stringify(state.watchProgress));
  }

  function updateWatchTimePill() {
    const wrap = $("watchTimeWrap");
    const btn = $("watchTimeBtn");
    if (!wrap || !btn) return;
    if (!state.currentMedia) { wrap.style.display = "none"; return; }
    wrap.style.display = "inline-flex";
    const sec = Math.floor(liveWatchSec || 0);
    btn.classList.toggle("live", hasExactTelemetry);
    if (sec >= 5) {
      btn.textContent = `${hasExactTelemetry ? "●" : "⏱"} ${fmtWatchSec(sec)}`;
    } else {
      btn.textContent = "⏱ Set Time";
    }
  }

  function persistCurrentTimeline(force = false) {
    const m = state.currentMedia;
    if (!m) return;
    const now = Date.now();
    if (!force && now - lastSavedAt < 9000) return;
    lastSavedAt = now;

    const k = watchKey(m, state.season, state.episode);
    if (!k) return;
    const sec = Math.max(0, Math.floor(liveWatchSec || 0));
    const dur = Math.max(0, Math.floor(liveWatchDur || (currentRuntimeMin * 60) || 0));

    state.watchProgress[k] = {
      currentTime: sec,
      duration: dur,
      serverId: state.currentServerId || "",
      exact: Boolean(hasExactTelemetry),
      updatedAt: now
    };
    saveWatchProgressMap();

    // Sync percentage & timestamp onto Continue Watching history entry
    const histIdx = state.history.findIndex((h) => String(h.id) === String(m.id) && h.media_type === m.media_type);
    if (histIdx >= 0) {
      const pct = dur > 30 ? Math.max(2, Math.min(99, Math.round((sec / dur) * 100))) : (sec >= 10 ? 15 : state.history[histIdx].progress || 10);
      state.history[histIdx].progress = pct;
      state.history[histIdx].savedTime = sec;
      state.history[histIdx].durationSec = dur;
      state.history[histIdx].serverId = state.currentServerId || state.history[histIdx].serverId || "";
      if (m.media_type === "tv") {
        state.history[histIdx].season = state.season;
        state.history[histIdx].episode = state.episode;
      }
      saveStorage();
    }
    updateWatchTimePill();
  }

  function startWatchTicker(initialSec = 0, initialDur = 0) {
    clearInterval(watchTickTimer);
    liveWatchSec = Math.max(0, Number(initialSec) || 0);
    liveWatchDur = Math.max(0, Number(initialDur) || (currentRuntimeMin * 60) || 0);
    hasExactTelemetry = false;
    lastExactMsgAt = 0;
    updateWatchTimePill();

    watchTickTimer = setInterval(() => {
      if (!state.currentMedia || !$("playerBackdrop").classList.contains("open")) return;
      const now = Date.now();
      // If iframe didn't emit postMessage in last 10s, gently track elapsed viewing time so progress still saves!
      if (now - lastExactMsgAt > 10000) {
        hasExactTelemetry = false;
        const maxCap = liveWatchDur > 60 ? liveWatchDur - 5 : (currentRuntimeMin > 0 ? currentRuntimeMin * 60 - 5 : 14400);
        if (liveWatchSec < maxCap) liveWatchSec += 5;
        persistCurrentTimeline(false);
        refreshPlayerEndTime();
      }
    }, 5000);
  }

  function stopWatchTicker() {
    if (state.currentMedia && liveWatchSec >= 5) persistCurrentTimeline(true);
    clearInterval(watchTickTimer);
    watchTickTimer = null;
    if ($("watchTimeWrap")) $("watchTimeWrap").style.display = "none";
  }

  // Throttled listener for live playback progress from embed iframes (max 1x/sec -> zero main-thread spam!)
  let lastMsgHandledMs = 0;
  window.addEventListener("message", (ev) => {
    if (!state.currentMedia || !$("playerBackdrop").classList.contains("open")) return;
    const nowMsg = Date.now();
    if (nowMsg - lastMsgHandledMs < 950) return;
    lastMsgHandledMs = nowMsg;
    let msg = ev.data;
    if (typeof msg === "string") {
      if (!msg.trim().startsWith("{")) return;
      try { msg = JSON.parse(msg); } catch { return; }
    }
    if (!msg || typeof msg !== "object") return;

    let cur = NaN, dur = NaN, evName = "";
    const d = (msg.data && typeof msg.data === "object") ? msg.data : msg;

    if (msg.type === "PLAYER_EVENT" && d) {
      evName = String(d.event || "").toLowerCase();
      cur = Number(d.currentTime ?? d.time ?? d.timestamp);
      dur = Number(d.duration);
    } else if (msg.type === "MEDIA_DATA" && d) {
      // VidLink MEDIA_DATA dictionary keyed by TMDB/IMDb id
      const firstVal = Object.values(d).find((v) => v && typeof v === "object" && (v.progress || v.last_episode_watched));
      if (firstVal && firstVal.progress) {
        cur = Number(firstVal.progress.watched ?? firstVal.progress.currentTime);
        dur = Number(firstVal.progress.duration);
      }
    } else {
      evName = String(msg.event || d.event || msg.type || "").toLowerCase();
      cur = Number(d.currentTime ?? d.timestamp ?? d.watched ?? d.time ?? d.progress?.watched);
      dur = Number(d.duration ?? d.progress?.duration);
    }

    if (Number.isFinite(cur) && cur >= 0 && cur < 43200) {
      liveWatchSec = cur;
      if (Number.isFinite(dur) && dur > 30 && dur < 43200) {
        liveWatchDur = dur;
        currentRuntimeMin = Math.round(dur / 60);
        currentRuntimeEstimated = false;
      }
      hasExactTelemetry = true;
      lastExactMsgAt = Date.now();
      updateWatchTimePill();
      refreshPlayerEndTime();
      const important = evName === "pause" || evName === "seeked" || evName === "ended";
      if (cur >= 3 || important) persistCurrentTimeline(important);
    }
  });

  function applyResumeParamToUrl(url, serverId, startSec) {
    const sec = Math.floor(Number(startSec) || 0);
    if (sec < 10) return url;
    const paramName = RESUME_PARAM_MAP[serverId];
    if (!paramName) return url;
    try {
      const u = new URL(url);
      u.searchParams.set(paramName, String(sec));
      return u.toString();
    } catch {
      const sep = url.includes("?") ? "&" : "?";
      return `${url}${sep}${paramName}=${sec}`;
    }
  }

  function buildStreamUrl(server, media, resumeSec = 0) {
    const tmdbId = media.tmdb_id || (String(media.id).startsWith("tt") ? "" : media.id);
    const imdbId = media.external_ids?.imdb_id || (String(media.id).startsWith("tt") ? media.id : "");
    const effectiveId = tmdbId || imdbId;
    const base = media.media_type === "tv"
      ? server.getUrl(effectiveId, imdbId, state.season, state.episode)
      : server.getUrl(effectiveId, imdbId, null, null);
    return applyResumeParamToUrl(base, server.id, resumeSec);
  }

  function findNextSafeServerId(fromId) {
    const servers = getServers();
    if (!servers.length) return null;
    const startIdx = Math.max(0, servers.findIndex((s) => s.id === fromId));
    for (let step = 1; step <= servers.length; step++) {
      const cand = servers[(startIdx + step) % servers.length];
      const eff = getEffectiveSettings(cand.id);
      if (isAdFreeServer(cand) && eff.mode !== "relaxed" && cand.id !== fromId) return cand.id;
    }
    return null;
  }

  function openConfirmPopup({ serverId, reasonTitle, reasonDesc, suggestedMode, suggestedRef }) {
    const server = getServerById(serverId);
    if (!server) return;
    state.pendingConfirm = { serverId };
    $("confirmTitle").textContent = reasonTitle || `Allow Sandbox Off / Ads for ${server.name}?`;
    $("confirmDesc").textContent = reasonDesc || `"${server.name}" may show ads or require disabling the sandbox to play.`;
    $("confirmModeSelect").value = suggestedMode || "relaxed";
    $("confirmRefSelect").value = suggestedRef || state.defaultRef || "origin";
    $("confirmRememberCheck").checked = false;
    $("confirmRememberLabel").textContent = `Remember this choice for ${server.name}`;
    $("adConfirmBackdrop").classList.add("open");
  }

  function closeConfirmPopup(revertSelect = true) {
    $("adConfirmBackdrop").classList.remove("open");
    state.pendingConfirm = null;
    if (revertSelect && state.currentServerId) $("serverSelect").value = state.currentServerId;
  }

  function executeStream(serverId, mode, ref, { overrideStartSec = null } = {}) {
    const m = state.currentMedia;
    const server = getServerById(serverId);
    if (!m || !server) return;
    state.currentServerId = server.id;
    state.currentEffectiveMode = mode;
    state.currentEffectiveRef = ref;

    const saved = getSavedProgress(m, state.season, state.episode);
    let resumeSec = 0;
    if (overrideStartSec !== null) {
      resumeSec = Math.max(0, Math.floor(overrideStartSec));
    } else if (saved && saved.currentTime >= 10) {
      const done = saved.duration > 60 && (saved.currentTime / saved.duration) > 0.96;
      resumeSec = done ? 0 : Math.floor(saved.currentTime);
    }

    const url = buildStreamUrl(server, m, resumeSec);
    state.currentStreamUrl = url;
    startWatchTicker(resumeSec, (saved && saved.duration) || 0);
    if (resumeSec >= 10 && overrideStartSec === null) {
      toast(`Resuming at ${fmtWatchSec(resumeSec)}`);
    }

    const tmdbId = m.tmdb_id || (String(m.id).startsWith("tt") ? "" : m.id);
    const idWarn = $("idWarning");
    if (!tmdbId && !server.imdbRequired) {
      idWarn.textContent = "IMDb-only ID";
      idWarn.style.display = "inline-block";
    } else {
      idWarn.style.display = "none";
    }

    populateServerUI(server.id);
    syncShieldUI(mode, ref);
    mountIframe(url, mode, ref);
    recordHistory(m, state.season, state.episode);
  }

  function requestPlayWithServer(serverId, { allowPrompt = true, forcePrompt = false, promptReason = "" } = {}) {
    const m = state.currentMedia;
    const server = getServerById(serverId);
    if (!m || !server) return;
    const eff = getEffectiveSettings(server.id);
    const adFree = isAdFreeServer(server);
    const shouldPrompt =
      forcePrompt ||
      (allowPrompt && state.askBeforeRelax && !adFree && !eff.hasSavedRule && !state.sessionOverrides[server.id] && eff.mode === "strict");

    if (shouldPrompt) {
      openConfirmPopup({
        serverId: server.id,
        reasonTitle: forcePrompt ? `Disable Sandbox on ${server.name}?` : `${server.name} May Require Ads / Sandbox Off`,
        reasonDesc: promptReason || (forcePrompt
          ? `If "${server.name}" shows "Please Disable Sandbox" or stays blank, allow Relaxed mode below to play it.`
          : `"${server.name}" isn't marked as ad-free and often blocks sandboxed playback or opens ads. Allow disabling the sandbox?`),
        suggestedMode: "relaxed",
        suggestedRef: eff.ref
      });
      return;
    }
    executeStream(server.id, eff.mode, eff.ref);
  }

  function switchServer(serverId, opts = { allowPrompt: true }) {
    state.preferredServer = serverId;
    localStorage.setItem("eh_server", serverId);
    requestPlayWithServer(serverId, opts);
  }

  function cycleDefaultMode() {
    const idx = MODE_CYCLE.indexOf(state.defaultMode);
    state.defaultMode = MODE_CYCLE[(idx + 1) % MODE_CYCLE.length];
    savePrefs();
    syncShieldUI(state.currentEffectiveMode, state.currentEffectiveRef);
    toast(`Default Shield: ${modeLabel(state.defaultMode)}`);
  }

  async function apiFetch(path, params = {}, signal = null) {
    const cacheKey = "eh_mv_" + (state.apiKey ? "key_" : "px_") + path + JSON.stringify(params);
    const cached = sessionStorage.getItem(cacheKey);
    if (cached) {
      const { ts, data } = JSON.parse(cached);
      if (Date.now() - ts < CACHE_TTL) return data;
    }
    let res;
    if (state.apiKey) {
      const url = new URL(TMDB_DIRECT_BASE + path);
      url.searchParams.set("language", "en-US");
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      const headers = { accept: "application/json" };
      if (state.apiKey.startsWith("eyJ")) headers.Authorization = `Bearer ${state.apiKey}`;
      else url.searchParams.set("api_key", state.apiKey);
      res = await fetch(url.toString(), { headers, signal });
    } else {
      const url = new URL(`${window.ENCORE_API_BASE || window.location.origin}/api/tmdb`);
      url.searchParams.set("path", path);
      url.searchParams.set("language", "en-US");
      for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
      }
      res = await fetch(url.toString(), { signal });
    }
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`Invalid response (HTTP ${res.status})`); }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    try { sessionStorage.setItem(cacheKey, JSON.stringify({ ts: Date.now(), data })); } catch {}
    return data;
  }

  function saveStorage() {
    localStorage.setItem("eh_watchlist", JSON.stringify(state.watchlist));
    localStorage.setItem("eh_history", JSON.stringify(state.history.slice(0, 20)));
  }

  function isInWatchlist(id, type) { return state.watchlist.some((i) => String(i.id) === String(id) && i.media_type === type); }
  function toggleWatchlist(item) {
    const type = item.media_type || (item.first_air_date ? "tv" : "movie");
    const idx = state.watchlist.findIndex((i) => String(i.id) === String(item.id) && i.media_type === type);
    if (idx >= 0) state.watchlist.splice(idx, 1);
    else state.watchlist.unshift({
      id: item.id, tmdb_id: item.tmdb_id || null, media_type: type,
      title: item.title || item.name, poster_path: item.poster_path, backdrop_path: item.backdrop_path,
      overview: item.overview, vote_average: item.vote_average, runtime: item.runtime || "",
      genres: item.genres || [], cast: item.cast || [], release_date: item.release_date || item.first_air_date
    });
    saveStorage();
    updateWatchlistButtons();
    if (state.tab === "watchlist") renderWatchlist();
  }

  function updateWatchlistButtons() {
    if (state.heroItem) {
      const type = state.heroItem.media_type || (state.heroItem.first_air_date ? "tv" : "movie");
      $("heroWatchlistBtn").textContent = isInWatchlist(state.heroItem.id, type) ? "✓ In Library" : "+ Library";
    }
    if (state.currentMedia) {
      $("modalWatchlistBtn").textContent = isInWatchlist(state.currentMedia.id, state.currentMedia.media_type) ? "✓ In Library" : "+ Library";
    }
  }

  function recordHistory(media, season, episode) {
    const saved = getSavedProgress(media, season, episode);
    const sec = saved ? Math.floor(saved.currentTime || 0) : 0;
    const dur = saved ? Math.floor(saved.duration || 0) : (parseRuntimeMinutes(media.runtime, media.media_type) * 60);
    const pct = (sec >= 10 && dur > 30) ? Math.max(2, Math.min(99, Math.round((sec / dur) * 100))) : 4;
    state.history = state.history.filter((h) => !(String(h.id) === String(media.id) && h.media_type === media.media_type));
    state.history.unshift({
      id: media.id, tmdb_id: media.tmdb_id || null, media_type: media.media_type,
      title: media.title || media.name, poster_path: media.poster_path, backdrop_path: media.backdrop_path,
      overview: media.overview, vote_average: media.vote_average, runtime: media.runtime || "",
      genres: media.genres || [], cast: media.cast || [], release_date: media.release_date || media.first_air_date,
      season: media.media_type === "tv" ? season : null,
      episode: media.media_type === "tv" ? episode : null,
      serverId: state.currentServerId || (saved && saved.serverId) || "",
      savedTime: sec,
      durationSec: dur,
      progress: pct
    });
    saveStorage();
  }

  // ==================== IRL MOVIE END-TIME CALCULATOR & CINEMA FULLSCREEN ====================
  function parseRuntimeMinutes(raw, mediaType = "movie") {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.round(raw);
    const s = String(raw || "").trim();
    if (!s) return mediaType === "tv" ? 45 : 0;
    let mins = 0;
    const hMatch = s.match(/(\d+)\s*h(?:r|rs|our|ours)?\b/i);
    const mMatch = s.match(/(\d+)\s*m(?:in|ins|inute|inutes)?\b/i);
    if (hMatch) mins += parseInt(hMatch[1], 10) * 60;
    if (mMatch) mins += parseInt(mMatch[1], 10);
    if (mins > 0) return mins;
    const pure = s.match(/^(\d+)$/);
    if (pure) return parseInt(pure[1], 10);
    return mediaType === "tv" ? 45 : 0;
  }

  function formatIrlClock(dateObj) {
    return dateObj.toLocaleTimeString([], { hour: "numeric", minute: "2-digit", hour12: true });
  }

  let endTimeInterval = null;
  let movieStartedAt = 0;
  let currentRuntimeMin = 0;
  let currentRuntimeEstimated = false;

  function refreshPlayerEndTime() {
    const pill = $("playerEndTimePill");
    if (!pill) return;
    if (!currentRuntimeMin || !movieStartedAt) {
      pill.style.display = "none";
      return;
    }
    const totalSec = liveWatchDur > 60 ? liveWatchDur : (currentRuntimeMin * 60);
    const remSec = Math.max(0, totalSec - (liveWatchSec || 0));
    const endDate = new Date(Date.now() + remSec * 1000);
    const remMin = Math.max(0, Math.ceil(remSec / 60));
    const prefix = currentRuntimeEstimated ? "Ends ~" : "Ends at ";
    pill.textContent = remMin > 0
      ? `${prefix}${formatIrlClock(endDate)} · ${remMin}m left`
      : `Finished at ${formatIrlClock(endDate)}`;
    pill.style.display = "inline-flex";
  }

  function startMovieEndTime(rawRuntime, mediaType) {
    clearInterval(endTimeInterval);
    const explicitMin = parseRuntimeMinutes(rawRuntime, "movie");
    if (explicitMin > 0) {
      currentRuntimeMin = explicitMin;
      currentRuntimeEstimated = false;
    } else if (mediaType === "tv") {
      currentRuntimeMin = 45;
      currentRuntimeEstimated = true;
    } else {
      currentRuntimeMin = 0;
      currentRuntimeEstimated = false;
    }
    movieStartedAt = Date.now();
    refreshPlayerEndTime();
    if (currentRuntimeMin > 0) {
      endTimeInterval = setInterval(refreshPlayerEndTime, 15000);
    }
  }

  function stopMovieEndTime() {
    clearInterval(endTimeInterval);
    endTimeInterval = null;
    movieStartedAt = 0;
    currentRuntimeMin = 0;
    if ($("playerEndTimePill")) $("playerEndTimePill").style.display = "none";
  }

  function enterCinemaFullscreen() {
    document.documentElement.classList.add("movie-cinema-full");
    document.body.classList.add("movie-cinema-full");
    if ($("playerFullBtn")) $("playerFullBtn").textContent = "⛶ Exit";
    if (window.EncoreShell && window.EncoreShell.setNativeFullscreen) window.EncoreShell.setNativeFullscreen("on");
  }

  function exitCinemaFullscreen() {
    document.documentElement.classList.remove("movie-cinema-full");
    document.body.classList.remove("movie-cinema-full", "hud-idle");
    if ($("playerFullBtn")) $("playerFullBtn").textContent = "⛶ Full";
    if (window.EncoreShell && window.EncoreShell.setNativeFullscreen) window.EncoreShell.setNativeFullscreen("off");
  }

  function toggleCinemaFullscreen() {
    if (document.body.classList.contains("movie-cinema-full")) exitCinemaFullscreen();
    else enterCinemaFullscreen();
  }

  function renderHero(item) {
    if (!item) return;
    state.heroItem = item;
    const type = item.media_type || (item.first_air_date ? "tv" : "movie");
    const backdrop = resolveImg(item.backdrop_path || item.poster_path, IMG_BACKDROP);
    const posterFallback = resolveImg(item.poster_path, IMG_POSTER);
    if (backdrop) {
      const pre = new Image();
      pre.referrerPolicy = "no-referrer";
      pre.onload = () => { $("stageBackdrop").style.backgroundImage = `url("${backdrop}")`; };
      pre.onerror = () => {
        $("stageBackdrop").style.backgroundImage = posterFallback && posterFallback !== backdrop
          ? `url("${posterFallback}")` : "radial-gradient(circle at 70% 25%, rgba(124,58,237,0.22), transparent 60%)";
      };
      pre.src = backdrop;
    } else {
      $("stageBackdrop").style.backgroundImage = "radial-gradient(circle at 70% 25%, rgba(124,58,237,0.22), transparent 60%)";
    }
    $("heroTitle").textContent = item.title || item.name || "Untitled";
    $("heroOverview").textContent = item.overview || "Click Play to start streaming.";
    const year = (item.release_date || item.first_air_date || "").slice(0, 4);
    const rating = item.vote_average ? Number(item.vote_average).toFixed(1) : "";
    const runtime = item.runtime || (type === "tv" ? "Series" : "Movie");
    const genres = Array.isArray(item.genres) ? item.genres.map((g) => (typeof g === "string" ? g : g.name)).filter(Boolean) : [];
    const metaParts = [];
    if (runtime) metaParts.push(`<span>${esc(runtime)}</span>`);
    const heroMins = parseRuntimeMinutes(item.runtime, type);
    if (heroMins > 0) {
      const endStr = formatIrlClock(new Date(Date.now() + heroMins * 60000));
      metaParts.push(`<span class="hero-end-badge tnum">Ends ~${esc(endStr)}</span>`);
    }
    if (year) metaParts.push(`<span>${esc(year)}</span>`);
    if (rating && rating !== "0.0") metaParts.push(`<span class="imdb-badge tnum">${rating} <span class="imdb-tag">IMDb</span></span>`);
    if (genres.length) metaParts.push(`<span class="hero-genres">${genres.map((g) => `<span>${esc(g)}</span>`).join("")}</span>`);
    $("heroMeta").innerHTML = metaParts.join("");
    $("heroCast").textContent = Array.isArray(item.cast) ? item.cast.join(", ") : "";
    $("heroPlayBtn").onclick = () => openPlayer(type, item.id, item.season, item.episode);
    $("heroWatchlistBtn").onclick = () => toggleWatchlist(item);
    updateWatchlistButtons();
  }

  function buildFallbackPoster(title, year, type) {
    const div = document.createElement("div");
    div.className = "poster-fallback";
    div.innerHTML = `<span class="poster-fallback-type">${type === "tv" ? "Series" : "Movie"}</span><div class="poster-fallback-title">${esc(title)}</div><span class="poster-fallback-year">${esc(year || "EncoreHUB")}</span>`;
    return div;
  }

  function createCard(item, forceType = null, showProgress = false) {
    const type = forceType || item.media_type || (item.first_air_date ? "tv" : "movie");
    const title = item.title || item.name || "Untitled";
    const year = (item.release_date || item.first_air_date || "").slice(0, 4);
    const posterUrl = resolveImg(item.poster_path, IMG_POSTER);
    const imdbId = item.external_ids?.imdb_id || (String(item.id).startsWith("tt") ? String(item.id) : "");

    const card = document.createElement("div");
    card.className = "card";
    const wrap = document.createElement("div");
    wrap.className = "poster-wrap";

    if (posterUrl) {
      const img = document.createElement("img");
      img.alt = title;
      img.loading = "lazy";
      img.referrerPolicy = "no-referrer";
      img.onload = () => img.classList.add("loaded");
      let retried = false;
      img.onerror = () => {
        if (!retried && imdbId && !img.src.includes("images.metahub.space/poster/medium/")) {
          retried = true;
          img.src = `https://images.metahub.space/poster/medium/${imdbId}/img`;
          return;
        }
        img.remove();
        wrap.prepend(buildFallbackPoster(title, year, type));
      };
      img.src = posterUrl;
      wrap.appendChild(img);
    } else {
      wrap.appendChild(buildFallbackPoster(title, year, type));
    }

    const savedCard = showProgress ? (getSavedProgress(item, item.season, item.episode) || (item.savedTime ? { currentTime: item.savedTime, duration: item.durationSec } : null)) : null;
    if (item.season || (savedCard && savedCard.currentTime >= 10)) {
      const ep = document.createElement("span");
      ep.className = "ep-badge tnum";
      const timeTag = (savedCard && savedCard.currentTime >= 10) ? fmtWatchSec(savedCard.currentTime) : "";
      ep.textContent = item.season
        ? (timeTag ? `S${item.season}·E${item.episode} · ${timeTag}` : `S${item.season} · E${item.episode}`)
        : `▶ ${timeTag}`;
      wrap.appendChild(ep);
    }
    if (showProgress) {
      const track = document.createElement("div");
      track.className = "progress-track";
      track.innerHTML = `<div class="progress-fill" style="width:${item.progress || 32}%"></div>`;
      wrap.appendChild(track);
    }

    const titleEl = document.createElement("div");
    titleEl.className = "card-title";
    titleEl.textContent = title;
    card.appendChild(wrap);
    card.appendChild(titleEl);

    card.addEventListener("mouseenter", () => {
      document.querySelectorAll("#appMain .card.focused").forEach((c) => c.classList.remove("focused"));
      card.classList.add("focused");
      renderHero({ ...item, media_type: type });
    });
    card.onclick = () => openPlayer(type, item.id, item.season, item.episode);
    return card;
  }

  function renderSection(title, items, forceType = null, isGrid = false, showProgress = false) {
    if (!items || !items.length) return null;
    const sec = document.createElement("section");
    sec.className = "section";
    sec.innerHTML = `<div class="section-header"><h2 class="section-title">${esc(title)}</h2></div>`;
    const container = document.createElement("div");
    container.className = isGrid ? "grid" : "row";
    items.forEach((item) => container.appendChild(createCard(item, forceType, showProgress)));
    sec.appendChild(container);
    return sec;
  }

  async function loadHome() {
    $("filterBar").style.display = "none";
    $("hero").style.display = "flex";
    const main = $("appMain");
    main.innerHTML = `<div class="empty-state">Loading EncoreHUB catalog...</div>`;
    try {
      const [trending, popMovies, popTv, topMovies, topTv] = await Promise.all([
        apiFetch("/trending/all/day", { page: 1 }),
        apiFetch("/movie/popular", { page: 1 }),
        apiFetch("/tv/popular", { page: 1 }),
        apiFetch("/movie/top_rated", { page: 1 }),
        apiFetch("/tv/top_rated", { page: 1 })
      ]);
      const validTrending = (trending.results || []).filter((i) => i.media_type === "movie" || i.media_type === "tv");
      renderHero(state.history[0] || validTrending[0]);
      main.innerHTML = "";
      if (state.history.length) main.appendChild(renderSection("Continue Watching", state.history, null, false, true));
      main.appendChild(renderSection("Trending Now", validTrending));
      main.appendChild(renderSection("Popular Movies", popMovies.results, "movie"));
      main.appendChild(renderSection("Popular TV Shows", popTv.results, "tv"));
      main.appendChild(renderSection("Top Rated Movies", topMovies.results, "movie"));
      main.appendChild(renderSection("Top Rated TV Shows", topTv.results, "tv"));
      const firstCard = main.querySelector(".card");
      if (firstCard) firstCard.classList.add("focused");
    } catch (err) {
      $("appMain").innerHTML = `<div class="empty-state">Failed to load catalog (${esc(err.message)}).</div>`;
    }
  }

  async function loadCategory(type, genre = "") {
    $("hero").style.display = "flex";
    const main = $("appMain");
    main.innerHTML = `<div class="empty-state">Loading...</div>`;
    try {
      const [p1, p2] = await Promise.all([
        apiFetch(`/${type}/popular`, { page: 1, genre }),
        apiFetch(`/${type}/popular`, { page: 2, genre })
      ]);
      const items = [...(p1.results || []), ...(p2.results || [])];
      if (items[0]) renderHero({ ...items[0], media_type: type });
      main.innerHTML = "";
      const heading = genre ? `${genre} ${type === "movie" ? "Movies" : "TV Shows"}` : (type === "movie" ? "Popular Movies" : "Popular TV Shows");
      main.appendChild(renderSection(heading, items, type, true));
    } catch (err) {
      $("appMain").innerHTML = `<div class="empty-state">Failed to load (${esc(err.message)}).</div>`;
    }
  }

  function renderWatchlist() {
    $("filterBar").style.display = "none";
    const main = $("appMain");
    main.innerHTML = "";
    if (!state.watchlist.length) {
      main.innerHTML = `<div class="empty-state">Your Watchlist is empty. Click "+ Library" on any title to save it here.</div>`;
      return;
    }
    renderHero(state.watchlist[0]);
    main.appendChild(renderSection("My Library", state.watchlist, null, true));
  }

  async function runSearch(query) {
    if (state.searchAbort) state.searchAbort.abort();
    state.searchAbort = new AbortController();
    $("filterBar").style.display = "none";
    const main = $("appMain");
    main.innerHTML = `<div class="empty-state">Searching...</div>`;
    try {
      const data = await apiFetch("/search/multi", { query, page: 1 }, state.searchAbort.signal);
      const items = (data.results || []).filter((i) => i.media_type === "movie" || i.media_type === "tv");
      main.innerHTML = "";
      if (!items.length) {
        main.innerHTML = `<div class="empty-state">No results for "${esc(query)}".</div>`;
        return;
      }
      renderHero(items[0]);
      main.appendChild(renderSection(`Results for "${query}"`, items, null, true));
    } catch (err) {
      if (err.name === "AbortError") return;
      main.innerHTML = `<div class="empty-state">Search error (${esc(err.message)}).</div>`;
    }
  }

  function populateServerUI(activeId) {
    const servers = getServers();
    const select = $("serverSelect");
    const pills = $("quickServers");
    select.innerHTML = "";
    pills.innerHTML = "";
    servers.forEach((s) => {
      const opt = document.createElement("option");
      const eff = getEffectiveSettings(s.id);
      opt.value = s.id;
      opt.textContent = eff.hasSavedRule ? `${s.name} [${modeLabel(eff.mode)}]` : s.name;
      if (s.id === activeId) opt.selected = true;
      select.appendChild(opt);
    });
    servers.slice(0, 8).forEach((s) => {
      const eff = getEffectiveSettings(s.id);
      const adFree = isAdFreeServer(s);
      const btn = document.createElement("button");
      let cls = "pill";
      if (eff.mode === "relaxed" || (!adFree && !eff.hasSavedRule)) cls += " pill-prompt";
      else if (eff.mode === "balanced") cls += " pill-balanced";
      if (s.id === activeId) cls += " active";
      btn.className = cls;
      btn.innerHTML = `<span class="pill-dot"></span>${esc(s.name)}`;
      btn.onclick = () => switchServer(s.id, { allowPrompt: true });
      pills.appendChild(btn);
    });
  }

  async function loadSeasonEpisodes(tvId, seasonNum) {
    const grid = $("episodesGrid");
    grid.innerHTML = `<div style="color:var(--muted);font-size:0.84rem;">Loading episodes...</div>`;
    try {
      const data = await apiFetch(`/tv/${tvId}/season/${seasonNum}`);
      state.episodesList = data.episodes || [];
      grid.innerHTML = "";
      state.episodesList.forEach((ep) => {
        const btn = document.createElement("button");
        btn.className = `ep-btn ${ep.episode_number === state.episode ? "active" : ""}`;
        const epSaved = getSavedProgress(state.currentMedia, seasonNum, ep.episode_number);
        const epTag = (epSaved && epSaved.currentTime >= 10) ? ` · ${fmtWatchSec(epSaved.currentTime)}` : "";
        btn.innerHTML = `<span>E${ep.episode_number} · ${esc(ep.name || "Episode " + ep.episode_number)}${esc(epTag)}</span>`;
        if (epSaved && epSaved.currentTime >= 10) {
          const epPct = epSaved.duration > 30 ? Math.min(100, Math.round((epSaved.currentTime / epSaved.duration) * 100)) : 25;
          btn.innerHTML += `<div class="ep-prog-bar"><div class="ep-prog-fill" style="width:${epPct}%"></div></div>`;
        }
        btn.onclick = () => {
          if (liveWatchSec >= 5) persistCurrentTimeline(true);
          state.episode = ep.episode_number;
          renderEpisodeActive();
          startPlaybackWithPriority();
        };
        grid.appendChild(btn);
      });
    } catch {
      grid.innerHTML = `<div style="color:var(--muted);font-size:0.84rem;">Could not load episodes.</div>`;
    }
  }

  function renderEpisodeActive() {
    $("episodesGrid").querySelectorAll(".ep-btn").forEach((b, i) => {
      b.classList.toggle("active", state.episodesList[i]?.episode_number === state.episode);
    });
    $("playerTitle").textContent = `${state.currentMedia.name} — S${state.season} E${state.episode}`;
    startMovieEndTime(state.currentMedia.runtime, "tv");
  }

  function startPlaybackWithPriority({ forceWeb = false, forceTorrentio = false } = {}) {
    const m = state.currentMedia;
    if (!m) return;
    const saved = getSavedProgress(m, state.season, state.episode);
    const done = saved && saved.duration > 60 && (saved.currentTime / saved.duration) > 0.96;
    const resumeSec = (saved && saved.currentTime >= 10 && !done) ? Math.floor(saved.currentTime) : 0;

    if (!forceWeb && window.EncoreTorrentio) {
      clearIframe();
      recordHistory(m, state.season, state.episode);
      window.EncoreTorrentio.tryPriorityPlay(m, state.season, state.episode, {
        resumeSec,
        forceTorrentio,
        onDurationKnown: (durSec) => {
          if (durSec > 30) {
            liveWatchDur = durSec;
            currentRuntimeMin = Math.round(durSec / 60);
            currentRuntimeEstimated = false;
            refreshPlayerEndTime();
          }
        },
        onProgressUpdate: (curSec, durSec, important) => {
          liveWatchSec = curSec;
          if (durSec > 30) liveWatchDur = durSec;
          hasExactTelemetry = true;
          lastExactMsgAt = Date.now();
          updateWatchTimePill();
          refreshPlayerEndTime();
          if (curSec >= 3 || important) persistCurrentTimeline(Boolean(important));
        },
        onFallbackToWeb: (reason) => {
          if (!state.currentMedia) return;
          if (window.EncoreTorrentio) window.EncoreTorrentio.showWebUi();
          if (reason && reason !== "Web Servers mode selected" && reason !== "Switched to Web Servers") {
            toast(`Switched to Web Servers (${reason})`);
          }
          requestPlayWithServer(state.currentServerId, { allowPrompt: true });
        }
      });
      return;
    }

    if (window.EncoreTorrentio) {
      window.EncoreTorrentio.stopPlayback();
      window.EncoreTorrentio.showWebUi();
    }
    requestPlayWithServer(state.currentServerId, { allowPrompt: true });
  }

  function openOfflineMovieInPlayer(fileObj) {
    if (!fileObj) return;
    if (window.EncoreShell) window.EncoreShell.onMovieStart();
    $("playerBackdrop").classList.add("open");
    clearIframe();
    $("tvControls").classList.remove("show");
    $("tvNavBtns").style.display = "none";
    $("idWarning").style.display = "none";
    $("compatStrip").style.display = "none";
    state.currentMedia = {
      id: `offline_${fileObj.relPath}`,
      media_type: "movie",
      title: fileObj.name,
      runtime: ""
    };
    $("playerTitle").textContent = `${fileObj.name} (Offline)`;
    $("playerOverview").textContent = "Playing directly from your local EncoreHUB Offline Library.";
    startMovieEndTime("", "movie");
    const saved = getSavedProgress(state.currentMedia);
    const resumeSec = saved && saved.currentTime >= 10 ? Math.floor(saved.currentTime) : 0;
    if (window.EncoreTorrentio) {
      window.EncoreTorrentio.playOfflineFile(fileObj, resumeSec, {
        onDurationKnown: (durSec) => {
          if (durSec > 30) {
            liveWatchDur = durSec;
            currentRuntimeMin = Math.round(durSec / 60);
            currentRuntimeEstimated = false;
            refreshPlayerEndTime();
          }
        },
        onProgressUpdate: (curSec, durSec, important) => {
          liveWatchSec = curSec;
          if (durSec > 30) liveWatchDur = durSec;
          hasExactTelemetry = true;
          lastExactMsgAt = Date.now();
          updateWatchTimePill();
          refreshPlayerEndTime();
          if (curSec >= 3 || important) persistCurrentTimeline(Boolean(important));
        }
      });
    }
  }

  async function openPlayer(type, id, savedSeason = null, savedEpisode = null) {
    if (window.EncoreShell) window.EncoreShell.onMovieStart();
    if (window.EncoreTorrentio) {
      window.EncoreTorrentio.stopPlayback();
      const pref = window.EncoreTorrentio.getPriorityMode();
      if (pref === "web-only") window.EncoreTorrentio.showWebUi();
      else window.EncoreTorrentio.showTorrentioUi();
    }
    $("playerBackdrop").classList.add("open");
    clearIframe();
    $("playerTitle").textContent = "Loading...";
    $("playerOverview").textContent = "";
    $("tvControls").classList.remove("show");
    $("tvNavBtns").style.display = "none";
    $("idWarning").style.display = "none";
    $("compatStrip").style.display = "none";
    state.compatDismissedForKey = "";

    try {
      const details = await apiFetch(`/${type}/${id}`, { append_to_response: "external_ids" });
      details.media_type = type;
      state.currentMedia = details;

      const hist = state.history.find((h) => String(h.id) === String(id) && h.media_type === type);
      state.season = savedSeason || hist?.season || 1;
      state.episode = savedEpisode || hist?.episode || 1;

      $("playerOverview").textContent = details.overview || "";
      $("modalWatchlistBtn").onclick = () => toggleWatchlist(details);
      updateWatchlistButtons();

      const prevProg = getSavedProgress(details, state.season, state.episode);
      let targetServerId = (prevProg && prevProg.serverId && getServerById(prevProg.serverId))
        ? prevProg.serverId
        : ((hist && hist.serverId && getServerById(hist.serverId)) ? hist.serverId : getDefaultServerId());
      const tmdbId = details.tmdb_id || (String(details.id).startsWith("tt") ? "" : details.id);
      const imdbId = details.external_ids?.imdb_id || (String(details.id).startsWith("tt") ? details.id : "");
      const candidate = getServerById(targetServerId);
      if (!tmdbId && imdbId && candidate && !candidate.imdbRequired && !state.preferredServer) {
        const imdbServer = getServers().find((s) => s.imdbRequired);
        if (imdbServer) targetServerId = imdbServer.id;
      }
      state.currentServerId = targetServerId;
      populateServerUI(targetServerId);

      if (type === "tv") {
        $("tvControls").classList.add("show");
        $("tvNavBtns").style.display = "flex";
        const seasons = (details.seasons || []).filter((s) => s.season_number > 0);
        const sSelect = $("seasonSelect");
        sSelect.innerHTML = "";
        seasons.forEach((s) => {
          const opt = document.createElement("option");
          opt.value = s.season_number;
          opt.textContent = `${s.name} (${s.episode_count} eps)`;
          if (s.season_number === state.season) opt.selected = true;
          sSelect.appendChild(opt);
        });
        $("playerTitle").textContent = `${details.name} — S${state.season} E${state.episode}`;
        await loadSeasonEpisodes(id, state.season);
      } else {
        $("playerTitle").textContent = details.title;
      }
      startMovieEndTime(details.runtime, type);
      startPlaybackWithPriority();
    } catch (err) {
      $("playerTitle").textContent = `Error loading media (${err.message})`;
    }
  }

  function closePlayer() {
    if (document.body.classList.contains("movie-cinema-full")) exitCinemaFullscreen();
    if (window.EncoreTorrentio) window.EncoreTorrentio.stopPlayback();
    stopWatchTicker();
    stopMovieEndTime();
    if ($("adConfirmBackdrop").classList.contains("open")) closeConfirmPopup(false);
    $("playerBackdrop").classList.remove("open");
    clearIframe();
    state.currentMedia = null;
    if (state.tab === "home") loadHome();
  }

  function renderSavedRules() {
    const list = $("savedRulesList");
    const entries = Object.entries(state.serverPrefs);
    if (!entries.length) {
      list.innerHTML = `<div class="rule-empty">No saved server rules yet.</div>`;
      return;
    }
    list.innerHTML = "";
    entries.forEach(([id, pref]) => {
      const server = getServerById(id);
      const name = server ? server.name : id;
      const row = document.createElement("div");
      row.className = "rule-row";
      row.innerHTML = `<div><strong>${esc(name)}</strong><span class="rule-meta">${esc(modeLabel(pref.mode))} · Ref: ${esc(pref.ref || state.defaultRef)}</span></div><button class="compat-dismiss" title="Remove rule">×</button>`;
      row.querySelector("button").onclick = () => {
        delete state.serverPrefs[id];
        delete state.sessionOverrides[id];
        savePrefs();
        renderSavedRules();
        if (state.currentServerId) populateServerUI(state.currentServerId);
        toast(`Removed rule for ${name}`);
      };
      list.appendChild(row);
    });
  }

  function initMovies() {
    $("moviesRailNav").addEventListener("click", (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
      if (btn.dataset.action === "search") { $("searchInput").focus(); return; }
      if (btn.dataset.action === "shield") { cycleDefaultMode(); return; }
      const tab = btn.dataset.tab;
      if (!tab) return;
      document.querySelectorAll("#moviesRailNav .rail-btn[data-tab]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.tab = tab;
      $("searchInput").value = "";
      $("searchClear").style.display = "none";

      if (window.EncoreTorrentio) window.EncoreTorrentio.stopDownloadsPoll();
      if (tab === "home") loadHome();
      else if (tab === "discover") { $("filterBar").style.display = "flex"; loadCategory($("discoverType").value, $("discoverGenre").value); }
      else if (tab === "movie") { $("filterBar").style.display = "none"; loadCategory("movie"); }
      else if (tab === "tv") { $("filterBar").style.display = "none"; loadCategory("tv"); }
      else if (tab === "watchlist") renderWatchlist();
      else if (tab === "downloads") {
        $("filterBar").style.display = "none";
        $("hero").style.display = "none";
        if (window.EncoreTorrentio) window.EncoreTorrentio.renderDownloadsView($("appMain"), openOfflineMovieInPlayer);
      }
    });

    $("shieldStatusBadge").onclick = cycleDefaultMode;
    $("discoverType").onchange = () => loadCategory($("discoverType").value, $("discoverGenre").value);
    $("discoverGenre").onchange = () => loadCategory($("discoverType").value, $("discoverGenre").value);

    let searchTimer;
    $("searchInput").addEventListener("input", (e) => {
      const q = e.target.value.trim();
      $("searchClear").style.display = q ? "block" : "none";
      clearTimeout(searchTimer);
      if (!q) {
        if (state.tab === "home") loadHome();
        else if (state.tab === "watchlist") renderWatchlist();
        else if (state.tab === "discover") loadCategory($("discoverType").value, $("discoverGenre").value);
        else loadCategory(state.tab);
        return;
      }
      searchTimer = setTimeout(() => runSearch(q), 320);
    });
    $("searchClear").onclick = () => {
      $("searchInput").value = "";
      $("searchClear").style.display = "none";
      $("searchInput").dispatchEvent(new Event("input"));
    };

    $("playerShieldBtn").onclick = () => {
      if (!state.currentMedia || !state.currentServerId) return;
      if (state.currentEffectiveMode === "relaxed") {
        state.sessionOverrides[state.currentServerId] = { mode: "strict", ref: state.currentEffectiveRef };
        executeStream(state.currentServerId, "strict", state.currentEffectiveRef);
        toast("Shield restored to Strict");
        return;
      }
      requestPlayWithServer(state.currentServerId, { forcePrompt: true });
    };
    $("playerRefBtn").onclick = () => {
      if (!state.currentMedia || !state.currentServerId) return;
      const nextRef = REF_CYCLE[(REF_CYCLE.indexOf(state.currentEffectiveRef) + 1) % REF_CYCLE.length];
      state.sessionOverrides[state.currentServerId] = { mode: state.currentEffectiveMode, ref: nextRef };
      executeStream(state.currentServerId, state.currentEffectiveMode, nextRef);
      toast(`Referrer Policy → ${nextRef}`);
    };
    if ($("playerFullBtn")) $("playerFullBtn").onclick = toggleCinemaFullscreen;
    if ($("cinemaExitBtn")) $("cinemaExitBtn").onclick = exitCinemaFullscreen;
    if ($("playerEndTimePill")) $("playerEndTimePill").onclick = () => {
      if (!currentRuntimeMin) return;
      movieStartedAt = Date.now();
      refreshPlayerEndTime();
      toast("Reset finish time to starting now");
    };
    if ($("watchTimeBtn")) {
      $("watchTimeBtn").onclick = () => {
        if (!state.currentMedia) return;
        const curStr = fmtWatchSec(liveWatchSec || 0);
        const raw = window.prompt("Save & resume at timestamp (MM:SS or H:MM:SS, or minutes):", curStr);
        if (raw === null) return;
        const sec = parseManualTimestamp(raw);
        if (sec < 0) { toast("Invalid time format — use e.g. 24:15 or 1:05:30"); return; }
        liveWatchSec = sec;
        hasExactTelemetry = true;
        persistCurrentTimeline(true);
        refreshPlayerEndTime();
        executeStream(state.currentServerId, state.currentEffectiveMode, state.currentEffectiveRef, { overrideStartSec: sec });
        toast(`Saved & jumped to ${fmtWatchSec(sec)}`);
      };
    }
    if ($("watchResetBtn")) {
      $("watchResetBtn").onclick = () => {
        if (!state.currentMedia) return;
        liveWatchSec = 0;
        hasExactTelemetry = false;
        const k = watchKey(state.currentMedia, state.season, state.episode);
        if (k) { delete state.watchProgress[k]; saveWatchProgressMap(); }
        refreshPlayerEndTime();
        executeStream(state.currentServerId, state.currentEffectiveMode, state.currentEffectiveRef, { overrideStartSec: 0 });
        toast("Restarted from 0:00");
      };
    }
    window.addEventListener("beforeunload", () => { if (state.currentMedia && liveWatchSec >= 5) persistCurrentTimeline(true); });
    document.addEventListener("visibilitychange", () => { if (document.hidden && state.currentMedia && liveWatchSec >= 5) persistCurrentTimeline(true); });
    $("playerReloadBtn").onclick = () => {
      if (!state.currentMedia) return;
      if (window.EncoreTorrentio && window.EncoreTorrentio.isActive()) {
        startPlaybackWithPriority({ forceTorrentio: true });
        toast("Reloading Torrentio stream...");
        return;
      }
      if (!state.currentServerId) return;
      executeStream(state.currentServerId, state.currentEffectiveMode, state.currentEffectiveRef);
      toast("Player reloaded");
    };
    $("playerExternalBtn").onclick = () => {
      if (!state.currentStreamUrl) return;
      if (window.confirm("Open this stream URL in your external browser?")) {
        if (window.encoreDesktop) window.encoreDesktop.openExternal(state.currentStreamUrl); else _nativeOpen(state.currentStreamUrl, "_blank", "noopener,noreferrer");
      }
    };

    $("compatFixBtn").onclick = () => { if (state.currentMedia && state.currentServerId) requestPlayWithServer(state.currentServerId, { forcePrompt: true }); };
    $("compatNextSafeBtn").onclick = () => {
      const nextSafe = findNextSafeServerId(state.currentServerId);
      if (nextSafe) {
        state.preferredServer = nextSafe;
        localStorage.setItem("eh_server", nextSafe);
        executeStream(nextSafe, "strict", state.defaultRef);
        toast(`Switched to ${getServerById(nextSafe).name}`);
      } else toast("No other strict-safe servers left — click Fix It.");
    };
    $("compatDismissBtn").onclick = () => {
      state.compatDismissedForKey = `${state.currentMedia?.id || ""}:${state.currentServerId}:${state.currentEffectiveMode}`;
      $("compatStrip").style.display = "none";
    };

    $("confirmYesBtn").onclick = () => {
      if (!state.pendingConfirm) return;
      const { serverId } = state.pendingConfirm;
      const mode = $("confirmModeSelect").value;
      const ref = $("confirmRefSelect").value;
      const remember = $("confirmRememberCheck").checked;
      if (remember) { state.serverPrefs[serverId] = { mode, ref }; savePrefs(); }
      state.sessionOverrides[serverId] = { mode, ref };
      state.preferredServer = serverId;
      localStorage.setItem("eh_server", serverId);
      closeConfirmPopup(false);
      executeStream(serverId, mode, ref);
      toast(`${getServerById(serverId).name}: ${modeLabel(mode)}${remember ? " (Saved)" : ""}`);
    };
    $("confirmNoBtn").onclick = () => {
      if (!state.pendingConfirm) return;
      const { serverId } = state.pendingConfirm;
      closeConfirmPopup(true);
      const nextSafe = findNextSafeServerId(serverId);
      if (nextSafe) {
        state.preferredServer = nextSafe;
        localStorage.setItem("eh_server", nextSafe);
        executeStream(nextSafe, "strict", state.defaultRef);
        toast(`Kept Strict — switched to ${getServerById(nextSafe).name}`);
      } else toast("Kept Shield Strict.");
    };
    $("adConfirmBackdrop").onclick = (e) => { if (e.target === $("adConfirmBackdrop")) closeConfirmPopup(true); };

    $("serverSelect").onchange = (e) => switchServer(e.target.value, { allowPrompt: true });
    $("nextServerBtn").onclick = () => {
      const servers = getServers();
      if (!servers.length) return;
      const idx = servers.findIndex((s) => s.id === state.currentServerId);
      switchServer(servers[(idx + 1) % servers.length].id, { allowPrompt: true });
    };
    const goPrevEp = () => { if (state.episode > 1) { if (liveWatchSec >= 5) persistCurrentTimeline(true); state.episode--; renderEpisodeActive(); startPlaybackWithPriority(); } };
    const goNextEp = () => { if (state.episode < (state.episodesList.length || 999)) { if (liveWatchSec >= 5) persistCurrentTimeline(true); state.episode++; renderEpisodeActive(); startPlaybackWithPriority(); } };

    $("seasonSelect").onchange = async (e) => {
      if (liveWatchSec >= 5) persistCurrentTimeline(true);
      state.season = Number(e.target.value);
      state.episode = 1;
      await loadSeasonEpisodes(state.currentMedia.id, state.season);
      renderEpisodeActive();
      startPlaybackWithPriority();
    };
    $("prevEpBtn").onclick = goPrevEp;
    $("nextEpBtn").onclick = goNextEp;
    if ($("prevEpBtnT")) $("prevEpBtnT").onclick = goPrevEp;
    if ($("nextEpBtnT")) $("nextEpBtnT").onclick = goNextEp;

    if ($("engTabTorrentio")) {
      $("engTabTorrentio").onclick = () => {
        if (!state.currentMedia) return;
        if (window.EncoreTorrentio && window.EncoreTorrentio.isActive()) return;
        startPlaybackWithPriority({ forceTorrentio: true });
      };
    }
    if ($("engTabWeb")) {
      $("engTabWeb").onclick = () => {
        if (!state.currentMedia) return;
        startPlaybackWithPriority({ forceWeb: true });
      };
    }
    $("closePlayerBtn").onclick = closePlayer;
    $("playerBackdrop").onclick = (e) => { if (e.target === $("playerBackdrop")) closePlayer(); };

    $("resetRulesBtn").onclick = () => {
      state.serverPrefs = {};
      state.sessionOverrides = {};
      savePrefs();
      renderSavedRules();
      if (state.currentServerId) populateServerUI(state.currentServerId);
      toast("Cleared all saved server rules");
    };

    syncShieldUI(state.defaultMode, state.defaultRef);
    if (window.EncoreShell && window.EncoreShell.getWorkspace() === "movies") {
      state.homeLoaded = true;
      loadHome();
      if (window.EncoreTorrentio) window.EncoreTorrentio.checkHealth();
    }
  }

  function ensureLoaded() {
    if (state.homeLoaded) return;
    state.homeLoaded = true;
    loadHome();
    if (window.EncoreTorrentio) window.EncoreTorrentio.checkHealth();
  }

  window.EncoreMovies = {
    ensureLoaded,
    closePlayer,
    toggleCinemaFullscreen,
    exitCinemaFullscreen,
    closeConfirm: () => closeConfirmPopup(true),
    populateSettings: () => {
      if (window.EncoreTorrentio) window.EncoreTorrentio.populateSettings();
      $("defaultModeSelect").value = state.defaultMode;
      $("defaultRefSelect").value = state.defaultRef;
      $("askBeforeRelaxToggle").checked = state.askBeforeRelax;
      $("showCompatStripToggle").checked = state.showCompatStrip;
      $("apiKeyInput").value = state.apiKey;
      renderSavedRules();
    },
    saveSettings: () => {
      if (window.EncoreTorrentio) window.EncoreTorrentio.saveSettings();
      state.defaultMode = $("defaultModeSelect").value;
      state.defaultRef = $("defaultRefSelect").value;
      state.askBeforeRelax = $("askBeforeRelaxToggle").checked;
      state.showCompatStrip = $("showCompatStripToggle").checked;
      state.apiKey = $("apiKeyInput").value.trim();
      if (state.apiKey) localStorage.setItem("eh_tmdb_key", state.apiKey);
      else localStorage.removeItem("eh_tmdb_key");
      savePrefs();
      syncShieldUI(state.currentEffectiveMode, state.currentEffectiveRef);
      if (window.EncoreShell.getWorkspace() === "movies") loadHome();
    }
  };

  window.addEventListener("DOMContentLoaded", initMovies);
})();
