#!/usr/bin/env node
'use strict';

const http = require('http');
const { createTorrentioModule } = require('./engine');

function getArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const HOST = getArg('--host', process.env.TORRENTIO_HOST || '127.0.0.1');
const PORT = parseInt(getArg('--port', process.env.TORRENTIO_PORT || '17070'), 10);
const PREFIX = getArg('--prefix', process.env.TORRENTIO_PREFIX || '');
const DOWNLOADS = getArg('--downloads', process.env.TORRENTIO_DOWNLOADS || '');
const CONFIG_PATH = getArg('--config', process.env.TORRENTIO_CONFIG || '');

process.on('uncaughtException', (err) => console.error('[Torrentio Sidecar] uncaughtException:', err && err.message ? err.message : err));
process.on('unhandledRejection', (err) => console.error('[Torrentio Sidecar] unhandledRejection:', err && err.message ? err.message : err));

const mod = createTorrentioModule({
  port: PORT,
  prefix: PREFIX || '',
  downloadsDir: DOWNLOADS || undefined,
  configPath: CONFIG_PATH || undefined
});

const server = http.createServer(async (req, res) => {
  const handled = await mod.handleRequest(req, res);
  if (!handled && !res.headersSent) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  }
});

async function exitClean() {
  try { await mod.shutdown(); } catch {}
  process.exit(0);
}
process.on('SIGINT', exitClean);
process.on('SIGTERM', exitClean);

server.listen(PORT, HOST, () => {
  const h = mod.getHealth();
  console.log(`[ENCOREHUB Torrentio Sidecar] Listening on http://${HOST}:${PORT}${PREFIX}`);
  console.log(`[ENCOREHUB Torrentio Sidecar] Encoders: ${h.availableEncoders.join(', ')} (Active: ${h.activeEncoder})`);
  console.log(`[ENCOREHUB Torrentio Sidecar] Downloads: ${h.downloadsDir}`);
});
