// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * @xiboplayer/proxy — CORS proxy + static server for xiboplayer
 *
 * Provides Express middleware that:
 * - Proxies XMDS SOAP requests (/xmds-proxy)
 * - Cache-through mirror routes: serve from store, fetch CMS on miss
 * - Serves the PWA player as static files (/player/pwa/)
 */

import fs from 'fs';
import path from 'path';
import { createHash } from 'node:crypto';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable, pipeline } from 'node:stream';
import express from 'express';
import cors from 'cors';

const execPromise = promisify(exec);
import { createLogger, registerLogSink, PLAYER_API, setPlayerApi, computeCmsId, extractPwaConfig } from '@xiboplayer/utils';
import { isNamedCmsFile } from './cms-files.js';
import { readNewCmsAddress } from './cms-transfer.js';
import { ContentStore } from './content-store.js';
import { openStream, readText, rewritePlaylist, streamType } from './stream-fetch.js';
import { attachSyncRelay } from './sync-relay.js';
import { getLanIp, discoverSyncLead } from './discovery.js';
import { createAnnouncement, createSyncLead } from './sync-lead.js';
import { getHardwareConfig } from './hardware.js';
import { commandLabel, normalizeCommand, parseCommand, parseHttpCommand, readCommands, readLayoutCommands, readStart } from './commands.js';
import { loadConfigFile, writeConfigFile } from './config-file.js';
import { registerConnectorRelay } from './connector-relay.js';
import { registerHtmlPackages } from './html-package.js';
import { FORWARDED_HEADER, requireLocalPlayer } from './local-access.js';
import { createOutgoing } from './upstream-proxy.js';
import { fetchXmdsFile, parseGetFileHeader } from './xmds-file.js';

// Settings the player page may save. Everything else in config.json belongs to
// the launcher and is changed by editing the file.
const PLAYER_CONFIG_KEYS = ['cmsUrl', 'cmsKey', 'displayName', 'apiClientId', 'apiClientSecret', 'sync'];

const HTTP_COMMAND_TIMEOUT_MS = 10000;
const HTTP_COMMAND_ANSWER_LIMIT = 64 * 1024;

const SKIP_HEADERS = ['transfer-encoding', 'connection', 'content-encoding', 'content-length'];

/**
 * The part of a file that a Range header asks for.
 * @returns {{ start: number, end: number }|null|false} null: the whole file (no
 *   header, or one we do not understand), false: beyond the end of the file
 */
function parseRange(header, size) {
  const [, first, last] = /^bytes=(\d*)-(\d*)$/.exec((header || '').trim()) || [];
  if (!first && !last) return null;
  if (first && last && Number(last) < Number(first)) return null;
  const start = first ? Number(first) : Math.max(size - Number(last), 0);
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return start < size ? { start, end } : false;
}

/**
 * Start the answer with a stored file or a part of it.
 * @param {(start: number) => number} [storedUntil] — for a file still being
 *   downloaded: the last byte that is there without a gap from `start` on
 * @returns {{ start: number, end: number }|null} the bytes to send, null after refusing
 */
function startFileAnswer(req, res, size, contentType, storedUntil = () => size - 1) {
  const range = parseRange(req.headers.range, size);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (range === false) {
    res.setHeader('Content-Range', `bytes */${size}`);
    res.status(416).end();
    return null;
  }
  const start = range ? range.start : 0;
  const available = storedUntil(start);
  // A part may be shorter than asked for, a whole file may not
  if (range ? available < start : available < size - 1) {
    res.status(404).end();
    return null;
  }
  const end = range ? Math.min(range.end, available) : size - 1;
  res.status(range ? 206 : 200);
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', end - start + 1);
  if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  return { start, end };
}

/**
 * What of a file the CMS has sent.
 * @returns {{ start: number, end: number, total: number }|null} null: the whole file
 */
function sentPart(response) {
  if (response.status !== 206) return null;
  const [, start, end, total] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') || '') || [];
  return { start: Number(start), end: Number(end), total: Number(total) };
}

/**
 * Aborts a transfer when nothing arrives for a while. A slow one may take as
 * long as it needs, and waiting for the client does not count.
 */
function createIdleAbort(firstMs, idleMs, clientIsBusy) {
  const controller = new AbortController();
  let timer;
  const arm = (ms) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      if (clientIsBusy()) arm(ms);
      else controller.abort(new DOMException('No data from the CMS', 'TimeoutError'));
    }, ms);
  };
  arm(firstMs);
  return { signal: controller.signal, touch: () => arm(idleMs), stop: () => clearTimeout(timer) };
}

/** End an answer that cannot be completed, so that the client does not take it for a whole one. */
function failTransfer(res, message) {
  if (res.headersSent) return res.destroy();
  for (const name of res.getHeaderNames()) res.removeHeader(name);
  res.status(502).json({ error: message });
}

/** Origin of an http(s) address, or null. */
function httpOrigin(url) {
  try {
    const { protocol, origin } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? origin : null;
  } catch (_) {
    return null;
  }
}

/** Redact sensitive query params (serverKey, hardwareKey, X-Amz-*) from URLs for logging */
function redactUrl(url) {
  return url.replace(/(?<=[?&])(serverKey|hardwareKey|X-Amz-[^=]*)=[^&]*/gi, '$1=***');
}

// Module-level loggers — one per subsystem, following @xiboplayer/utils conventions.
// In Node (no window/localStorage), default level is WARNING. Pass 'INFO' explicitly
// so proxy logs are always visible (these are server-side operational logs).
const logProxy = createLogger('Proxy', 'INFO');
const logFile  = createLogger('CacheThrough', 'INFO');
const logStore = createLogger('ContentStore', 'INFO');
const logConfig = createLogger('Config', 'INFO');
const logServer = createLogger('Server', 'INFO');

/**
 * Serve a chunked file from ContentStore with Range support.
 * Reads only the chunks needed for the requested range.
 */
function serveChunkedFile(req, res, store, key, meta, contentType) {
  const totalSize = meta.size || 0;
  const chunkSize = meta.chunkSize;
  const numChunks = meta.numChunks;

  if (!totalSize || !chunkSize || !numChunks) {
    return res.status(500).json({ error: 'Incomplete chunk metadata' });
  }

  const missing = new Set(store.missingChunks(key));
  const part = startFileAnswer(req, res, totalSize, contentType, (from) => {
    let chunk = Math.floor(from / chunkSize);
    while (chunk < numChunks && !missing.has(chunk)) chunk++;
    return Math.min(chunk * chunkSize, totalSize) - 1;
  });
  if (!part) return;
  const { start, end } = part;
  const responseLen = end - start + 1;
  const startChunk = Math.floor(start / chunkSize);
  const endChunk = Math.floor(end / chunkSize);

  // Stream chunks sequentially with backpressure handling.
  // Without backpressure, res.write() queues data in memory when the
  // client reads slower than disk I/O, causing multi-GB heap growth.
  let bytesWritten = 0;
  let currentChunk = startChunk;
  let destroyed = false;
  let activeStream = null;

  // Clean up on client disconnect — destroy any in-flight chunk stream
  req.on('close', () => {
    destroyed = true;
    if (activeStream) { activeStream.destroy(); activeStream = null; }
  });

  const writeNextChunk = () => {
    if (destroyed || currentChunk > endChunk || bytesWritten >= responseLen) {
      if (!destroyed) res.end();
      return;
    }

    const chunkStart = currentChunk * chunkSize;
    const chunkEnd = Math.min(chunkStart + chunkSize - 1, totalSize - 1);

    // Calculate the byte range within this chunk
    const readStart = currentChunk === startChunk ? start - chunkStart : 0;
    const readEnd = currentChunk === endChunk ? end - chunkStart : chunkEnd - chunkStart;

    const stream = store.getChunkReadStream(key, currentChunk, {
      start: readStart, end: readEnd,
    });

    if (!stream) {
      // Deleted since the answer started
      res.destroy();
      return;
    }

    activeStream = stream;
    currentChunk++;
    stream.on('data', (data) => {
      if (destroyed) { stream.destroy(); return; }
      bytesWritten += data.length;
      const ok = res.write(data);
      if (!ok) {
        // Backpressure: pause reading until client drains
        stream.pause();
        res.once('drain', () => stream.resume());
      }
    });
    stream.on('end', () => { activeStream = null; writeNextChunk(); });
    stream.on('error', (err) => {
      activeStream = null;
      logStore.error(`Chunk stream error: ${err.message}`);
      res.destroy();
    });
  };

  writeNextChunk();
}

