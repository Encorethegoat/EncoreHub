(() => {
  const audio = document.getElementById("m-audio");
  const $ = (id) => document.getElementById(id);
  function acctHeaders(extra = {}) {
    const tok = localStorage.getItem("bitu_acct_token") || "";
    const h = Object.assign({ "Content-Type": "application/json" }, extra);
    if (tok) h["Authorization"] = `Bearer ${tok}`;
    return h;
  }

  const st = {
    queue: [],
    originalQueue: [],
    playedIds: [],
    index: -1,
    isPlaying: false,
    shuffle: localStorage.getItem("bitu_shuffle") === "1",
    repeat: "off",
    library: { liked: [], playlists: [] },
    downloads: [],
    libTab: "liked",
    jam: {
      ws: null,
      connected: false,
      code: "",
      clientId: "mob_" + Math.random().toString(36).slice(2, 10),
      name: localStorage.getItem("bitu_jam_name") || "Encore",
      serverUrl: localStorage.getItem("bitu_jam_server") || "https://bituplayer-ytmusic.onrender.com",
      isHost: false,
      hostOnly: false,
      participants: [],
      suppressSync: false,
    },
  };

  function esc(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
  function fmt(s) {
    if (!Number.isFinite(s) || s < 0) return "0:00";
    s = Math.floor(s);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }
  function toast(msg) {
    const el = $("m-toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), 2300);
  }
  function curTrack() { return st.queue[st.index] || null; }

  // ---------------- Artist-Aware Balanced Shuffle (Mobile) ----------------
  function extractArtists(track) {
    const raw = String((track && track.artist) || "").trim();
    const vid = (track && track.videoId) || Math.random().toString(36).slice(2, 8);
    if (!raw) return { primary: `unknown:${vid}`, all: [`unknown:${vid}`] };
    const cleaned = raw.toLowerCase().replace(/\s*-\s*topic\b/g, "").replace(/\bvevo\b/g, "").replace(/\bofficial\s*(?:channel|music|audio)?\b/g, "").trim();
    const parts = cleaned
      .split(/\s*(?:,|;|&|•|·|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\bwith\b|\bx\b)\s*/i)
      .map((s) => s.replace(/^[\s"'()\[\]-]+|[\s"'()\[\]-]+$/g, "").trim())
      .filter((s) => s && s !== "youtube music" && s !== "various artists" && s !== "unknown");
    const unique = Array.from(new Set(parts));
    return unique.length ? { primary: unique[0], all: unique } : { primary: `unknown:${vid}`, all: [`unknown:${vid}`] };
  }
  function fyShuffle(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }
  function artistSpreadShuffle(tracks, anchorTrack = null, recentIds = []) {
    if (!Array.isArray(tracks) || tracks.length <= 1) return (tracks || []).slice();
    const recentSet = new Set(recentIds.slice(-40));
    const metaMap = new Map();
    const buckets = new Map();
    for (const t of tracks) {
      const m = extractArtists(t);
      metaMap.set(t, m);
      if (!buckets.has(m.primary)) buckets.set(m.primary, []);
      buckets.get(m.primary).push(t);
    }
    const slotted = [];
    for (const [, bucket] of buckets.entries()) {
      const ordered = fyShuffle(bucket.filter((t) => !recentSet.has(t.videoId)))
        .concat(fyShuffle(bucket.filter((t) => recentSet.has(t.videoId))));
      const k = ordered.length;
      const phase = Math.random();
      for (let j = 0; j < k; j++) {
        slotted.push({ track: ordered[j], slot: (j + phase * 0.85) / k + (Math.random() - 0.5) * (0.36 / k) });
      }
    }
    slotted.sort((a, b) => a.slot - b.slot);
    const pool = slotted.map((x) => x.track);
    const result = [];
    const anchorMeta = anchorTrack ? extractArtists(anchorTrack) : null;
    const weights = [{ p: 1000, s: 450 }, { p: 150, s: 75 }, { p: 36, s: 18 }];
    while (pool.length) {
      const prev = [];
      for (let b = 1; b <= 3; b++) {
        if (result.length - b >= 0) prev.push(metaMap.get(result[result.length - b]));
        else if (b === result.length + 1 && anchorMeta) prev.push(anchorMeta);
      }
      const score = (cm) => {
        let sc = 0;
        for (let d = 0; d < weights.length && d < prev.length; d++) {
          if (!prev[d]) continue;
          if (cm.primary === prev[d].primary) sc += weights[d].p;
          else if (cm.all.some((a) => prev[d].all.includes(a))) sc += weights[d].s;
        }
        return sc;
      };
      let bestIdx = 0;
      if (score(metaMap.get(pool[0])) > 0) {
        let bestTot = Infinity;
        for (let i = 0; i < pool.length; i++) {
          const cs = score(metaMap.get(pool[i]));
          if (cs + i * 0.75 < bestTot) { bestTot = cs + i * 0.75; bestIdx = i; if (cs === 0) break; }
        }
      }
      result.push(pool.splice(bestIdx, 1)[0]);
    }
    return result;
  }
  function setMobQueue(rawTracks, startIdx = 0) {
    const list = (rawTracks || []).slice();
    st.originalQueue = list.slice();
    if (!list.length) { st.queue = []; st.index = -1; return; }
    const idx = Math.max(0, Math.min(startIdx, list.length - 1));
    if (st.shuffle && list.length > 1) {
      const anchor = list[idx];
      const rest = list.slice(0, idx).concat(list.slice(idx + 1));
      st.queue = [anchor].concat(artistSpreadShuffle(rest, anchor, st.playedIds));
      st.index = 0;
    } else {
      st.queue = list.slice();
      st.index = idx;
    }
  }


  // ---------------- Playback ----------------
  async function playIndex(idx, autoplay = true) {
    if (idx < 0 || idx >= st.queue.length) return;
    st.index = idx;
    const t = curTrack();
    if (t?.videoId) { st.playedIds = st.playedIds.filter((x) => x !== t.videoId); st.playedIds.push(t.videoId); if (st.playedIds.length > 50) st.playedIds.shift(); }
    updateUI();

    const dlMatch = st.downloads.find((d) => d.videoId === t.videoId && d.exists);
    audio.src = dlMatch
      ? `/api/downloads/file/${encodeURIComponent(t.videoId)}`
      : `/api/stream/${encodeURIComponent(t.videoId)}`;

    if (autoplay) {
      try { await audio.play(); st.isPlaying = true; } catch (_) { st.isPlaying = false; }
    }
    updatePlayIcons();
    broadcastJam();
  }

  function togglePlay() {
    if (!curTrack()) return;
    if (audio.paused) { audio.play().catch(() => {}); st.isPlaying = true; }
    else { audio.pause(); st.isPlaying = false; }
    updatePlayIcons();
    broadcastJam();
  }

  function nextTrack() {
    if (!st.queue.length) return;
    if (st.repeat === "one") { audio.currentTime = 0; audio.play().catch(() => {}); return; }
    if (st.index + 1 < st.queue.length) playIndex(st.index + 1);
    else if (st.repeat === "all") {
      if (st.shuffle && st.queue.length > 1) st.queue = artistSpreadShuffle(st.queue, curTrack(), st.playedIds);
      playIndex(0);
    }
  }

  function prevTrack() {
    if (!st.queue.length) return;
    if (audio.currentTime > 3) { audio.currentTime = 0; return; }
    playIndex(st.index > 0 ? st.index - 1 : st.queue.length - 1);
  }

  function updatePlayIcons() {
    document.querySelectorAll(".m-ico-play").forEach((el) => el.classList.toggle("hidden", st.isPlaying));
    document.querySelectorAll(".m-ico-pause").forEach((el) => el.classList.toggle("hidden", !st.isPlaying));
  }

  function updateUI() {
    const t = curTrack();
    if (!t) return;
    $("mini-bar").classList.remove("hidden");
    $("mb-art").src = t.thumbnail;
    $("mb-title").textContent = t.title;
    $("mb-artist").textContent = t.artist;

    $("np-art").src = t.thumbnail;
    $("np-title").textContent = t.title;
    $("np-artist").textContent = t.artist;

    const liked = st.library.liked.some((x) => x.videoId === t.videoId);
    $("np-like").classList.toggle("liked", liked);

    const nxt = st.queue[st.index + 1] || st.queue[0];
    if (nxt) {
      $("np-next-art").src = nxt.thumbnail;
      $("np-next-title").textContent = nxt.title;
      $("np-next-artist").textContent = nxt.artist;
    }
  }

  audio.addEventListener("timeupdate", () => {
    const cur = audio.currentTime || 0;
    const dur = Number.isFinite(audio.duration) ? audio.duration : (curTrack()?.duration || 0);
    const pct = dur > 0 ? Math.min(1, cur / dur) : 0;
    $("mb-prog-fill").style.width = `${pct * 100}%`;
    $("np-seek").value = Math.round(pct * 1000);
    $("np-cur").textContent = fmt(cur);
    $("np-dur").textContent = fmt(dur);
  });
  audio.addEventListener("ended", nextTrack);
  let _mobRetriedCache = null;
  audio.addEventListener("error", () => {
    const t = curTrack();
    if (!t || _mobRetriedCache === t.videoId) return;
    _mobRetriedCache = t.videoId;
    audio.src = `/api/stream/${encodeURIComponent(t.videoId)}?cache=1`;
    audio.play().catch(() => {});
  });
  audio.addEventListener("play", () => { st.isPlaying = true; updatePlayIcons(); });
  audio.addEventListener("pause", () => { st.isPlaying = false; updatePlayIcons(); });

  $("np-seek").addEventListener("input", (e) => {
    if (Number.isFinite(audio.duration) && audio.duration > 0) {
      audio.currentTime = (Number(e.target.value) / 1000) * audio.duration;
      broadcastJam();
    }
  });

  // ---------------- Home & Explore Data ----------------
  async function loadHome() {
    try {
      const r = await fetch("/api/home");
      const d = await r.json();
      const tracks = d.tracks || [];
      if (!tracks.length) return;

      // Hero Card
      $("hero-bg").src = tracks[0].thumbnail;
      $("hero-title").innerHTML = esc(tracks[0].title);
      $("hero-sub").textContent = `${tracks[0].artist} · Ad-Free`;
      $("hero-card").onclick = () => { setMobQueue(tracks, 0); playIndex(st.index, true); $("np-sheet").classList.remove("hidden"); };

      // Recently Played Horizontal Cards
      const rec = $("home-recent");
      rec.innerHTML = "";
      tracks.slice(0, 10).forEach((t, i) => {
        const card = document.createElement("div");
        card.className = "sq-card";
        card.innerHTML = `<img src="${t.thumbnail}" alt="" onerror="this.src='/assets/logo.png'" /><div class="sq-title">${esc(t.title)}</div><div class="sq-sub">${esc(t.artist)}</div>`;
        card.onclick = () => { setMobQueue(tracks, i); playIndex(st.index, true); };
        rec.appendChild(card);
      });

      // Made for You Vertical List
      const made = $("home-made");
      made.innerHTML = "";
      tracks.slice(4, 14).forEach((t, idx) => {
        const row = buildTrackRow(t, null, () => { setMobQueue(tracks, idx + 4); playIndex(st.index, true); });
        made.appendChild(row);
      });
    } catch (_) {}
  }

  function buildTrackRow(t, rank, onPlay) {
    const row = document.createElement("div");
    row.className = "t-row";
    row.innerHTML = `
      ${rank ? `<div class="t-rank">${rank}</div>` : ""}
      <img src="${t.thumbnail}" alt="" onerror="this.src='/assets/logo.png'" />
      <div class="t-meta">
        <div class="t-title">${esc(t.title)}</div>
        <div class="t-artist">${esc(t.artist)}</div>
      </div>
      <button class="t-act" title="Download">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
      </button>
    `;
    row.querySelector(".t-act").onclick = (e) => { e.stopPropagation(); downloadTrack(t); };
    row.onclick = onPlay;
    return row;
  }

  async function loadExplore(mood = "") {
    try {
      const qs = mood ? `?mood=${encodeURIComponent(mood)}` : "";
      const r = await fetch(`/api/explore${qs}`);
      const d = await r.json();
      const charts = d.charts || [];
      $("explore-charts-title").textContent = mood ? `${mood[0].toUpperCase() + mood.slice(1)} Picks` : "Top Charts";
      const box = $("explore-charts");
      box.innerHTML = "";
      charts.slice(0, 12).forEach((t, i) => {
        box.appendChild(buildTrackRow(t, i + 1, () => { setMobQueue(charts, i); playIndex(st.index, true); }));
      });
      if (!mood && d.playlists?.length) {
        const pbox = $("explore-playlists");
        pbox.innerHTML = "";
        d.playlists.forEach((pl) => {
          const card = document.createElement("div");
          card.className = "sq-card";
          card.innerHTML = `<img src="${pl.thumbnail}" alt="" onerror="this.src='/assets/logo.png'" /><div class="sq-title">${esc(pl.title)}</div><div class="sq-sub">${esc(pl.subtitle)}</div>`;
          card.onclick = () => runMobileSearch(pl.query);
          pbox.appendChild(card);
        });
      }
    } catch (_) {}
  }

  // ---------------- Search ----------------
  let sTimer = null;
  async function runMobileSearch(q) {
    q = (q || "").trim();
    if (!q) { $("m-search-section").classList.add("hidden"); return; }
    $("m-search-section").classList.remove("hidden");
    $("m-search-count").textContent = "Searching...";
    try {
      const r = await fetch(`/api/search?q=${encodeURIComponent(q)}&filter=songs`);
      const d = await r.json();
      const tracks = d.tracks || [];
      $("m-search-count").textContent = `${tracks.length} tracks`;
      const box = $("m-search-results");
      box.innerHTML = "";
      tracks.forEach((t, i) => {
        box.appendChild(buildTrackRow(t, null, () => {
          setMobQueue(tracks, i);
          playIndex(st.index, true);
          $("np-sheet").classList.remove("hidden");
        }));
      });
    } catch (_) { $("m-search-count").textContent = "Error"; }
  }

  $("m-search-input").addEventListener("input", (e) => {
    $("m-search-clear").classList.toggle("hidden", !e.target.value);
    clearTimeout(sTimer);
    sTimer = setTimeout(() => runMobileSearch(e.target.value), 350);
  });
  $("m-search-clear").onclick = () => {
    $("m-search-input").value = "";
    $("m-search-clear").classList.add("hidden");
    $("m-search-section").classList.add("hidden");
  };

  // ---------------- Library & Downloads ----------------
  async function refreshLibAndDownloads() {
    try {
      const [lr, dr] = await Promise.all([fetch("/api/library", { headers: acctHeaders() }), fetch("/api/downloads")]);
      st.library = await lr.json();
      const dd = await dr.json();
      st.downloads = dd.downloads || [];
      renderLibTab();
    } catch (_) {}
  }

  async function downloadTrack(t) {
    if (!t) return;
    toast(`Downloading "${t.title}"...`);
    const qs = new URLSearchParams({ title: t.title || "Track", artist: t.artist || "YouTube Music" });
    const a = document.createElement("a");
    a.href = `/api/downloads/direct/${encodeURIComponent(t.videoId)}?${qs}`;
    a.download = `${t.artist || "YouTube Music"} - ${t.title || "Track"}.m4a`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function renderLibTab() {
    const box = $("lib-content");
    box.innerHTML = "";
    if (st.libTab === "liked") {
      if (!st.library.liked.length) { box.innerHTML = `<p style="color:#888;font-size:13px">No liked songs yet.</p>`; return; }
      st.library.liked.forEach((t, i) => {
        box.appendChild(buildTrackRow(t, null, () => { setMobQueue(st.library.liked, i); playIndex(st.index, true); }));
      });
    } else if (st.libTab === "downloads") {
      if (!st.downloads.length) { box.innerHTML = `<p style="color:#888;font-size:13px">No downloaded songs yet.</p>`; return; }
      st.downloads.forEach((t, i) => {
        box.appendChild(buildTrackRow(t, null, () => { setMobQueue(st.downloads, i); playIndex(st.index, true); }));
      });
    } else {
      const impCard = document.createElement("div");
      impCard.className = "m-card";
      impCard.innerHTML = `
        <div class="m-field-label">Import from Spotify or YouTube</div>
        <div style="display:flex;gap:8px">
          <input id="m-imp-url" class="m-input" placeholder="Paste Spotify / YT playlist URL..." />
          <button id="m-imp-btn" class="m-btn-white">Import</button>
        </div>
        <div id="m-imp-msg" style="font-size:11px;color:#8a8a8e;margin-top:8px">Spotify tracks are auto-matched on YouTube Music.</div>
      `;
      box.appendChild(impCard);

      impCard.querySelector("#m-imp-btn").onclick = async () => {
        const url = impCard.querySelector("#m-imp-url").value.trim();
        if (!url) return toast("Paste a playlist URL");
        const b = impCard.querySelector("#m-imp-btn");
        const msg = impCard.querySelector("#m-imp-msg");
        b.disabled = true;
        b.textContent = "...";
        msg.textContent = "Importing & matching tracks...";
        try {
          const r = await fetch("/api/library/import", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url }),
          });
          const d = await r.json();
          if (!r.ok) throw new Error(d.detail || "Import failed");
          toast(`Imported ${d.importedCount} tracks!`);
          await refreshLibAndDownloads();
        } catch (e) {
          msg.textContent = e.message || "Import failed";
          toast(e.message || "Import failed");
          b.disabled = false;
          b.textContent = "Import";
        }
      };

      if (!st.library.playlists.length) {
        const p = document.createElement("p");
        p.style.cssText = "color:#888;font-size:13px;margin-top:4px";
        p.textContent = "No playlists yet. Import one above!";
        box.appendChild(p);
        return;
      }
      st.library.playlists.forEach((pl) => {
        const row = document.createElement("div");
        row.className = "t-row";
        row.innerHTML = `<div class="t-meta"><div class="t-title">${esc(pl.name)}</div><div class="t-artist">${pl.tracks.length} tracks${pl.source ? " · " + esc(pl.source.toUpperCase()) : ""}</div></div>`;
        row.onclick = () => { if (pl.tracks.length) { setMobQueue(pl.tracks, 0); playIndex(st.index, true); $("np-sheet").classList.remove("hidden"); } };
        box.appendChild(row);
      });
    }
  }

  // ---------------- Internet-Ready Jamming ----------------
  function jamHttpBase() {
    let b = (st.jam.serverUrl || "https://bituplayer-ytmusic.onrender.com").trim().replace(/\/+$/, "");
    if (!/^https?:\/\//i.test(b)) b = "https://" + b;
    return b;
  }
  function jamWsBase() { return jamHttpBase().replace(/^http:/i, "ws:").replace(/^https:/i, "wss:"); }

  function broadcastJam() {
    const j = st.jam;
    if (!j.connected || !j.ws || j.ws.readyState !== 1 || j.suppressSync) return;
    if (j.hostOnly && !j.isHost) return;
    j.ws.send(JSON.stringify({
      type: "sync_state",
      state: {
        track: curTrack(),
        queue: st.queue.slice(0, 40),
        queueIndex: st.index,
        isPlaying: st.isPlaying,
        currentTime: audio.currentTime || 0,
      },
    }));
  }

  async function applyRemoteJam(remote) {
    if (!remote) return;
    st.jam.suppressSync = true;
    try {
      if (Array.isArray(remote.queue) && remote.queue.length) st.queue = remote.queue;
      const idx = typeof remote.queueIndex === "number" ? remote.queueIndex : -1;
      const rTrack = remote.track || (idx >= 0 ? st.queue[idx] : null);
      const cur = curTrack();
      if (rTrack && (!cur || cur.videoId !== rTrack.videoId)) {
        if (idx >= 0 && idx < st.queue.length) await playIndex(idx, !!remote.isPlaying);
        else { st.queue.unshift(rTrack); await playIndex(0, !!remote.isPlaying); }
      }
      if (typeof remote.currentTime === "number" && Math.abs((audio.currentTime || 0) - remote.currentTime) > 0.65) {
        audio.currentTime = Math.max(0, remote.currentTime);
      }
      if (remote.isPlaying && audio.paused) { await audio.play().catch(() => {}); st.isPlaying = true; }
      else if (!remote.isPlaying && !audio.paused) { audio.pause(); st.isPlaying = false; }
      updatePlayIcons();
    } finally {
      setTimeout(() => { st.jam.suppressSync = false; }, 350);
    }
  }

  function connectJam(code) {
    if (st.jam.ws) { try { st.jam.ws.close(); } catch (_) {} }
    const clean = (code || "").trim().toUpperCase();
    if (!clean) return toast("Enter room code");
    const ws = new WebSocket(`${jamWsBase()}/ws/jam/${encodeURIComponent(clean)}?name=${encodeURIComponent(st.jam.name)}&client_id=${encodeURIComponent(st.jam.clientId)}`);
    st.jam.ws = ws;
    ws.onopen = () => {
      st.jam.connected = true;
      st.jam.code = clean;
      $("m-jam-badge").textContent = `LIVE · ${clean}`;
      $("m-jam-badge").style.color = "#ff2a2a";
      if (st.jam._ping) clearInterval(st.jam._ping);
      st.jam._ping = setInterval(() => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: "ping", t0: Date.now() / 1000 })); }, 10000);
      renderJamTab();
    };
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(ev.data); } catch (_) { return; }
      if (msg.type === "error") { toast(msg.message); ws.close(); }
      else if (msg.type === "welcome") {
        st.jam.isHost = !!msg.isHost;
        st.jam.hostOnly = !!msg.hostOnly;
        st.jam.participants = msg.participants || [];
        if (msg.state?.track) applyRemoteJam(msg.state);
        renderJamTab();
      } else if (msg.type === "participants") {
        st.jam.isHost = msg.hostId === st.jam.clientId;
        st.jam.hostOnly = !!msg.hostOnly;
        st.jam.participants = msg.participants || [];
        if (msg.notice) toast(msg.notice);
        renderJamTab();
      } else if (msg.type === "pong") {
        const t2 = Date.now() / 1000;
        const rtt = Math.max(0, Math.round((t2 - Number(msg.t0 || t2)) * 1000));
        $("m-jam-badge").textContent = `LIVE · ${st.jam.code} · ${rtt}ms`;
      } else if (msg.type === "queue_add" && msg.track) {
        st.queue.push(msg.track);
        st.originalQueue = st.queue.slice();
        updateUI();
        toast(`${msg.by} added "${msg.track.title}"`);
      } else if ((msg.type === "queue_replace" || msg.type === "queue_updated") && Array.isArray(msg.queue)) {
        st.queue = msg.queue.slice();
        st.originalQueue = msg.queue.slice();
        if (typeof msg.queueIndex === "number") st.index = msg.queueIndex;
        updateUI();
      } else if (msg.type === "state_sync") {
        applyRemoteJam(msg.state);
      } else if (msg.type === "reaction") {
        const layer = $("m-react-layer");
        if (layer) {
          const el = document.createElement("div");
          el.className = "m-float-react";
          el.style.left = `${16 + Math.random() * 68}%`;
          el.innerHTML = `${esc(msg.emoji)}<span>${esc(msg.sender || "")}</span>`;
          layer.appendChild(el);
          setTimeout(() => el.remove(), 2200);
        } else {
          toast(`${msg.sender}: ${msg.emoji}`);
        }
      }
    };
    ws.onclose = () => {
      st.jam.connected = false;
      st.jam.code = "";
      st.jam.participants = [];
      $("m-jam-badge").textContent = "OFFLINE";
      $("m-jam-badge").style.color = "#888";
      renderJamTab();
    };
  }

  function renderJamTab() {
    const box = $("m-jam-body");
    if (!st.jam.connected) {
      box.innerHTML = `
        <div class="m-card">
          <div class="m-field-label">Your Name</div>
          <input id="mj-name" class="m-input" value="${esc(st.jam.name)}" />
          <div class="m-field-label" style="margin-top:12px">Jam Server URL (Render / Local)</div>
          <input id="mj-srv" class="m-input" value="${esc(st.jam.serverUrl)}" />
          <button id="mj-create" class="m-btn-white" style="width:100%;margin-top:14px">Create Jam Room</button>
        </div>
        <div class="m-card">
          <div class="m-field-label">Join with 6-Char Code</div>
          <div style="display:flex;gap:8px">
            <input id="mj-code" class="m-input" placeholder="ABC123" style="text-transform:uppercase;letter-spacing:2px;font-weight:700" maxlength="8" />
            <button id="mj-join" class="m-btn-white">Join</button>
          </div>
        </div>
      `;
      $("mj-create").onclick = async () => {
        st.jam.name = ($("mj-name").value || "Host").trim();
        st.jam.serverUrl = ($("mj-srv").value || "https://bituplayer-ytmusic.onrender.com").trim();
        localStorage.setItem("bitu_jam_name", st.jam.name);
        localStorage.setItem("bitu_jam_server", st.jam.serverUrl);
        try {
          const r = await fetch(`${jamHttpBase()}/api/jam/create`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              hostName: st.jam.name,
              state: { track: curTrack(), queue: st.queue.slice(0, 40), queueIndex: st.index, isPlaying: st.isPlaying, currentTime: audio.currentTime || 0 },
            }),
          });
          const d = await r.json();
          if (d.code) connectJam(d.code);
        } catch (_) { toast("Jam server unreachable"); }
      };
      $("mj-join").onclick = () => {
        st.jam.name = ($("mj-name").value || "Listener").trim();
        st.jam.serverUrl = ($("mj-srv").value || "https://bituplayer-ytmusic.onrender.com").trim();
        localStorage.setItem("bitu_jam_name", st.jam.name);
        localStorage.setItem("bitu_jam_server", st.jam.serverUrl);
        connectJam($("mj-code").value);
      };
      return;
    }

    box.innerHTML = `
      <div class="m-card">
        <div class="m-field-label">Room Code</div>
        <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:14px">
          <span class="dot-font" style="font-size:28px;letter-spacing:5px">${esc(st.jam.code)}</span>
          <button id="mj-copy" class="m-btn-white">Copy</button>
        </div>
        <div style="display:flex;gap:8px;margin-bottom:12px">
          ${["🔥", "❤️", "⚡", "🎧"].map((e) => `<button class="m-btn-dark mj-react" data-e="${e}" style="flex:1;font-size:18px">${e}</button>`).join("")}
        </div>
        <button id="mj-leave" class="m-btn-dark" style="width:100%;color:#ff5252">Leave Jam</button>
      </div>
      <div class="sec-head"><h2>Listening (${st.jam.participants.length})</h2></div>
      <div class="v-list">
        ${st.jam.participants.map((p) => `<div class="t-row"><div class="t-meta"><div class="t-title">${esc(p.name)}</div><div class="t-artist">${p.isHost ? "Host · Controlling" : "Synced Listener"}</div></div></div>`).join("")}
      </div>
    `;
    $("mj-copy").onclick = () => { navigator.clipboard?.writeText(st.jam.code).catch(() => {}); toast("Copied " + st.jam.code); };
    $("mj-leave").onclick = () => { if (st.jam.ws) st.jam.ws.close(); };
    box.querySelectorAll(".mj-react").forEach((b) => {
      b.onclick = () => { if (st.jam.ws?.readyState === 1) st.jam.ws.send(JSON.stringify({ type: "reaction", emoji: b.dataset.e })); };
    });
  }

  // ---------------- Navigation & Event Bindings ----------------
  function switchTab(name) {
    document.querySelectorAll(".tab-view").forEach((v) => v.classList.remove("active"));
    document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
    $(`tab-${name}`).classList.add("active");
    document.querySelector(`.nav-btn[data-tab="${name}"]`)?.classList.add("active");
    if (name === "library") refreshLibAndDownloads();
    if (name === "jam") renderJamTab();
  }

  document.querySelectorAll(".nav-btn").forEach((b) => { b.onclick = () => switchTab(b.dataset.tab); });
  $("m-open-search").onclick = () => { switchTab("explore"); $("m-search-input").focus(); };
  $("m-open-settings").onclick = () => {
    $("m-set-server").value = st.jam.serverUrl;
    $("m-set-name").value = st.jam.name;
    $("m-settings-modal").classList.remove("hidden");
  };
  $("m-settings-close").onclick = () => $("m-settings-modal").classList.add("hidden");
  $("m-set-save").onclick = async () => {
    st.jam.serverUrl = ($("m-set-server").value || "https://bituplayer-ytmusic.onrender.com").trim();
    st.jam.name = ($("m-set-name").value || "Encore").trim();
    localStorage.setItem("bitu_jam_server", st.jam.serverUrl);
    localStorage.setItem("bitu_jam_name", st.jam.name);
    const ck = ($("m-set-cookies")?.value || "").trim();
    if (ck) {
      const r = await fetch("/api/auth/cookies", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cookies_text: ck }),
      });
      if (r.ok) {
        $("m-set-cookies").value = "";
        toast("Settings + YT cookies saved!");
      } else {
        toast("Invalid cookies.txt format");
      }
    } else {
      toast("Settings saved");
    }
    $("m-settings-modal").classList.add("hidden");
  };

  document.querySelectorAll(".mood-item").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".mood-item").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      loadExplore(btn.dataset.mood);
    };
  });

  document.querySelectorAll("#lib-tabs .m-chip").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll("#lib-tabs .m-chip").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      st.libTab = btn.dataset.ltab;
      renderLibTab();
    };
  });

  $("mb-open").onclick = () => $("np-sheet").classList.remove("hidden");
  $("np-close").onclick = () => $("np-sheet").classList.add("hidden");
  $("mb-play").onclick = togglePlay;
  $("np-play").onclick = togglePlay;
  $("np-next").onclick = nextTrack;
  $("np-prev").onclick = prevTrack;
  $("np-upnext-card").onclick = nextTrack;

  $("np-shuffle").classList.toggle("active", st.shuffle);
  $("np-shuffle").onclick = () => {
    st.shuffle = !st.shuffle;
    localStorage.setItem("bitu_shuffle", st.shuffle ? "1" : "0");
    const cur = curTrack();
    if (st.queue.length > 1) {
      if (st.shuffle) {
        if (!st.originalQueue.length) st.originalQueue = st.queue.slice();
        const rest = cur ? st.queue.filter((_, i) => i !== st.index) : st.queue.slice();
        st.queue = cur ? [cur].concat(artistSpreadShuffle(rest, cur, st.playedIds)) : artistSpreadShuffle(rest, null, st.playedIds);
        st.index = 0;
      } else if (st.originalQueue.length) {
        st.queue = st.originalQueue.slice();
        st.index = cur ? Math.max(0, st.queue.findIndex((x) => x.videoId === cur.videoId)) : 0;
      }
      updateUI();
      broadcastJam();
    }
    $("np-shuffle").classList.toggle("active", st.shuffle);
    toast(st.shuffle ? "Artist Shuffle ON" : "Artist Shuffle OFF");
  };
  $("np-repeat").onclick = () => {
    const o = ["off", "all", "one"];
    st.repeat = o[(o.indexOf(st.repeat) + 1) % o.length];
    $("np-repeat").classList.toggle("active", st.repeat !== "off");
    toast("Repeat: " + st.repeat.toUpperCase());
  };

  $("np-like").onclick = async () => {
    const t = curTrack(); if (!t) return;
    const r = await fetch("/api/library/like", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(t) });
    const d = await r.json();
    await refreshLibAndDownloads();
    $("np-like").classList.toggle("liked", d.liked);
    toast(d.liked ? "Liked" : "Unliked");
  };

  $("np-btn-dl").onclick = () => downloadTrack(curTrack());
  $("np-btn-jam").onclick = () => { $("np-sheet").classList.add("hidden"); switchTab("jam"); };
  $("np-jam-quick").onclick = () => { $("np-sheet").classList.add("hidden"); switchTab("jam"); };
  $("np-btn-pl").onclick = () => toast("Saved to Library");

  $("np-btn-lyrics").onclick = async () => {
    const t = curTrack(); if (!t) return;
    $("np-lyrics-modal").classList.remove("hidden");
    $("np-lyrics-body").innerHTML = "Loading lyrics...";
    try {
      const r = await fetch(`/api/lyrics/${encodeURIComponent(t.videoId)}?title=${encodeURIComponent(t.title)}&artist=${encodeURIComponent(t.artist)}`);
      const d = await r.json();
      $("np-lyrics-body").innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit">${esc(d.plain || "Lyrics unavailable.")}</pre>`;
    } catch (_) { $("np-lyrics-body").textContent = "Lyrics unavailable."; }
  };
  $("np-lyrics-close").onclick = () => $("np-lyrics-modal").classList.add("hidden");


  function openMobileUsernameModal(force = false) {
    const saved = localStorage.getItem("bitu_jam_name") || "";
    if (saved && !force) { st.jam.name = saved; return; }
    const modal = $("m-username-modal");
    const inp = $("m-um-input");
    const btn = $("m-um-submit");
    if (!modal || !inp || !btn) return;
    inp.value = saved || "";
    modal.classList.remove("hidden");
    setTimeout(() => inp.focus(), 40);
    const done = () => {
      const val = (inp.value || "").trim().slice(0, 24) || "Encore";
      st.jam.name = val;
      localStorage.setItem("bitu_jam_name", val);
      modal.classList.add("hidden");
      toast(`Username set to ${val}`);
    };
    btn.onclick = done;
    inp.onkeydown = (e) => { if (e.key === "Enter") done(); };
  }

  // Bootstrap
  openMobileUsernameModal(false);
  refreshLibAndDownloads();
  loadHome();
  loadExplore();
  const mJamCode = new URLSearchParams(location.search).get("jam");
  if (mJamCode) {
    switchTab("jam");
    connectJam(mJamCode);
  }
})();
