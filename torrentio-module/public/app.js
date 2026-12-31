(() => {
  // Auto-detect mount prefix (works at '/' or '/torrentio/' or sidecar port)
  const API_BASE = (() => {
    const p = window.location.pathname.replace(/\/index\.html$/i, '').replace(/\/+$/, '');
    return p;
  })();
  const withBase = (path) => {
    if (!path) return path;
    if (/^https?:\/\//i.test(path) || path.startsWith('blob:')) return path;
    if (API_BASE && path.startsWith(API_BASE + '/')) return path;
    return `${API_BASE}${path.startsWith('/') ? path : '/' + path}`;
  };

  const urlParams = new URLSearchParams(window.location.search);
  if (urlParams.get('embed') === '1') {
    document.body.classList.add('embed-mode');
  }

  const state = {
    view: 'discover',
    movies: [],
    series: [],
    featured: null,
    browseGenre: 'all',
    browseYear: 'all',
    browseSort: 'popular',
    searchResults: [],
    searchFilter: 'all',
    watchlist: loadJson('tweb_watchlist', []),
    resumeMap: loadJson('tweb_resume', {}),
    config: { addons: [], transcoder: { encoder: 'auto', maxHeight: 1080 } },
    availableEncoders: [],
    activeEncoder: 'libx264',
    downloadsDir: './downloads',
    activeTorrents: [],
    offlineFiles: [],
    recentLogs: [],
    activeDetail: null,
    activeEpisodeId: null,
    rawStreams: [],
    qualityFilter: 'all',
    streamSort: 'seeders',
    // Active Browser Player & HLSv2 session state
    hlsInstance: null,
    hlsSessionId: null,
    playerSource: null, // { type: 'torrent'|'offline'|'direct', infoHash, fileIdx, offlineRel, directUrl, title, torrent }
    playerProbe: null,
    playerStartOffsetSec: 0,
    playerAudioIdx: 0,
    playerMaxHeight: 1080,
    playerIsHls: false,
    playerResumeKey: null,
    playerStatsTimer: null,
    sliderDragging: false
  };

  function loadJson(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key) || JSON.stringify(fallback)); }
    catch { return fallback; }
  }
  function saveWatchlist() {
    localStorage.setItem('tweb_watchlist', JSON.stringify(state.watchlist));
    document.getElementById('watchlistBadge').textContent = state.watchlist.length;
  }
  function saveResume(key, sec) {
    if (!key || !Number.isFinite(sec) || sec < 8) return;
    state.resumeMap[key] = Math.floor(sec);
    localStorage.setItem('tweb_resume', JSON.stringify(state.resumeMap));
  }
  function isInWatchlist(id) { return state.watchlist.some((x) => x.id === id); }

  function toggleWatchlist(item) {
    const idx = state.watchlist.findIndex((x) => x.id === item.id);
    if (idx >= 0) {
      state.watchlist.splice(idx, 1);
      showToast(`Removed "${item.name}" from Watchlist`);
    } else {
      state.watchlist.unshift({
        id: item.id, type: item.type, name: item.name,
        poster: item.poster || '', year: item.releaseInfo || item.year || '', imdbRating: item.imdbRating || ''
      });
      showToast(`Saved "${item.name}" to Watchlist`);
    }
    saveWatchlist();
    if (state.view === 'watchlist') renderCatalogView();
    if (state.activeDetail && state.activeDetail.id === item.id) updateDetailWatchlistBtn();
    if (state.featured && state.featured.id === item.id) updateHeroWatchlistBtn();
  }

  let toastTimer;
  function showToast(msg) {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 3000);
  }

  async function apiGet(url) {
    const res = await fetch(withBase(url));
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }
  async function apiPost(url, body = {}) {
    const res = await fetch(withBase(url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function escapeHtml(str) {
    return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / Math.pow(1024, i)).toFixed(i >= 2 ? 2 : 0)} ${units[i]}`;
  }

  function formatClock(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '00:00';
    const s = Math.floor(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = String(m).padStart(2, '0');
    const rr = String(r).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
  }

  function formatEta(ms) {
    if (!ms || !Number.isFinite(ms) || ms <= 0) return '';
    const sec = Math.floor(ms / 1000);
    if (sec < 60) return `${sec}s left`;
    const mins = Math.floor(sec / 60);
    if (mins < 60) return `${mins}m ${sec % 60}s left`;
    return `${Math.floor(mins / 60)}h ${mins % 60}m left`;
  }

  function extractYear(item) {
    const m = String(item.releaseInfo || item.year || '').match(/\d{4}/);
    return m ? m[0] : '';
  }

  function updateEncoderPill() {
    const pill = document.getElementById('encoderPill');
    const txt = document.getElementById('encoderText');
    const isGpu = /nvenc|qsv|amf|videotoolbox/i.test(state.activeEncoder);
    pill.classList.toggle('gpu', isGpu);
    txt.textContent = isGpu ? `GPU: ${state.activeEncoder}` : `HLS: ${state.activeEncoder}`;
  }

  function createPosterCard(item) {
    const card = document.createElement('article');
    card.className = 'card';
    const year = item.releaseInfo || item.year || '';
    const rating = item.imdbRating ? `★ ${item.imdbRating}` : '';
    const typeLabel = item.type === 'series' ? 'Series' : 'Movie';

    card.innerHTML = `
      <div class="card-poster-wrap">
        ${item.poster
          ? `<img class="card-poster" src="${escapeHtml(item.poster)}" alt="${escapeHtml(item.name)}" loading="lazy" onerror="this.outerHTML='<div class=\\'card-poster-fallback\\'>${escapeHtml(item.name)}</div>'" />`
          : `<div class="card-poster-fallback">${escapeHtml(item.name)}</div>`
        }
        <span class="card-type-tag">${typeLabel}</span>
        ${rating ? `<span class="card-rating-tag">${escapeHtml(rating)}</span>` : ''}
      </div>
      <div class="card-body">
        <div class="card-title" title="${escapeHtml(item.name)}">${escapeHtml(item.name)}</div>
        <div class="card-sub">${escapeHtml(year || item.id)}</div>
      </div>
    `;
    card.onclick = () => openDetail(item.type || 'movie', item.id, item);
    return card;
  }

  function renderSkeletons(container, count = 12) {
    container.innerHTML = '';
    for (let i = 0; i < count; i++) {
      const sk = document.createElement('div');
      sk.className = 'skeleton-card';
      container.appendChild(sk);
    }
  }

  function updateHeroWatchlistBtn() {
    if (!state.featured) return;
    document.getElementById('heroWatchlistBtn').textContent = isInWatchlist(state.featured.id) ? '✓ In Watchlist' : '+ Watchlist';
  }

  function renderHero(item) {
    if (!item) return;
    state.featured = item;
    document.getElementById('heroBanner').classList.remove('hidden');
    document.getElementById('heroBg').style.backgroundImage = `url("${item.background || item.poster || ''}")`;
    document.getElementById('heroTitle').textContent = item.name || 'Featured';
    document.getElementById('heroDesc').textContent = item.description || '';
    const tags = [`<span class="badge">${item.type === 'series' ? 'Series' : 'Movie'}</span>`];
    if (item.imdbRating) tags.push(`<span class="badge rating">★ ${escapeHtml(item.imdbRating)}</span>`);
    if (item.releaseInfo) tags.push(`<span class="badge cyan">${escapeHtml(item.releaseInfo)}</span>`);
    document.getElementById('heroTags').innerHTML = tags.join('');
    updateHeroWatchlistBtn();
  }

  function renderFilteredCollection(items, title, type) {
    const genres = new Set();
    const years = new Set();
    items.forEach((it) => {
      (it.genres || []).forEach((g) => genres.add(g));
      const y = extractYear(it);
      if (y) years.add(y);
    });
    const genreOpts = ['<option value="all">All Genres</option>']
      .concat(Array.from(genres).sort().map((g) => `<option value="${escapeHtml(g)}" ${state.browseGenre === g ? 'selected' : ''}>${escapeHtml(g)}</option>`)).join('');
    const yearOpts = ['<option value="all">All Years</option>']
      .concat(Array.from(years).sort((a, b) => b - a).map((y) => `<option value="${y}" ${state.browseYear === y ? 'selected' : ''}>${y}</option>`)).join('');

    let filtered = items.slice();
    if (state.browseGenre !== 'all') filtered = filtered.filter((it) => (it.genres || []).includes(state.browseGenre));
    if (state.browseYear !== 'all') filtered = filtered.filter((it) => extractYear(it) === state.browseYear);
    if (state.browseSort === 'rating') filtered.sort((a, b) => parseFloat(b.imdbRating || 0) - parseFloat(a.imdbRating || 0));
    else if (state.browseSort === 'year') filtered.sort((a, b) => parseInt(extractYear(b) || 0, 10) - parseInt(extractYear(a) || 0, 10));

    const container = document.getElementById('catalogContainer');
    container.innerHTML = `
      <section class="section">
        <div class="section-head">
          <h2>${escapeHtml(title)} (${filtered.length})</h2>
          <div class="browse-filters">
            <select id="filterGenre" class="select-input">${genreOpts}</select>
            <select id="filterYear" class="select-input">${yearOpts}</select>
            <select id="filterSort" class="select-input">
              <option value="popular" ${state.browseSort === 'popular' ? 'selected' : ''}>Popular</option>
              <option value="rating" ${state.browseSort === 'rating' ? 'selected' : ''}>Highest Rated</option>
              <option value="year" ${state.browseSort === 'year' ? 'selected' : ''}>Newest First</option>
            </select>
          </div>
        </div>
        <div id="filteredGrid" class="poster-grid"></div>
      </section>
    `;
    const grid = document.getElementById('filteredGrid');
    if (!filtered.length) {
      grid.className = '';
      grid.innerHTML = `<div class="empty-state">No titles match these filters.</div>`;
    } else {
      filtered.forEach((it) => grid.appendChild(createPosterCard({ ...it, type })));
    }
    document.getElementById('filterGenre').onchange = (e) => { state.browseGenre = e.target.value; renderCatalogView(); };
    document.getElementById('filterYear').onchange = (e) => { state.browseYear = e.target.value; renderCatalogView(); };
    document.getElementById('filterSort').onchange = (e) => { state.browseSort = e.target.value; renderCatalogView(); };
  }

  /* ==================== DOWNLOADS & OFFLINE LIBRARY ==================== */

  function updateDownloadsListsOnly() {
    const activeEl = document.getElementById('activeTorrentsList');
    const libEl = document.getElementById('offlineLibraryList');
    if (!activeEl || !libEl) return;

    document.getElementById('activeCountLabel').textContent = `Active Torrents (${state.activeTorrents.length})`;
    document.getElementById('offlineCountLabel').textContent = `Offline Library (${state.offlineFiles.length} video files on disk)`;
    document.getElementById('dlDirLabel').textContent = state.downloadsDir;

    activeEl.innerHTML = '';
    if (!state.activeTorrents.length) {
      activeEl.innerHTML = `<div class="empty-state">No active torrents. Pick any movie/episode and press <strong>▶ Stream in Browser</strong> or <strong>⬇ Download</strong>.</div>`;
    } else {
      state.activeTorrents.forEach((t) => {
        const card = document.createElement('div');
        card.className = 'dl-card';
        const statusText = t.done ? 'Completed' : (t.paused ? 'Paused' : (t.ready ? `${t.progress}%` : 'Fetching metadata...'));
        card.innerHTML = `
          <div class="dl-top">
            <div>
              <div class="dl-title">${escapeHtml(t.title || t.name)}</div>
              <div class="dl-meta">
                <span>${statusText}</span>
                <span>${formatBytes(t.downloaded)} / ${formatBytes(t.length)}</span>
                <span>↓ ${formatBytes(t.downloadSpeed)}/s</span>
                <span>Peers: ${t.numPeers} (${t.unchokedPeers} active)</span>
                <span>${t.done ? '' : formatEta(t.timeRemaining)}</span>
              </div>
            </div>
            <div class="btn-row">
              ${t.ready ? `<button class="btn primary sm" data-act="play">▶ Play in Browser</button>` : ''}
              ${!t.done ? `<button class="btn sm" data-act="${t.paused ? 'resume' : 'pause'}">${t.paused ? '▶ Resume' : '⏸ Pause'}</button>` : ''}
              ${t.downloadUrl ? `<a class="btn green sm" href="${t.downloadUrl}" download>💾 Save File</a>` : ''}
              <button class="btn danger sm" data-act="delete">🗑 Remove</button>
            </div>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${t.progress}%"></div></div>
        `;
        const playBtn = card.querySelector('[data-act="play"]');
        if (playBtn) playBtn.onclick = () => openTorrentModalAndPlay(t);
        const toggleBtn = card.querySelector('[data-act="pause"], [data-act="resume"]');
        if (toggleBtn) {
          toggleBtn.onclick = async () => {
            await apiPost(`/api/torrent/${toggleBtn.dataset.act}/${t.infoHash}`);
            refreshDownloadsState();
          };
        }
        card.querySelector('[data-act="delete"]').onclick = async () => {
          const rmDisk = confirm(`Delete downloaded video files for "${t.title || t.name}" from disk too?\n\nOK = Remove torrent + delete disk files\nCancel = Stop torrent only (keep downloaded files)`);
          await fetch(withBase(`/api/torrent/${t.infoHash}?deleteFiles=${rmDisk ? '1' : '0'}`), { method: 'DELETE' });
          showToast(rmDisk ? 'Removed torrent & deleted files' : 'Stopped torrent');
          refreshDownloadsState(true);
        };
        activeEl.appendChild(card);
      });
    }

    libEl.innerHTML = '';
    if (!state.offlineFiles.length) {
      libEl.innerHTML = `<div class="empty-state">No downloaded video files in <code>${escapeHtml(state.downloadsDir)}</code> yet.</div>`;
    } else {
      state.offlineFiles.forEach((f) => {
        const card = document.createElement('div');
        card.className = 'dl-card';
        card.innerHTML = `
          <div class="dl-top">
            <div>
              <div class="dl-title">${escapeHtml(f.name)}</div>
              <div class="dl-meta">
                <span>${formatBytes(f.size)}</span>
                <span>${escapeHtml(f.relPath)}</span>
              </div>
            </div>
            <div class="btn-row">
              <button class="btn primary sm" data-act="play">▶ Play Offline in Browser</button>
              <a class="btn green sm" href="${f.downloadUrl}" download>💾 Save Copy</a>
              <button class="btn danger sm" data-act="rm">🗑 Delete</button>
            </div>
          </div>
        `;
        card.querySelector('[data-act="play"]').onclick = () => openOfflineModalAndPlay(f);
        card.querySelector('[data-act="rm"]').onclick = async () => {
          if (!confirm(`Permanently delete "${f.name}" from disk?`)) return;
          await fetch(withBase(`/api/library/file?file=${encodeURIComponent(f.relPath)}`), { method: 'DELETE' });
          showToast('Deleted file from disk');
          refreshDownloadsState(true);
        };
        libEl.appendChild(card);
      });
    }

    const logPre = document.getElementById('dlLogsPre');
    if (logPre) logPre.textContent = state.recentLogs.length ? state.recentLogs.join('\n') : 'Engine ready.';
  }

  function renderDownloadsAndLibraryView() {
    const container = document.getElementById('catalogContainer');
    if (document.getElementById('downloadsShell')) return updateDownloadsListsOnly();

    container.innerHTML = `
      <section id="downloadsShell" class="section">
        <div class="section-head">
          <div>
            <h2>Downloads & Offline Library</h2>
            <p class="muted">Paste any magnet link or 40-char infoHash to stream in-browser (auto HLSv2) or save to disk.</p>
          </div>
          <a href="./stats.json" target="_blank" class="btn sm">📊 Raw stats.json ↗</a>
        </div>

        <form id="quickMagnetForm" class="quick-magnet-bar">
          <input id="quickMagnetInput" type="text" placeholder="magnet:?xt=urn:btih:... or 40-char infoHash" />
          <button type="button" id="quickStreamBtn" class="btn primary">▶ Stream in Browser</button>
          <button type="submit" class="btn green">⬇ Download to Disk</button>
        </form>

        <div class="section-head compact">
          <h3 id="activeCountLabel">Active Torrents (0)</h3>
          <span id="dlDirLabel" class="muted mono"></span>
        </div>
        <div id="activeTorrentsList" class="dl-list"></div>

        <div class="section-head compact">
          <h3 id="offlineCountLabel">Offline Library (0)</h3>
          <button id="refreshLibraryBtn" class="chip">↻ Rescan Disk</button>
        </div>
        <div id="offlineLibraryList" class="dl-list"></div>

        <div class="section-head compact" style="margin-top:20px;"><h3>Live Engine & Transcoder Log</h3></div>
        <div class="dl-card">
          <pre id="dlLogsPre" class="mono" style="margin:0; max-height:150px; overflow:auto; font-size:0.75rem; color:#a1a1aa; white-space:pre-wrap;"></pre>
        </div>
      </section>
    `;

    document.getElementById('refreshLibraryBtn').onclick = () => refreshDownloadsState(true);
    document.getElementById('quickMagnetForm').onsubmit = async (e) => {
      e.preventDefault();
      const val = document.getElementById('quickMagnetInput').value.trim();
      if (val) await startQuickMagnet(val, 'download');
    };
    document.getElementById('quickStreamBtn').onclick = async () => {
      const val = document.getElementById('quickMagnetInput').value.trim();
      if (val) await startQuickMagnet(val, 'stream');
    };
    updateDownloadsListsOnly();
  }

  function renderCatalogView() {
    const container = document.getElementById('catalogContainer');
    const hero = document.getElementById('heroBanner');
    document.getElementById('searchSection').classList.add('hidden');
    container.classList.remove('hidden');

    if (state.view === 'discover') {
      if (state.featured) hero.classList.remove('hidden');
      container.innerHTML = `
        <section class="section">
          <div class="section-head"><h2>Trending Movies</h2><button class="chip" id="seeAllMoviesBtn">Filter & View All →</button></div>
          <div id="discoverMoviesGrid" class="poster-grid"></div>
        </section>
        <section class="section">
          <div class="section-head"><h2>Popular Series</h2><button class="chip" id="seeAllSeriesBtn">Filter & View All →</button></div>
          <div id="discoverSeriesGrid" class="poster-grid"></div>
        </section>
      `;
      const mGrid = document.getElementById('discoverMoviesGrid');
      const sGrid = document.getElementById('discoverSeriesGrid');
      state.movies.slice(0, 14).forEach((m) => mGrid.appendChild(createPosterCard({ ...m, type: 'movie' })));
      state.series.slice(0, 14).forEach((s) => sGrid.appendChild(createPosterCard({ ...s, type: 'series' })));
      document.getElementById('seeAllMoviesBtn').onclick = () => switchView('movies');
      document.getElementById('seeAllSeriesBtn').onclick = () => switchView('series');
      return;
    }

    hero.classList.add('hidden');
    if (state.view === 'movies') return renderFilteredCollection(state.movies, 'Popular Movies', 'movie');
    if (state.view === 'series') return renderFilteredCollection(state.series, 'Popular Series', 'series');
    if (state.view === 'downloads') return renderDownloadsAndLibraryView();

    if (state.view === 'watchlist') {
      container.innerHTML = `<section class="section"><div class="section-head"><h2>Watchlist (${state.watchlist.length})</h2></div><div id="watchlistGrid" class="poster-grid"></div></section>`;
      const grid = document.getElementById('watchlistGrid');
      if (!state.watchlist.length) {
        grid.className = '';
        grid.innerHTML = `<div class="empty-state">Your watchlist is empty.</div>`;
        return;
      }
      state.watchlist.forEach((item) => grid.appendChild(createPosterCard(item)));
    }
  }

  function switchView(view) {
    state.view = view;
    state.browseGenre = 'all';
    state.browseYear = 'all';
    state.browseSort = 'popular';
    document.querySelectorAll('.nav-pill').forEach((btn) => btn.classList.toggle('active', btn.dataset.view === view));
    renderCatalogView();
    if (view === 'downloads') refreshDownloadsState(true);
  }

  /* ==================== BUILT-IN BROWSER PLAYER (DIRECT + AUTO HLSv2) ==================== */

  function destroyHlsOnly() {
    if (state.hlsInstance) {
      try { state.hlsInstance.destroy(); } catch {}
      state.hlsInstance = null;
    }
    if (state.hlsSessionId) {
      const oldId = state.hlsSessionId;
      state.hlsSessionId = null;
      fetch(withBase(`/api/hls/${oldId}`), { method: 'DELETE' }).catch(() => {});
    }
  }

  function stopBrowserPlayer() {
    clearInterval(state.playerStatsTimer);
    state.playerStatsTimer = null;
    destroyHlsOnly();
    state.playerSource = null;
    state.playerProbe = null;
    state.playerStartOffsetSec = 0;
    state.playerIsHls = false;

    const video = document.getElementById('videoPlayer');
    video.pause();
    video.removeAttribute('src');
    Array.from(video.querySelectorAll('track')).forEach((t) => t.remove());
    video.load();
    document.getElementById('playerBox').classList.add('hidden');
    document.getElementById('hlsSeekBarWrap').classList.add('hidden');
    document.getElementById('endsAtPill').classList.add('hidden');
  }

  function setPlayerOverlay(show, msg = '') {
    const ov = document.getElementById('playerOverlay');
    ov.classList.toggle('hidden', !show);
    if (msg) document.getElementById('playerOverlayMsg').textContent = msg;
  }

  function attachSubtitleTrack(url, label = 'Subtitles') {
    const video = document.getElementById('videoPlayer');
    Array.from(video.querySelectorAll('track')).forEach((t) => t.remove());
    if (!url) return;
    const track = document.createElement('track');
    track.kind = 'subtitles';
    track.label = label;
    track.srclang = 'en';
    track.src = url;
    track.default = true;
    video.appendChild(track);
    setTimeout(() => {
      if (video.textTracks && video.textTracks[0]) video.textTracks[0].mode = 'showing';
    }, 150);
  }

  function updateEndsAtAndTimeline() {
    const video = document.getElementById('videoPlayer');
    const totalDur = (state.playerProbe && state.playerProbe.durationSec) || (Number.isFinite(video.duration) ? video.duration : 0);
    const currentAbs = state.playerIsHls
      ? (state.playerStartOffsetSec + (video.currentTime || 0))
      : (video.currentTime || 0);

    if (state.playerIsHls && totalDur > 0) {
      document.getElementById('hlsTimeCur').textContent = formatClock(currentAbs);
      document.getElementById('hlsTimeTotal').textContent = formatClock(totalDur);
      if (!state.sliderDragging) {
        const slider = document.getElementById('hlsSeekSlider');
        slider.max = Math.floor(totalDur);
        slider.value = Math.min(Math.floor(totalDur), Math.floor(currentAbs));
      }
    }

    const pill = document.getElementById('endsAtPill');
    if (totalDur > 0) {
      const rem = Math.max(0, totalDur - currentAbs);
      const endDate = new Date(Date.now() + rem * 1000);
      pill.textContent = `Ends at ${String(endDate.getHours()).padStart(2, '0')}:${String(endDate.getMinutes()).padStart(2, '0')}`;
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }

    if (state.playerResumeKey && Math.floor(currentAbs) % 5 === 0) {
      saveResume(state.playerResumeKey, currentAbs);
    }
  }

  function populateAudioAndSubtitleMenus(probe, torrentObj = null) {
    // Audio tracks dropdown
    const audioSel = document.getElementById('audioTrackSelect');
    const audios = (probe && probe.audioStreams) || [];
    if (audios.length > 1) {
      audioSel.innerHTML = audios
        .map((a) => `<option value="${a.audioIdx}" ${a.audioIdx === state.playerAudioIdx ? 'selected' : ''}>Audio: ${(a.lang || 'und').toUpperCase()} ${a.title ? `(${escapeHtml(a.title.slice(0, 18))})` : a.codec}</option>`)
        .join('');
      audioSel.classList.remove('hidden');
      audioSel.onchange = () => {
        state.playerAudioIdx = parseInt(audioSel.value, 10);
        const curAbs = state.playerStartOffsetSec + (document.getElementById('videoPlayer').currentTime || 0);
        startHlsPlaybackAt(curAbs, true);
      };
    } else {
      audioSel.classList.add('hidden');
    }

    // Subtitles dropdown (bundled torrent .srt + embedded MKV text subs)
    const subSel = document.getElementById('subtitleSelect');
    const options = ['<option value="">Subtitles: Off</option>'];
    if (torrentObj && Array.isArray(torrentObj.subtitles)) {
      torrentObj.subtitles.forEach((s) => {
        options.push(`<option value="torrent:${torrentObj.infoHash}:${s.idx}">File: ${escapeHtml(s.name.slice(0, 26))}</option>`);
      });
    }
    const embSubs = ((probe && probe.subtitleStreams) || []).filter((s) => s.isText);
    embSubs.forEach((s) => {
      options.push(`<option value="embedded:${s.subIdx}">MKV: ${(s.lang || 'und').toUpperCase()} ${escapeHtml((s.title || s.codec).slice(0, 18))}</option>`);
    });

    if (options.length > 1) {
      subSel.innerHTML = options.join('');
      subSel.classList.remove('hidden');
      subSel.onchange = () => {
        const val = subSel.value;
        if (!val) return attachSubtitleTrack(null);
        if (val.startsWith('torrent:')) {
          const [, hash, idx] = val.split(':');
          attachSubtitleTrack(withBase(`/api/subtitle/${hash}/${idx}`), 'Torrent Subtitles');
        } else if (val.startsWith('embedded:')) {
          const subIdx = val.split(':')[1];
          const src = state.playerSource;
          const q = src.type === 'torrent'
            ? `infoHash=${encodeURIComponent(src.infoHash)}&fileIdx=${src.fileIdx}&subIdx=${subIdx}`
            : `offlineRel=${encodeURIComponent(src.offlineRel)}&subIdx=${subIdx}`;
          showToast('Extracting embedded subtitles...');
          attachSubtitleTrack(withBase(`/api/media/embedded-sub?${q}`), 'Embedded Subtitles');
        }
      };
    } else {
      subSel.classList.add('hidden');
    }
  }

  async function startHlsPlaybackAt(seekSec = 0, forceTranscode = false) {
    const src = state.playerSource;
    if (!src) return;
    const video = document.getElementById('videoPlayer');

    setPlayerOverlay(true, `Starting FFmpeg HLSv2 (${state.activeEncoder}) at ${formatClock(seekSec)}...`);
    document.getElementById('playerModeBadge').textContent = 'Starting HLS...';

    const prevId = state.hlsSessionId;
    if (state.hlsInstance) {
      try { state.hlsInstance.destroy(); } catch {}
      state.hlsInstance = null;
    }
    state.hlsSessionId = null;

    try {
      const payload = {
        startSec: Math.max(0, Math.floor(seekSec)),
        audioIdx: state.playerAudioIdx || 0,
        maxHeight: state.playerMaxHeight,
        forceTranscode,
        previousSessionId: prevId
      };
      if (src.type === 'torrent') {
        payload.infoHash = src.infoHash;
        payload.fileIdx = src.fileIdx;
      } else if (src.type === 'offline') {
        payload.offlineRel = src.offlineRel;
      }

      const res = await apiPost('/api/hls/start', payload);
      state.hlsSessionId = res.session.sessionId;
      state.playerProbe = res.probe || state.playerProbe;
      state.playerStartOffsetSec = res.session.startSec || 0;
      state.playerIsHls = true;

      document.getElementById('playerModeBadge').textContent = res.session.mode;
      document.getElementById('transcodeQualitySelect').classList.remove('hidden');
      document.getElementById('hlsSeekBarWrap').classList.toggle('hidden', !(state.playerProbe && state.playerProbe.durationSec > 0));
      populateAudioAndSubtitleMenus(state.playerProbe, src.torrent || null);

      const playlistUrl = res.session.playlistUrl;
      if (window.Hls && window.Hls.isSupported()) {
        const hls = new window.Hls({
          lowLatencyMode: false,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          startPosition: 0
        });
        state.hlsInstance = hls;
        hls.loadSource(playlistUrl);
        hls.attachMedia(video);
        hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
          setPlayerOverlay(false);
          video.play().catch(() => {});
        });
        hls.on(window.Hls.Events.ERROR, (_evt, data) => {
          if (data.fatal) {
            if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
            else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
          }
        });
      } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
        video.src = playlistUrl;
        video.play().catch(() => {});
      } else {
        throw new Error('HLS playback is not supported in this browser.');
      }
    } catch (err) {
      setPlayerOverlay(true, `HLS Transcoder error: ${err.message}`);
      showToast(`Transcode error: ${err.message}`);
    }
  }

  async function beginSmartPlayback(source) {
    const box = document.getElementById('playerBox');
    const video = document.getElementById('videoPlayer');
    box.classList.remove('hidden');
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    destroyHlsOnly();
    state.playerSource = source;
    state.playerAudioIdx = 0;
    state.playerStartOffsetSec = 0;
    state.playerMaxHeight = (state.config.transcoder && state.config.transcoder.maxHeight !== undefined) ? state.config.transcoder.maxHeight : 1080;
    document.getElementById('transcodeQualitySelect').value = String(state.playerMaxHeight);

    document.getElementById('playerTitle').textContent = source.title || 'Playing Video';
    document.getElementById('playerModeBadge').textContent = 'Probing codecs...';
    setPlayerOverlay(true, 'Probing video/audio codecs (HDR / HEVC / DDP5.1 check)...');

    state.playerResumeKey = state.activeEpisodeId || state.activeDetail?.id || source.offlineRel || `${source.infoHash}:${source.fileIdx}`;
    const savedSec = state.resumeMap[state.playerResumeKey] || 0;

    // Direct HTTP URL stream (e.g. Debrid)
    if (source.type === 'direct') {
      state.playerIsHls = false;
      document.getElementById('playerModeBadge').textContent = 'Direct HTTP';
      document.getElementById('hlsSeekBarWrap').classList.add('hidden');
      document.getElementById('transcodeQualitySelect').classList.add('hidden');
      document.getElementById('audioTrackSelect').classList.add('hidden');
      document.getElementById('subtitleSelect').classList.add('hidden');
      video.src = source.directUrl;
      video.load();
      video.play().catch(() => {});
      return;
    }

    // Probe torrent file or offline file
    let probe = null;
    try {
      const pPayload = source.type === 'torrent'
        ? { infoHash: source.infoHash, fileIdx: source.fileIdx }
        : { offlineRel: source.offlineRel };
      const res = await apiPost('/api/media/probe', pPayload);
      probe = res.probe;
      state.playerProbe = probe;
    } catch {
      probe = { durationSec: 0, videoStreams: [], audioStreams: [], subtitleStreams: [], recommendedMode: 'hls-transcode' };
      state.playerProbe = probe;
    }

    if (probe && probe.recommendedMode === 'direct') {
      state.playerIsHls = false;
      document.getElementById('playerModeBadge').textContent = 'Direct Play (MP4/AAC)';
      document.getElementById('hlsSeekBarWrap').classList.add('hidden');
      document.getElementById('transcodeQualitySelect').classList.add('hidden');
      populateAudioAndSubtitleMenus(probe, source.torrent || null);
      const rawUrl = source.type === 'torrent'
        ? withBase(`/api/stream/${source.infoHash}/${source.fileIdx}`)
        : withBase(`/api/library/video?file=${encodeURIComponent(source.offlineRel)}`);
      video.src = rawUrl;
      video.load();
      video.onloadedmetadata = () => {
        if (savedSec > 10 && Number.isFinite(video.duration) && savedSec < video.duration - 20) {
          video.currentTime = savedSec;
          showToast(`Resumed at ${formatClock(savedSec)}`);
        }
      };
      video.play().catch(() => {});
    } else {
      // Auto-launch HLSv2 transcoder (handles 4K HDR / HEVC / MKV / DDP5.1 Atmos with full sound!)
      const resumeAt = (savedSec > 10 && probe.durationSec && savedSec < probe.durationSec - 20) ? savedSec : 0;
      if (resumeAt > 0) showToast(`Resuming at ${formatClock(resumeAt)}`);
      await startHlsPlaybackAt(resumeAt, false);
    }
  }

  function startTorrentPlaybackFlow(initialTorrent, preferredIdx = null) {
    clearInterval(state.playerStatsTimer);
    const hash = initialTorrent.infoHash;
    const box = document.getElementById('playerBox');
    box.classList.remove('hidden');
    document.getElementById('playerTitle').textContent = initialTorrent.title || initialTorrent.name;
    document.getElementById('playerModeBadge').textContent = 'Connecting Swarm';
    setPlayerOverlay(true, 'Connecting to 17 proven trackers & DHT...');
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

    let playbackStarted = false;
    let elapsed = 0;

    const handleReadyTorrent = (t) => {
      const idx = Number.isInteger(preferredIdx) ? preferredIdx : t.mainFileIdx;
      const targetFile = idx >= 0 && t.files[idx] ? t.files[idx] : null;
      if (!targetFile) return;

      const keepBtn = document.getElementById('keepFullBtn');
      keepBtn.classList.remove('hidden');
      keepBtn.textContent = t.mode === 'download' ? '✓ Downloading Full' : '⬇ Keep Full';
      keepBtn.onclick = async () => {
        await apiPost(`/api/torrent/download-full/${t.infoHash}`);
        keepBtn.textContent = '✓ Downloading Full';
        showToast('Keeping full video file in ./downloads/');
      };

      const saveBtn = document.getElementById('saveCopyBtn');
      saveBtn.classList.remove('hidden');
      saveBtn.href = withBase(`/api/file/${t.infoHash}/${idx}`);

      const fileSel = document.getElementById('playerFileSelect');
      const videos = t.files.filter((f) => f.isVideo);
      if (videos.length > 1) {
        fileSel.innerHTML = videos.map((f) => `<option value="${f.idx}" ${f.idx === idx ? 'selected' : ''}>${escapeHtml(f.name)} (${formatBytes(f.length)})</option>`).join('');
        fileSel.classList.remove('hidden');
        fileSel.onchange = () => beginSmartPlayback({
          type: 'torrent', infoHash: t.infoHash, fileIdx: parseInt(fileSel.value, 10), title: t.files[parseInt(fileSel.value, 10)].name, torrent: t
        });
      } else {
        fileSel.classList.add('hidden');
      }

      beginSmartPlayback({
        type: 'torrent',
        infoHash: t.infoHash,
        fileIdx: idx,
        title: targetFile.name,
        torrent: t
      });
    };

    if (initialTorrent.ready && initialTorrent.files && initialTorrent.files.length) {
      playbackStarted = true;
      handleReadyTorrent(initialTorrent);
    }

    state.playerStatsTimer = setInterval(async () => {
      try {
        const { torrent: t } = await apiGet(`/api/torrent/status/${hash}`);
        elapsed++;
        document.getElementById('playerStatsLine').textContent = t.ready
          ? `${t.progress}% (${formatBytes(t.downloaded)} / ${formatBytes(t.length)}) • ↓ ${formatBytes(t.downloadSpeed)}/s • ${t.numPeers} peers (${t.unchokedPeers} active)`
          : `Fetching metadata (${elapsed}s) • Peers: ${t.numPeers} (${t.unchokedPeers} active) • Queued: ${t.queuedPeers}`;

        if (!playbackStarted && t.ready && t.files && t.files.length) {
          playbackStarted = true;
          handleReadyTorrent(t);
        }
      } catch {}
    }, 1000);
  }

  function openTorrentModalAndPlay(t) {
    document.getElementById('detailModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    document.getElementById('episodeSection').classList.add('hidden');
    populateDetailUI({ id: t.mediaId || t.infoHash, type: t.mediaType || 'movie', name: t.title || t.name, poster: t.poster || '', description: `Streaming via torrent-stream + Auto HLSv2.` });
    document.getElementById('streamsList').innerHTML = '';
    startTorrentPlaybackFlow(t, t.mainFileIdx);
  }

  function openOfflineModalAndPlay(f) {
    document.getElementById('detailModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    document.getElementById('episodeSection').classList.add('hidden');
    populateDetailUI({ id: f.name, type: 'movie', name: f.name, description: `Offline local video (${formatBytes(f.size)}) in ${state.downloadsDir}.` });
    document.getElementById('streamsList').innerHTML = '';
    document.getElementById('keepFullBtn').classList.add('hidden');
    document.getElementById('playerFileSelect').classList.add('hidden');
    const saveBtn = document.getElementById('saveCopyBtn');
    saveBtn.classList.remove('hidden');
    saveBtn.href = f.downloadUrl;
    document.getElementById('playerStatsLine').textContent = `Offline Disk Playback • ${formatBytes(f.size)}`;
    beginSmartPlayback({ type: 'offline', offlineRel: f.relPath, title: f.name });
  }

  /* ==================== SEARCH, DETAIL & TORRENTIO STREAMS ==================== */

  async function startQuickMagnet(input, mode) {
    try {
      const payload = input.startsWith('magnet:') ? { magnet: input, mode } : { infoHash: input, mode };
      const { torrent } = await apiPost('/api/torrent/add', payload);
      refreshDownloadsState();
      if (mode === 'stream') openTorrentModalAndPlay(torrent);
      else showToast(`Downloading "${torrent.name}"`);
    } catch (err) {
      showToast(`Error: ${err.message}`);
    }
  }

  async function runSearch(query) {
    const q = query.trim();
    if (!q) return renderCatalogView();
    if (q.startsWith('magnet:') || /^[a-fA-F0-9]{40}$/.test(q)) return startQuickMagnet(q, 'stream');
    if (/^tt\d{6,}$/i.test(q)) return openDetail('movie', q);

    document.getElementById('heroBanner').classList.add('hidden');
    document.getElementById('catalogContainer').classList.add('hidden');
    document.getElementById('searchSection').classList.remove('hidden');
    document.getElementById('searchHeading').textContent = `Results for "${q}"`;
    document.getElementById('searchSub').textContent = 'Searching movies & series...';
    const grid = document.getElementById('searchGrid');
    renderSkeletons(grid, 10);

    try {
      const [mRes, sRes] = await Promise.allSettled([
        apiGet(`/api/catalog/movie/top?search=${encodeURIComponent(q)}`),
        apiGet(`/api/catalog/series/top?search=${encodeURIComponent(q)}`)
      ]);
      const movies = mRes.status === 'fulfilled' ? (mRes.value.metas || []).map((m) => ({ ...m, type: 'movie' })) : [];
      const series = sRes.status === 'fulfilled' ? (sRes.value.metas || []).map((s) => ({ ...s, type: 'series' })) : [];
      const merged = [];
      for (let i = 0; i < Math.max(movies.length, series.length); i++) {
        if (movies[i]) merged.push(movies[i]);
        if (series[i]) merged.push(series[i]);
      }
      state.searchResults = merged;
      state.searchFilter = 'all';
      document.querySelectorAll('[data-search-filter]').forEach((c) => c.classList.toggle('active', c.dataset.searchFilter === 'all'));
      renderSearchResults();
    } catch (err) {
      document.getElementById('searchSub').textContent = `Search failed: ${err.message}`;
      grid.innerHTML = `<div class="empty-state">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderSearchResults() {
    const grid = document.getElementById('searchGrid');
    const filtered = state.searchResults.filter((it) => state.searchFilter === 'all' || it.type === state.searchFilter);
    document.getElementById('searchSub').textContent = `${filtered.length} title(s) found`;
    grid.innerHTML = '';
    if (!filtered.length) {
      grid.innerHTML = `<div class="empty-state">No matches found.</div>`;
      return;
    }
    filtered.forEach((it) => grid.appendChild(createPosterCard(it)));
  }

  function updateDetailWatchlistBtn() {
    if (!state.activeDetail) return;
    document.getElementById('detailWatchlistBtn').textContent = isInWatchlist(state.activeDetail.id) ? '✓ In Watchlist' : '+ Watchlist';
  }

  async function openDetail(type, id, previewItem = null) {
    document.getElementById('detailModal').classList.remove('hidden');
    document.body.style.overflow = 'hidden';
    stopBrowserPlayer();

    state.activeDetail = previewItem || { id, type, name: id };
    state.activeEpisodeId = null;
    state.rawStreams = [];

    document.getElementById('episodeSection').classList.add('hidden');
    document.getElementById('streamsList').innerHTML = `<div class="empty-state">Querying Torrentio & installed addons...</div>`;
    populateDetailUI(state.activeDetail);

    try {
      const { meta } = await apiGet(`/api/meta/${type}/${encodeURIComponent(id)}`);
      if (meta) {
        state.activeDetail = { ...meta, type: meta.type || type };
        populateDetailUI(state.activeDetail);
      }
    } catch {
      if (type === 'movie' && !previewItem) {
        try {
          const { meta } = await apiGet(`/api/meta/series/${encodeURIComponent(id)}`);
          if (meta) {
            state.activeDetail = { ...meta, type: 'series' };
            populateDetailUI(state.activeDetail);
          }
        } catch {}
      }
    }

    const finalType = state.activeDetail.type || type;
    if (finalType === 'series' && Array.isArray(state.activeDetail.videos) && state.activeDetail.videos.length) {
      setupEpisodes(state.activeDetail.videos, state.activeDetail.id);
    } else {
      fetchStreams(finalType, state.activeDetail.id);
    }
  }

  function populateDetailUI(meta) {
    document.getElementById('detailTitle').textContent = meta.name || meta.id;
    document.getElementById('detailBg').style.backgroundImage = `url("${meta.background || meta.poster || ''}")`;
    const poster = document.getElementById('detailPoster');
    poster.src = meta.poster || '';
    poster.style.display = meta.poster ? 'block' : 'none';

    const badges = [`<span class="badge">${meta.type === 'series' ? 'TV Series' : 'Movie'}</span>`];
    if (meta.imdbRating) badges.push(`<span class="badge rating">★ ${escapeHtml(meta.imdbRating)}</span>`);
    if (meta.runtime) badges.push(`<span class="badge cyan">${escapeHtml(meta.runtime)}</span>`);
    if (meta.releaseInfo || meta.year) badges.push(`<span class="badge">${escapeHtml(meta.releaseInfo || meta.year)}</span>`);
    document.getElementById('detailBadges').innerHTML = badges.join('');

    const genres = Array.isArray(meta.genres) ? meta.genres.join(' • ') : '';
    document.getElementById('detailMetaLine').textContent = [genres, meta.id].filter(Boolean).join('  |  ');
    document.getElementById('detailOverview').textContent = meta.description || 'No synopsis available.';
    document.getElementById('detailCast').textContent = Array.isArray(meta.cast) && meta.cast.length ? `Cast: ${meta.cast.slice(0, 6).join(', ')}` : '';
    document.getElementById('detailImdbLink').href = `https://www.imdb.com/title/${meta.id}/`;
    updateDetailWatchlistBtn();
  }

  function setupEpisodes(videos, seriesId) {
    document.getElementById('episodeSection').classList.remove('hidden');
    const bySeason = new Map();
    videos.forEach((v) => {
      const s = Number.isFinite(v.season) ? v.season : parseInt(v.season || '1', 10);
      if (!bySeason.has(s)) bySeason.set(s, []);
      bySeason.get(s).push(v);
    });
    const seasons = Array.from(bySeason.keys()).sort((a, b) => (a === 0 ? 1 : b === 0 ? -1 : a - b));
    const select = document.getElementById('seasonSelect');
    select.innerHTML = seasons
      .map((s) => `<option value="${s}">${s === 0 ? 'Specials' : `Season ${s}`} (${bySeason.get(s).length} eps)</option>`).join('');

    function renderSeason(seasonNum) {
      const eps = (bySeason.get(seasonNum) || []).slice().sort((a, b) => (a.episode || 0) - (b.episode || 0));
      const strip = document.getElementById('episodeStrip');
      strip.innerHTML = '';
      eps.forEach((ep, idx) => {
        const epNum = ep.episode || idx + 1;
        const epId = ep.id || `${seriesId}:${seasonNum}:${epNum}`;
        const btn = document.createElement('button');
        btn.className = 'ep-card';
        btn.dataset.epId = epId;
        btn.innerHTML = `
          <div class="ep-num">S${String(seasonNum).padStart(2, '0')}E${String(epNum).padStart(2, '0')}</div>
          <div class="ep-title" title="${escapeHtml(ep.name || ep.title || 'Episode')}">${escapeHtml(ep.name || ep.title || `Episode ${epNum}`)}</div>
        `;
        btn.onclick = () => selectEpisode(epId, `S${seasonNum}E${epNum} — ${ep.name || ep.title || ''}`);
        strip.appendChild(btn);
      });
      if (eps.length) {
        const first = eps[0];
        const firstNum = first.episode || 1;
        selectEpisode(first.id || `${seriesId}:${seasonNum}:${firstNum}`, `S${seasonNum}E${firstNum} — ${first.name || first.title || ''}`);
      }
    }

    function selectEpisode(epId, label) {
      state.activeEpisodeId = epId;
      document.querySelectorAll('.ep-card').forEach((el) => el.classList.toggle('active', el.dataset.epId === epId));
      document.getElementById('streamsHeading').textContent = `Torrentio Streams — ${label}`;
      fetchStreams('series', epId);
    }

    select.onchange = () => renderSeason(parseInt(select.value, 10));
    renderSeason(seasons[0]);
  }

  function parseStreamMeta(stream) {
    const combined = `${stream.name || ''}\n${stream.title || ''}\n${stream.description || ''}`;
    let quality = 'SD';
    if (/\b(2160p|4k|uhd)\b/i.test(combined)) quality = '4K';
    else if (/\b1080p\b/i.test(combined)) quality = '1080p';
    else if (/\b720p\b/i.test(combined)) quality = '720p';
    else if (/\b480p\b/i.test(combined)) quality = '480p';

    const seedMatch = combined.match(/👤\s*(\d+)/);
    const seeders = seedMatch ? parseInt(seedMatch[1], 10) : 0;
    const sizeMatch = combined.match(/💾\s*([\d.]+)\s*(GB|MB|TB)/i);
    let sizeText = sizeMatch ? `${sizeMatch[1]} ${sizeMatch[2].toUpperCase()}` : '';
    let sizeMB = 0;
    if (sizeMatch) {
      const val = parseFloat(sizeMatch[1]);
      const unit = sizeMatch[2].toUpperCase();
      sizeMB = unit === 'TB' ? val * 1024 * 1024 : unit === 'GB' ? val * 1024 : val;
    }
    const sourceMatch = combined.match(/⚙️\s*([^\n]+)/);
    const tracker = sourceMatch ? sourceMatch[1].trim() : (stream._addonName || 'Addon');
    const hasHdr = /\b(hdr10\+?|hdr|dv|dolby\s*vision)\b/i.test(combined);
    const isDirect = Boolean(stream.url);
    return { quality, seeders, sizeText, sizeMB, tracker, hasHdr, isDirect };
  }

  async function fetchStreams(type, id) {
    const statusEl = document.getElementById('streamsStatus');
    const listEl = document.getElementById('streamsList');
    if (type === 'movie') document.getElementById('streamsHeading').textContent = 'Torrentio Streams (Auto Browser Playback + Download)';
    statusEl.textContent = `Querying installed Stremio addons for ${id}...`;
    listEl.innerHTML = `<div class="empty-state">Fetching streams from Torrentio...</div>`;

    try {
      const data = await apiGet(`/api/streams/${type}/${encodeURIComponent(id)}`);
      state.rawStreams = (data.streams || []).map((s, idx) => ({ ...s, _idx: idx, _meta: parseStreamMeta(s) }));
      const srcSummary = (data.sources || []).map((s) => s.error ? `${s.addonName}: err` : `${s.addonName}: ${s.count}`).join(' • ');
      statusEl.textContent = `${state.rawStreams.length} stream(s) ready — ${srcSummary}`;
      renderStreams();
    } catch (err) {
      statusEl.textContent = `Error: ${err.message}`;
      listEl.innerHTML = `<div class="empty-state">Could not fetch streams: ${escapeHtml(err.message)}</div>`;
    }
  }

  async function triggerStream(stream, mode) {
    const title = state.activeDetail?.name || (stream.title || '').split('\n')[0] || 'Stream';
    if (stream.url && mode === 'stream') {
      return beginSmartPlayback({ type: 'direct', directUrl: stream.url, title });
    }
    if (!stream.infoHash) return showToast('Stream has no infoHash or URL.');

    try {
      const { torrent } = await apiPost('/api/torrent/add', {
        infoHash: stream.infoHash,
        trackers: Array.isArray(stream.sources) ? stream.sources : [],
        fileIdx: Number.isInteger(stream.fileIdx) ? stream.fileIdx : null,
        title: `${title}${state.activeEpisodeId ? ` (${state.activeEpisodeId.split(':').slice(1).join('x')})` : ''}`,
        poster: state.activeDetail?.poster || '',
        mediaId: state.activeEpisodeId || state.activeDetail?.id || '',
        mediaType: state.activeDetail?.type || 'movie',
        mode
      });
      refreshDownloadsState();
      if (mode === 'stream') {
        startTorrentPlaybackFlow(torrent, Number.isInteger(stream.fileIdx) ? stream.fileIdx : null);
      } else {
        showToast(`Downloading "${torrent.title || torrent.name}" to ./downloads/`);
      }
    } catch (err) {
      showToast(`Engine error: ${err.message}`);
    }
  }

  function renderStreams() {
    const listEl = document.getElementById('streamsList');
    let items = state.rawStreams.slice();
    if (state.qualityFilter !== 'all') items = items.filter((s) => s._meta.quality.toLowerCase() === state.qualityFilter);
    if (state.streamSort === 'seeders') items.sort((a, b) => b._meta.seeders - a._meta.seeders);
    else if (state.streamSort === 'size_asc') items.sort((a, b) => (a._meta.sizeMB || 999999) - (b._meta.sizeMB || 999999));
    else if (state.streamSort === 'size_desc') items.sort((a, b) => b._meta.sizeMB - a._meta.sizeMB);

    listEl.innerHTML = '';
    if (!items.length) {
      listEl.innerHTML = `<div class="empty-state">No streams matched this filter.</div>`;
      return;
    }

    items.forEach((s) => {
      const m = s._meta;
      const row = document.createElement('div');
      row.className = 'stream-row';
      const badges = [
        `<span class="badge">${escapeHtml(m.quality)}</span>`,
        m.hasHdr ? `<span class="badge cyan">HDR/DV → Auto HLS</span>` : '',
        m.isDirect ? `<span class="badge green">Direct HTTP</span>` : '',
        m.seeders ? `<span class="badge rating">👤 ${m.seeders}</span>` : '',
        m.sizeText ? `<span class="badge">💾 ${escapeHtml(m.sizeText)}</span>` : '',
        `<span class="badge">${escapeHtml(m.tracker)}</span>`
      ].filter(Boolean).join('');

      const cleanTitle = (s.title || s.description || s.name || 'Stream').trim();
      row.innerHTML = `
        <div class="stream-left">
          <div class="stream-top">${badges}</div>
          <div class="stream-title">${escapeHtml(cleanTitle)}</div>
        </div>
        <div class="stream-actions">
          <button class="btn primary sm" data-act="stream">▶ Play in Browser</button>
          ${s.infoHash ? `<button class="btn green sm" data-act="download">⬇ Download</button>` : ''}
          ${s.url ? `<a class="btn green sm" href="${escapeHtml(s.url)}" download>⬇ Download</a>` : ''}
        </div>
      `;

      row.querySelector('[data-act="stream"]').onclick = () => triggerStream(s, 'stream');
      const dlBtn = row.querySelector('[data-act="download"]');
      if (dlBtn) dlBtn.onclick = () => triggerStream(s, 'download');
      listEl.appendChild(row);
    });
  }

  /* ==================== BACKGROUND POLLER & SETTINGS ==================== */

  async function refreshDownloadsState(includeLibrary = false) {
    try {
      const listRes = await apiGet('/api/torrent/list');
      state.activeTorrents = listRes.torrents || [];
      state.downloadsDir = listRes.downloadsDir || './downloads';
      if (listRes.activeEncoder) {
        state.activeEncoder = listRes.activeEncoder;
        updateEncoderPill();
      }

      const pill = document.getElementById('speedIndicator');
      const txt = document.getElementById('speedText');
      if (state.activeTorrents.length > 0) {
        pill.classList.add('busy');
        txt.textContent = `${state.activeTorrents.length} active • ↓ ${formatBytes(listRes.downloadSpeed)}/s`;
      } else {
        pill.classList.remove('busy');
        txt.textContent = 'Ready';
      }

      if (includeLibrary) {
        const libRes = await apiGet('/api/library');
        state.offlineFiles = libRes.files || [];
      }
      if (state.view === 'downloads') {
        try {
          const logRes = await apiGet('/api/logs');
          state.recentLogs = (logRes.logs || []).slice(-25);
        } catch {}
      }

      document.getElementById('dlBadge').textContent = state.activeTorrents.length + state.offlineFiles.length;
      if (state.view === 'downloads') renderDownloadsAndLibraryView();
    } catch {}
  }

  function renderSettingsLists() {
    document.getElementById('encoderSummary').innerHTML =
      `Available encoders: <code>${escapeHtml(state.availableEncoders.join(', ') || 'libx264')}</code> • Active: <strong>${escapeHtml(state.activeEncoder)}</strong>`;

    const encSel = document.getElementById('encoderSelect');
    const opts = ['<option value="auto">Auto (Best GPU/CPU)</option>']
      .concat(state.availableEncoders.map((e) => `<option value="${escapeHtml(e)}">${escapeHtml(e)}</option>`));
    encSel.innerHTML = opts.join('');
    encSel.value = (state.config.transcoder && state.config.transcoder.encoder) || 'auto';
    document.getElementById('defaultHeightSelect').value = String((state.config.transcoder && state.config.transcoder.maxHeight !== undefined) ? state.config.transcoder.maxHeight : 1080);

    const list = document.getElementById('addonList');
    list.innerHTML = '';
    (state.config.addons || []).forEach((addon, idx) => {
      const row = document.createElement('div');
      row.className = 'addon-item';
      row.innerHTML = `
        <input type="checkbox" ${addon.enabled ? 'checked' : ''} />
        <div class="addon-item-info">
          <div class="addon-item-name">${escapeHtml(addon.name)} ${addon.version ? `<span class="muted">v${escapeHtml(addon.version)}</span>` : ''}</div>
          <div class="addon-item-url">${escapeHtml(addon.baseUrl)}</div>
        </div>
        <button class="chip danger">Remove</button>
      `;
      row.querySelector('input').onchange = (e) => { state.config.addons[idx].enabled = e.target.checked; };
      row.querySelector('button').onclick = () => { state.config.addons.splice(idx, 1); renderSettingsLists(); };
      list.appendChild(row);
    });
  }

  async function openSettingsModal() {
    try {
      const [cfg, health, logRes] = await Promise.all([apiGet('/api/config'), apiGet('/api/health'), apiGet('/api/logs')]);
      state.config = cfg;
      state.availableEncoders = health.availableEncoders || ['libx264'];
      state.activeEncoder = health.activeEncoder || 'libx264';
      updateEncoderPill();
      document.getElementById('runtimeInfo').textContent = `${health.runtime} • FFmpeg OK`;
      document.getElementById('engineLogsBox').textContent = (logRes.logs && logRes.logs.length) ? logRes.logs.join('\n') : 'No events yet.';
    } catch {}
    renderSettingsLists();
    document.getElementById('addonMsg').textContent = '';
    document.getElementById('settingsModal').classList.remove('hidden');
  }

  function closeDetail() {
    stopBrowserPlayer();
    document.getElementById('detailModal').classList.add('hidden');
    document.body.style.overflow = '';
  }

  /* ==================== VIDEO & UI EVENT BINDINGS ==================== */

  const videoEl = document.getElementById('videoPlayer');
  videoEl.oncanplay = () => setPlayerOverlay(false);
  videoEl.onplaying = () => setPlayerOverlay(false);
  videoEl.onwaiting = () => setPlayerOverlay(true, 'Buffering segments...');
  videoEl.ontimeupdate = updateEndsAtAndTimeline;
  videoEl.onerror = () => {
    if (!state.playerIsHls && state.playerSource && state.playerSource.type !== 'direct') {
      showToast('Direct playback unsupported — auto-switching to FFmpeg HLSv2...');
      startHlsPlaybackAt(0, true);
    }
  };

  const hlsSlider = document.getElementById('hlsSeekSlider');
  hlsSlider.oninput = () => {
    state.sliderDragging = true;
    document.getElementById('hlsTimeCur').textContent = formatClock(parseInt(hlsSlider.value, 10));
  };
  hlsSlider.onchange = () => {
    state.sliderDragging = false;
    const targetSec = parseInt(hlsSlider.value, 10);
    if (state.playerIsHls) startHlsPlaybackAt(targetSec, false);
  };

  document.getElementById('jumpBackBtn').onclick = () => {
    const cur = state.playerStartOffsetSec + (videoEl.currentTime || 0);
    const next = Math.max(0, cur - 15);
    if (state.playerIsHls) startHlsPlaybackAt(next, false);
    else videoEl.currentTime = next;
  };
  document.getElementById('jumpFwdBtn').onclick = () => {
    const cur = state.playerStartOffsetSec + (videoEl.currentTime || 0);
    const next = cur + 30;
    if (state.playerIsHls) startHlsPlaybackAt(next, false);
    else videoEl.currentTime = next;
  };

  document.getElementById('transcodeQualitySelect').onchange = (e) => {
    state.playerMaxHeight = parseInt(e.target.value, 10);
    const cur = state.playerStartOffsetSec + (videoEl.currentTime || 0);
    startHlsPlaybackAt(cur, state.playerMaxHeight > 0);
  };

  document.getElementById('localSubInput').onchange = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      let text = String(reader.result || '');
      if (!file.name.toLowerCase().endsWith('.vtt')) {
        text = 'WEBVTT\n\n' + text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
      }
      attachSubtitleTrack(URL.createObjectURL(new Blob([text], { type: 'text/vtt' })), file.name);
      showToast(`Loaded subtitles: ${file.name}`);
    };
    reader.readAsText(file);
  };

  document.getElementById('homeLogoBtn').onclick = () => { document.getElementById('searchInput').value = ''; switchView('discover'); };
  document.querySelectorAll('.nav-pill').forEach((btn) => {
    btn.onclick = () => { document.getElementById('searchInput').value = ''; switchView(btn.dataset.view); };
  });
  document.getElementById('searchForm').onsubmit = (e) => { e.preventDefault(); runSearch(document.getElementById('searchInput').value); };
  document.querySelectorAll('[data-search-filter]').forEach((chip) => {
    chip.onclick = () => {
      state.searchFilter = chip.dataset.searchFilter;
      document.querySelectorAll('[data-search-filter]').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      renderSearchResults();
    };
  });
  document.getElementById('clearSearchBtn').onclick = () => { document.getElementById('searchInput').value = ''; renderCatalogView(); };
  document.getElementById('heroOpenBtn').onclick = () => { if (state.featured) openDetail(state.featured.type || 'movie', state.featured.id, state.featured); };
  document.getElementById('heroWatchlistBtn').onclick = () => { if (state.featured) toggleWatchlist(state.featured); };
  document.getElementById('detailWatchlistBtn').onclick = () => { if (state.activeDetail) toggleWatchlist(state.activeDetail); };
  document.getElementById('closeDetailBtn').onclick = closeDetail;
  document.getElementById('stopPlayerBtn').onclick = stopBrowserPlayer;
  document.getElementById('detailModal').onclick = (e) => { if (e.target.id === 'detailModal') closeDetail(); };

  document.querySelectorAll('#qualityFilters .chip').forEach((chip) => {
    chip.onclick = () => {
      state.qualityFilter = chip.dataset.q;
      document.querySelectorAll('#qualityFilters .chip').forEach((c) => c.classList.remove('active'));
      chip.classList.add('active');
      renderStreams();
    };
  });
  document.getElementById('streamSort').onchange = (e) => { state.streamSort = e.target.value; renderStreams(); };
  document.getElementById('refreshStreamsBtn').onclick = () => {
    if (!state.activeDetail) return;
    const type = state.activeDetail.type || 'movie';
    fetchStreams(type, type === 'series' && state.activeEpisodeId ? state.activeEpisodeId : state.activeDetail.id);
  };

  document.getElementById('settingsBtn').onclick = openSettingsModal;
  document.getElementById('closeSettingsBtn').onclick = () => document.getElementById('settingsModal').classList.add('hidden');
  document.getElementById('settingsModal').onclick = (e) => {
    if (e.target.id === 'settingsModal') document.getElementById('settingsModal').classList.add('hidden');
  };

  document.getElementById('installAddonBtn').onclick = async () => {
    const rawUrl = document.getElementById('newAddonUrl').value.trim();
    const label = document.getElementById('newAddonName').value.trim();
    const msg = document.getElementById('addonMsg');
    if (!rawUrl) { msg.textContent = 'Paste a Stremio addon manifest URL first.'; return; }
    msg.textContent = 'Verifying manifest.json...';
    try {
      const res = await apiGet(`/api/addon-manifest?baseUrl=${encodeURIComponent(rawUrl)}`);
      const m = res.manifest || {};
      state.config.addons.push({
        id: m.id || '',
        name: label || m.name || 'Custom Addon',
        version: m.version || '',
        baseUrl: res.baseUrl,
        enabled: true
      });
      document.getElementById('newAddonUrl').value = '';
      document.getElementById('newAddonName').value = '';
      msg.textContent = `Installed "${label || m.name}" v${m.version || '?'}! Click Save Settings.`;
      renderSettingsLists();
    } catch (err) {
      msg.textContent = `Failed: ${err.message}`;
    }
  };

  document.getElementById('saveSettingsBtn').onclick = async () => {
    state.config.transcoder = {
      encoder: document.getElementById('encoderSelect').value,
      maxHeight: parseInt(document.getElementById('defaultHeightSelect').value, 10)
    };
    try {
      const res = await apiPost('/api/config', state.config);
      state.config = res.config;
      showToast('Settings saved!');
      document.getElementById('settingsModal').classList.add('hidden');
    } catch (err) {
      showToast(`Save error: ${err.message}`);
    }
  };

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDetail();
      document.getElementById('settingsModal').classList.add('hidden');
    }
  });

  async function init() {
    saveWatchlist();
    const container = document.getElementById('catalogContainer');
    container.innerHTML = `<section class="section"><div class="section-head"><h2>Loading Catalogs...</h2></div><div id="bootGrid" class="poster-grid"></div></section>`;
    renderSkeletons(document.getElementById('bootGrid'), 14);

    try {
      const [mRes, sRes, cfgRes, healthRes] = await Promise.allSettled([
        apiGet('/api/catalog/movie/top'),
        apiGet('/api/catalog/series/top'),
        apiGet('/api/config'),
        apiGet('/api/health')
      ]);
      if (mRes.status === 'fulfilled') state.movies = (mRes.value.metas || []).map((m) => ({ ...m, type: 'movie' }));
      if (sRes.status === 'fulfilled') state.series = (sRes.value.metas || []).map((s) => ({ ...s, type: 'series' }));
      if (cfgRes.status === 'fulfilled') state.config = cfgRes.value;
      if (healthRes.status === 'fulfilled') {
        state.availableEncoders = healthRes.value.availableEncoders || ['libx264'];
        state.activeEncoder = healthRes.value.activeEncoder || 'libx264';
        state.downloadsDir = healthRes.value.downloadsDir || './downloads';
        updateEncoderPill();
      }

      const pick = state.movies.find((m) => m.background && m.description) || state.movies[0] || state.series[0];
      if (pick) renderHero(pick);
      renderCatalogView();

      await refreshDownloadsState(true);
      setInterval(() => refreshDownloadsState(false), 3000);

      // Deep-link support for ENCOREHUB: ?imdb=tt1160419&type=movie or ?view=downloads
      const deepImdb = urlParams.get('imdb');
      const deepType = urlParams.get('type') === 'series' ? 'series' : 'movie';
      const deepView = urlParams.get('view');
      if (deepView && ['discover', 'movies', 'series', 'downloads', 'watchlist'].includes(deepView)) {
        switchView(deepView);
      }
      if (deepImdb && /^tt\d+$/i.test(deepImdb)) {
        openDetail(deepType, deepImdb);
      }

      // Listen for commands from parent ENCOREHUB window
      window.addEventListener('message', (ev) => {
        const msg = ev && ev.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'torrentio:open' && msg.imdbId) {
          openDetail(msg.mediaType === 'series' ? 'series' : 'movie', msg.imdbId);
        } else if (msg.type === 'torrentio:search' && msg.query) {
          document.getElementById('searchInput').value = msg.query;
          runSearch(msg.query);
        } else if (msg.type === 'torrentio:view' && msg.view) {
          switchView(msg.view);
        } else if (msg.type === 'torrentio:theme') {
          if (msg.bg) document.documentElement.style.setProperty('--bg', msg.bg);
          if (msg.surface) document.documentElement.style.setProperty('--surface', msg.surface);
          if (msg.accent) document.documentElement.style.setProperty('--accent', msg.accent);
        }
      });
    } catch (err) {
      container.innerHTML = `<div class="empty-state">Failed to load catalogs: ${escapeHtml(err.message)}</div>`;
    }
  }

  init();
})();
