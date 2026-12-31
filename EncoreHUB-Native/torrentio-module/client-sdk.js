/**
 * ENCOREHUB Torrentio Client SDK
 * Drop into ENCOREHUB's frontend to call Torrentio streams, auto-HLSv2 playback,
 * and offline downloads natively from your existing Movies/Shows UI.
 *
 * Example:
 *   const torrentio = new TorrentioClient('/torrentio'); // or 'http://127.0.0.1:7070'
 *   const { streams } = await torrentio.getStreams('movie', 'tt1160419');
 *   const torrent = await torrentio.startTorrent({ infoHash: streams[0].infoHash, title: 'Dune' });
 */
(function (global) {
  class TorrentioClient {
    constructor(baseUrl = '/torrentio') {
      this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    }

    async _get(path) {
      const res = await fetch(`${this.baseUrl}${path}`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    async _post(path, body = {}) {
      const res = await fetch(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      return data;
    }

    health() { return this._get('/api/health'); }
    search(type, query) { return this._get(`/api/catalog/${type}/top?search=${encodeURIComponent(query)}`); }
    getTrending(type = 'movie') { return this._get(`/api/catalog/${type}/top`); }
    getMeta(type, imdbId) { return this._get(`/api/meta/${type}/${encodeURIComponent(imdbId)}`); }
    getStreams(type, id) { return this._get(`/api/streams/${type}/${encodeURIComponent(id)}`); }

    startTorrent({ infoHash, magnet, trackers = [], fileIdx = null, title = '', poster = '', mediaId = '', mediaType = 'movie', mode = 'stream' }) {
      return this._post('/api/torrent/add', { infoHash, magnet, trackers, fileIdx, title, poster, mediaId, mediaType, mode });
    }
    getTorrentStatus(infoHash) { return this._get(`/api/torrent/status/${infoHash}`); }
    listTorrents() { return this._get('/api/torrent/list'); }
    keepFullDownload(infoHash) { return this._post(`/api/torrent/download-full/${infoHash}`); }
    pauseTorrent(infoHash) { return this._post(`/api/torrent/pause/${infoHash}`); }
    resumeTorrent(infoHash) { return this._post(`/api/torrent/resume/${infoHash}`); }
    async removeTorrent(infoHash, deleteFiles = false) {
      const res = await fetch(`${this.baseUrl}/api/torrent/${infoHash}?deleteFiles=${deleteFiles ? '1' : '0'}`, { method: 'DELETE' });
      return res.json();
    }

    probeMedia({ infoHash, fileIdx, offlineRel }) {
      return this._post('/api/media/probe', { infoHash, fileIdx, offlineRel });
    }
    startHls({ infoHash, fileIdx, offlineRel, startSec = 0, audioIdx = 0, maxHeight = 1080, forceTranscode = false, previousSessionId = null }) {
      return this._post('/api/hls/start', { infoHash, fileIdx, offlineRel, startSec, audioIdx, maxHeight, forceTranscode, previousSessionId });
    }
    stopHls(sessionId) {
      return fetch(`${this.baseUrl}/api/hls/${sessionId}`, { method: 'DELETE' }).catch(() => {});
    }

    listOfflineLibrary() { return this._get('/api/library'); }
    getConfig() { return this._get('/api/config'); }
    saveConfig(config) { return this._post('/api/config', config); }
    verifyAddon(manifestUrl) { return this._get(`/api/addon-manifest?baseUrl=${encodeURIComponent(manifestUrl)}`); }
  }

  global.TorrentioClient = TorrentioClient;
  if (typeof module !== 'undefined' && module.exports) module.exports = { TorrentioClient };
})(typeof window !== 'undefined' ? window : globalThis);
