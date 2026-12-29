(() => {
  "use strict";

  const HEART_PIXELS = [
    "011000110",
    "122101221",
    "123212221",
    "122222221",
    "012222210",
    "001222100",
    "000121000",
    "000010000"
  ];

  const HEART_THEMES = [
    { name: "PINK", c1: "#9f1239", c2: "#f43f5e", c3: "#fda4af" },
    { name: "GOLD", c1: "#a16207", c2: "#facc15", c3: "#fef08a" },
    { name: "CYAN", c1: "#0e7490", c2: "#22d3ee", c3: "#a5f3fc" },
    { name: "LIME", c1: "#4d7c0f", c2: "#c6ff33", c3: "#ecfccb" }
  ];

  const WEEKDAYS = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function loadJson(key, fallback) {
    try { const r = localStorage.getItem(key); return r ? JSON.parse(r) : fallback; }
    catch { return fallback; }
  }

  const st = {
    initialized: false,
    isOpen: false,
    mode: "ambient", // ambient | study | deck
    clockMode: "clock", // clock | focus | break
    showSec: true,
    heartIdx: 0,
    timerRunning: false,
    timerRemaining: 25 * 60,
    sessionsCompleted: Number(localStorage.getItem("em_study_sessions") || "0"),
    clockInterval: null,
    calDate: new Date(),
    tasks: loadJson("em_study_tasks", [
      { id: "t1", text: "Finish current module", done: false },
      { id: "t2", text: "Review notes & practice", done: false }
    ]),
    lastStudyBars: -1,
    lastDeckBars: -1
  };

  const $ = (id) => document.getElementById(id);
  const esc = (s) => window.EncoreShell.escapeHtml(s);

  function renderPixelHeart() {
    const el = $("pixelHeart");
    if (!el) return;
    const theme = HEART_THEMES[st.heartIdx];
    $("studyHeartColorBtn").textContent = `• ${theme.name}`;
    el.innerHTML = "";
    for (const row of HEART_PIXELS) {
      for (const ch of row) {
        const px = document.createElement("div");
        px.className = "ph-px";
        if (ch === "1") px.style.background = theme.c1;
        else if (ch === "2") px.style.background = theme.c2;
        else if (ch === "3") px.style.background = theme.c3;
        el.appendChild(px);
      }
    }
  }

  function pad2(n) { return n < 10 ? "0" + n : String(n); }

  function updateClockFooter() {
    const fontName = window.EncoreShell ? window.EncoreShell.getCurrentFontName() : "SPOTIFY";
    const el = $("studyClockFooter");
    if (el) el.textContent = `FONT: ${fontName} · SESSIONS: ${st.sessionsCompleted}`;
  }

  function tickStudyClock() {
    if (!st.isOpen || st.mode !== "study") return;
    const now = new Date();
    $("studyDateText").textContent = `${now.getFullYear()}.${pad2(now.getMonth() + 1)}.${pad2(now.getDate())}`;
    $("studyDayText").textContent = WEEKDAYS[now.getDay()];

    if (st.clockMode === "clock") {
      const hh = pad2(now.getHours());
      const mm = pad2(now.getMinutes());
      const ss = pad2(now.getSeconds());
      $("studyClockTime").innerHTML = st.showSec
        ? `${hh}:${mm}<span class="pixel-sec">${ss}</span>`
        : `${hh}:${mm}`;
    } else {
      if (st.timerRunning) {
        st.timerRemaining = Math.max(0, st.timerRemaining - 1);
        if (st.timerRemaining === 0) {
          st.timerRunning = false;
          if (st.clockMode === "focus") {
            st.sessionsCompleted += 1;
            localStorage.setItem("em_study_sessions", String(st.sessionsCompleted));
            updateClockFooter();
          }
          $("studyTimerActionBtn").textContent = "RESET";
          window.EncoreShell.showToast(st.clockMode === "focus" ? "Focus session complete!" : "Break complete!");
        }
      }
      const mins = Math.floor(st.timerRemaining / 60);
      const secs = st.timerRemaining % 60;
      $("studyClockTime").innerHTML = `${pad2(mins)}:${pad2(secs)}`;
    }
  }

  function setClockMode(mode) {
    st.clockMode = mode;
    st.timerRunning = false;
    document.querySelectorAll("[data-clockmode]").forEach((b) => b.classList.toggle("active", b.dataset.clockmode === mode));
    const actionBtn = $("studyTimerActionBtn");
    if (mode === "clock") {
      actionBtn.style.display = "none";
    } else {
      st.timerRemaining = mode === "focus" ? 25 * 60 : 5 * 60;
      actionBtn.style.display = "inline-block";
      actionBtn.textContent = "START";
    }
    tickStudyClock();
  }

  function togglePomodoro() {
    if (st.clockMode === "clock") return;
    if (st.timerRemaining <= 0) {
      st.timerRemaining = st.clockMode === "focus" ? 25 * 60 : 5 * 60;
    }
    st.timerRunning = !st.timerRunning;
    $("studyTimerActionBtn").textContent = st.timerRunning ? "PAUSE" : "RESUME";
    tickStudyClock();
  }

  function renderCalendar() {
    const d = st.calDate;
    const year = d.getFullYear();
    const month = d.getMonth();
    const today = new Date();
    $("calMonthLabel").textContent = `${MONTHS[month]} ${year}`;

    const firstDay = new Date(year, month, 1);
    const startOffset = (firstDay.getDay() + 6) % 7; // Monday = 0
    const daysInMonth = new Date(year, month + 1, 0).getDate();
    const prevMonthDays = new Date(year, month, 0).getDate();

    const grid = $("calDaysGrid");
    grid.innerHTML = "";
    for (let i = startOffset - 1; i >= 0; i--) {
      const el = document.createElement("div");
      el.className = "cal-day muted";
      el.textContent = String(prevMonthDays - i);
      grid.appendChild(el);
    }
    for (let day = 1; day <= daysInMonth; day++) {
      const el = document.createElement("div");
      const isToday = day === today.getDate() && month === today.getMonth() && year === today.getFullYear();
      el.className = `cal-day${isToday ? " today" : ""}`;
      el.textContent = String(day);
      grid.appendChild(el);
    }
    const totalCells = startOffset + daysInMonth;
    const trailing = (7 - (totalCells % 7)) % 7;
    for (let i = 1; i <= trailing; i++) {
      const el = document.createElement("div");
      el.className = "cal-day muted";
      el.textContent = String(i);
      grid.appendChild(el);
    }
  }

  function saveTasks() { localStorage.setItem("em_study_tasks", JSON.stringify(st.tasks)); }
  function renderTasks() {
    const list = $("studyTasksList");
    list.innerHTML = "";
    st.tasks.forEach((t) => {
      const row = document.createElement("div");
      row.className = `study-task-item${t.done ? " done" : ""}`;
      row.innerHTML = `<span>${t.done ? "●" : "○"} ${esc(t.text)}</span><button class="compat-dismiss" title="Delete">×</button>`;
      row.onclick = (e) => {
        if (e.target.closest("button")) return;
        t.done = !t.done;
        saveTasks();
        renderTasks();
      };
      row.querySelector("button").onclick = (e) => {
        e.stopPropagation();
        st.tasks = st.tasks.filter((x) => x.id !== t.id);
        saveTasks();
        renderTasks();
      };
      list.appendChild(row);
    });
  }

  function addTask() {
    const inp = $("studyTaskInput");
    const txt = inp.value.trim();
    if (!txt) return;
    st.tasks.unshift({ id: "t_" + Date.now(), text: txt, done: false });
    inp.value = "";
    saveTasks();
    renderTasks();
  }

  // ==================== SYNCED LYRICS ACROSS ALL 3 STAGES ====================
  function renderLyrics(lyricsObj) {
    const lines = (lyricsObj && lyricsObj.lines) || [];
    const amb = $("ambLyrics");
    const study = $("studyLyricsList");
    const deck = $("deckLyrics");
    $("studyLyricsBadge").textContent = lyricsObj && lyricsObj.source ? `${lyricsObj.source.toUpperCase()} · ${lyricsObj.autoSynced ? "AUTO" : "SYNCED"}` : (lyricsObj && lyricsObj.synced ? "SYNCED" : (lines.length ? "PLAIN" : "NONE"));

    [amb, study, deck].forEach((el) => { if (el) el.innerHTML = ""; });
    if (!lines.length) {
      if (amb) amb.innerHTML = `<div class="amb-lrc-line active">No synced lyrics found for this track.</div>`;
      if (study) study.innerHTML = `<div class="st-lrc-row active">Play a track to see live lyrics.</div>`;
      if (deck) deck.innerHTML = `<div class="deck-lrc-line active">No lyrics available for this track.</div>`;
      return;
    }

    lines.forEach((line) => {
      const a = document.createElement("div");
      a.className = "amb-lrc-line";
      a.textContent = line.text;
      if (line.time >= 0) a.onclick = () => window.EncoreMusic.seekToTime(line.time);
      amb.appendChild(a);

      const s = document.createElement("div");
      s.className = "st-lrc-row";
      s.textContent = line.text;
      if (line.time >= 0) s.onclick = () => window.EncoreMusic.seekToTime(line.time);
      study.appendChild(s);

      const d = document.createElement("div");
      d.className = "deck-lrc-line";
      d.textContent = line.text;
      if (line.time >= 0) d.onclick = () => window.EncoreMusic.seekToTime(line.time);
      deck.appendChild(d);
    });
  }

  function onActiveLyric(activeIdx) {
    const syncList = (container, cls, shouldScroll) => {
      if (!container) return;
      const kids = container.children;
      for (let i = 0; i < kids.length; i++) {
        kids[i].classList.toggle("active", i === activeIdx);
        kids[i].classList.toggle("past", i < activeIdx);
      }
      if (shouldScroll && activeIdx >= 0 && kids[activeIdx]) {
        kids[activeIdx].scrollIntoView({ behavior: "smooth", block: "center" });
      }
    };
    syncList($("ambLyrics"), "amb-lrc-line", st.isOpen && st.mode === "ambient");
    syncList($("studyLyricsList"), "st-lrc-row", st.isOpen && st.mode === "study");
    syncList($("deckLyrics"), "deck-lrc-line", st.isOpen && st.mode === "deck");
  }

  // ==================== TRACK, QUEUE & PLAY STATE SYNC ====================
  function onTrackChange(track, artSrc, queue, queueIdx) {
    if (!track) return;
    $("ambArt").src = artSrc;
    $("ambTitle").textContent = track.title;
    $("ambArtist").textContent = track.artist;

    $("studyNpArt").src = artSrc;
    $("studyNpTitle").textContent = track.title;
    $("studyNpArtist").textContent = track.artist;

    $("deckLabelImg").src = artSrc;
    $("deckArtist").textContent = track.artist;
    $("deckTitle").textContent = track.title;

    window.EncoreMusic.buildWaveformBars($("studyWaveBars"), track.id, 34);
    window.EncoreMusic.buildWaveformBars($("deckTallWave"), track.id, 46);
    st.lastStudyBars = -1;
    st.lastDeckBars = -1;

    renderDeckQueue(queue || [], queueIdx);
  }

  function renderDeckQueue(queue, activeIdx) {
    $("deckQueueMeta").textContent = `UP NEXT · ${queue.length} TRACKS`;
    const list = $("deckQueueList");
    const strip = $("deckCoverStrip");
    list.innerHTML = "";
    strip.innerHTML = "";

    queue.slice(0, 18).forEach((t, i) => {
      const thumb = t.artThumb ? window.EncoreMusic.artProxy(t.artThumb) : "assets/logo.png";
      const row = document.createElement("div");
      row.className = `deck-q-row${i === activeIdx ? " active" : ""}`;
      row.innerHTML = `
        <span class="deck-q-num tnum">${i + 1 < 10 ? "0" : ""}${i + 1}</span>
        <img class="deck-q-art" src="${thumb}" alt="" loading="lazy" />
        <div style="min-width:0;"><div class="deck-q-t">${esc(t.title)}</div><div class="deck-q-a">${esc(t.artist)}</div></div>
        <span class="deck-q-d tnum">${t.duration ? window.EncoreMusic.fmtTime(t.duration) : ""}</span>
      `;
      row.onclick = () => window.EncoreMusic.playTrack(t, queue);
      list.appendChild(row);
    });

    // Cover strip shows current + next 2 covers
    const start = Math.max(0, activeIdx);
    for (let k = 0; k < 3; k++) {
      const idx = queue.length ? (start + k) % queue.length : -1;
      if (idx < 0 || (k > 0 && idx === start)) break;
      const t = queue[idx];
      const img = document.createElement("img");
      img.className = `deck-strip-img${k === 0 ? " current" : ""}`;
      img.src = t.artThumb ? window.EncoreMusic.artProxy(t.artThumb) : "assets/logo.png";
      img.alt = t.title;
      img.title = t.title;
      img.onclick = () => window.EncoreMusic.playTrack(t, queue);
      strip.appendChild(img);
    }
  }

  function onPlayStateChange(isPlaying) {
    const activeSpin = Boolean(isPlaying && st.isOpen);
    $("deckPlatter").classList.toggle("spinning", activeSpin);
    $("deckTonearm").classList.toggle("engaged", Boolean(isPlaying));
  }

  function onProgress(cur, dur, ratio) {
    if (!st.isOpen) return;
    const fmt = window.EncoreMusic.fmtTime;
    const pct = (ratio * 100).toFixed(2) + "%";

    if (st.mode === "ambient") {
      $("ambProgFill").style.width = pct;
      $("ambElapsed").textContent = fmt(cur);
      $("ambDuration").textContent = fmt(dur);
    } else if (st.mode === "study") {
      $("studyElapsed").textContent = fmt(cur);
      $("studyRemaining").textContent = `-${fmt(Math.max(0, dur - cur))}`;
      const bars = $("studyWaveBars").children;
      const played = Math.round(ratio * bars.length);
      if (played !== st.lastStudyBars) {
        st.lastStudyBars = played;
        for (let i = 0; i < bars.length; i++) bars[i].classList.toggle("played", i < played);
      }
    } else if (st.mode === "deck") {
      $("deckBarElapsed").textContent = fmt(cur);
      $("deckBarDuration").textContent = fmt(dur);
      const bars = $("deckTallWave").children;
      const played = Math.round(ratio * bars.length);
      if (played !== st.lastDeckBars) {
        st.lastDeckBars = played;
        for (let i = 0; i < bars.length; i++) bars[i].classList.toggle("played", i < played);
      }
    }
  }

  function syncFloatingJammer(jam, roleText, isHostOrCollab) {
    const fj = $("floatingJammer");
    if (!fj) return;
    const inRoom = Boolean(jam.roomCode);
    fj.classList.toggle("is-host", inRoom && isHostOrCollab);
    fj.classList.toggle("is-listener", inRoom && !isHostOrCollab);
    $("fjRoleText").textContent = roleText;
    $("fjModeTag").textContent = inRoom ? jam.roomCode : "LIVE";
    $("fjStatus").textContent = inRoom ? `Connected (${Object.keys(jam.members || {}).length} in room)` : "Ready to jam";
    $("studyJamStatus").textContent = inRoom ? `${roleText} · Room ${jam.roomCode}` : "Lobby · Not in a room";
    if ($("fjNameInput") && !$("fjNameInput").value) $("fjNameInput").value = jam.name || "Encore";
    if ($("studyJamName") && !$("studyJamName").value) $("studyJamName").value = jam.name || "Encore";
  }

  function setStageMode(mode) {
    st.mode = mode;
    $("musicStageOverlay").dataset.stage = mode;
    document.querySelectorAll("[data-stage-switch]").forEach((b) => {
      b.classList.toggle("active", b.dataset.stageSwitch === mode);
    });
    if (mode === "study") {
      renderCalendar();
      tickStudyClock();
    }
    const ms = window.EncoreMusic.getState();
    onPlayStateChange(ms.playing);
    onActiveLyric(ms.activeLyricIdx);
  }

  function open(mode = "ambient") {
    if (!st.initialized) init();
    st.isOpen = true;
    $("musicStageOverlay").style.display = "block";
    setStageMode(mode);
    const ms = window.EncoreMusic.getState();
    if (ms.track) {
      const artSrc = ms.track.art ? window.EncoreMusic.artProxy(ms.track.art) : "assets/logo.png";
      onTrackChange(ms.track, artSrc, ms.queue, ms.queueIdx);
    }
    renderLyrics(ms.lyrics);
    onActiveLyric(ms.activeLyricIdx);
    onPlayStateChange(ms.playing);
    clearInterval(st.clockInterval);
    st.clockInterval = setInterval(tickStudyClock, 1000);
    tickStudyClock();
  }

  function close() {
    st.isOpen = false;
    $("musicStageOverlay").style.display = "none";
    $("deckPlatter").classList.remove("spinning");
    clearInterval(st.clockInterval);
  }

  function init() {
    if (st.initialized) return;
    st.initialized = true;

    renderPixelHeart();
    renderCalendar();
    renderTasks();
    updateClockFooter();

    // Stage Switcher / Close / Font buttons
    document.querySelectorAll("[data-stage-switch]").forEach((b) => {
      b.onclick = () => setStageMode(b.dataset.stageSwitch);
    });
    document.querySelectorAll("[data-stage-close]").forEach((b) => { b.onclick = close; });
    document.querySelectorAll("[data-stage-font]").forEach((b) => {
      b.onclick = () => window.EncoreShell.cycleFont();
    });
    document.querySelectorAll("[data-st-action]").forEach((b) => {
      b.onclick = () => {
        const act = b.dataset.stAction;
        if (act === "toggle") window.EncoreMusic.togglePlay();
        else if (act === "next") window.EncoreMusic.nextTrack();
        else if (act === "prev") window.EncoreMusic.prevTrack();
      };
    });

    // Interactive Scrubbers inside all 3 stages
    window.EncoreMusic.attachScrubber($("ambProgBar"));
    window.EncoreMusic.attachScrubber($("studyWaveBars"));
    window.EncoreMusic.attachScrubber($("deckTallWave"));

    // Study Clock & Pomodoro
    document.querySelectorAll("[data-clockmode]").forEach((b) => {
      b.onclick = () => setClockMode(b.dataset.clockmode);
    });
    $("studySecToggle").onclick = () => {
      st.showSec = !st.showSec;
      $("studySecToggle").classList.toggle("active", st.showSec);
      tickStudyClock();
    };
    $("studyHeartColorBtn").onclick = () => {
      st.heartIdx = (st.heartIdx + 1) % HEART_THEMES.length;
      renderPixelHeart();
    };
    $("pixelBezel").onclick = togglePomodoro;
    $("studyTimerActionBtn").onclick = togglePomodoro;

    // Calendar navigation
    $("calPrevBtn").onclick = () => { st.calDate = new Date(st.calDate.getFullYear(), st.calDate.getMonth() - 1, 1); renderCalendar(); };
    $("calNextBtn").onclick = () => { st.calDate = new Date(st.calDate.getFullYear(), st.calDate.getMonth() + 1, 1); renderCalendar(); };

    // Study Log Tabs (TASKS | JAM)
    document.querySelectorAll("[data-logtab]").forEach((b) => {
      b.onclick = () => {
        document.querySelectorAll("[data-logtab]").forEach((x) => x.classList.remove("active"));
        b.classList.add("active");
        const tab = b.dataset.logtab;
        $("studyTasksPane").style.display = tab === "tasks" ? "flex" : "none";
        $("studyJamPane").style.display = tab === "jam" ? "flex" : "none";
      };
    });
    $("studyTaskAddBtn").onclick = addTask;
    $("studyTaskInput").addEventListener("keydown", (e) => { if (e.key === "Enter") addTask(); });
    $("studyJamCreateBtn").onclick = () => window.EncoreMusic.createJamRoom($("studyJamName").value.trim() || "Encore");
    $("studyJamJoinBtn").onclick = () => window.EncoreMusic.joinJamRoom($("studyJamCode").value, $("studyJamName").value.trim() || "Encore");

    // Deck controls
    $("deckRefreshBtn").onclick = () => {
      const ms = window.EncoreMusic.getState();
      renderDeckQueue(ms.queue, ms.queueIdx);
      window.EncoreShell.showToast("Queue refreshed");
    };
    $("deckSyncJamBtn").onclick = () => {
      const ms = window.EncoreMusic.getState();
      if (ms.jam.roomCode) window.EncoreMusic.forceResyncJam();
      else { close(); window.EncoreMusic.switchView("jam"); }
    };

    // Floating Jammer mini-card
    $("fjCollapseBtn").onclick = () => {
      const body = $("fjBody");
      const collapsed = body.classList.toggle("collapsed");
      $("fjCollapseBtn").textContent = collapsed ? "+" : "−";
    };
    $("fjCreateBtn").onclick = () => window.EncoreMusic.createJamRoom($("fjNameInput").value.trim() || "Encore");
    $("fjJoinBtn").onclick = () => window.EncoreMusic.joinJamRoom($("fjCodeInput").value, $("fjNameInput").value.trim() || "Encore");
  }

  window.EncoreStages = {
    init,
    open,
    close,
    onTrackChange,
    onPlayStateChange,
    onProgress,
    renderLyrics,
    onActiveLyric,
    syncFloatingJammer,
    updateClockFooter
  };
})();
