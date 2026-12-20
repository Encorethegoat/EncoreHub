(() => {
  const audio = document.getElementById("audio-el");

  const state = {
    queue: [],
    index: -1,
    isPlaying: false,
    shuffle: false,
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
    if (cta) cta.textContent = state.isPlaying ? "PAUSE ↗" : "PLAY TRACK ↗";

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
      return el;
    };

    const startLeft = Math.max(0, state.index - 5);
    for (let i = startLeft; i < state.index; i++) {
      leftBox.appendChild(makeStrip(state.queue[i], i));
    }
    const endRight = Math.min(state.queue.length - 1, state.index + 5);
    for (let i = state.index + 1; i <= endRight; i++) {
      rightBox.appendChild(makeStrip(state.queue[i], i));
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
    $("downloads-pill-label").textContent = activeCount > 0 ? `Downloading (${activeCount})` : "Downloads";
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
    if (pCta) pCta.textContent = playing ? "PAUSE ↗" : "PLAY TRACK ↗";
  }

  // ---------------- Playback Engine (Local-First if Downloaded!) ----------------
  async function playIndex(idx, autoplay = true) {
    if (idx < 0 || idx >= state.queue.length) return;
    state.index = idx;
    state.skippedSet.clear();
    state.sponsorSegments = [];
    const t = currentTrack();

    updateTrackUI();

    if (isDownloaded(t.videoId)) {
      audio.src = `/api/downloads/file/${encodeURIComponent(t.videoId)}`;
    } else {
      audio.src = `/api/stream/${encodeURIComponent(t.videoId)}`;
    }

    if (autoplay) {
      try {
        await audio.play();
        state.isPlaying = true;
      } catch (_) {
        state.isPlaying = false;
      }
    }
    updatePlayStateUI();
    pushStateToBackend();
    broadcastJamState();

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
      audio.play().catch(() => {});
      state.isPlaying = true;
    } else {
      audio.pause();
      state.isPlaying = false;
    }
    updatePlayStateUI();
    pushStateToBackend();
    broadcastJamState();
  }

  function nextTrack() {
    if (!state.queue.length) return;
    if (state.repeat === "one") {
      audio.currentTime = 0;
      audio.play().catch(() => {});
      return;
    }
    if (state.shuffle && state.queue.length > 1) {
      let r = state.index;
      while (r === state.index) r = Math.floor(Math.random() * state.queue.length);
      playIndex(r);
      return;
    }
    const next = state.index + 1;
    if (next < state.queue.length) playIndex(next);
    else if (state.repeat === "all") playIndex(0);
  }

  function prevTrack() {
    if (!state.queue.length) return;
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
    broadcastJamState();
  }

  function setVolume(val) {
    const v = Math.max(0, Math.min(1, parseFloat(val)));
    audio.volume = v;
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
          state.queue = state.downloads.list.filter((x) => x.exists);
          const playIdx = state.queue.findIndex((x) => x.videoId === d.videoId);
          state.contextTitle = "Local Downloads";
          playIndex(playIdx >= 0 ? playIdx : 0, true);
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

  
  // ---------------- Internet-Ready Jamming Client (WebSocket + Drift Sync) ----------------
  const jam = {
    ws: null,
    connected: false,
    code: "",
    clientId: "pc_" + Math.random().toString(36).slice(2, 10),
    name: localStorage.getItem("bitu_jam_name") || "Encore",
    serverUrl: localStorage.getItem("bitu_jam_server") || "https://bituplayer-ytmusic.onrender.com",
    isHost: false,
    hostOnly: false,
    participants: [],
    suppressSync: false,
    pingTimer: null,
  };

  function jamHttpBase() {
    let base = (jam.serverUrl || "https://bituplayer-ytmusic.onrender.com").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(base)) base = "https://" + base;
    return base;
  }

  function jamWsBase() {
    return jamHttpBase().replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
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
    if (!btn) return;
    btn.classList.toggle("jam-live", jam.connected);
    $("jam-pill-label").textContent = jam.connected
      ? `Jam · ${jam.code} (${jam.participants.length})`
      : "Jam";
  }

  function broadcastJamState() {
    if (!jam.connected || !jam.ws || jam.ws.readyState !== 1 || jam.suppressSync) return;
    if (jam.hostOnly && !jam.isHost) return;
    jam.ws.send(JSON.stringify({
      type: "sync_state",
      state: {
        track: currentTrack(),
        queue: state.queue.slice(0, 40),
        queueIndex: state.index,
        isPlaying: state.isPlaying,
        currentTime: audio.currentTime || 0,
      },
    }));
  }

  async function applyRemoteJamState(st) {
    if (!st) return;
    jam.suppressSync = true;
    try {
      if (Array.isArray(st.queue) && st.queue.length) {
        state.queue = st.queue;
      }
      const targetIdx = typeof st.queueIndex === "number" ? st.queueIndex : -1;
      const remoteTrack = st.track || (targetIdx >= 0 ? state.queue[targetIdx] : null);
      const cur = currentTrack();

      if (remoteTrack && (!cur || cur.videoId !== remoteTrack.videoId)) {
        if (targetIdx >= 0 && targetIdx < state.queue.length) {
          await playIndex(targetIdx, !!st.isPlaying);
        } else {
          state.queue.unshift(remoteTrack);
          await playIndex(0, !!st.isPlaying);
        }
      }

      if (typeof st.currentTime === "number" && Number.isFinite(st.currentTime)) {
        const drift = Math.abs((audio.currentTime || 0) - st.currentTime);
        if (drift > 0.65) {
          audio.currentTime = Math.max(0, st.currentTime);
        }
      }

      if (st.isPlaying && audio.paused) {
        await audio.play().catch(() => {});
        state.isPlaying = true;
      } else if (!st.isPlaying && !audio.paused) {
        audio.pause();
        state.isPlaying = false;
      }
      updatePlayStateUI();
      renderCoverFlow();
      renderDeckUpNext();
    } finally {
      setTimeout(() => { jam.suppressSync = false; }, 350);
    }
  }

  async function startJamRoom(name, serverUrl, hostOnly) {
    jam.name = (name || "Host").trim();
    jam.serverUrl = (serverUrl || "https://bituplayer-ytmusic.onrender.com").trim();
    localStorage.setItem("bitu_jam_name", jam.name);
    localStorage.setItem("bitu_jam_server", jam.serverUrl);
    try {
      const r = await fetch(`${jamHttpBase()}/api/jam/create`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostName: jam.name,
          hostOnly: !!hostOnly,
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
      connectJamSocket(d.code);
    } catch (e) {
      toast("Could not reach Jam server");
    }
  }

  function connectJamSocket(code) {
    leaveJam(true);
    const cleanCode = code.trim().toUpperCase();
    if (!cleanCode) return toast("Enter a 6-character Jam code");
    const wsUrl = `${jamWsBase()}/ws/jam/${encodeURIComponent(cleanCode)}?name=${encodeURIComponent(jam.name)}&client_id=${encodeURIComponent(jam.clientId)}`;
    const ws = new WebSocket(wsUrl);
    jam.ws = ws;

    ws.onopen = () => {
      jam.connected = true;
      jam.code = cleanCode;
      updateJamPill();
      jam.pingTimer = setInterval(() => {
        if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping" }));
      }, 15000);
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === "error") {
        toast(msg.message || "Jam error");
        leaveJam(true);
      } else if (msg.type === "welcome") {
        jam.isHost = !!msg.isHost;
        jam.hostOnly = !!msg.hostOnly;
        jam.participants = msg.participants || [];
        updateJamPill();
        toast(`Joined Jam ${msg.code}`);
        if (msg.state && msg.state.track) applyRemoteJamState(msg.state);
        if (state.drawerMode === "jam") renderJamDrawer();
      } else if (msg.type === "participants") {
        jam.isHost = msg.hostId === jam.clientId;
        jam.hostOnly = !!msg.hostOnly;
        jam.participants = msg.participants || [];
        updateJamPill();
        if (msg.notice) toast(msg.notice);
        if (state.drawerMode === "jam") renderJamDrawer();
      } else if (msg.type === "state_sync") {
        applyRemoteJamState(msg.state);
      } else if (msg.type === "queue_updated") {
        if (Array.isArray(msg.queue)) {
          state.queue = msg.queue;
          renderCoverFlow();
          renderDeckUpNext();
          if (state.drawerMode === "queue") renderQueueDrawer();
        }
        if (msg.track) toast(`${msg.by} added "${msg.track.title}"`);
      } else if (msg.type === "reaction") {
        spawnFloatingReaction(msg.emoji, msg.sender);
      } else if (msg.type === "notice" && msg.message) {
        toast(msg.message);
      }
    };

    ws.onclose = () => {
      if (jam.connected) {
        jam.connected = false;
        jam.code = "";
        jam.participants = [];
        clearInterval(jam.pingTimer);
        updateJamPill();
        if (state.drawerMode === "jam") renderJamDrawer();
      }
    };
  }

  function leaveJam(silent = false) {
    clearInterval(jam.pingTimer);
    if (jam.ws) {
      try { jam.ws.close(); } catch (_) {}
      jam.ws = null;
    }
    jam.connected = false;
    jam.code = "";
    jam.participants = [];
    updateJamPill();
    if (!silent) toast("Left Jam session");
    if (state.drawerMode === "jam") renderJamDrawer();
  }

  function renderJamDrawer() {
    const body = $("drawer-body");
    if (!jam.connected) {
      body.innerHTML = `
        <div class="dl-card">
          <div class="dl-label">Your Display Name</div>
          <div class="dl-path-row">
            <input id="jam-name-in" class="dl-path-input" value="${escapeHtml(jam.name)}" placeholder="Your name" />
          </div>
          <div class="dl-label">Jam Relay Server (Render URL or Local)</div>
          <div class="dl-path-row">
            <input id="jam-server-in" class="dl-path-input" value="${escapeHtml(jam.serverUrl)}" placeholder="https://your-app.onrender.com" />
          </div>
          <div class="dl-btn-row" style="margin-top:8px">
            <button id="btn-jam-create" class="dl-btn primary" style="flex:1">Create Jam Room</button>
          </div>
        </div>

        <div class="dl-card">
          <div class="dl-label">Join a Friend's Jam</div>
          <div class="dl-path-row">
            <input id="jam-code-in" class="dl-path-input" placeholder="6-CHAR CODE" style="text-transform:uppercase;letter-spacing:2px;font-weight:700" maxlength="8" />
            <button id="btn-jam-join" class="dl-btn primary">Join</button>
          </div>
          <p class="muted-note" style="font-size:11.5px;margin-top:6px">
            Deploy this project to Render (via included <b>render.yaml</b>) and paste your Render URL above to Jam over the internet with PC & Android friends.
          </p>
        </div>
      `;
      $("btn-jam-create").addEventListener("click", () => {
        startJamRoom($("jam-name-in").value, $("jam-server-in").value, false);
      });
      $("btn-jam-join").addEventListener("click", () => {
        jam.name = ($("jam-name-in").value || "Listener").trim();
        jam.serverUrl = ($("jam-server-in").value || "https://bituplayer-ytmusic.onrender.com").trim();
        localStorage.setItem("bitu_jam_name", jam.name);
        localStorage.setItem("bitu_jam_server", jam.serverUrl);
        connectJamSocket($("jam-code-in").value);
      });
      return;
    }

    body.innerHTML = `
      <div class="dl-card">
        <div class="dl-label">Live Jam Room</div>
        <div class="jam-code-box">
          <span class="jam-code-val">${escapeHtml(jam.code)}</span>
          <button id="btn-jam-copy" class="dl-btn primary">Copy Code</button>
        </div>
        <div class="dl-btn-row">
          ${jam.isHost ? `<button id="btn-jam-hostonly" class="dl-btn ${jam.hostOnly ? "active" : ""}">Host-Only Controls: ${jam.hostOnly ? "ON" : "OFF"}</button>` : ""}
          <button id="btn-jam-leave" class="dl-btn" style="color:#f87171">Leave Jam</button>
        </div>
        <div class="jam-react-bar">
          <button class="jam-react-btn" data-emoji="🔥">🔥</button>
          <button class="jam-react-btn" data-emoji="❤️">❤️</button>
          <button class="jam-react-btn" data-emoji="⚡">⚡</button>
          <button class="jam-react-btn" data-emoji="🎧">🎧</button>
        </div>
      </div>

      <div class="dl-label" style="margin:8px 4px">Listening Now (${jam.participants.length})</div>
      <div id="jam-members-list"></div>
    `;

    $("btn-jam-copy").addEventListener("click", () => {
      navigator.clipboard?.writeText(jam.code).catch(() => {});
      toast(`Copied Jam code: ${jam.code}`);
    });
    $("btn-jam-leave").addEventListener("click", () => leaveJam(false));
    const hoBtn = document.getElementById("btn-jam-hostonly");
    if (hoBtn) {
      hoBtn.addEventListener("click", () => {
        if (jam.ws && jam.ws.readyState === 1) {
          jam.ws.send(JSON.stringify({ type: "set_host_only", hostOnly: !jam.hostOnly }));
        }
      });
    }
    body.querySelectorAll(".jam-react-btn").forEach((b) => {
      b.addEventListener("click", () => {
        if (jam.ws && jam.ws.readyState === 1) {
          jam.ws.send(JSON.stringify({ type: "reaction", emoji: b.dataset.emoji }));
        }
      });
    });

    const mlist = $("jam-members-list");
    jam.participants.forEach((p) => {
      const row = document.createElement("div");
      row.className = "jam-member";
      row.innerHTML = `<span>${escapeHtml(p.name)}</span>${p.isHost ? '<span class="jam-host-tag">Host</span>' : '<span style="font-size:11px;color:rgba(255,255,255,0.5)">Synced</span>'}`;
      mlist.appendChild(row);
    });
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
        $("auth-pill-label").textContent = state.auth.authenticated ? "YT Connected" : "YT Login";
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
      let added = 0;
      for (const t of (d.tracks || [])) {
        if (!existing.has(t.videoId)) {
          state.queue.push(t);
          existing.add(t.videoId);
          added++;
        }
      }
      if (added > 0) {
        renderCoverFlow();
        renderDeckUpNext();
      }
    } catch (_) {}
  }

  // ---------------- Audio Events ----------------
  audio.addEventListener("timeupdate", () => {
    const cur = audio.currentTime || 0;
    const dur = Number.isFinite(audio.duration) ? audio.duration : (currentTrack()?.duration || 0);
    const pct = dur > 0 ? Math.min(1, cur / dur) : 0;

    $("dock-seek-fill").style.width = `${pct * 100}%`;
    $("mini-prog-fill").style.width = `${pct * 100}%`;
    $("mini-elapsed").textContent = fmtTime(cur);
    $("mini-remain").textContent = `-${fmtTime(Math.max(0, dur - cur))}`;
    $("deck-elapsed").textContent = fmtTime(cur);
    $("deck-remain").textContent = `-${fmtTime(Math.max(0, dur - cur))}`;
    updateWaveform(pct);
    syncActiveLyric(cur);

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
  });

  audio.addEventListener("ended", nextTrack);
  audio.addEventListener("error", () => {
    if (currentTrack()) {
      toast(state.isCloud && !state.auth.authenticated
        ? "Cloud IP blocked by YouTube — open YT Login to paste cookies.txt"
        : "Stream failed — trying next track or retry");
    }
  });
  audio.addEventListener("play", () => { state.isPlaying = true; updatePlayStateUI(); });
  audio.addEventListener("pause", () => { state.isPlaying = false; updatePlayStateUI(); });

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
          <button class="srow-dl-btn ${saved ? "done" : ""}" title="${saved ? "Downloaded" : "Download locally"}">
            ${saved
              ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4"><polyline points="20 6 9 17 4 12"/></svg>'
              : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>'}
          </button>
        `;
        row.querySelector(".srow-dl-btn").addEventListener("click", (e) => {
          e.stopPropagation();
          downloadTrack(t);
        });
        row.addEventListener("click", () => {
          state.queue = tracks.slice();
          state.contextTitle = data.title || `Search · ${q}`;
          $("search-popover").classList.add("hidden");
          playIndex(idx, true);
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
    }
  }

  function renderQueueDrawer() {
    const body = $("drawer-body");
    body.innerHTML = "";
    state.queue.forEach((t, i) => {
      const row = document.createElement("div");
      row.className = "qrow" + (i === state.index ? " active" : "");
      row.innerHTML = `
        <img src="${t.thumbnail}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" />
        <div class="srow-meta">
          <div class="srow-title">${escapeHtml(t.title)}</div>
          <div class="srow-artist">${escapeHtml(t.artist)}</div>
        </div>
      `;
      row.addEventListener("click", () => playIndex(i));
      body.appendChild(row);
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
      renderLibraryDrawer();
      toast(`Created "${name}"`);
    });

    const likedBox = $("lib-liked-list");
    state.library.liked.forEach((t, i) => {
      const row = document.createElement("div");
      row.className = "qrow";
      row.innerHTML = `<img src="${t.thumbnail}" alt="" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/assets/logo.png'" /><div class="srow-meta"><div class="srow-title">${escapeHtml(t.title)}</div><div class="srow-artist">${escapeHtml(t.artist)}</div></div>`;
      row.addEventListener("click", () => {
        state.queue = state.library.liked.slice();
        state.contextTitle = "Liked Songs";
        playIndex(i, true);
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
        state.queue = pl.tracks.slice();
        state.contextTitle = pl.name;
        playIndex(0, true);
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

  $("deck-shuffle").addEventListener("click", () => {
    state.shuffle = !state.shuffle;
    $("deck-shuffle").classList.toggle("active", state.shuffle);
    toast(state.shuffle ? "Shuffle ON" : "Shuffle OFF");
  });
  $("deck-repeat").addEventListener("click", () => {
    const order = ["off", "all", "one"];
    state.repeat = order[(order.indexOf(state.repeat) + 1) % order.length];
    $("deck-repeat").classList.toggle("active", state.repeat !== "off");
    toast(`Repeat: ${state.repeat.toUpperCase()}`);
  });

  $("btn-lyrics-drawer").addEventListener("click", () => openDrawer("lyrics", "Lyrics"));
  $("btn-queue-drawer").addEventListener("click", () => openDrawer("queue", "Up Next"));
  $("btn-library").addEventListener("click", () => openDrawer("library", "Library"));
  $("btn-downloads").addEventListener("click", () => openDrawer("downloads", "Downloads"));
  $("btn-jam").addEventListener("click", () => openDrawer("jam", "Jam Session"));
  $("btn-auth").addEventListener("click", () => openDrawer("auth", "YouTube Login"));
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

  $("menu-radio").addEventListener("click", async () => {
    $("more-menu").classList.add("hidden");
    const t = currentTrack();
    if (!t) return;
    toast("Building YouTube Music Radio...");
    const r = await fetch(`/api/upnext/${encodeURIComponent(t.videoId)}`);
    const d = await r.json();
    if (d.tracks?.length) {
      state.queue = d.tracks;
      state.contextTitle = `Radio · ${t.title}`;
      state.index = 0;
      updateTrackUI();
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
  });

  $("btn-home").addEventListener("click", loadHome);

  if ($("poster-featured")) {
    $("poster-featured").addEventListener("click", togglePlay);
  }
  document.querySelectorAll(".pf-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      document.querySelectorAll(".pf-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mode = btn.dataset.pfilter;
      if (mode === "liked") {
        if (!state.library.liked.length) return toast("No liked songs yet");
        state.queue = state.library.liked.slice();
        state.contextTitle = "Liked Songs";
        playIndex(0, true);
      } else if (mode === "downloads") {
        const avail = state.downloads.list.filter((x) => x.exists);
        if (!avail.length) return toast("No downloaded songs yet");
        state.queue = avail;
        state.contextTitle = "Local Downloads";
        playIndex(0, true);
      } else if (mode === "radio") {
        const cur = currentTrack();
        if (!cur) return;
        toast("Loading YT Music Radio...");
        const r = await fetch(`/api/upnext/${encodeURIComponent(cur.videoId)}`);
        const d = await r.json();
        if (d.tracks?.length) {
          state.queue = d.tracks;
          state.contextTitle = `Radio · ${cur.title}`;
          playIndex(0, true);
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

  function escapeHtml(str) {
    return String(str || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function loadHome() {
    try {
      const r = await fetch("/api/home");
      const d = await r.json();
      if (d.tracks?.length) {
        state.queue = d.tracks;
        state.contextTitle = d.title || "YouTube Music · Quick Picks";
        state.index = 0;
        updateTrackUI();
      }
    } catch (_) {
      toast("Could not load YouTube Music home");
    }
  }

  initWaveform();
  setVolume(0.85);
  loadLibrary();
  refreshDownloads(false);
  refreshAuthStatus();
  refreshAdblockStats();
  loadHome();
})();
