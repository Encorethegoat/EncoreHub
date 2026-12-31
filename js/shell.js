(() => {
  "use strict";

  const qs = new URLSearchParams(window.location.search);
  window.ENCORE_API_BASE = window.location.origin;
  
  const FONTS = [
    { id: "spotify", label: "AA · SPO", name: "SPOTIFY" },
    { id: "grotesk", label: "AA · GRK", name: "GROTESK" },
    { id: "serif",   label: "AA · SRF", name: "SERIF" },
    { id: "mono",    label: "AA · MON", name: "MONO" }
  ];

  const state = {
    workspace: localStorage.getItem("eh_workspace") || "music",
    fontIdx: Math.max(0, FONTS.findIndex((f) => f.id === (localStorage.getItem("eh_font") || "spotify"))),
    musicLight: localStorage.getItem("eh_music_light") === "true",
    pauseMusicOnMovie: localStorage.getItem("eh_pause_music_on_movie") !== "false",
    adblockOn: true,
    adblockCount: 0
  };

  const $ = (id) => document.getElementById(id);

  function escapeHtml(str) {
    return String(str == null ? "" : str).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  let toastTimer = null, toastUndoHandler = null;
  function showToast(msg, opts = {}) {
    const el = $("toast"), txt = $("toastText"), undoBtn = $("toastUndoBtn");
    if (!el || !txt) return;
    txt.textContent = msg;
    if (opts && typeof opts.onUndo === "function") {
      toastUndoHandler = opts.onUndo;
      undoBtn.textContent = opts.undoLabel || "UNDO";
      undoBtn.style.display = "inline-block";
    } else {
      toastUndoHandler = null;
      undoBtn.style.display = "none";
    }
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.classList.remove("show"); toastUndoHandler = null; }, opts.ms || (opts.onUndo ? 5000 : 2500));
  }

  function applyFont() {
    const f = FONTS[state.fontIdx] || FONTS[0];
    document.body.dataset.font = f.id;
    localStorage.setItem("eh_font", f.id);
    if ($("musicFontBtn")) $("musicFontBtn").textContent = f.label;
    document.querySelectorAll("[data-stage-font]").forEach((btn) => {
      if (btn.classList.contains("st-font-pill")) btn.textContent = f.label;
    });
    if (window.EncoreStages && window.EncoreStages.updateClockFooter) window.EncoreStages.updateClockFooter();
  }

  function cycleFont() {
    state.fontIdx = (state.fontIdx + 1) % FONTS.length;
    applyFont();
    showToast(`Font: ${FONTS[state.fontIdx].name}`);
  }

  function applyLightMode() {
    document.body.classList.toggle("music-light", state.musicLight);
    localStorage.setItem("eh_music_light", String(state.musicLight));
  }

  function syncAdblockPill() {
    const pill = $("adblockPillBtn"), txt = $("adblockPillText");
    if (!pill || !txt) return;
    pill.classList.toggle("off", !state.adblockOn);
    txt.textContent = state.adblockOn ? "SHIELD: ON" : "SHIELD: OFF";
  }

  function switchWorkspace(ws) {
    if (ws !== "movies" && ws !== "music") ws = "music";
    state.workspace = ws;
    localStorage.setItem("eh_workspace", ws);
    document.body.dataset.workspace = ws;
    
    $("wsMusicBtn").classList.toggle("active", ws === "music");
    $("wsMoviesBtn").classList.toggle("active", ws === "movies");
    $("musicWorkspace").classList.toggle("active", ws === "music");
    $("moviesWorkspace").classList.toggle("active", ws === "movies");
    $("musicRailNav").style.display = ws === "music" ? "flex" : "none";
    $("moviesRailNav").style.display = ws === "movies" ? "flex" : "none";
    $("lightModeBtn").style.display = ws === "music" ? "grid" : "none";
    if (ws === "movies" && window.EncoreMovies && window.EncoreMovies.ensureLoaded) {
      window.EncoreMovies.ensureLoaded();
    }
  }


  let osFullscreen = false;
  let fsBusy = false;
  async function setNativeFullscreen(mode = "toggle") {
    if (fsBusy) return osFullscreen;
    const wantBool = mode === "on" ? true : (mode === "off" ? false : !osFullscreen);
    if (wantBool === osFullscreen) return osFullscreen;
    fsBusy = true;
    try {
      if (window.EncoreAndroid && typeof window.EncoreAndroid.setFullscreen === "function") {
        window.EncoreAndroid.setFullscreen(wantBool);
        osFullscreen = wantBool;
        return osFullscreen;
      }
      if (window.pywebview && window.pywebview.api && typeof window.pywebview.api.set_fullscreen === "function") {
        osFullscreen = Boolean(await window.pywebview.api.set_fullscreen(wantBool));
        return osFullscreen;
      }
      if (wantBool && !document.fullscreenElement) await document.documentElement.requestFullscreen();
      else if (!wantBool && document.fullscreenElement) await document.exitFullscreen();
      osFullscreen = Boolean(document.fullscreenElement);
    } catch {}
    finally {
      setTimeout(() => { fsBusy = false; }, 220);
    }
    return osFullscreen;
  }

  function onDomFullscreenChange() {
    if (fsBusy) return;
    const active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    if (active !== osFullscreen) setNativeFullscreen(active ? "on" : "off");
  }
  document.addEventListener("fullscreenchange", onDomFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onDomFullscreenChange);

  function onMovieStart() {
    if (state.pauseMusicOnMovie && window.EncoreMusic && window.EncoreMusic.pauseIfPlaying) {
      if (window.EncoreMusic.pauseIfPlaying()) showToast("Paused YouTube Music for movie");
    }
  }

  async function initShell() {
    applyFont();
    applyLightMode();
    syncAdblockPill();

    $("toastUndoBtn").onclick = () => {
      if (typeof toastUndoHandler === "function") {
        const fn = toastUndoHandler; toastUndoHandler = null;
        $("toast").classList.remove("show");
        fn();
      }
    };

    $("wsMusicBtn").onclick = () => switchWorkspace("music");
    $("wsMoviesBtn").onclick = () => switchWorkspace("movies");
    $("musicFontBtn").onclick = cycleFont;
    $("lightModeBtn").onclick = () => {
      state.musicLight = !state.musicLight;
      applyLightMode();
      showToast(state.musicLight ? "Warm Editorial Light Mode" : "Album-Adaptive Dark Mode");
    };

    $("brandBtn").onclick = () => {
      if (state.workspace === "movies") {
        document.querySelector('#moviesRailNav button[data-tab="home"]')?.click();
      } else if (window.EncoreMusic) {
        window.EncoreMusic.switchView("discover");
      }
    };

    if (window.encoreDesktop) {
      try {
        const st = await window.encoreDesktop.getAdblock();
        state.adblockOn = Boolean(st.enabled);
        state.adblockCount = Number(st.count || 0);
        syncAdblockPill();
      } catch {}
      window.encoreDesktop.onAdblockCount((cnt) => {
        state.adblockCount = Number(cnt || 0);
        syncAdblockPill();
      });
    }

    if ($("adblockPillBtn")) $("adblockPillBtn").onclick = async () => {
      if (window.encoreDesktop) {
        const res = await window.encoreDesktop.toggleAdblock(!state.adblockOn);
        state.adblockOn = Boolean(res.enabled);
        state.adblockCount = Number(res.count || 0);
      } else state.adblockOn = !state.adblockOn;
      syncAdblockPill();
      showToast(state.adblockOn ? "AdBlocker Enabled" : "AdBlocker Paused");
    };

    document.querySelectorAll(".settings-tabs .stab").forEach((btn) => {
      btn.onclick = () => {
        document.querySelectorAll(".settings-tabs .stab").forEach((b) => b.classList.remove("active"));
        btn.classList.add("active");
        $("stab-music").style.display = btn.dataset.stab === "music" ? "block" : "none";
        $("stab-movies").style.display = btn.dataset.stab === "movies" ? "block" : "none";
      };
    });

    $("settingsBtn").onclick = () => {
      if (window.EncoreMovies && window.EncoreMovies.populateSettings) window.EncoreMovies.populateSettings();
      if (window.EncoreMusic && window.EncoreMusic.populateSettings) window.EncoreMusic.populateSettings();
      $("adblockEnableToggle").checked = state.adblockOn;
      $("musicLightToggle").checked = state.musicLight;
      $("pauseMusicOnMovieToggle").checked = state.pauseMusicOnMovie;
      const tab = state.workspace === "movies" ? "movies" : "music";
      document.querySelector(`.settings-tabs .stab[data-stab="${tab}"]`)?.click();
      $("settingsBackdrop").classList.add("open");
    };

    $("closeSettingsBtn").onclick = () => $("settingsBackdrop").classList.remove("open");
    $("settingsBackdrop").onclick = (e) => { if (e.target === $("settingsBackdrop")) $("settingsBackdrop").classList.remove("open"); };

    $("clearCacheBtn").onclick = async () => {
      sessionStorage.clear();
      try { await fetch(`${window.ENCORE_API_BASE}/api/clear-cache`); } catch {}
      showToast("Cache cleared");
    };

    $("saveKeyBtn").onclick = async () => {
      state.musicLight = $("musicLightToggle").checked;
      state.pauseMusicOnMovie = $("pauseMusicOnMovieToggle").checked;
      localStorage.setItem("eh_pause_music_on_movie", String(state.pauseMusicOnMovie));
      applyLightMode();
      const wantAd = $("adblockEnableToggle").checked;
      if (window.encoreDesktop && wantAd !== state.adblockOn) {
        const res = await window.encoreDesktop.toggleAdblock(wantAd);
        state.adblockOn = Boolean(res.enabled);
        syncAdblockPill();
      }
      if (window.EncoreMovies && window.EncoreMovies.saveSettings) window.EncoreMovies.saveSettings();
      if (window.EncoreMusic && window.EncoreMusic.saveSettings) window.EncoreMusic.saveSettings();
      $("settingsBackdrop").classList.remove("open");
      showToast("Settings saved");
    };

    document.addEventListener("keydown", (e) => {
      const tag = (document.activeElement && document.activeElement.tagName) || "";
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (state.workspace === "music") {
          $("musicSearchInput").focus();
        } else $("searchInput").focus();
        return;
      }

      if (e.key === "F11") {
        e.preventDefault();
        if ($("playerBackdrop").classList.contains("open") && window.EncoreMovies && window.EncoreMovies.toggleCinemaFullscreen) {
          window.EncoreMovies.toggleCinemaFullscreen();
        } else {
          setNativeFullscreen("toggle");
        }
        return;
      }

      if (e.key === "Escape") {
        if (document.body.classList.contains("movie-cinema-full") && window.EncoreMovies && window.EncoreMovies.exitCinemaFullscreen) {
          window.EncoreMovies.exitCinemaFullscreen();
          return;
        }
        if ($("adConfirmBackdrop").classList.contains("open") && window.EncoreMovies) { window.EncoreMovies.closeConfirm(); return; }
        if ($("settingsBackdrop").classList.contains("open")) { $("settingsBackdrop").classList.remove("open"); return; }
        if ($("musicStageOverlay").style.display !== "none" && window.EncoreStages) { window.EncoreStages.close(); return; }
        if ($("playerBackdrop").classList.contains("open") && window.EncoreMovies) { window.EncoreMovies.closePlayer(); return; }
        if (osFullscreen) { setNativeFullscreen("off"); return; }
      }

      if (typing) return;

      if (e.key === "/") {
        e.preventDefault();
        if (state.workspace === "music") $("musicSearchInput").focus();
        else $("searchInput").focus();
        return;
      }

      const movieOpen = $("playerBackdrop").classList.contains("open");
      if (movieOpen && window.EncoreTorrentio && window.EncoreTorrentio.handleKeydown) {
        if (window.EncoreTorrentio.handleKeydown(e)) return;
      }
      if (!movieOpen && window.EncoreMusic && (state.workspace === "music" || $("musicStageOverlay").style.display !== "none")) {
        if (e.code === "Space") { e.preventDefault(); window.EncoreMusic.togglePlay(); }
        else if ((e.ctrlKey || e.metaKey) && e.key === "ArrowRight") { e.preventDefault(); window.EncoreMusic.nextTrack(); }
        else if ((e.ctrlKey || e.metaKey) && e.key === "ArrowLeft") { e.preventDefault(); window.EncoreMusic.prevTrack(); }
        else if (e.key === "ArrowRight") { e.preventDefault(); window.EncoreMusic.seekRelative(5); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); window.EncoreMusic.seekRelative(-5); }
      }
    });

    switchWorkspace(state.workspace);
  }

  window.EncoreShell = {
    escapeHtml, showToast, switchWorkspace, cycleFont,
    getCurrentFontName: () => (FONTS[state.fontIdx] || FONTS[0]).name,
    onMovieStart,
    setNativeFullscreen,
    getWorkspace: () => state.workspace
  };

  window.addEventListener("DOMContentLoaded", initShell);
})();