/**
 * Create a configured Express app with CORS proxy routes and PWA static serving.
 *
 * @param {object} options
 * @param {string} options.pwaPath  — absolute path to PWA dist directory
 * @param {string} [options.appVersion='0.0.0'] — version string for User-Agent header
 * @param {object} [options.pwaConfig] — config fields to pre-seed in PWA localStorage (all non-Electron keys)
 * @param {string} [options.configFilePath] — absolute path to config.json (for POST /config writeback)
 * @param {string} [options.dataDir] — absolute path to data directory (for ContentStore storage)
 * @param {number} [options.downloadIdleMs=30000] — give up a download after this long without data
 * @param {function} [options.onLog] — log sink for cross-process forwarding; receives ({ level, name, args })
 * @param {object} [options.announcement] — the player's announcement as sync lead (createAnnouncement)
 * @param {function} [options.onConfigChange] — called with the new configuration after POST /config stored it
 * @returns {import('express').Express}
 */
export function createProxyApp({ pwaPath, appVersion = '0.0.0', pwaConfig, configFilePath, dataDir, onLog, icHandler, allowShellCommands = false, downloadIdleMs = 30000, announcement = createAnnouncement(), onConfigChange } = {}) {
  const app = express();

  // Server-side JWT token for v2 API requests.
  // Set once via POST /auth-token, injected into cache-through CMS requests.
  // Scoped per app instance so each proxy has its own token.
  let _bearerToken = null;

  // Restores a damaged config.json. The shell could not read it either and
  // passed its defaults: use the recovered settings instead.
  const stored = configFilePath ? loadConfigFile(configFilePath) : null;
  if (stored?.source === 'backup' && stored.config.cmsUrl && !pwaConfig?.cmsUrl) {
    pwaConfig = {
      ...pwaConfig,
      ...extractPwaConfig(stored.config, ['autoLaunch', 'browser', 'extraBrowserFlags']),
      cmsId: computeCmsId(stored.config.cmsUrl),
    };
  }

  // Override Player API base path if configured (before registering routes)
  if (pwaConfig?.playerApiBase) {
    setPlayerApi(pwaConfig.playerApiBase);
    logProxy.info(`Player API base path: ${PLAYER_API}`);
  }

  // Register cross-process log sink (e.g. Electron main → renderer DevTools)
  if (onLog) registerLogSink(onLog);

  // Every request to the CMS, to devices and for streams goes out through this
  let outgoing;
  try {
    outgoing = createOutgoing(stored?.config?.httpProxy);
    if (outgoing.proxy) logProxy.info(`Using the HTTP proxy ${outgoing.proxy}`);
  } catch (err) {
    logProxy.error(`httpProxy in config.json is ignored: ${err.message}`);
    outgoing = createOutgoing();
  }

  // Before CORS, so that a refused caller gets no cross-origin permission either
  app.use(requireLocalPlayer);

  app.use(cors({
    origin: '*',
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'SOAPAction',
      'X-Store-Chunk-Index', 'X-Store-Num-Chunks', 'X-Store-Chunk-Size', 'X-Store-MD5'],
    credentials: true,
  }));

  app.use(express.text({ type: 'text/xml', limit: '50mb' }));
  app.use(express.text({ type: 'application/xml', limit: '50mb' }));
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true, limit: '10mb' }));

  // The sync role is part of the configuration. "close" also comes when the page did not wait for the answer.
  app.post('/config', (_req, res, next) => {
    res.on('close', () => { if (res.statusCode === 200) onConfigChange?.(currentPwaConfig); });
    next();
  });

  // Make pwaConfig updatable (POST /config can change it at runtime)
  let currentPwaConfig = pwaConfig ? { ...pwaConfig } : null;

  // ─── POST /config — write config.json and update in-memory config ────
  app.post('/config', (req, res) => {
    logConfig.info('POST /config received:', Object.keys(req.body || {}).join(', '));
    const updates = {};
    const ignored = [];
    for (const [key, value] of Object.entries(req.body || {})) {
      if (PLAYER_CONFIG_KEYS.includes(key)) updates[key] = value;
      else ignored.push(key);
    }
    if (ignored.length > 0) logConfig.warn('POST /config ignored keys:', ignored.join(', '));

    const { cmsUrl } = updates;
    const onDisk = configFilePath ? loadConfigFile(configFilePath).config : null;
    if (!cmsUrl) {
      // A part of the settings, for the CMS already configured: it cannot clear the address or the key
      delete updates.cmsUrl;
      if (!updates.cmsKey) delete updates.cmsKey;
      const configured = currentPwaConfig?.cmsUrl || onDisk?.cmsUrl;
      if (!updates.sync && !(configured && Object.keys(updates).length)) {
        return res.status(400).json({ error: 'Nothing to save, or no CMS configured yet' });
      }
    }

    // The address may be new: the content of another CMS has its own folder
    const changed = { ...(currentPwaConfig || {}), ...updates };
    const newCmsId = dataDir && cmsUrl ? computeCmsId(cmsUrl) : null;
    if (newCmsId) changed.cmsId = newCmsId;

    // The file first. If it cannot be written, nothing else changes: the page that asked keeps its CMS,
    // so this server must keep it too, or the player could reach neither.
    // Merged with the file: keys that came from the shell's defaults (e.g. controls, logLevel) are
    // kept even if they were never in the file. What the file says is newer than what was read at start.
    if (configFilePath) {
      const merged = { ...changed, ...onDisk, ...updates };
      if (newCmsId) merged.cmsId = newCmsId;
      if (merged.cmsUrl) {
        try {
          writeConfigFile(configFilePath, merged);
        } catch (error) {
          logConfig.error(`config.json not written, configuration unchanged: ${error.message}`);
          return res.status(500).json({ error: 'config.json could not be written' });
        }
        logConfig.info(`Wrote config.json: ${configFilePath}`);
      } else {
        // At the next start this file would mean "not configured"
        logConfig.warn('config.json not written: no CMS URL known');
      }
    }

    // Takes effect in the page at its next load
    currentPwaConfig = changed;
    if (cmsUrl) newCmsAddress = '';
    if (newCmsId) store = initContentStore(newCmsId);
    logConfig.info('POST /config merged pwaConfig keys:', Object.keys(currentPwaConfig).join(', '));

    res.json({ ok: true });
  });

  // ─── GET /system/hardware — GPU detection + memory tuning ────
  // Used by Chromium's launch-kiosk.sh to get GPU flags and memory config
  // from the shared Node.js module instead of duplicating in bash.
  app.get('/system/hardware', (_req, res) => {
    const config = getHardwareConfig({ gpuPreference: _req.query.gpu });
    res.json(config);
  });

  // ─── GET /system/lan-ip — return this machine's LAN IPv4 ────
  app.get('/system/lan-ip', (_req, res) => {
    const ip = getLanIp();
    if (ip) {
      res.json({ ip });
    } else {
      res.status(404).json({ error: 'No LAN IP detected' });
    }
  });

  // ─── GET /system/discover-lead — mDNS browse for sync lead ────
  app.get('/system/discover-lead', async (req, res) => {
    const { syncGroupId } = req.query;
    if (!syncGroupId) return res.status(400).json({ error: 'syncGroupId is required' });

    // The page only asks as a follower. Browsers send this header, so a look from the command line changes nothing
    if (req.headers['sec-fetch-site']) announcement.stop();

    const result = await discoverSyncLead({ syncGroupId: String(syncGroupId), cmsUrl: currentPwaConfig?.cmsUrl, timeout: 10000 });
    if (result) {
      res.json(result);
    } else {
      res.status(404).json({ error: 'Lead not found via mDNS' });
    }
  });

  // ─── POST /system/advertise-sync — start mDNS advertisement at runtime ────
  app.post('/system/advertise-sync', express.json(), (req, res) => {
    const { syncGroupId, port, displayId } = req.body || {};
    if (!syncGroupId) return res.status(400).json({ error: 'syncGroupId is required' });

    const advertPort = port || 8765;
    announcement.start({ port: advertPort, syncGroupId, displayId, cmsUrl: currentPwaConfig?.cmsUrl });
    res.json({ ok: true, syncGroupId, port: advertPort });
  });

  // ─── XMDS SOAP Proxy ──────────────────────────────────────────────
  app.all('/xmds-proxy', async (req, res) => {
    let xmdsUrl = '';
    try {
      const cmsUrl = req.query.cms;
      if (!cmsUrl) return res.status(400).json({ error: 'Missing cms parameter' });

      const origin = httpOrigin(cmsUrl);
      if (!origin) return res.status(400).json({ error: 'Invalid cms parameter' });
      // Not known yet when only the browser remembers the CMS (webOS)
      const configured = currentPwaConfig?.cmsUrl;
      const isConfigured = Boolean(configured) && origin === httpOrigin(configured);
      if (configured && !isConfigured && origin !== httpOrigin(newCmsAddress)) {
        logProxy.warn(`Refused XMDS call to ${origin}: not the configured CMS`);
        return res.status(403).json({ error: 'Not the configured CMS' });
      }

      const queryParams = new URLSearchParams(req.query);
      queryParams.delete('cms');
      const queryString = queryParams.toString();
      xmdsUrl = `${cmsUrl}/xmds.php${queryString ? '?' + queryString : ''}`;

      logProxy.info(`${req.method} ${redactUrl(xmdsUrl)}`);

      const headers = {
        'Content-Type': req.headers['content-type'] || 'text/xml; charset=utf-8',
        'User-Agent': `XiboPlayer/${appVersion}`,
      };
      headers[FORWARDED_HEADER] = '1';
      if (req.headers['soapaction']) headers['SOAPAction'] = req.headers['soapaction'];

      const response = await outgoing.fetch(xmdsUrl, {
        method: req.method,
        headers,
        body: req.method !== 'GET' && req.body ? req.body : undefined,
        signal: AbortSignal.timeout(30000),
      });

      const contentType = response.headers.get('content-type');
      if (contentType) res.setHeader('Content-Type', contentType);
      res.setHeader('Access-Control-Allow-Origin', '*');
      const responseText = await response.text();
      if (isConfigured) rememberRegistration(responseText);
      res.status(response.status).send(responseText);
      logProxy.info(`${response.status} (${responseText.length} bytes)`);
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError') {
        logProxy.error('XMDS timeout (30s):', redactUrl(xmdsUrl));
        return res.status(504).json({ error: 'Gateway Timeout', message: 'CMS did not respond within 30s' });
      }
      logProxy.error('Error:', error.message);
      res.status(500).json({ error: 'Proxy error', message: error.message });
    }
  });


  // ─── ContentStore initialization ──────────────────────────────────
  // Namespace by CMS ID when available: cache/{cmsId}/media/
  // Falls back to flat media/ for backward compat when no cmsId.
  let store = null;
  function initContentStore(cmsId) {
    if (!dataDir) return null;
    if (!cmsId) {
      logProxy.debug('ContentStore deferred: no CMS configured yet');
      return null;
    }
    const storeDir = path.join(dataDir, 'cache', cmsId, 'media');
    const s = new ContentStore(storeDir);
    s.init();
    logProxy.info(`ContentStore enabled: ${storeDir}`);
    return s;
  }

  const initialCmsId = pwaConfig?.cmsId || (pwaConfig?.cmsUrl ? computeCmsId(pwaConfig.cmsUrl) : null);
  store = initContentStore(initialCmsId);

  // ─── Quit ────────────────────────────────────────────────────────
  // Allow the PWA to request a clean shutdown (Ctrl+Q in Chromium kiosk).
  // The server exits, which triggers launch-kiosk.sh cleanup → kills browser.
  app.post('/quit', (_req, res) => {
    logServer.info('Quit requested — shutting down');
    res.json({ ok: true });
    setTimeout(() => process.exit(0), 100);
  });

  // ─── Page heartbeat ──────────────────────────────────────────────
  // Sent by the player page every 30 s. The Chromium launcher watches for it
  // on the HTTP server; nothing is logged, on purpose.
  app.post('/heartbeat', (_req, res) => res.status(204).end());

  // ─── Commands of the CMS ─────────────────────────────────────────
  // The page names a command by its text. Only those in the last registration
  // answer of the CMS, or in a layout that this server got from it, are run or
  // sent, exactly as the CMS wrote them.
  let cmsCommands = new Set();
  // The CMS that the configured one sends its players to: /xmds-proxy lets the
  // player register there before it moves.
  let newCmsAddress = '';
  function rememberRegistration(answer) {
    cmsCommands = readCommands(answer) ?? cmsCommands;
    newCmsAddress = readNewCmsAddress(answer) ?? newCmsAddress;
  }

  function readCommandsOfLayout(layoutId) {
    const xlf = /^\d+$/.test(layoutId) && readCmsFile(`${STORE_PREFIX}/layouts/${layoutId}`);
    return xlf ? readLayoutCommands(xlf) : [];
  }

  /** @returns {string|undefined} the CMS's own text of the command, undefined if it sent no such command */
  function findCmsCommand({ commandString, layoutId } = {}) {
    if (typeof commandString !== 'string') return undefined;
    const asked = normalizeCommand(commandString);
    const isAsked = (command) => command === asked;
    return [...cmsCommands].find(isAsked) ?? [...readCommandsOfLayout(layoutId)].find(isAsked);
  }

  // ─── Shell Command Execution (#202) ─────────────────────────────
  // Execute native shell commands from CMS (widget/display commands).
  // Gated by allowShellCommands option (default: false).
  // Used by Chromium kiosk (no IPC); Electron prefers its own IPC path.
  app.post('/shell-command', express.json(), async (req, res) => {
    if (!allowShellCommands) {
      logServer.warn('Shell command rejected (allowShellCommands: false)');
      return res.json({ success: false, reason: 'Shell commands disabled' });
    }
    const command = findCmsCommand(req.body);
    if (command === undefined) {
      logServer.warn('Shell command refused: not one the CMS has sent');
      return res.status(403).json({ success: false, reason: 'Not a command from the CMS' });
    }
    const { cmd, reason } = parseCommand(command);
    if (!cmd) return res.json({ success: false, reason });

    const label = commandLabel(cmd);
    logServer.info('[Shell] Executing:', label);
    try {
      const { stdout, stderr } = await execPromise(cmd, { timeout: 30000 });
      logServer.info('[Shell] OK:', label);
      res.json({ success: true, stdout: stdout.trim(), stderr: stderr.trim() });
    } catch (error) {
      logServer.error('[Shell] Failed:', label, error.signal || `exit code ${error.code}`);
      res.json({ success: false, reason: error.message });
    }
  });

  // ─── HTTP commands ────────────────────────────────────────────────
  // CMS commands of the form "http|address|type|options" go to devices, mostly
  // on the local network, that a page cannot reach because of CORS.
  app.post('/http-command', async (req, res) => {
    const command = findCmsCommand(req.body);
    if (!command?.startsWith('http|')) {
      logServer.warn('HTTP command refused: not one the CMS has sent');
      return res.status(403).json({ error: 'Not a command from the CMS' });
    }
    let request;
    try {
      request = parseHttpCommand(command);
    } catch (_) {
      return res.status(400).json({ error: 'The command cannot be read' });
    }
    const { url, method, headers, body } = request;
    headers.set(FORWARDED_HEADER, '1');
    const label = `${method} ${url.origin}`; // the rest can hold keys
    try {
      const response = await outgoing.fetch(url, { method, headers, body, signal: AbortSignal.timeout(HTTP_COMMAND_TIMEOUT_MS) });
      const start = await readStart(response, HTTP_COMMAND_ANSWER_LIMIT);
      logServer.info(`HTTP command: ${label} → ${response.status}`);
      res.json({ status: response.status, ...start });
    } catch (err) {
      const timedOut = err.name === 'TimeoutError' || err.name === 'AbortError';
      const reason = timedOut ? 'timeout' : err.cause?.code || 'failed';
      logServer.warn(`HTTP command: ${label} → ${reason}`);
      res.status(timedOut ? 504 : 502).json({ error: `The device did not answer (${reason})` });
    }
  });

  // ─── Data Connectors ─────────────────────────────────────────────
  /** Content of a stored file, if this server got it from the CMS */
  function readCmsFile(storeKey) {
    const file = store?.getMetadata(storeKey)?.fromCms ? store.getPath(storeKey) : null;
    return file ? fs.readFileSync(file, 'utf8') : null;
  }
  registerConnectorRelay(app, (name) => readCmsFile(`${STORE_PREFIX}/dependencies/${name}`), outgoing.fetch, logServer);

  // ─── Auth Token ──────────────────────────────────────────────────
  // Store JWT token server-side so cache-through can inject it into CMS
  // requests without passing tokens through URLs.
  app.post('/auth-token', express.json(), (req, res) => {
    _bearerToken = req.body.token || null;
    logProxy.info('Auth token', _bearerToken ? 'set' : 'cleared');
    res.json({ success: true });
  });

  // ─── Console Log Forwarding ──────────────────────────────────────
  // Receive batched log entries from the PWA renderer and write them to
  // stdout. Controlled by debug.consoleLogs in config.json.
  // journald or shell redirect captures the output.
  const _consoleLogsEnabled = !!currentPwaConfig?.debug?.consoleLogs;
  if (_consoleLogsEnabled) logProxy.info('Console log forwarding enabled');

  app.post('/debug/log', (req, res) => {
    if (!_consoleLogsEnabled) return res.status(204).end();
    const entries = Array.isArray(req.body) ? req.body : [req.body];
    for (const { level, name, message } of entries) {
      const tag = level === 'error' ? '[R ERROR]' : level === 'warning' ? '[R WARN]' : '[R]';
      console.log(`${tag} [${name}] ${message}`);
    }
    res.status(204).end();
  });

  // ─── Interactive Control (XIC) HTTP API ─────────────────────────────
  // Handles XHR from xibo-interactive-control.js in widget iframes.
  // Used by Electron/Chromium where there is no Service Worker to intercept.
  // The icHandler callbacks are provided by the platform layer (e.g. Electron main.js).
  if (icHandler) {
    const logIc = createLogger('XIC', 'INFO');

    /** Create an IC POST route handler with uniform try/catch + respond pattern. */
    function makeIcRoute(handlerKey, extractArgs, logFn) {
      return async (req, res) => {
        try {
          const args = extractArgs(req.body || {});
          logFn(...args);
          if (icHandler[handlerKey]) await icHandler[handlerKey](...args);
          res.json({ ok: true });
        } catch (e) {
          res.status(500).json({ error: e.message });
        }
      };
    }

    app.get('/info', async (_req, res) => {
      try {
        const info = icHandler.getInfo ? await icHandler.getInfo() : { playerType: 'proxy' };
        res.json(info);
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });

    app.post('/trigger', makeIcRoute(
      'handleTrigger',
      ({ id, trigger }) => [id, trigger],
      (id, trigger) => logIc.info(`/trigger: widget=${id} trigger=${trigger}`),
    ));

    app.post('/duration/expire', makeIcRoute(
      'handleExpire',
      ({ id }) => [id],
      (id) => logIc.info(`/duration/expire: widget=${id}`),
    ));

    app.post('/duration/extend', makeIcRoute(
      'handleExtend',
      ({ id, duration }) => [id, parseInt(duration)],
      (id, duration) => logIc.info(`/duration/extend: widget=${id} +${duration}s`),
    ));

    app.post('/duration/set', makeIcRoute(
      'handleSetDuration',
      ({ id, duration }) => [id, parseInt(duration)],
      (id, duration) => logIc.info(`/duration/set: widget=${id} duration=${duration}s`),
    ));

    app.post('/fault', makeIcRoute(
      'handleFault',
      ({ code, reason, key, ttl }) => [code, reason, key, ttl],
      (code, reason) => logIc.warn(`/fault: code=${code} reason=${reason}`),
    ));

    app.get('/realtime', async (req, res) => {
      const dataKey = req.query.dataKey;
      if (!dataKey) return res.status(400).json({ error: 'Missing dataKey' });
      try {
        if (!icHandler.getRealtimeData) return res.status(503).json({ error: 'No realtime handler' });
        const data = await icHandler.getRealtimeData(dataKey);
        if (data === null || data === undefined) {
          return res.status(404).json({ error: `No data for key: ${dataKey}` });
        }
        res.json(typeof data === 'string' ? JSON.parse(data) : data);
      } catch (e) {
        res.status(500).json({ error: e.message });
      }
    });

    logIc.info('IC HTTP API routes registered');
  }

  /**
   * In a CSS file for a web player, the CMS replaces each file name with a
   * signed link to itself, which expires. Put the names back: the player has
   * those files, so they also work offline.
   */
  function restoreCssNames(css) {
    return css.replace(/url\('[^')]*\/xmds\.php\?file=([^&')]+)[^')]*'\)/g, "url('$1')");
  }

  /** True when the store holds something else than the player is asking for. */
  function isOtherVersion(req, storeKey, info) {
    const md5 = req.headers['x-store-md5'];
    if (md5 && md5.toLowerCase() !== info.metadata?.md5?.toLowerCase()) return true;

    // Chunks of different sizes cannot be combined into one file
    const chunkSize = parseInt(req.headers['x-store-chunk-size'], 10);
    const storedSize = info.metadata?.chunkSize;
    return !!(info.chunked && chunkSize && storedSize && chunkSize !== storedSize
      && store.missingChunks(storeKey).length > 0);
  }

  // Files that did not match the MD5 of the CMS: when to ask for them again.
  // One immediate retry, then 10 minutes, doubled every time up to 6 hours.
  const damaged = new Map(); // storeKey → { md5, count, retryAt }
  function noteDamaged(storeKey, md5) {
    const before = damaged.get(storeKey);
    const count = before?.md5 === md5 ? before.count + 1 : 1;
    const minutes = count === 1 ? 0 : Math.min(10 * 2 ** (count - 2), 360);
    damaged.set(storeKey, { md5, count, retryAt: Date.now() + minutes * 60000 });
    logFile.error(`Damaged: ${storeKey} does not match the MD5 of the CMS${minutes ? `, next try in ${minutes} min` : ''}`);
  }

  /**
   * The CMS cannot deliver a file now: answer with the stored copy, whatever
   * its version. Returns false if there is none.
   */
  function serveStale(req, res, storeKey, reason) {
    const stale = !res.headersSent && store?.getMetadata(storeKey);
    if (!stale) return false;
    const ageMin = Math.round((Date.now() - (stale.createdAt || 0)) / 60000);
    logFile.warn(`Serving stale cache for ${storeKey} (${ageMin}min old, ${reason})`);
    res.setHeader('X-Stale-Cache', `${ageMin}min`);
    serveFromStore(req, res, storeKey);
    return true;
  }

  /** Content type by file name, for files that come without one. Express knows the names. */
  function typeByName(res, storeKey) {
    if (storeKey.startsWith(`${STORE_PREFIX}/layouts/`)) return 'application/xml';
    const type = res.type(path.extname(storeKey)).get('Content-Type');
    res.removeHeader('Content-Type');
    return type;
  }

  // ─── Cache-through helper ─────────────────────────────────────────
  // Serve from store on hit. On miss, fetch from CMS and tee-stream to
  // disk + client simultaneously — zero buffering.
  //
  // Chunk metadata is passed via custom X-Store-* headers from DownloadTask:
  //   X-Store-Chunk-Index, X-Store-Num-Chunks, X-Store-Chunk-Size, X-Store-MD5
  function cacheThrough(req, res, storeKey, cmsPath, options) {
    serveOrFetch(req, res, storeKey, cmsPath, options).catch((err) => {
      logFile.error(`Failed: ${storeKey} — ${err.message}`);
      failTransfer(res, 'Internal error');
    });
  }

  async function serveOrFetch(req, res, storeKey, cmsPath, { ttl = Infinity } = {}) {
    // 1. Store hit → serve from disk (with optional TTL check)
    if (store) {
      let info;
      try { info = store.has(storeKey); } catch (_) {}
      if (info?.exists && isOtherVersion(req, storeKey, info)) {
        logFile.info(`Changed on the CMS: ${storeKey}`);
        // Fall through to CMS fetch (replaces the stored file)
      } else if (info?.exists) {
        // Incomplete chunked files: serve available chunks from store.
        // The download manager is already fetching missing chunks — opening
        // a new CMS stream creates duplicate downloads competing for bandwidth (#283).
        // serveFromStore handles Range requests over available chunks, so the
        // browser can start playback once chunk 0 + last chunk arrive (MP4 moov).
        const incomplete = info.chunked && store.missingChunks(storeKey).length > 0;
        if (incomplete) {
          // Download pipeline requests (X-Store-Chunk-Index header) must fall
          // through to CMS to fetch the actual missing chunk bytes.
          // Browser playback requests (no chunk header) serve from available
          // chunks to avoid duplicate CMS streams (#283).
          const isChunkDownload = req.headers['x-store-chunk-index'] !== undefined;
          if (!isChunkDownload) {
            logFile.info(`Incomplete chunked file: ${storeKey} — serving available chunks (${store.missingChunks(storeKey).length} missing)`);
            return serveFromStore(req, res, storeKey);
          }
          // else: fall through to CMS fetch for chunk download
        } else if (ttl !== Infinity && info.metadata?.createdAt) {
          const ageMs = Date.now() - info.metadata.createdAt;
          if (ageMs > ttl * 1000) {
            logFile.info(`TTL expired: ${storeKey} (${Math.round(ageMs / 1000)}s > ${ttl}s)`);
            // Fall through to CMS fetch (will overwrite stored file)
          } else {
            return serveFromStore(req, res, storeKey);
          }
        } else {
          return serveFromStore(req, res, storeKey);
        }
      }
    }

    // 2. Store miss → fetch from CMS
    const cmsUrl = currentPwaConfig?.cmsUrl;
    if (!cmsUrl) return res.status(502).json({ error: 'CMS URL not configured' });

    const wantedMd5 = req.headers['x-store-md5']?.trim().toLowerCase();
    const failed = damaged.get(storeKey);
    if (wantedMd5 && failed?.md5 === wantedMd5 && Date.now() < failed.retryAt) {
      if (serveStale(req, res, storeKey, 'the new version arrived damaged')) return;
      return res.status(503).json({ error: 'The file arrived damaged, waiting before the next try' });
    }

    // Without HTTP downloads on the CMS, the page says what to ask GetFile for
    let soapFile = null;
    if (req.headers['x-cms-get-file']) {
      try {
        soapFile = parseGetFileHeader(req.headers['x-cms-get-file']);
      } catch (_) {
        return res.status(400).json({ error: 'Invalid X-Cms-Get-File header' });
      }
    }

    // Use direct CMS download URL if provided (XMDS signed URLs)
    const directUrl = req.headers['x-cms-download-url'];
    const fullUrl = directUrl || `${cmsUrl}${cmsPath}`;
    logFile.info(`Cache miss: ${storeKey} → ${soapFile ? `GetFile ${soapFile.type}/${soapFile.id}` : `GET ${redactUrl(fullUrl)}`}`);

    const headers = { 'User-Agent': `XiboPlayer/${appVersion}` };
    headers[FORWARDED_HEADER] = '1';
    // The CMS can name another server (a CDN): the token is not for that one
    if (_bearerToken && httpOrigin(fullUrl) === httpOrigin(cmsUrl)) headers['Authorization'] = `Bearer ${_bearerToken}`;
    if (req.headers.range) {
      headers['Range'] = req.headers.range;
      logFile.info(`Range: ${req.headers.range}`);
    }

    // Time for the CMS to start answering: 30s, plus 1s per MB for large chunks.
    // After that only a pause of downloadIdleMs ends the download.
    const chunkSize = parseInt(req.headers['x-store-chunk-size'], 10) || 0;
    const timeoutMs = 30000 + Math.ceil(chunkSize / (1024 * 1024)) * 1000;

    const idle = createIdleAbort(timeoutMs, downloadIdleMs, () => res.writableNeedDrain);
    try {
      const response = soapFile
        ? await fetchXmdsFile(currentPwaConfig, soapFile, parseRange(req.headers.range, soapFile.size) || null, {
          headers: { 'User-Agent': headers['User-Agent'], [FORWARDED_HEADER]: '1' },
          signal: idle.signal,
          onData: idle.touch,
          contentType: typeByName(res, storeKey),
          fetch: outgoing.fetch,
        })
        : await outgoing.fetch(fullUrl, { headers, signal: idle.signal });
      idle.stop();

      if (!response.ok && response.status !== 206) {
        logFile.warn(`CMS ${response.status} for ${storeKey}`);
        if (serveStale(req, res, storeKey, `CMS returned ${response.status}`)) return;
        return res.status(response.status).end();
      }

      // A CMS that ignores Range sends the whole file, which is stored as such
      const part = sentPart(response);
      const isWhole = !part || (part.start === 0 && part.end === part.total - 1);
      const askedChunk = req.headers['x-store-chunk-index'];
      const chunkIndex = part && askedChunk !== undefined ? parseInt(askedChunk, 10) : undefined;
      if (chunkIndex !== undefined) {
        const asked = parseRange(req.headers.range, part.total);
        if (part.start !== asked?.start || part.end !== asked?.end) {
          logFile.warn(`CMS sent another part of ${storeKey} than chunk ${chunkIndex}: ${response.headers.get('content-range')}`);
          response.body?.cancel();
          return res.status(502).json({ error: 'The CMS sent another part of the file' });
        }
      }

      // Forward response headers
      res.status(response.status);
      response.headers.forEach((value, key) => {
        if (!SKIP_HEADERS.includes(key.toLowerCase())) {
          res.setHeader(key, value);
        }
      });
      const upstreamLength = response.headers.get('content-length');
      const wasCompressed = response.headers.get('content-encoding');
      if (upstreamLength && !wasCompressed) res.setHeader('Content-Length', upstreamLength);
      res.setHeader('Access-Control-Allow-Origin', '*');

      if (!response.body) { res.end(); return; }

      // The CMS delivers: drop chunks that cannot be part of the new file.
      // A whole file is replaced in one step when the new one is complete.
      if (store) {
        const old = store.has(storeKey);
        const chunks = old.chunked || chunkIndex !== undefined;
        if (old.exists && chunks && isOtherVersion(req, storeKey, old)) store.delete(storeKey);
      }

      idle.touch();
      let fetchStream;
      let isRestoredCss = false;
      if (isWhole && chunkIndex === undefined && /\.css$/i.test(storeKey)) {
        const sent = await response.text();
        const css = restoreCssNames(sent);
        isRestoredCss = css !== sent;
        res.removeHeader('Content-Length');
        fetchStream = Readable.from([Buffer.from(css)]);
      } else {
        fetchStream = Readable.fromWeb(response.body);
      }
      fetchStream.on('data', idle.touch);
      fetchStream.on('close', idle.stop);

      if (store && (isWhole || chunkIndex !== undefined)) {
        // Read chunk metadata from custom headers (set by DownloadTask)
        const contentType = response.headers.get('content-type') || 'application/octet-stream';
        const meta = {
          contentType, md5: wantedMd5 || null, fromCms: isNamedCmsFile(storeKey, { cmsUrl, directUrl, soapFile }),
        };

        if (chunkIndex !== undefined) {
          meta.chunked = true;
          if (req.headers['x-store-num-chunks']) meta.numChunks = parseInt(req.headers['x-store-num-chunks']);
          meta.chunkSize = chunkSize;
          meta.size = part.total;
        }

        const writeHandle = store.createTempWrite(
          storeKey, chunkIndex !== undefined ? chunkIndex : null
        );

        if (!writeHandle) {
          // Another request is already writing this chunk — stream to client only, skip disk.
          // The in-flight write will persist the data; we just forward CMS bytes to the client.
          logFile.info(`Write locked: ${storeKey}${chunkIndex !== undefined ? ` chunk ${chunkIndex}` : ''} — streaming to client only`);
          fetchStream.pipe(res);
          fetchStream.on('error', (err) => {
            logFile.error('Stream error:', err.message);
            failTransfer(res, 'Stream error');
          });
        } else {
          const { writeStream, commit, abort } = writeHandle;

          let bytesWritten = 0;
          let aborted = false;
          // The last piece is sent after the commit, so that a client which has
          // the whole file also finds it in the store.
          let lastPiece = null;
          // Chunks are checked together, after the last one
          const hash = chunkIndex === undefined ? createHash('md5') : null;
          const refuseDamaged = () => {
            noteDamaged(storeKey, wantedMd5);
            abort();
            failTransfer(res, 'The file arrived damaged');
          };
          const finish = () => {
            if (wantedMd5 && !store.missingChunks(storeKey).length) damaged.delete(storeKey);
            res.end(lastPiece ?? undefined);
            logFile.info(`${response.status} (${bytesWritten} bytes)`);
          };

          writeStream.on('error', (err) => {
            if (aborted) return;
            logStore.error('Write stream error:', err.message);
            aborted = true;
            fetchStream.destroy();
            abort();
            failTransfer(res, 'Cannot store the file');
          });

          req.on('close', () => {
            if (!res.writableFinished) {
              aborted = true;
              fetchStream.destroy();
              writeStream.destroy();
              abort();
            }
          });

          fetchStream.on('data', (chunk) => {
            if (aborted) return;
            bytesWritten += chunk.length;
            hash?.update(chunk);
            writeStream.write(chunk);
            if (lastPiece) res.write(lastPiece);
            lastPiece = chunk;
          });

          fetchStream.on('end', () => {
            if (aborted) return;
            writeStream.end((writeError) => {
              if (aborted || writeError) return; // handled in 'error' above
              try {
                if (chunkIndex === undefined) meta.size = bytesWritten;
                if (hash) {
                  const md5 = hash.digest('hex');
                  // The CMS gives the MD5 of the CSS before its links. Quotes can
                  // differ after restoring the names, so the MD5 only says which version it is.
                  if (wantedMd5 && md5 !== wantedMd5 && !isRestoredCss) return refuseDamaged();
                  meta.md5 = isRestoredCss && wantedMd5 ? wantedMd5 : md5;
                }
                commit(meta);
                logStore.info(`Stored${chunkIndex !== undefined ? ` chunk ${chunkIndex}` : ''}: ${storeKey} (${bytesWritten} bytes)`);
              } catch (err) {
                logStore.error('Commit error:', err.message);
                return failTransfer(res, 'Cannot store the file');
              }
              if (hash || !wantedMd5 || store.missingChunks(storeKey).length > 0) return finish();
              store.hashChunks(storeKey).then((md5) => {
                if (md5 === wantedMd5) return finish();
                store.delete(storeKey);
                refuseDamaged();
              }).catch((err) => {
                logStore.error(`Cannot check ${storeKey}: ${err.message}`);
                failTransfer(res, 'Cannot check the file');
              });
            });
          });

          fetchStream.on('error', (err) => {
            logFile.error('Stream error:', err.message);
            writeStream.destroy();
            abort();
            failTransfer(res, 'Stream error');
          });
        }
      } else {
        // No store, or a part that is not a chunk — stream directly to client
        fetchStream.pipe(res);
        fetchStream.on('error', (err) => {
          logFile.error('Stream error:', err.message);
          failTransfer(res, 'Stream error');
        });
        logFile.info(`${response.status} streaming (not stored)`);
      }
    } catch (error) {
      idle.stop();
      const isTimeout = error.name === 'TimeoutError' || error.name === 'AbortError';
      if (isTimeout) {
        logFile.warn(`CMS timeout (${Math.round(timeoutMs / 1000)}s): ${storeKey}`);
      } else {
        logFile.warn(`CMS fetch failed: ${storeKey} — ${error.message}`);
      }
      if (serveStale(req, res, storeKey, 'CMS unreachable')) return;
      if (!res.headersSent) {
        const status = isTimeout ? 504 : 502;
        const msg = isTimeout ? 'CMS did not respond within 30s' : error.message;
        res.status(status).json({ error: isTimeout ? 'Gateway Timeout' : 'CMS fetch failed', message: msg });
      }
    }
  }

  // ─── serveFromStore — shared serving logic ──────────────────────────
  /**
   * Serve a file from ContentStore with Range support, CORS headers, and
   * chunked file assembly. Used by mirror routes and /store/* routes.
   */
  function serveFromStore(req, res, storeKey) {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });
    // Client disconnected before we got here — nothing to serve.
    // Prevents ERR_STREAM_UNABLE_TO_PIPE from pipelineImpl's sync pre-flight.
    if (res.destroyed || res.writableEnded) return;

    let info;
    try {
      info = store.has(storeKey);
    } catch (err) {
      logStore.error(`GET lookup error for ${storeKey}:`, err.message);
      return res.status(500).end();
    }
    if (!info.exists) return res.status(404).end();

    const meta = info.metadata || {};
    const contentType = meta.contentType || 'application/octet-stream';

    if (info.chunked) {
      return serveChunkedFile(req, res, store, storeKey, meta, contentType);
    }

    const filePath = store.getPath(storeKey);
    if (!filePath) return res.status(404).end();

    const part = startFileAnswer(req, res, fs.statSync(filePath).size, contentType);
    if (!part) return;
    try {
      // An empty file has no last byte to name
      pipeline(store.getReadStream(storeKey, part.end >= part.start ? part : undefined), res, (err) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          logStore.error(`Stream error serving ${storeKey}: ${err.message}`);
        }
      });
    } catch (err) {
      if (err.code !== 'ERR_STREAM_UNABLE_TO_PIPE' && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
        logStore.error(`Pipe setup error for ${storeKey}: ${err.message}`);
      }
      // Client disconnected between guard and pipeline — silently drop.
    }
  }

  // ─── Cache-through Mirror Routes ────────────────────────────────────
  // Serve from store on hit, fetch from CMS on miss. Same URL paths as CMS.

  // Strip leading slash for store key: ${PLAYER_API} → STORE_PREFIX
  const STORE_PREFIX = PLAYER_API.slice(1);

  // HEAD helper — check store existence (used for all mirror routes)
  function headFromStore(req, res, storeKey, defaultContentType) {
    if (!store) return res.status(501).end();
    try {
      const info = store.has(storeKey);
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (!info.exists) return res.status(204).end();
      const meta = info.metadata || {};
      const incomplete = info.chunked && store.missingChunks(storeKey).length > 0;
      res.setHeader('Content-Length', meta.size || 0);
      res.setHeader('Content-Type', meta.contentType || defaultContentType);
      res.setHeader('Accept-Ranges', 'bytes');
      if (incomplete) res.setHeader('X-Store-Complete', 'false');
      res.status(200).end();
    } catch (err) {
      logStore.error(`HEAD error for ${storeKey}:`, err.message);
      res.status(500).end();
    }
  }

  // Media by storedAs filename: {PLAYER_API}/media/file/{storedAs}
  // Primary route — widget HTML references media by storedAs (e.g. 42_abc123.jpg)
  app.get(`${PLAYER_API}/media/file/{*storedAs}`, (req, res) => {
    const storedAs = [req.params.storedAs].flat().pop();
    const key = `${STORE_PREFIX}/media/file/${storedAs}`;
    cacheThrough(req, res, key, `${PLAYER_API}/media/file/${storedAs}`);
  });
  app.head(`${PLAYER_API}/media/file/{*storedAs}`, (req, res) => {
    const storedAs = [req.params.storedAs].flat().pop();
    headFromStore(req, res, `${STORE_PREFIX}/media/file/${storedAs}`, 'application/octet-stream');
  });

  registerHtmlPackages(app, { getStore: () => store, storeKey: (storedAs) => `${STORE_PREFIX}/media/file/${storedAs}`, startFileAnswer, log: logStore });

  // Media by numeric ID (legacy): {PLAYER_API}/media/:id
  app.get(`${PLAYER_API}/media/:id`, (req, res) => {
    const key = `${STORE_PREFIX}/media/${req.params.id}`;
    cacheThrough(req, res, key, `${PLAYER_API}/media/${req.params.id}`);
  });
  app.head(`${PLAYER_API}/media/:id`, (req, res) => {
    headFromStore(req, res, `${STORE_PREFIX}/media/${req.params.id}`, 'application/octet-stream');
  });

  // Layouts: {PLAYER_API}/layouts/:id
  app.get(`${PLAYER_API}/layouts/:id`, (req, res) => {
    const key = `${STORE_PREFIX}/layouts/${req.params.id}`;
    cacheThrough(req, res, key, `${PLAYER_API}/layouts/${req.params.id}`);
  });
  app.head(`${PLAYER_API}/layouts/:id`, (req, res) => {
    headFromStore(req, res, `${STORE_PREFIX}/layouts/${req.params.id}`, 'application/xml');
  });

  // Widgets: {PLAYER_API}/widgets/:layoutId/:regionId/:mediaId
  app.get(`${PLAYER_API}/widgets/:layoutId/:regionId/:mediaId`, (req, res) => {
    const { layoutId, regionId, mediaId } = req.params;
    const key = `${STORE_PREFIX}/widgets/${layoutId}/${regionId}/${mediaId}`;
    cacheThrough(req, res, key, `${PLAYER_API}/widgets/${layoutId}/${regionId}/${mediaId}`);
  });
  app.head(`${PLAYER_API}/widgets/:layoutId/:regionId/:mediaId`, (req, res) => {
    const key = `${STORE_PREFIX}/widgets/${req.params.layoutId}/${req.params.regionId}/${req.params.mediaId}`;
    headFromStore(req, res, key, 'text/html');
  });

  // Dependencies: {PLAYER_API}/dependencies/*
  // XMDS downloads store dependencies as media (type=M) under media/file/.
  // Fall back to media/file/{filename} when dependencies/{filename} is missing.
  app.get(`${PLAYER_API}/dependencies/{*splat}`, (req, res) => {
    const filename = decodeURIComponent([req.params.splat].flat().pop());
    const key = `${STORE_PREFIX}/dependencies/${filename}`;
    const mediaKey = `${STORE_PREFIX}/media/file/${filename}`;
    // Try dependencies/ first; if not in store, try media/file/ (XMDS path)
    if (store) {
      try {
        const info = store.has(key);
        if (!info?.exists) {
          const mediaInfo = store.has(mediaKey);
          if (mediaInfo?.exists && !isOtherVersion(req, mediaKey, mediaInfo)) {
            logFile.info(`Dependencies fallback: ${key} → ${mediaKey}`);
            return serveFromStore(req, res, mediaKey);
          }
        }
      } catch (_) {}
    }
    cacheThrough(req, res, key, `${PLAYER_API}/dependencies/${filename}`);
  });
  app.head(`${PLAYER_API}/dependencies/{*splat}`, (req, res) => {
    const filename = decodeURIComponent([req.params.splat].flat().pop());
    const depKey = `${STORE_PREFIX}/dependencies/${filename}`;
    const mediaKey = `${STORE_PREFIX}/media/file/${filename}`;
    // Fall back to media/file/ for HEAD too
    if (store) {
      try {
        const info = store.has(depKey);
        if (!info?.exists && store.has(mediaKey)?.exists) {
          return headFromStore(req, res, mediaKey, 'application/octet-stream');
        }
      } catch (_) {}
    }
    headFromStore(req, res, depKey, 'application/octet-stream');
  });

  // Datasets (widget data): {PLAYER_API}/datasets/:widgetId/data
  // Cached with TTL — data changes on XTR runs, but short-lived caching avoids
  // repeated CMS hits during the same layout cycle. Auth injected by cacheThrough.
  app.get(`${PLAYER_API}/datasets/:widgetId/data`, (req, res) => {
    const widgetId = req.params.widgetId;
    const key = `${STORE_PREFIX}/datasets/${widgetId}/data`;
    const ttl = parseInt(req.headers['x-cache-ttl']) || 300;
    cacheThrough(req, res, key, `${PLAYER_API}/datasets/${widgetId}/data`, { ttl });
  });

  // ─── Stream Proxy (CORS bypass for HLS/external streams) ──────────
  // Electron injects CORS headers at the session level, but Chromium
  // has no such mechanism. Proxy external stream URLs server-side so
  // HLS.js inside CMS widget iframes can fetch m3u8/ts without CORS.
  const logStream = createLogger('StreamProxy', 'INFO');
  app.get('/stream-proxy', async (req, res) => {
    const { url } = req.query;
    if (!url || !httpOrigin(url)) {
      return res.status(400).json({ error: 'Missing or invalid url parameter' });
    }
    try {
      const headers = { 'User-Agent': req.headers['user-agent'] || 'XiboPlayer/1.0', [FORWARDED_HEADER]: '1' };
      if (req.headers.range) headers.Range = req.headers.range;
      const { response, url: finalUrl } = await openStream(url, headers, outgoing);
      if (response.statusCode !== 200 && response.statusCode !== 206) {
        response.destroy();
        logStream.warn(`${response.statusCode} ${url}`);
        return res.status(response.statusCode).end();
      }
      const contentType = streamType(response.headers['content-type'], finalUrl);
      if (!contentType) {
        response.destroy();
        logStream.warn(`Not a media type (${response.headers['content-type']}): ${url}`);
        return res.status(415).json({ error: 'Not a media stream' });
      }
      res.setHeader('Content-Type', contentType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Access-Control-Allow-Origin', '*');

      // For m3u8 manifests, rewrite segment URLs to also go through the proxy
      if (/mpegurl/i.test(contentType) || finalUrl.pathname.endsWith('.m3u8')) {
        const text = await readText(response);
        const rewritten = rewritePlaylist(text, finalUrl, (address) => `/stream-proxy?url=${encodeURIComponent(address)}`);
        return res.send(rewritten);
      }

      // Binary segments — pipe directly
      const encoding = response.headers['content-encoding'];
      if (encoding) res.setHeader('Content-Encoding', encoding);
      res.status(response.statusCode);
      if (response.headers['content-range']) res.setHeader('Content-Range', response.headers['content-range']);
      pipeline(response, res, (err) => {
        if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
          logStream.error(`Stream error: ${err.message}`);
        }
      });
    } catch (err) {
      logStream.error(`Fetch failed: ${url} — ${err.message}`);
      res.status(err.code === 'FORBIDDEN_ADDRESS' ? 403 : 502).json({ error: err.message });
    }
  });

  // ─── CMS API Forward Proxy ─────────────────────────────────────────
  // Forward unmatched /api/* and /player/api/* requests to the CMS.
  // Specific mirror routes (media, widgets, dependencies) match first;
  // this catch-all handles health, auth, display mgmt, and CMS API (OAuth2).
  const logApi = createLogger('API-Proxy');
  app.all(['/api/{*splat}', `${PLAYER_API}/{*splat}`], async (req, res) => {
    const cmsUrl = currentPwaConfig?.cmsUrl;
    if (!cmsUrl) return res.status(502).json({ error: 'CMS URL not configured' });

    const targetUrl = `${cmsUrl}${req.originalUrl}`;
    const t0 = Date.now();
    const logPath = redactUrl(req.originalUrl);
    logApi.info(`${req.method} ${logPath} → ${redactUrl(targetUrl)}`);

    try {
      const fetchOptions = {
        method: req.method,
        headers: { ...req.headers, host: new URL(cmsUrl).host, [FORWARDED_HEADER]: '1' },
      };
      // Forward request body for POST/PUT
      if (['POST', 'PUT', 'PATCH'].includes(req.method) && req.body) {
        const ct = req.headers['content-type'] || '';
        if (ct.includes('urlencoded')) {
          fetchOptions.body = new URLSearchParams(req.body).toString();
        } else {
          fetchOptions.body = JSON.stringify(req.body);
        }
        fetchOptions.headers['content-type'] = ct || 'application/json';
      }
      delete fetchOptions.headers['content-length'];

      fetchOptions.signal = AbortSignal.timeout(30000);
      const response = await outgoing.fetch(targetUrl, fetchOptions);
      logApi.info(`${req.method} ${logPath} ← ${response.status} (${Date.now() - t0}ms)`);

      // Forward response headers. fetch() has already unpacked the body, so the
      // encoding and the length of a compressed answer no longer apply.
      for (const [key, value] of response.headers) {
        if (!SKIP_HEADERS.includes(key.toLowerCase())) res.setHeader(key, value);
      }
      const length = response.headers.get('content-length');
      if (length && !response.headers.get('content-encoding')) res.setHeader('Content-Length', length);

      res.status(response.status);
      if (req.method === 'POST' && req.path === `${PLAYER_API}/displays`) {
        const text = await response.text();
        rememberRegistration(text);
        return res.send(text);
      }
      if (response.body) {
        pipeline(Readable.fromWeb(response.body), res, (err) => {
          if (err && err.code !== 'ERR_STREAM_PREMATURE_CLOSE') logApi.error(`API answer broke off: ${logPath} — ${err.message}`);
        });
      } else {
        res.end();
      }
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        logApi.error(`API forward timeout (30s): ${logPath}`);
        return res.status(504).json({ error: 'Gateway Timeout', message: 'CMS did not respond within 30s' });
      }
      logApi.error(`Forward failed: ${err.message}`);
      res.status(502).json({ error: err.message });
    }
  });

  // ─── ContentStore — Missing chunks check ────────────────────────────
  // GET /store/missing-chunks/:type/* — return missing chunk indices for a file
  app.get('/store/missing-chunks/:type/{*splat}', (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });
    const key = `${req.params.type}/${[req.params.splat].flat().join('/')}`;
    const info = store.has(key);
    if (!info.exists || !info.chunked) return res.json({ missing: [], numChunks: 0 });
    const meta = info.metadata || {};
    res.json({ missing: store.missingChunks(key), numChunks: meta.numChunks || 0 });
  });

  // ─── ContentStore — Serve files (legacy + internal) ──────────────────
  // HEAD must be registered before GET (Express GET also matches HEAD requests)
  // HEAD /store/:type/* — existence + size check
  app.head('/store/:type/{*splat}', (req, res) => {
    if (!store) return res.status(501).end();

    try {
      const key = `${req.params.type}/${[req.params.splat].flat().join('/')}`;
      const info = store.has(key);
      res.setHeader('Access-Control-Allow-Origin', '*');
      if (!info.exists || isOtherVersion(req, key, info)) {
        // 204 No Content — file not in store. Chromium doesn't log 204 as an
        // error (unlike 404), eliminating console noise during fresh downloads.
        return res.status(204).end();
      }

      const meta = info.metadata || {};
      const incomplete = info.chunked && store.missingChunks(key).length > 0;
      res.setHeader('Content-Length', meta.size || 0);
      res.setHeader('Content-Type', meta.contentType || 'application/octet-stream');
      res.setHeader('Accept-Ranges', 'bytes');
      if (incomplete) res.setHeader('X-Store-Complete', 'false');
      res.status(200).end();
    } catch (err) {
      logStore.error(`HEAD error for ${req.params.type}/${[req.params.splat].flat().join('/')}:`, err.message);
      res.status(500).end();
    }
  });

  // GET /store/:type/* — serve stored file with Range support
  // Returns 204 (not 404) for missing files to avoid Chromium console noise.
  app.get('/store/:type/{*splat}', (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });
    const key = `${req.params.type}/${[req.params.splat].flat().join('/')}`;
    try {
      const info = store.has(key);
      if (!info.exists) return res.status(204).end();
    } catch (_) {}
    serveFromStore(req, res, key);
  });

  // PUT /store/:type/* — store arbitrary content
  app.put('/store/:type/{*splat}', express.raw({ limit: '50mb', type: '*/*' }), (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });

    const key = `${req.params.type}/${[req.params.splat].flat().join('/')}`;
    const contentType = req.headers['content-type'] || 'application/octet-stream';
    // The player stores layouts again after reading them: same content, same version
    const body = Buffer.from(req.body); // XML arrives as text
    const current = store.getPath(key);
    const known = current && fs.readFileSync(current).equals(body) ? store.getMetadata(key) : null;
    store.put(key, body, { contentType, size: body.length, md5: known?.md5, fromCms: known?.fromCms });
    logStore.info(`PUT: ${key} (${body.length} bytes)`);
    res.json({ ok: true });
  });

  // POST /store/delete — delete files from store
  app.post('/store/delete', express.json(), (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });

    const { files } = req.body;
    if (!files || !Array.isArray(files)) {
      return res.status(400).json({ error: 'files array required' });
    }

    let deleted = 0;
    for (const file of files) {
      // The CMS names the files to delete as { id, storedAs }
      const named = file.storedAs && path.basename(file.storedAs) === file.storedAs && !/^\.*$/.test(file.storedAs);
      const key = file.key || (named ? `${STORE_PREFIX}/media/file/${file.storedAs}` : `${file.type}/${file.id}`);
      if (store.delete(key)) {
        deleted++;
        logStore.info(`Deleted: ${key}`);
      }
    }

    res.json({ success: true, deleted, total: files.length });
  });

  // POST /store/mark-complete — mark chunked download as complete
  app.post('/store/mark-complete', express.json(), (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });

    const { storeKey } = req.body;
    if (!storeKey) return res.status(400).json({ error: 'storeKey required' });

    store.markComplete(storeKey);
    logStore.info(`Marked complete: ${storeKey}`);
    res.json({ success: true });
  });

  // POST /store/unmark-complete — unmark chunked file (keeps chunks, allows partial re-download)
  app.post('/store/unmark-complete', express.json(), (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });

    const { storeKey } = req.body;
    if (!storeKey) return res.status(400).json({ error: 'storeKey required' });

    const unmarked = store.unmarkComplete(storeKey);
    if (unmarked) {
      logStore.info(`Unmarked complete: ${storeKey}`);
    }
    res.json({ success: true, unmarked });
  });

  // GET /store/list — list all stored files
  app.get('/store/list', (req, res) => {
    if (!store) return res.status(501).json({ error: 'ContentStore not configured' });
    res.json({ files: store.list() });
  });

  // ─── CMS config injection helper ──────────────────────────────────
  // Build a <script> tag that pre-seeds localStorage with CMS connection
  // params from the config file, so the PWA skips the setup screen.
  // Uses currentCmsConfig (mutable ref) so POST /config changes take effect.
  function buildConfigScript() {
    if (!currentPwaConfig || !Object.keys(currentPwaConfig).length) return '';

    // Inside a <script>, a value must not be able to close the tag
    const configJson = JSON.stringify(currentPwaConfig).replace(/</g, '\\u003c');
    return `<script>
(function(){
  try {
    var injected = ${configJson};
    var GLOBAL_KEYS = { hardwareKey: 1, xmrPubKey: 1, xmrPrivKey: 1 };
    var globalData = {};
    try { globalData = JSON.parse(localStorage.getItem('xibo_global') || '{}'); } catch(e) {}
    var cmsData = {};
    for (var k in injected) {
      if (GLOBAL_KEYS[k]) globalData[k] = injected[k];
      else cmsData[k] = injected[k];
    }
    localStorage.setItem('xibo_global', JSON.stringify(globalData));
    if (injected.cmsId) {
      var cmsKey = 'xibo_cms:' + injected.cmsId;
      var existingCms = {};
      try { existingCms = JSON.parse(localStorage.getItem(cmsKey) || '{}'); } catch(e) {}
      localStorage.setItem(cmsKey, JSON.stringify(Object.assign({}, existingCms, cmsData)));
      localStorage.setItem('xibo_active_cms', injected.cmsId);
    }
  } catch(e) { console.warn('ConfigInject failed:', e); }
})();
</script>`;
  }

  if (currentPwaConfig && Object.keys(currentPwaConfig).length > 0) {
    logProxy.info('PWA config injection enabled:', Object.keys(currentPwaConfig).join(', '));
  }

  /**
   * Send index.html, optionally injecting the CMS config script.
   * The raw HTML is cached after the first read (index.html never changes
   * at runtime). The config script is rebuilt on every request so that
   * POST /config changes are picked up without restarting the server.
   */
  let _cachedIndexHtml = null;
  function sendIndexHtml(res) {
    if (!_cachedIndexHtml) {
      const indexPath = path.join(pwaPath, 'index.html');
      _cachedIndexHtml = fs.readFileSync(indexPath, 'utf8');
    }
    const cmsConfigScript = buildConfigScript();
    if (!cmsConfigScript) {
      return res.type('html').send(_cachedIndexHtml);
    }
    // The configuration holds credentials
    res.setHeader('Cache-Control', 'no-store');
    res.removeHeader('Access-Control-Allow-Origin');
    // Insert before the first <script> tag, or before </head> if no scripts
    let injected;
    if (_cachedIndexHtml.includes('<script')) {
      injected = _cachedIndexHtml.replace('<script', () => cmsConfigScript + '<script');
    } else {
      injected = _cachedIndexHtml.replace('</head>', () => cmsConfigScript + '</head>');
    }
    res.type('html').send(injected);
  }

  // Always serve index.html through sendIndexHtml so config injection
  // works dynamically (POST /config can enable it at runtime).
  app.get('/player/', (req, res) => sendIndexHtml(res));
  app.get('/player/index.html', (req, res) => sendIndexHtml(res));

  // ─── Serve PWA static files ────────────────────────────────────────
  app.use('/player', express.static(pwaPath, {
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('sw-pwa.js')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.setHeader('Service-Worker-Allowed', '/player/');
      }
    },
    index: false,
  }));

  app.get('/', (req, res) => res.redirect('/player/'));

  // SPA fallback: serve index.html for navigation requests only.
  // Asset requests (.js, .css, .wasm, etc.) that didn't match express.static
  // must return 404 — otherwise the browser gets HTML with the wrong MIME type,
  // causing "Failed to load module script" errors and a black screen.
  app.get('/player/{*splat}', (req, res, next) => {
    const segments = req.params.splat;
    const last = segments[segments.length - 1] || '';
    if (path.extname(last)) return next();
    sendIndexHtml(res);
  });

  return app;
}

