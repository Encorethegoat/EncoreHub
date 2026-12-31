(() => {
  "use strict";

  const params = new URLSearchParams(window.location.search);
  const style = (params.get("style") || "popout").toLowerCase();
  const isPreview = params.get("preview") === "1";

  let bc = null;
  try { bc = new BroadcastChannel("encorehub_music_sync"); } catch {}

  let state = {
    track: { title: "Money Trees", artist: "Kendrick Lamar", art: "" },
    playing: false,
    currentTime: 84,
    duration: 210,
    domRgb: [202, 176, 72],
    vibRgb: [230, 196, 64]
  };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[c]));
  }

  function fmt(sec) {
    if (!Number.isFinite(sec) || sec < 0) return "0:00";
    const s = Math.floor(sec);
    return `${Math.floor(s / 60)}:${(s % 60) < 10 ? "0" : ""}${s % 60}`;
  }

  function artSrc(t) {
    if (!t) return "assets/logo.png";
    const u = t.artThumb || t.art || "";
    if (!u) return "assets/logo.png";
    return u.startsWith("http") ? `/api/music/art?url=${encodeURIComponent(u)}` : u;
  }

  function sendCmd(action) {
    if (isPreview) return;
    if (bc) { try { bc.postMessage({ type: "cmd", cmd: { action } }); } catch {} }
    fetch("/api/music/command", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action })
    }).catch(() => {});
  }

  function applyPalette() {
    const dom = state.domRgb || [202, 176, 72];
    const vib = state.vibRgb || [230, 196, 64];
    document.documentElement.style.setProperty("--dom", `${dom[0]}, ${dom[1]}, ${dom[2]}`);
    document.documentElement.style.setProperty("--vib", `${vib[0]}, ${vib[1]}, ${vib[2]}`);
  }

  function render() {
    applyPalette();
    const root = document.getElementById("widgetRoot");
    const t = state.track || { title: "Encoremusic", artist: "Select a track" };
    const cover = artSrc(t);
    const pct = state.duration > 0 ? Math.min(100, Math.round((state.currentTime / state.duration) * 100)) : 28;
    const playGlyph = state.playing ? "❚❚" : "▶";

    if (style === "vinyl") {
      root.innerHTML = `
        <div class="w-vinyl">
          <img class="w-vinyl-cover" src="${cover}" alt="" data-cmd="focus" title="Focus Encoremusic" />
          <div class="w-vinyl-disc${state.playing ? " playing" : ""}" data-cmd="toggle" title="Play / Pause">
            <div class="w-vinyl-lbl">${playGlyph}</div>
          </div>
        </div>`;
    } else if (style === "cassette") {
      root.innerHTML = `
        <div class="w-cassette">
          <div class="w-cas-label">
            <div class="w-cas-title">${esc(t.title)}</div>
            <div class="w-cas-artist">${esc(t.artist)}</div>
          </div>
          <div class="w-cas-reels">
            <div class="w-reel${state.playing ? " playing" : ""}"></div>
            <span class="tnum" style="font-size:0.7rem;opacity:0.7;">${fmt(state.currentTime)}</span>
            <div class="w-reel${state.playing ? " playing" : ""}"></div>
          </div>
          <div class="w-cas-keys">
            <button data-cmd="prev">⏮</button>
            <button data-cmd="toggle">${playGlyph}</button>
            <button data-cmd="next">⏭</button>
          </div>
        </div>`;
    } else if (style === "tp7") {
      root.innerHTML = `
        <div class="w-tp7">
          <div class="w-tp7-oled">
            <div class="w-tp7-row"><span>TP-7 · ENCORE</span><span class="tnum">${fmt(state.currentTime)}</span></div>
            <div class="w-tp7-track">${esc(t.title)} — ${esc(t.artist)}</div>
          </div>
          <div class="w-tp7-ctrls">
            <button class="w-tp7-key" data-cmd="prev">PREV</button>
            <button class="w-tp7-play" data-cmd="toggle">${playGlyph}</button>
            <button class="w-tp7-key" data-cmd="next">NEXT</button>
          </div>
        </div>`;
    } else if (style === "crt") {
      const frames = ["▂▄▆█▆▄▂▅▇█▇▅▃▆█▆▃▂▄▆█", "▄▆█▆▄▂▅▇█▇▅▃▆█▆▃▂▄▆█▄", "▆█▆▄▂▅▇█▇▅▃▆█▆▃▂▄▆█▄▂", "█▆▄▂▅▇█▇▅▃▆█▆▃▂▄▆█▄▂▄"];
      const trace = state.playing ? frames[Math.floor(Date.now() / 600) % frames.length] : "▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁▁";
      root.innerHTML = `
        <div class="w-crt">
          <div class="w-crt-top"><span>CRT.SCOPE // 44.1KHZ</span><span class="tnum">${fmt(state.currentTime)}</span></div>
          <div class="w-crt-title">&gt; ${esc(t.title)}</div>
          <div class="w-crt-trace">${trace}</div>
          <div class="w-crt-ctrls">
            <button data-cmd="prev">[PREV]</button>
            <button data-cmd="toggle">[${state.playing ? "PAUSE" : "PLAY"}]</button>
            <button data-cmd="next">[NEXT]</button>
          </div>
        </div>`;
    } else if (style === "polaroid") {
      root.innerHTML = `
        <div class="w-polaroid">
          <img class="w-pol-img" src="${cover}" alt="" data-cmd="focus" />
          <div class="w-pol-cap">${esc(t.title)}</div>
          <div class="w-pol-sub">${esc(t.artist)}</div>
          <div class="w-pol-pill">
            <button class="w-btn" data-cmd="prev">⏮</button>
            <button class="w-btn" data-cmd="toggle">${playGlyph}</button>
            <button class="w-btn" data-cmd="next">⏭</button>
          </div>
        </div>`;
    } else if (style === "dotmatrix") {
      root.innerHTML = `
        <div class="w-dot">
          <span class="w-dot-led" style="opacity:${state.playing ? 1 : 0.35}"></span>
          <div class="w-dot-meta">
            <div class="w-dot-t">${esc(t.title)}</div>
            <div class="w-dot-a">${esc(t.artist)}</div>
          </div>
          <div class="w-dot-btns">
            <button data-cmd="prev">‹</button>
            <button data-cmd="toggle">${playGlyph}</button>
            <button data-cmd="next">›</button>
          </div>
        </div>`;
    } else {
      // Pop-Out Card (default)
      root.innerHTML = `
        <div class="w-popout">
          <img class="w-popout-art" src="${cover}" alt="" data-cmd="focus" />
          <div class="w-popout-title">${esc(t.title)}</div>
          <div class="w-popout-artist">${esc(t.artist)}</div>
          <div class="w-popout-bar"><div class="w-popout-fill" style="width:${pct}%"></div></div>
          <div class="w-popout-ctrls">
            <button class="w-btn" data-cmd="prev">⏮</button>
            <button class="w-btn w-ring-play" data-cmd="toggle">${playGlyph}</button>
            <button class="w-btn" data-cmd="next">⏭</button>
          </div>
          <div class="w-wave-pill">
            <span style="height:5px"></span><span style="height:10px"></span><span style="height:7px"></span>
            <span style="height:12px"></span><span style="height:8px"></span><span style="height:11px"></span>
            <span style="height:6px"></span>
          </div>
        </div>`;
    }

    root.querySelectorAll("[data-cmd]").forEach((el) => {
      el.onclick = () => sendCmd(el.dataset.cmd);
    });
  }

  function applyIncoming(payload) {
    if (!payload) return;
    if (payload.track) state.track = payload.track;
    state.playing = Boolean(payload.playing);
    state.currentTime = Number(payload.currentTime || 0);
    state.duration = Number(payload.duration || 0);
    if (Array.isArray(payload.domRgb)) state.domRgb = payload.domRgb;
    if (Array.isArray(payload.vibRgb)) state.vibRgb = payload.vibRgb;
    render();
  }

  if (bc) {
    bc.onmessage = (e) => {
      if (e.data && e.data.type === "state") applyIncoming(e.data.payload);
    };
  }

  async function pollState() {
    try {
      const res = await fetch("/api/music/state");
      const data = await res.json();
      if (data && data.track) applyIncoming(data);
    } catch {}
  }

  render();
  pollState();
  if (!isPreview) setInterval(pollState, 1500);
})();