/**
 * Create the proxy app and start listening.
 *
 * @param {object} options
 * @param {number} [options.port=8765]
 * @param {string} options.pwaPath
 * @param {string} [options.appVersion='0.0.0']
 * @param {boolean} [options.relaxSslCerts] — accept any CMS certificate; default: relaxSslCerts in config.json, else false
 * @returns {Promise<{ server: import('http').Server, port: number }>}
 */
export function startServer({ port = 8765, listenAddress = 'localhost', pwaPath, appVersion = '0.0.0', pwaConfig, configFilePath, dataDir, onLog, icHandler, allowShellCommands = false, relaxSslCerts, syncSecret, syncGroupId, isLead, displayId } = {}) {
  // Certificates are checked unless config.json (or the shell) says otherwise
  relaxSslCerts ??= !!configFilePath && loadConfigFile(configFilePath).config?.relaxSslCerts === true;
  if (relaxSslCerts) process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';
  const announcement = createAnnouncement();
  let syncLead;
  let secret = syncSecret;
  const onConfigChange = (config) => {
    secret = config.sync?.cmsKey || config.cmsKey;
    syncLead?.follow(config, secret);
  };
  const app = createProxyApp({ pwaPath, appVersion, pwaConfig, configFilePath, dataDir, onLog, icHandler, allowShellCommands, announcement, onConfigChange });
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
    logServer.warn('CMS certificates are NOT checked: a self-signed or invalid certificate is accepted (relaxSslCerts)');
  }

  return new Promise((resolve, reject) => {
    const server = app.listen(port, listenAddress, (err) => {
      if (err) return; // Express calls back on failure too; rejected in 'error' below

      logServer.info(`Running on http://${listenAddress}:${port}`);
      logServer.info('READY');

      // Attach WebSocket sync relay (lightweight — no cost when unused)
      attachSyncRelay(server, { secret: () => secret });

      // The role at start; the CMS can change it at any time
      syncLead = createSyncLead(server, announcement);
      syncLead.follow({ ...pwaConfig, hardwareKey: displayId, sync: { ...pwaConfig?.sync, isLead, syncGroupId } }, secret)
        .then(() => resolve({ server, port }));
    });

    server.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        logServer.error(`Port ${port} already in use. Try --port=XXXX`);
      }
      reject(err);
    });

    // Graceful shutdown
    process.on('SIGINT', () => { server.close(); process.exit(0); });
    process.on('SIGTERM', () => { server.close(); process.exit(0); });
  });
}
