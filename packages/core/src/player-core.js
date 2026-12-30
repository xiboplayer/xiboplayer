// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * PlayerCore - Platform-independent orchestration module
 *
 * Pure orchestration logic without platform-specific concerns (UI, DOM, storage).
 * Can be reused across PWA, Electron, mobile platforms.
 *
 * Architecture:
 * ┌─────────────────────────────────────────────────────┐
 * │ PlayerCore (Pure Orchestration)                     │
 * │ - Collection cycle coordination                     │
 * │ - Schedule checking                                 │
 * │ - Layout transition logic                           │
 * │ - Event emission (not DOM manipulation)             │
 * │ - XMDS communication                                │
 * │ - XMR integration                                   │
 * └─────────────────────────────────────────────────────┘
 *                          ↓
 * ┌─────────────────────────────────────────────────────┐
 * │ Platform Layer (PWA/Electron/Mobile)                │
 * │ - UI updates (status display, progress bars)        │
 * │ - DOM manipulation                                  │
 * │ - Platform-specific storage                         │
 * │ - Blob URL management                               │
 * │ - Event listeners for PlayerCore events             │
 * └─────────────────────────────────────────────────────┘
 *
 * Usage:
 *   const core = new PlayerCore({
 *     config,
 *     xmds,
 *     cache,
 *     schedule,
 *     renderer,
 *     xmrWrapper
 *   });
 *
 *   // Listen to events
 *   core.on('collection-start', () => { ... });
 *   core.on('layout-ready', (layoutId) => { ... });
 *
 *   // Start collection
 *   await core.collect();
 */

import { EventEmitter, createLogger, applyCmsLogLevel, openIDB } from '@xiboplayer/utils';
import { calculateTimeline, parseLayoutFile } from '@xiboplayer/schedule';
import { CacheAnalyzer } from '@xiboplayer/cache';
import { DataConnectorManager } from './data-connectors.js';
import { LayoutBlacklist } from './layout-blacklist.js';
import { CORE_EVENTS as E } from './events.js';

const log = createLogger('PlayerCore');

/**
 * Discover a local/LAN IP address.
 * Electron: os.networkInterfaces() via preload (reliable, skips VPN/Docker).
 * Chromium/browser: proxy endpoint GET /system/lan-ip (Node.js has os.networkInterfaces()).
 */
async function discoverLanIp() {
  if (typeof window !== 'undefined' && window.electronAPI?.getLanIpAddress) {
    try { return await window.electronAPI.getLanIpAddress(); } catch (_) {}
  }
  // Fallback: ask the proxy server (works in Chromium kiosk and any browser)
  try {
    const fetcher = globalThis.__nativeFetch || globalThis.fetch;
    const res = await fetcher('/system/lan-ip');
    if (res.ok) {
      const { ip } = await res.json();
      if (ip) return ip;
    }
  } catch (_) {}
  return '';
}

// IndexedDB database/store for offline cache
const OFFLINE_DB_BASE = 'xibo-offline-cache';
const OFFLINE_DB_VERSION = 1;
const OFFLINE_STORE = 'cache';

// Scheduled commands later than this are skipped: after a long outage or a
// restart, a reboot planned for earlier must not run now.
const MAX_COMMAND_DELAY_MS = 5 * 60 * 1000;
// How long to remember executed commands (the CMS lists past ones for about an hour)
const EXECUTED_COMMAND_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const OVERLAY_CHECK_MS = 10 * 1000;
// Wait between collections while the CMS has not given an interval yet
const FIRST_COLLECTION_RETRY_MS = 60 * 1000;
// Longest wait for the next command, so a corrected clock is noticed
const MAX_COMMAND_WAIT_MS = 60 * 60 * 1000;

/** Open the offline cache IndexedDB (creates store on first use) */
function openOfflineDb(cmsId) {
  const dbName = cmsId ? `${OFFLINE_DB_BASE}-${cmsId}` : OFFLINE_DB_BASE;
  return openIDB(dbName, OFFLINE_DB_VERSION, OFFLINE_STORE);
}

/**
 * Read an HTTP command as the CMS builds it:
 *   http|<url>|<content type>|{"method":"PUT","headers":"{\"X-Key\":\"k\"}","body":"..."}
 * The options are optional, their headers are JSON text, and the body can contain "|".
 * @param {string} commandString
 * @returns {{ url: string, options: RequestInit }}
 */
function parseHttpCommand(commandString) {
  const [, url, contentType, ...rest] = commandString.split('|');
  const { method = 'POST', headers, body } = JSON.parse(rest.join('|') || '{}');
  const extraHeaders = typeof headers === 'string' ? JSON.parse(headers || '{}') : headers;
  const options = {
    method: method.toUpperCase(),
    headers: { 'Content-Type': contentType || 'application/json', ...extraHeaders },
  };
  if (body && !['GET', 'HEAD'].includes(options.method)) {
    options.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  return { url, options };
}

/** Whether this page comes from our local server (Electron, Chromium kiosk) */
function hasLocalServer() {
  return Boolean(globalThis.electronAPI?.isElectron)
    || /^http:\/\/(localhost|127\.[\d.]+|\[::1\])(:|\/|$)/.test(globalThis.location?.href || '');
}

/**
 * Send an HTTP command to its device. CORS keeps a page from reaching most devices,
 * so the local server does it, if there is one: it only sends commands of the CMS.
 * @param {string} commandString - As received from the CMS
 * @param {number} [layoutId] - The layout that holds it, if it is not a command of the display
 * @returns {Promise<number>} HTTP status given by the device
 */
async function sendHttpCommand(commandString, layoutId) {
  const { url, options } = parseHttpCommand(commandString);
  if (hasLocalServer()) {
    const relay = await fetch('/http-command', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ commandString, layoutId }),
      signal: AbortSignal.timeout(15000), // the server waits 10s for the device
    });
    if (relay.status !== 404) { // 404: a server without this route
      const answer = await relay.json();
      if (relay.status !== 200) throw new Error(answer.error || `Local server: ${relay.status}`);
      return answer.status;
    }
  }
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10000) });
  return response.status;
}

export class PlayerCore extends EventEmitter {
  constructor(options) {
    super();

    // Required dependencies (injected)
    this.config = options.config;
    this.xmds = options.xmds;
    this.cache = options.cache;
    this.schedule = options.schedule;
    this.renderer = options.renderer;
    this.XmrWrapper = options.xmrWrapper;
    this.statsCollector = options.statsCollector; // Optional: proof of play tracking
    this.displaySettings = options.displaySettings; // Optional: CMS display settings manager

    // CMS ID for namespaced IndexedDB databases
    this._cmsId = options.cmsId || null;

    // Data connectors manager (real-time data for widgets)
    this.dataConnectorManager = new DataConnectorManager();
    this.dataConnectorManager.on('criteria', updates => this.updateCriteria(updates));
    this._dataConnectorTimer = null; // until the next one starts or ends

    // Discover LAN IP early (async, non-blocking)
    discoverLanIp().then((ip) => {
      this._lanIpAddress = ip;
      log.info('LAN IP:', ip || '(not discovered)');
    });

    // State
    this.xmr = null;
    this.currentLayoutId = null;
    this.collecting = false;
    this.collectionInterval = null;
    this._firstCollectionTimer = null;
    this.pendingLayouts = new Map(); // layoutId -> required media IDs
    this._failedLayouts = new Set(); // layoutIds that could not be built; tried again after the next change
    this._lastShownLayoutId = null; // what to show again while nothing else can be played
    this._layoutMediaStatus = new Map(); // layoutFile → { ready: boolean, missing: string[] }
    this.offlineMode = false; // Track whether we're currently in offline mode
    this._normalCollectInterval = null; // Saved interval to restore after offline retry
    this._offlineRetrySeconds = 0; // Current backoff interval (0 = not retrying)

    // CRC32 checksums for skip optimization (avoid redundant XMDS calls)
    this._lastCheckRf = null;
    this._lastCheckSchedule = null;
    this._downloadsPending = false; // Skipped or failed: ask again even if the CRC is unchanged

    // Timeline recalculation guard — skip when inputs haven't changed
    this._lastTimelineFingerprint = null;
    this._lastTimeline = null;

    // Layout override state (for changeLayout/overlayLayout via XMR → revertToSchedule)
    this._layoutOverride = null; // { layoutId, type: 'change'|'overlay', duration, shown? }
    // Pushed layouts that wait for the active one to finish (changeMode 'queue').
    // Never holds anything unless a 'change' override is active.
    this._changeQueue = [];
    this._autoRevertTimer = null;
    this._lastOverlays = '[]'; // scheduled overlays last announced, as JSON
    this._overlayTimer = null;
    this._lastRequiredFiles = []; // Track files for MediaInventory

    // Scheduled commands tracking (avoid re-executing same command).
    // Saved to IndexedDB before each command runs, so it survives a restart.
    this._executedCommands = new Set();
    this._executedCommandsLoaded = false;
    this._commandTimer = null;
    this._criteriaTimers = new Set();

    // Display commands from RegisterDisplay (used by XMR commandAction)
    this.displayCommands = null;

    // Fault reporting agent (independent timer, faster than collection cycle)
    this._faultReportingInterval = null;
    this._faultReportingSeconds = 60; // Default: check for faults every 60s

    // Unsafe layout blacklist: layoutId → { failures: number, blacklisted: boolean, reason: string }
    this._layoutBlacklist = new LayoutBlacklist(3);

    // Status tracking for NotifyStatus enrichment
    this._lastLayoutChangeTime = null; // ISO timestamp of last layout switch
    this._statusCode = 2; // 1=running, 2=downloading, 3=error

    // Dynamic layout tracking (useDuration=0 videos — must play to natural end)
    this._dynamicLayouts = new Set();

    // Multi-display sync configuration (from RegisterDisplay syncGroup settings)
    this.syncConfig = null;
    this.syncManager = null; // Optional: set via setSyncManager() after RegisterDisplay

    // Layout durations for timeline calculation (layoutFile/layoutId → seconds)
    this._layoutDurations = new Map();
    this._finalDurations = new Set(); // layoutFiles whose duration is definitive (all videos probed)

    // Guard: layout currently being prepared (async prepareAndRenderLayout in flight)
    this._preparingLayoutId = null;
    this._requestedLayoutId = null; // the last one asked for; stays when its preparation ends

    // Cache analyzer for stale media detection and storage health
    this.cacheAnalyzer = this.cache ? new CacheAnalyzer(this.cache) : null;

    // In-memory offline cache (populated from IndexedDB on first load)
    this._offlineCache = { schedule: null, settings: null, requiredFiles: null };
    this._offlineDbReady = this._initOfflineCache();
  }

  /** Schedule queue options — avoids repeating this object in 8 call sites */
  get _queueOptions() {
    return { dynamicLayouts: this._dynamicLayouts };
  }

  /**
   * Schedule an auto-revert timer for layout/overlay overrides.
   * @param {number} id - Layout ID
   * @param {number} duration - Duration in seconds (0 = no timer)
   * @param {string} label - Description for logging
   */
  _scheduleAutoRevert(id, duration, label) {
    clearTimeout(this._autoRevertTimer); // of an earlier override
    if (duration > 0) {
      this._autoRevertTimer = setTimeout(() => {
        if (this._layoutOverride?.layoutId === id) {
          log.info(`${label} duration expired (${duration}s)`);
          this._finishOverride();
        }
      }, Math.min(duration * 1000, 2 ** 31 - 1)); // longest timer: 24.8 days
    }
  }

  // ── Offline Cache (IndexedDB) ──────────────────────────────────────

  /** Load offline cache from IndexedDB into memory on startup */
  async _initOfflineCache() {
    try {
      const db = await openOfflineDb(this._cmsId);
      const tx = db.transaction(OFFLINE_STORE, 'readonly');
      const store = tx.objectStore(OFFLINE_STORE);

      const [schedule, settings, requiredFiles, durations, finalDurations, durVersion] = await Promise.all([
        new Promise(r => { const req = store.get('schedule'); req.onsuccess = () => r(req.result ?? null); req.onerror = () => r(null); }),
        new Promise(r => { const req = store.get('settings'); req.onsuccess = () => r(req.result ?? null); req.onerror = () => r(null); }),
        new Promise(r => { const req = store.get('requiredFiles'); req.onsuccess = () => r(req.result ?? null); req.onerror = () => r(null); }),
        new Promise(r => { const req = store.get('durations'); req.onsuccess = () => r(req.result ?? null); req.onerror = () => r(null); }),
        new Promise(r => { const req = store.get('finalDurations'); req.onsuccess = () => r(req.result ?? null); req.onerror = () => r(null); }),
        new Promise(r => { const req = store.get('durationsVersion'); req.onsuccess = () => r(req.result ?? null); req.onerror = () => r(null); }),
      ]);

      if (Array.isArray(durations) && durations.length > 0) {
        for (const [k, v] of durations) this._layoutDurations.set(k, v);
        log.info(`[Timeline] Restored ${durations.length} cached durations from IDB`);
      }
      // v2: clear stale final durations from before the fix.
      // Final durations are only valid when set by video metadata / probeLayoutDurations,
      // not by XLF estimates. Old IDB data has 60s defaults marked as final.
      if (durVersion >= 2 && Array.isArray(finalDurations) && finalDurations.length > 0) {
        for (const k of finalDurations) this._finalDurations.add(k);
        log.info(`[Timeline] Restored ${finalDurations.length} final duration keys from IDB`);
      } else if (Array.isArray(finalDurations) && finalDurations.length > 0) {
        log.info(`[Timeline] Discarded ${finalDurations.length} stale final duration keys (pre-v2)`);
      }

      this._offlineCache = { schedule, settings, requiredFiles };
      this._offlineDb = db; // Keep handle open for _offlineSave (avoids reopen per write)
      log.info('Offline cache loaded from IndexedDB',
        schedule ? '(has schedule)' : '(empty)');
    } catch (e) {
      log.warn('Failed to load offline cache from IndexedDB:', e);
    }
  }

  /**
   * Save a key to both in-memory cache and IndexedDB (fire-and-forget)
   * @param {string} key
   * @param {*} data
   * @param {IDBTransactionOptions} [options] - e.g. { durability: 'strict' } to flush to disk
   * @returns {Promise<boolean>} true once the data is stored
   */
  async _offlineSave(key, data, options) {
    this._offlineCache[key] = data;
    try {
      // Reuse persistent handle from _initOfflineCache (avoids 6 open/close per cycle)
      if (!this._offlineDb) {
        this._offlineDb = await openOfflineDb(this._cmsId);
      }
      const tx = this._offlineDb.transaction(OFFLINE_STORE, 'readwrite', options);
      tx.objectStore(OFFLINE_STORE).put(data, key);
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error); // e.g. quota exceeded on commit
      });
      return true;
    } catch (e) {
      // Handle closed/invalid DB — reopen on next attempt
      this._offlineDb = null;
      log.warn('Failed to save offline cache:', key, e);
      return false;
    }
  }

  /**
   * Load the commands executed before this start (once).
   * @returns {Promise<boolean>} false if the list could not be read
   */
  async _loadExecutedCommands() {
    if (this._executedCommandsLoaded) return true;
    try {
      if (!this._offlineDb) {
        this._offlineDb = await openOfflineDb(this._cmsId);
      }
      const tx = this._offlineDb.transaction(OFFLINE_STORE, 'readonly');
      const req = tx.objectStore(OFFLINE_STORE).get('executedCommands');
      const saved = await new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      for (const key of saved || []) this._executedCommands.add(key);
      this._executedCommandsLoaded = true;
      return true;
    } catch (e) {
      this._offlineDb = null;
      log.warn('Failed to load executed commands:', e);
      return false;
    }
  }

  /** Check if we have any cached data to fall back on */
  hasCachedData() {
    return this._offlineCache.schedule !== null;
  }

  /** Check if the browser reports being offline */
  isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  /** Check if currently in offline mode */
  isInOfflineMode() {
    return this.offlineMode;
  }

  /**
   * Run an offline collection cycle using cached data.
   * Evaluates the cached schedule and continues playback.
   */
  collectOffline() {
    log.warn('Offline mode — using cached schedule');

    if (!this.offlineMode) {
      this.offlineMode = true;
      this.emit(E.OFFLINE_MODE, true);
    }

    // Exponential backoff: 30s → 60s → 120s → ... → capped at normal interval
    // Recovers quickly from brief outages but doesn't hammer when truly offline
    if (this.collectionInterval) {
      if (!this._normalCollectInterval) {
        this._normalCollectInterval = this._currentCollectInterval;
        this._offlineRetrySeconds = 30;
      } else {
        // Double the backoff, cap at normal interval
        this._offlineRetrySeconds = Math.min(
          this._offlineRetrySeconds * 2,
          this._normalCollectInterval
        );
      }
      this._setCollectionTimer(this._offlineRetrySeconds);
      log.info(`Offline: retry in ${this._offlineRetrySeconds}s`);
    }

    // Load cached settings for collection interval (first run only)
    if (!this.collectionInterval) {
      const cachedReg = this._offlineCache.settings;
      if (cachedReg?.settings) {
        // Apply the cached display settings (player area, log level, ...),
        // so an offline start looks like the last online start
        this.displaySettings?.applySettings(cachedReg.settings);
        this.setupCollectionInterval(cachedReg.settings);
        this._normalCollectInterval = this._currentCollectInterval;
        this._offlineRetrySeconds = 30;
        this._setCollectionTimer(this._offlineRetrySeconds);
        log.info(`Offline: retry in ${this._offlineRetrySeconds}s`);
      }
    }

    // Restore the cached file list before any layout is prepared, so the platform
    // layer can map file IDs to stored names (55 → 55.mp4) without the CMS
    const cachedRequired = this._offlineCache.requiredFiles;
    const cachedFiles = cachedRequired?.files || cachedRequired;
    if (Array.isArray(cachedFiles)) {
      this.emit(E.FILES_RESTORED, cachedFiles);
    }

    // Load cached schedule and apply it
    const cachedSchedule = this._offlineCache.schedule;
    if (cachedSchedule) {
      this.schedule.setSchedule(cachedSchedule);
      this.emit(E.SCHEDULE_RECEIVED, cachedSchedule);
    }

    // Evaluate current schedule
    const layoutFiles = this.schedule.getCurrentLayouts();
    log.info('Offline layouts:', layoutFiles);
    this.emit(E.LAYOUTS_SCHEDULED, layoutFiles);

    this._evaluateAndSwitchLayout(layoutFiles, 'Offline');

    this.emit(E.COLLECTION_COMPLETE);
  }

  /**
   * Evaluate the current schedule and switch layouts if needed.
   * Shared by both collect() and collectOffline() after emitting 'layouts-scheduled'.
   * @param {string[]} layoutFiles - Currently scheduled layout filenames
   * @param {string} context - Log context label (e.g. 'Offline' or '')
   */
  _evaluateAndSwitchLayout(layoutFiles, context) {
    const prefix = context ? `${context}: ` : '';
    this._failedLayouts.clear(); // their files may have changed
    this.updateDataConnectors();

    // Use the queue (not raw layoutFiles) for play/expire decisions.
    // The queue has all constraints baked in (maxPlaysPerHour, priorities, dayparting).
    // The player is a dumb consumer — it only expires when the queue rebuilds
    // with a different layout set (new CMS schedule, daypart boundary crossed).
    const { queue } = this.schedule.getScheduleQueue(this._layoutDurations, this._queueOptions);

    const pushed = this._getPushedLayout();
    if (pushed) {
      // The schedule has no say until the pushed layout is finished
      if (this.currentLayoutId !== pushed.layoutId && !this._preparingLayoutId) {
        this._requestLayout(pushed.layoutId);
      } else {
        log.info(`${prefix}pushed layout ${pushed.layoutId} stays on screen`);
      }
    } else if (queue.length > 0) {
      if (this.currentLayoutId) {
        const stillInQueue = queue.some(e => parseLayoutFile(e.layoutId) === this.currentLayoutId);

        if (!stillInQueue && this.syncManager) {
          // The displays of a sync group change together: end the layout now.
          // The renderer's layoutEnd → advanceToNextLayout flow handles the switch.
          log.info(`Layout ${this.currentLayoutId} no longer in queue — expiring`);
          this.currentLayoutId = null;
          this.emit(E.LAYOUT_EXPIRE_CURRENT);
        } else if (!stillInQueue) {
          this._replaceUnscheduledLayout();
        } else {
          // Layout is still in queue — don't interrupt, just rebuild queue in background.
          // The playing layout ends when its timer fires (layoutEnd event),
          // at which point advanceToNextLayout() pops from the already-updated queue.
          log.info(`Layout ${this.currentLayoutId} playing — queue updated in background, playback continues`);
          this.emit(E.LAYOUT_ALREADY_PLAYING, this.currentLayoutId);
        }
      } else if (!this._preparingLayoutId) {
        // No layout playing or being prepared — start one from the queue.
        // Guard with _preparingLayoutId to prevent a second _evaluateAndSwitchLayout
        // call (e.g. offline-restore then online-collect) from popping another layout
        // before the async prepareAndRenderLayout completes.
        const next = this.getNextLayout();
        if (next) {
          log.info(`${prefix}switching to layout ${next.layoutId}`);
          this._requestLayout(next.layoutId);
        }
      } else {
        log.info(`${prefix}layout ${this._preparingLayoutId} already being prepared, skipping`);
      }
    } else {
      log.info(`${context ? `${context}: n` : 'N'}o layouts${context ? ' in cached schedule' : ' scheduled, falling back to default'}`);
      this.emit(E.NO_LAYOUTS_SCHEDULED);
    }

    this.checkOverlays();
    this.logUpcomingTimeline();
  }

  /**
   * The schedule changed and the layout on screen is no longer in it. Ask for
   * one that is. The old layout plays until the new one is ready to be shown
   * (layoutReady), so that the screen is not black while files download. The
   * default layout does not take its place: it is only used when a layout ends.
   */
  _replaceUnscheduledLayout() {
    if (this._preparingLayoutId) {
      log.info(`Layout ${this._preparingLayoutId} will replace ${this.currentLayoutId}, which is no longer scheduled`);
      return;
    }
    const next = this.getNextLayout();
    if (next && this._isPlayable(next.layoutId) && this._findInQueue(next.layoutId)) {
      log.info(`Layout ${this.currentLayoutId} is no longer scheduled, switching to ${next.layoutId}`);
      this._requestLayout(next.layoutId);
    } else {
      log.info(`Layout ${this.currentLayoutId} is no longer scheduled, it stays until another one is ready`);
    }
  }

  /**
   * Announce the scheduled overlays when they change. They can start and end at
   * any moment, so while the schedule has any this runs every few seconds.
   */
  checkOverlays() {
    const overlays = (this.schedule.getCurrentOverlays?.() || []).map(o => ({
      layoutId: parseLayoutFile(o.file),
      priority: o.priority || 0,
      scheduleId: parseInt(o.scheduleid, 10) || 0,
    }));
    const key = JSON.stringify(overlays);
    if (key !== this._lastOverlays) {
      this._lastOverlays = key;
      log.info('Scheduled overlays:', overlays.map(o => o.layoutId));
      this.emit(E.OVERLAYS_SCHEDULED, overlays);
    }

    if (this.schedule.schedule?.overlays?.length > 0) {
      this._overlayTimer ??= setInterval(() => this.checkOverlays(), OVERLAY_CHECK_MS);
    } else {
      clearInterval(this._overlayTimer);
      this._overlayTimer = null;
    }
  }

  /**
   * Use another CMS client from now on, e.g. after changing from SOAP to REST.
   * Each transport describes files its own way, so the next collection gets everything.
   */
  setClient(xmds) {
    this.xmds = xmds;
    this._lastCheckRf = null;
    this._lastCheckSchedule = null;
  }

  /**
   * Force an immediate collection (used by platform layer on 'online' event)
   */
  async collectNow() {
    this._lastCheckRf = null;
    this._lastCheckSchedule = null;
    return this.collect();
  }

  /**
   * Ask for the downloads again at the next collection (a download failed)
   */
  retryDownloads() {
    this._downloadsPending = true;
  }

  /**
   * Start collection cycle
   * Pure orchestration - emits events instead of updating UI
   */
  async collect() {
    // Prevent concurrent collections
    if (this.collecting) {
      log.debug('Collection already in progress, skipping');
      return;
    }

    this.collecting = true;

    try {
      // Ensure offline cache is loaded from IndexedDB before checking
      await this._offlineDbReady;

      log.info('Starting collection cycle...');
      this.emit(E.COLLECTION_START);

      // Check if browser reports offline
      if (this.isOffline()) {
        if (this.hasCachedData()) {
          this.collecting = false;
          return this.collectOffline();
        }
        throw new Error('Offline with no cached data — cannot start playback');
      }

      // Ensure RSA key pair exists before registering
      if (this.config.ensureXmrKeyPair) {
        await this.config.ensureXmrKeyPair();
      }

      // Register display
      log.debug('Collection step: registerDisplay');
      const regResult = await this.xmds.registerDisplay();
      log.info(`Display registered: ${regResult.code}${regResult.tags?.length ? `, tags: ${regResult.tags.join(', ')}` : ''}`);
      log.debug('Register result:', JSON.stringify(regResult));

      this._processRegistration(regResult);

      // Initialize XMR if available
      log.debug('Collection step: initializeXmr');
      await this.initializeXmr(regResult);

      // CRC32 skip optimization: only fetch RequiredFiles/Schedule when CMS data changed
      const checkRf = regResult.checkRf || '';
      const checkSchedule = regResult.checkSchedule || '';

      // Get required files (skip if CRC unchanged)
      const rfChanged = !this._lastCheckRf || this._lastCheckRf !== checkRf;
      const canDownload = this.displaySettings?.isInDownloadWindow?.() ?? true;
      if (rfChanged || (this._downloadsPending && canDownload)) {
        // RequiredFiles changed — CMS may have fixed broken layouts
        if (rfChanged) this.resetBlacklist();

        log.debug('Collection step: requiredFiles');
        const rfResult = await this.xmds.requiredFiles();
        // RequiredFiles returns { files, purge } — files to download, items to delete
        const files = rfResult.files || rfResult;
        const purgeItems = rfResult.purge || [];
        log.info('Required files:', files.length, purgeItems.length > 0 ? `(+ ${purgeItems.length} purge)` : '');
        this.emit(E.FILES_RECEIVED, files);

        // Cache required files for offline use
        this._offlineSave('requiredFiles', rfResult);

        // Get schedule (skip if CRC unchanged)
        if (!this._lastCheckSchedule || this._lastCheckSchedule !== checkSchedule) {
          log.debug('Collection step: schedule');
          const schedule = await this.xmds.schedule();
          log.info('Schedule received');
          this._lastCheckSchedule = checkSchedule;
          log.debug('Collection step: processing schedule');
          this._applyNewSchedule(schedule);
          this.logUpcomingTimeline();
        }

        // The schedule in use now matches this file list: delete what the CMS
        // wants gone, except anything the player still needs
        const inUse = new Set([...this.schedule.getDependantsMap().values()].flat());
        for (const f of files) inUse.add(f.saveAs || (f.path || '').split('?')[0].split('/').pop());
        const unused = purgeItems.filter(item => !inUse.has(item.storedAs));
        if (unused.length > 0) this.emit(E.PURGE_REQUEST, unused);

        log.debug('Collection step: download-request + mediaInventory');
        const currentLayouts = this.schedule.getCurrentLayouts();

        // Layout IDs in playback order (from the pre-calculated queue)
        const { queue } = this.schedule.getScheduleQueue(
          this._layoutDurations,
          this._queueOptions
        );
        const layoutOrder = [...new Set(queue.map(e => parseLayoutFile(e.layoutId)))];

        this._lastRequiredFiles = files;

        // Download window enforcement (#81) — skip downloads outside configured window
        this._downloadsPending = !canDownload;
        if (!canDownload) {
          const nextWindow = this.displaySettings.getNextDownloadWindow?.();
          log.info(`Outside download window, skipping downloads${nextWindow ? ` (next: ${nextWindow.toLocaleTimeString()})` : ''}`);
        } else {
          this.emit(E.DOWNLOAD_REQUEST, { layoutOrder, files, layoutDependants: Object.fromEntries(this.schedule.getDependantsMap()) });
        }
        // Only now: an error above must not hide this change from the next collection
        this._lastCheckRf = checkRf;

        // Non-blocking cache analysis (stale media detection)
        if (this.cacheAnalyzer) {
          this.cacheAnalyzer.analyze(files).then(report => {
            this.emit(E.CACHE_ANALYSIS, report);
          }).catch(err => log.warn('Cache analysis failed:', err));
        }

        // Submit media inventory to CMS (reports cached files)
        this.submitMediaInventory(files);
      } else {
        if (checkRf) {
          log.info('RequiredFiles CRC unchanged, skipping download check');
        }
        if (this._lastCheckSchedule !== checkSchedule) {
          const schedule = await this.xmds.schedule();
          log.info('Schedule received (RF unchanged but schedule changed)');
          this._lastCheckSchedule = checkSchedule;
          this._applyNewSchedule(schedule);
        } else if (checkSchedule) {
          log.info('Schedule CRC unchanged, skipping');
        }
      }

      // Fetch weather data for schedule criteria evaluation (#15)
      await this._fetchWeatherData();

      log.debug('Collection step: evaluateSchedule');
      // Evaluate current schedule
      const layoutFiles = this.schedule.getCurrentLayouts();
      log.info('Current layouts:', layoutFiles);
      this.emit(E.LAYOUTS_SCHEDULED, layoutFiles);

      this._evaluateAndSwitchLayout(layoutFiles, '');

      // Process scheduled commands (auto-execute commands whose time has arrived)
      await this._processScheduledCommands();

      // Submit stats if enabled and collector is available
      if (regResult.settings?.statsEnabled === 'On' || regResult.settings?.statsEnabled === '1') {
        if (this.statsCollector) {
          log.info('Stats enabled, submitting proof of play');
          this.emit(E.SUBMIT_STATS_REQUEST);
        } else {
          log.warn('Stats enabled but no StatsCollector provided');
        }
      }

      // Submit logs to CMS (always, regardless of stats setting)
      this.emit(E.SUBMIT_LOGS_REQUEST);

      // Submit faults immediately (higher priority than logs)
      this.emit(E.SUBMIT_FAULTS_REQUEST);

      // Setup collection interval on first run
      if (!this.collectionInterval && regResult.settings) {
        this.setupCollectionInterval(regResult.settings);
      }

      // Start fault reporting agent (independent of collection cycle)
      if (!this._faultReportingInterval) {
        this._startFaultReportingAgent();
      }

      // Recalculate timeline after every collection cycle completes,
      // even if schedule CRC was unchanged — durations or time may have shifted.
      this.logUpcomingTimeline();

      this.emit(E.COLLECTION_COMPLETE);

    } catch (error) {
      // Offline fallback: if network failed but we have cached data, use it
      if (this.hasCachedData()) {
        log.warn('Collection failed, falling back to cached data:', error?.message || error);
        this.emit(E.COLLECTION_ERROR, error);
        this.collecting = false;
        return this.collectOffline();
      }

      log.error('Collection error:', error);
      this.emit(E.COLLECTION_ERROR, error);
      throw error;
    } finally {
      this.collecting = false;
      this._retryFirstCollection();
    }
  }

  /**
   * The collection timer starts with the settings of the CMS. Until there are any,
   * e.g. for a new display that waits for approval, try again every minute.
   */
  _retryFirstCollection() {
    clearTimeout(this._firstCollectionTimer);
    if (this.collectionInterval) return;
    this._firstCollectionTimer = setTimeout(() => {
      this.collect().catch(() => {}); // reported by collect()
    }, FIRST_COLLECTION_RETRY_MS);
  }

  /**
   * Process registration result — offline exit, settings, sync config, tags, commands.
   */
  _processRegistration(regResult) {
    // Cache settings for offline use (a refused display gets none: keep the last ones)
    if (regResult.settings) this._offlineSave('settings', regResult);

    // Exit offline mode if we were in it
    if (this.offlineMode) {
      this.offlineMode = false;
      log.info('Back online — resuming normal collection');
      this.emit(E.OFFLINE_MODE, false);

      // Restore normal collection interval (was shortened for offline retry)
      if (this._normalCollectInterval) {
        this._setCollectionTimer(this._normalCollectInterval);
        this._normalCollectInterval = null;
        this._offlineRetrySeconds = 0;
      }
    }

    // Apply display settings if DisplaySettings manager is available
    if (this.displaySettings && regResult.settings) {
      const result = this.displaySettings.applySettings(regResult.settings);
      if (result.changed.includes('collectInterval')) {
        this.updateCollectionInterval(result.settings.collectInterval);
      }

      // Apply CMS logLevel (respects local overrides)
      if (regResult.settings.logLevel) {
        const applied = applyCmsLogLevel(regResult.settings.logLevel);
        if (applied) {
          log.info('Log level updated from CMS:', regResult.settings.logLevel);
          this.emit(E.LOG_LEVEL_CHANGED, regResult.settings.logLevel);
        }
      }
    }

    // Pass display properties to schedule for criteria evaluation
    if (this.schedule?.setDisplayProperties && regResult.settings) {
      this.schedule.setDisplayProperties(regResult.settings);
    }

    // Store sync config if display is in a sync group — only emit if CMS config changed
    // (compare raw CMS response, not the mutated config with relayUrl/syncGroupId added by PWA)
    if (regResult.syncConfig) {
      const rawKey = JSON.stringify(regResult.syncConfig);
      if (rawKey !== this._lastRawSyncConfig) {
        this._lastRawSyncConfig = rawKey;
        this.syncConfig = regResult.syncConfig;
        log.info('Sync group:', regResult.syncConfig.isLead ? 'LEAD' : `follower → ${regResult.syncConfig.syncGroup}`,
          `(switchDelay: ${regResult.syncConfig.syncSwitchDelay}ms, videoPauseDelay: ${regResult.syncConfig.syncVideoPauseDelay}ms)`);
        this.emit(E.SYNC_CONFIG, regResult.syncConfig);
      }
    }

    // Extract config from display tags (key|value convention)
    this._applyTagConfig(regResult.tags);

    // Store display commands, looked up by code when a command is requested
    if (regResult.commands) {
      this.displayCommands = {};
      for (const cmd of regResult.commands) {
        this.displayCommands[cmd.commandCode] = cmd;
      }
      log.debug('Display commands:', Object.keys(this.displayCommands).join(', '));
    }

    this.emit(E.REGISTER_COMPLETE, regResult);
  }

  /**
   * Apply a new schedule from CMS — emit event, update schedule manager,
   * and cache offline.
   */
  _applyNewSchedule(schedule) {
    this.emit(E.SCHEDULE_RECEIVED, schedule);
    this.schedule.setSchedule(schedule);
    this._offlineSave('schedule', schedule);
  }

  /**
   * Initialize XMR WebSocket connection
   */
  async initializeXmr(regResult) {
    const xmrUrl = regResult.settings?.xmrWebSocketAddress || regResult.settings?.xmrNetworkAddress;
    if (!xmrUrl) {
      log.warn('XMR not configured: no xmrWebSocketAddress or xmrNetworkAddress in CMS settings');
      this.emit(E.XMR_MISCONFIGURED, {
        reason: 'missing',
        message: 'XMR address not configured in CMS. Go to CMS Admin → Settings → Configuration → XMR and set the WebSocket address.',
      });
      return;
    }

    // The CMS turns XMR off with this value instead of an address
    if (xmrUrl === 'DISABLED') {
      log.info('XMR is disabled in the CMS');
      if (this.xmr) {
        await this.xmr.stop();
        this.xmr = null;
      }
      return;
    }

    // Validate URL protocol — PWA players need ws:// or wss://, not tcp://
    if (xmrUrl.startsWith('tcp://')) {
      log.warn(`XMR address uses tcp:// protocol which is not supported by PWA players: ${xmrUrl}`);
      log.warn('Configure XMR_WS_ADDRESS in CMS Admin → Settings → Configuration → XMR (e.g. wss://your-domain/xmr)');
      this.emit(E.XMR_MISCONFIGURED, {
        reason: 'wrong-protocol',
        url: xmrUrl,
        message: `XMR uses tcp:// protocol (not supported by PWA). Set XMR WebSocket Address to wss://your-domain/xmr in CMS Settings.`,
      });
      return;
    }

    // Detect placeholder/example URLs
    if (/example\.(org|com|net)/i.test(xmrUrl)) {
      log.warn(`XMR address contains placeholder domain: ${xmrUrl}`);
      log.warn('Configure the real XMR address in CMS Admin → Settings → Configuration → XMR');
      this.emit(E.XMR_MISCONFIGURED, {
        reason: 'placeholder',
        url: xmrUrl,
        message: `XMR address is still the default placeholder (${xmrUrl}). Update it in CMS Settings.`,
      });
      return;
    }

    const xmrCmsKey = regResult.settings?.xmrCmsKey || regResult.settings?.serverKey || this.config.serverKey;
    log.debug('XMR CMS Key:', xmrCmsKey ? 'present' : 'missing');

    if (!this.xmr) {
      log.info('Initializing XMR WebSocket:', xmrUrl);
      this.xmr = new this.XmrWrapper(this.config, this);
      await this.xmr.start(xmrUrl, xmrCmsKey);
      this.emit(E.XMR_CONNECTED, xmrUrl);
    } else if (!this.xmr.isConnected()) {
      log.info('XMR disconnected, attempting to reconnect...');
      await this.xmr.start(xmrUrl, xmrCmsKey);
      this.emit(E.XMR_RECONNECTED, xmrUrl);
    } else {
      log.debug('XMR already connected');
    }
  }

  /**
   * Setup collection interval
   */
  setupCollectionInterval(settings) {
    // Use DisplaySettings if available, otherwise fallback to raw settings
    const collectIntervalSeconds = this.displaySettings
      ? this.displaySettings.getCollectInterval()
      : parseInt(settings.collectInterval || '300', 10);

    this._setCollectionTimer(collectIntervalSeconds);
    this.emit(E.COLLECTION_INTERVAL_SET, collectIntervalSeconds);
  }

  /**
   * Update collection interval dynamically
   * Called when CMS changes the collection interval
   */
  updateCollectionInterval(newIntervalSeconds) {
    if (this.collectionInterval) {
      this._setCollectionTimer(newIntervalSeconds);
      this.emit(E.COLLECTION_INTERVAL_UPDATED, newIntervalSeconds);
    }
  }

  /**
   * Start the fault reporting agent.
   * Runs on an independent timer (default 60s) to submit faults faster
   * than the normal collection cycle (300s). This ensures the CMS dashboard
   * gets fault alerts with lower latency.
   */
  _startFaultReportingAgent() {
    if (this._faultReportingInterval) clearInterval(this._faultReportingInterval);

    log.info(`Fault reporting agent started (interval: ${this._faultReportingSeconds}s)`);
    this._faultReportingInterval = setInterval(() => {
      this.emit(E.SUBMIT_FAULTS_REQUEST);
    }, this._faultReportingSeconds * 1000);
  }

  /** Internal: (re)create the collection setInterval timer */
  _setCollectionTimer(seconds) {
    if (this.collectionInterval) clearInterval(this.collectionInterval);
    this._currentCollectInterval = seconds;
    log.info(`Collection interval: ${seconds}s`);
    this.collectionInterval = setInterval(() => {
      log.debug('Running scheduled collection cycle...');
      this.collect().catch(error => {
        log.error('Collection error:', error);
        this.emit(E.COLLECTION_ERROR, error);
      });
    }, seconds * 1000);
  }

  /**
   * Request layout change (called by XMR or schedule)
   * Pure orchestration - emits events for platform to handle
   */
  async requestLayoutChange(layoutId) {
    log.info(`Layout change requested: ${layoutId}`);

    // Clear current layout tracking so it will switch
    this.currentLayoutId = null;

    this.emit('layout-change-requested', layoutId);
  }

  /**
   * Ask the platform to prepare a layout and show it. The guard is set before
   * the event, so that a collection which runs meanwhile does not take another
   * layout from the queue.
   * @param {number} layoutId
   */
  _requestLayout(layoutId) {
    this._preparingLayoutId = layoutId;
    this._requestedLayoutId = layoutId;
    this.emit(E.LAYOUT_PREPARE_REQUEST, layoutId);
  }

  /**
   * Is this the layout that was asked for last? The platform asks before it
   * shows a layout: an earlier request that took longer must not replace a
   * later one.
   * @param {number} layoutId
   * @returns {boolean}
   */
  isLayoutRequested(layoutId) {
    return this._requestedLayoutId === layoutId;
  }

  /**
   * Clear the preparing-layout guard.
   * Called by platform layer when preparation ends, is cancelled or skipped.
   * @param {number} [layoutId] - Only if this is the layout being prepared
   */
  clearPreparingLayout(layoutId) {
    if (layoutId === undefined || layoutId === this._preparingLayoutId) this._preparingLayoutId = null;
  }

  /**
   * The requested layout cannot be shown now (called by the platform layer).
   * What is on screen stays there. If nothing is, the next layout that can be
   * played gets the turn; if there is none, the last one shown is played again.
   *
   * This ends: after each call one more layout counts as not playable, and only
   * playable ones are requested. When none is left, nothing is requested until
   * a file arrives (layoutReady) or the next collection. A pushed layout that
   * could not be built is given up; one that waits for files keeps its place.
   * @param {number} layoutId
   * @param {Object} [state]
   * @param {boolean} [state.failed] - It could not be built; else it waits for files
   * @param {number|null} [state.onScreen] - The layout that is playing, if any
   */
  layoutNotReady(layoutId, { failed = false, onScreen = null } = {}) {
    if (failed || !this.pendingLayouts.has(layoutId)) this._failedLayouts.add(layoutId);
    if (!this.isLayoutRequested(layoutId)) return; // a later request decides
    this.clearPreparingLayout(layoutId);

    const entry = this._findInQueue(layoutId);
    if (this.syncManager && entry && this.schedule.isSyncEvent(entry.layoutId)) {
      log.info(`[Sync] Layout ${layoutId} is not ready, waiting for it`);
      return;
    }
    this.currentLayoutId = onScreen;

    const override = this._layoutOverride;
    if (this._failedLayouts.has(layoutId) && override?.type === 'change' && override.layoutId === layoutId) {
      log.warn(`Pushed layout ${layoutId} cannot be shown, giving it up`);
      if (this._startQueuedChange()) return;
      this._layoutOverride = null;
      clearTimeout(this._autoRevertTimer);
    }

    if (onScreen) {
      log.info(`Layout ${layoutId} is not ready, layout ${onScreen} stays`);
      return;
    }

    const next = this.getNextLayout();
    if (next && this._isPlayable(next.layoutId)) {
      log.info(`Layout ${layoutId} is not ready, playing ${next.layoutId} instead`);
      this._requestLayout(next.layoutId);
    } else if (next && this._canReplayLast()) {
      log.info(`Layout ${layoutId} is not ready, replaying ${this._lastShownLayoutId}`);
      this._requestLayout(this._lastShownLayoutId);
    } else {
      log.info('No layout is ready, waiting for files');
    }
  }

  /**
   * The files of a layout that was pending are all here (called by the platform
   * layer). A pushed layout is shown at once, a scheduled one when its turn
   * comes, or now if the screen shows nothing or only a stand-in.
   * @param {number} layoutId
   */
  layoutReady(layoutId) {
    this.pendingLayouts.delete(layoutId);
    this._failedLayouts.delete(layoutId);

    const override = this._layoutOverride;
    if (override && override.type !== 'overlay') {
      if (override.layoutId === layoutId && this.currentLayoutId !== layoutId) {
        log.info(`Pushed layout ${layoutId} is ready`);
        this._requestLayout(layoutId);
        return;
      }
      if (this.currentLayoutId === override.layoutId) return;
    }
    if (this._preparingLayoutId) return;
    if (this.currentLayoutId) {
      if (!this._findInQueue(this.currentLayoutId)) this._replaceUnscheduledLayout();
      return;
    }

    const next = this.getNextLayout();
    if (next && this._isPlayable(next.layoutId)) {
      log.info(`Layout ${layoutId} is ready, switching to ${next.layoutId}`);
      this._requestLayout(next.layoutId);
    }
  }

  /**
   * Mark layout as ready and current
   * Called by platform after it successfully renders the layout
   */
  setCurrentLayout(layoutId) {
    this.currentLayoutId = layoutId;
    this._lastShownLayoutId = layoutId;
    if (this._layoutOverride?.type === 'change' && this._layoutOverride.layoutId === layoutId) {
      this._layoutOverride.shown = true;
    }
    this._preparingLayoutId = null;
    this._failedLayouts.clear();
    this._lastLayoutChangeTime = new Date().toISOString();
    this._statusCode = 1; // Running
    this.pendingLayouts.delete(layoutId);
    // Layout proved playable — clear media status (no longer missing)
    this._layoutMediaStatus.delete(`${layoutId}.xlf`);
    this.emit('layout-current', layoutId);
    // Force timeline recalc on layout change (fingerprint reset)
    this._lastTimelineFingerprint = null;
    this.logUpcomingTimeline();
  }

  /**
   * Mark layout as pending (waiting for media)
   * Called by platform when layout needs media downloads
   */
  setPendingLayout(layoutId, requiredMediaIds) {
    this.pendingLayouts.set(layoutId, requiredMediaIds);
    this.emit('layout-pending', layoutId, requiredMediaIds);
  }

  /**
   * Clear current layout (for replay)
   * Called by platform when layout ends
   */
  clearCurrentLayout() {
    this.currentLayoutId = null;
    this.emit('layout-cleared');
  }

  /**
   * Can this layout be shown now, as far as is known? Not if it waits for
   * files, could not be built, or is blacklisted.
   * @param {number} layoutId
   * @returns {boolean}
   */
  _isPlayable(layoutId) {
    return !this.pendingLayouts.has(layoutId)
      && !this._failedLayouts.has(layoutId)
      && !this.isLayoutBlacklisted(layoutId);
  }

  /**
   * The pushed layout (changeLayout) that has the screen now, if any. One that
   * waits for its files does not have it: meanwhile the schedule goes on.
   */
  _getPushedLayout() {
    const override = this._layoutOverride;
    return override?.type === 'change' && this._isPlayable(override.layoutId) ? override : null;
  }

  /** Is there a layout to show again when nothing else can be played? */
  _canReplayLast() {
    return this._lastShownLayoutId !== null && this._isPlayable(this._lastShownLayoutId);
  }

  /** The entry of the schedule queue for this layout, if it has one. */
  _findInQueue(layoutId) {
    const { queue } = this.schedule.getScheduleQueue(this._layoutDurations, this._queueOptions);
    return queue.find(e => parseLayoutFile(e.layoutId) === layoutId);
  }

  /** The default layout of the schedule as { layoutId, layoutFile }, or null. */
  _getDefaultLayout() {
    const layoutFile = this.schedule.schedule?.default;
    const layoutId = layoutFile ? parseLayoutFile(layoutFile) : 0;
    return layoutId ? { layoutId, layoutFile } : null;
  }

  /**
   * Get the next layout from the pre-calculated schedule queue.
   * Pops entries until one can be played, for one round of the queue at most.
   * If none can, the default layout is used; if that cannot be played either,
   * the result is the entry whose turn it was, so it can be checked again.
   * Returns { layoutId, layoutFile } or null.
   */
  getNextLayout() {
    const { queue } = this.schedule.getScheduleQueue(this._layoutDurations, this._queueOptions);
    let first = null;
    for (let i = 0; i < Math.max(queue.length, 1); i++) {
      const entry = this.schedule.popNextFromQueue(this._layoutDurations, this._queueOptions);
      if (!entry) break;
      const next = { layoutId: parseLayoutFile(entry.layoutId), layoutFile: entry.layoutId };
      if (this._isPlayable(next.layoutId)) return next;
      log.info(`Layout ${next.layoutId} cannot be played yet, skipping it`);
      first ??= next;
    }

    const defaultLayout = this._getDefaultLayout();
    if (!first || (defaultLayout && this._isPlayable(defaultLayout.layoutId))) return defaultLayout;
    log.warn(`No queued layout can be played, using ${first.layoutId} as fallback`);
    return first;
  }

  /**
   * Peek at the next layout in the schedule queue without advancing.
   * Used by the preload system to know which layout to pre-build.
   * Returns { layoutId, layoutFile } or null if no next layout or same as current.
   */
  peekNextLayout() {
    const entry = this.schedule.peekNextInQueue(
      this._layoutDurations,
      this._queueOptions
    );

    if (!entry) return null;

    const layoutId = parseLayoutFile(entry.layoutId);

    // Don't preload if it's the same as current
    if (layoutId === this.currentLayoutId) {
      // Try the one after that
      const after = this.schedule.peekAfterNext(
        this._layoutDurations,
        this._queueOptions
      );
      if (!after) return null;
      const afterId = parseLayoutFile(after.layoutId);
      if (afterId === this.currentLayoutId || !this._isPlayable(afterId)) return null;
      return { layoutId: afterId, layoutFile: after.layoutId };
    }

    if (!this._isPlayable(layoutId)) return null;

    return { layoutId, layoutFile: entry.layoutId };
  }

  /**
   * Advance to the next layout in the pre-calculated schedule queue.
   * Called by platform layer when a layout finishes (layoutEnd event).
   * Pops the next entry from the queue and emits layout-prepare-request.
   */
  advanceToNextLayout() {
    // Don't cycle while another layout replaces the schedule (XMR changeLayout).
    // An overlay is shown on top: the schedule goes on underneath.
    const pushed = this._getPushedLayout();
    if (pushed) {
      if (!pushed.shown) {
        log.info('Layout override active, not advancing schedule');
      } else if (pushed.duration > 0) {
        log.info(`Pushed layout ${pushed.layoutId} ended before its time is over, playing it again`);
        this.currentLayoutId = null;
        this._requestLayout(pushed.layoutId);
      } else {
        log.info(`Pushed layout ${pushed.layoutId} played once`);
        this._finishOverride();
      }
      return;
    }

    const next = this.getNextLayout();

    // ── Never-stop guarantee ────────────────────────────────────────
    if (!next) {
      if (this.currentLayoutId) {
        log.info(`No layouts in queue, replaying ${this.currentLayoutId} to avoid blank screen`);
        const replayId = this.currentLayoutId;
        this.currentLayoutId = null;
        this._requestLayout(replayId);
      } else {
        log.info('No layouts scheduled during advance');
        this.emit(E.NO_LAYOUTS_SCHEDULED);
      }
      return;
    }

    const { layoutId, layoutFile } = next;
    const dur = this._layoutDurations.get(layoutFile) || '?';

    // Debug: log incoming layout vs timeline overlay top entries
    if (this._lastTimeline && this._lastTimeline.length > 0) {
      const top2 = this._lastTimeline.slice(0, 2).map(e => {
        const t = e.startTime.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        return `${e.layoutFile}(${e.duration}s@${t})`;
      });
      log.debug(`[Timeline] Layout transition: entering ${layoutFile} (${dur}s), overlay top: [${top2.join(', ')}]`);

      // Warn if the entering layout doesn't match the first timeline entry
      if (this._lastTimeline[0].layoutFile !== layoutFile) {
        log.warn(`[Timeline] Mismatch: entering ${layoutFile} but overlay expects ${this._lastTimeline[0].layoutFile}`);
      }
    } else {
      log.debug(`[Timeline] Layout transition: entering ${layoutFile} (${dur}s), no timeline data`);
    }

    // Multi-display sync: if this is a sync event and we have a SyncManager,
    // delegate layout transitions to the sync protocol
    if (this.syncManager && this.schedule.isSyncEvent(layoutFile)) {
      if (this.isSyncLead()) {
        log.info(`[Sync] Lead requesting coordinated layout change: ${layoutId}`);
        // Lead must render the layout itself (not just coordinate followers).
        // Emit layout-prepare-request so the renderer builds it, while
        // requestLayoutChange coordinates the show timing with followers.
        this._requestLayout(layoutId);
        this.syncManager.requestLayoutChange(layoutId).catch(err => {
          log.error('[Sync] Layout change failed:', err);
        });
        return;
      } else if (this.syncManager.transport?.connected) {
        log.info(`[Sync] Follower waiting for lead signal (not advancing independently)`);
        return;
      } else {
        log.warn(`[Sync] Follower: lead unreachable, advancing independently`);
      }
    }

    if (layoutId === this.currentLayoutId) {
      log.info(`Next layout ${layoutId} is same as current, triggering replay`);
      this.currentLayoutId = null;
    }

    const { queue } = this.schedule.getScheduleQueue(
      this._layoutDurations,
      this._queueOptions
    );
    const pos = this.schedule.getQueuePosition();
    log.info(`Advancing to layout ${layoutId} (queue pos ${pos}/${queue.length})`);

    this._requestLayout(layoutId);
  }

  /**
   * Go back to the previous layout in the schedule queue (wraps around).
   * Called by platform layer in response to manual navigation (keyboard/remote).
   * Skips sync-manager logic — manual navigation is local only.
   */
  advanceToPreviousLayout() {
    if (this._layoutOverride && this._layoutOverride.type !== 'overlay') {
      log.info('Layout override active, not going back');
      return;
    }

    const { queue } = this.schedule.getScheduleQueue(
      this._layoutDurations,
      this._queueOptions
    );
    if (queue.length <= 1) {
      log.info('Single or empty queue, nothing to go back to');
      return;
    }

    // Go back 2 positions (current was already popped, so -2 from current pos)
    const entry = this.schedule.rewindQueue(2, this._layoutDurations, this._queueOptions);
    if (!entry) return;

    const layoutId = parseLayoutFile(entry.layoutId);

    if (layoutId === this.currentLayoutId) {
      log.info('Previous layout is same as current, nothing to go back to');
      return;
    }

    log.info(`Going back to layout ${layoutId}`);
    this._requestLayout(layoutId);
  }

  /**
   * Notify that a file is ready (called by platform for both layout and media files)
   * Checks if any pending layouts can now be rendered
   */
  notifyMediaReady(fileId, fileType = 'media') {
    log.debug(`File ${fileId} ready (${fileType})`);

    // Check if any pending layouts are now complete
    for (const [layoutId, requiredFiles] of this.pendingLayouts.entries()) {
      // Check if this file is needed by this layout
      // For layout files: match layout ID with file ID (layout 78 needs layout/78)
      // For media files: check if fileId is in requiredFiles array
      const isLayoutFile = fileType === 'layout' && layoutId === parseInt(fileId);
      const isRequiredMedia = fileType === 'media' && requiredFiles.includes(fileId);

      if (isLayoutFile || isRequiredMedia) {
        log.debug(`${fileType} ${fileId} was needed by pending layout ${layoutId}, checking if ready...`);
        this.emit(E.CHECK_PENDING_LAYOUT, layoutId, requiredFiles);
      }
    }
  }

  /**
   * Notify layout status to CMS
   */
  async notifyLayoutStatus(layoutId) {
    try {
      const status = {
        currentLayoutId: layoutId,
        deviceName: this.config?.displayName || '',
        displayName: this.config?.displayName || '',
        lastCommandSuccess: this._lastCommandSuccess ?? true,
        code: this._statusCode,
        lastLayoutChangeTime: this._lastLayoutChangeTime || new Date().toISOString(),
      };

      // Add geo-location if available
      if (this.config?.latitude) status.latitude = this.config.latitude;
      if (this.config?.longitude) status.longitude = this.config.longitude;

      // Report LAN IP so CMS can tell sync followers where the lead is
      if (this._lanIpAddress) status.lanIpAddress = this._lanIpAddress;

      await this.xmds.notifyStatus(status);
      this.emit('status-notified', layoutId);
    } catch (error) {
      log.warn('Failed to notify status:', error);
      this.emit('status-notify-failed', layoutId, error);
    }
  }

  /**
   * Report geo location (called by XMR when CMS pushes coordinates)
   * Updates schedule location for geo-fencing and triggers schedule re-evaluation.
   * @param {Object} data - { latitude, longitude }
   */
  reportGeoLocation(data) {
    const lat = parseFloat(data?.latitude);
    const lng = parseFloat(data?.longitude);

    if (isNaN(lat) || isNaN(lng)) {
      log.warn('reportGeoLocation: invalid coordinates', data);
      return;
    }

    log.info(`Geo location from CMS: ${lat.toFixed(4)}, ${lng.toFixed(4)}`);

    if (this.schedule?.setLocation) {
      this.schedule.setLocation(lat, lng);
    }

    this.emit('location-updated', { latitude: lat, longitude: lng, source: 'cms' });
    this.checkSchedule();
  }

  /**
   * Request geo location using a fallback chain:
   * 1. Browser Geolocation API (GPS / OS-level)
   * 2. Google Geolocation API (if GOOGLE_GEO_API_KEY is configured)
   * 3. IP-based geolocation (free, no key required)
   * @returns {Promise<{latitude: number, longitude: number}|null>}
   */
  async requestGeoLocation() {
    // Return cached location if still fresh (re-resolve every 30 minutes)
    const GEO_CACHE_MS = 30 * 60 * 1000;
    if (this._geoCache && (Date.now() - this._geoCache.ts) < GEO_CACHE_MS) {
      return this._geoCache.location;
    }

    // Try browser geolocation (works with GPS or Google API key baked into Chromium).
    // Skip if it already failed — Electron without a Google API key will never succeed.
    if (!this._browserGeoFailed) {
      const browser = await this._tryBrowserGeolocation();
      if (browser) {
        return this._cacheGeo(this._applyLocation(browser.latitude, browser.longitude, 'browser'));
      }
      this._browserGeoFailed = true;
    }

    // Try Google Geolocation API if key is configured
    const apiKey = this.config?.googleGeoApiKey;
    if (apiKey) {
      const google = await this._tryGoogleGeolocation(apiKey);
      if (google) {
        return this._cacheGeo(this._applyLocation(google.latitude, google.longitude, 'google-api'));
      }
    }

    // Fall back to IP-based geolocation (free, no key)
    const ip = await this._tryIpGeolocation();
    if (ip) {
      return this._cacheGeo(this._applyLocation(ip.latitude, ip.longitude, 'ip-geolocation'));
    }

    log.warn('All geolocation methods failed');
    return null;
  }

  /** Cache a resolved geolocation result. @private */
  _cacheGeo(location) {
    this._geoCache = { location, ts: Date.now() };
    return location;
  }

  /**
   * Extract config values from CMS display tags using key|value convention.
   * Tags like "geoApiKey|AIzaSy..." are parsed and applied to player config.
   * @param {string[]} tags - Array of tag strings from RegisterDisplay
   * @private
   */
  _applyTagConfig(tags) {
    if (!Array.isArray(tags) || tags.length === 0) return;

    const TAG_CONFIG_MAP = {
      'geoApiKey': 'googleGeoApiKey',
    };

    for (const tag of tags) {
      const pipeIdx = tag.indexOf('|');
      if (pipeIdx === -1) continue;

      const key = tag.substring(0, pipeIdx);
      const value = tag.substring(pipeIdx + 1);
      const configKey = TAG_CONFIG_MAP[key];

      if (configKey && value && this.config) {
        log.info(`Config from CMS tag: ${key} → ${configKey}`);
        this.config[configKey] = value;
      }
    }
  }

  _applyLocation(lat, lng, source) {
    log.info(`Geolocation (${source}): ${lat.toFixed(4)}, ${lng.toFixed(4)}`);

    if (this.schedule?.setLocation) {
      this.schedule.setLocation(lat, lng);
    }

    this.emit('location-updated', { latitude: lat, longitude: lng, source });
    this.checkSchedule();

    return { latitude: lat, longitude: lng };
  }

  /**
   * Try the browser Geolocation API (navigator.geolocation).
   * @returns {Promise<{latitude: number, longitude: number}|null>}
   * @private
   */
  async _tryBrowserGeolocation() {
    if (typeof navigator === 'undefined' || !navigator.geolocation) return null;

    try {
      const position = await new Promise((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(resolve, reject, {
          timeout: 10000,
          maximumAge: 300000, // 5 minutes
          enableHighAccuracy: false
        });
      });
      return { latitude: position.coords.latitude, longitude: position.coords.longitude };
    } catch (error) {
      log.warn('Browser geolocation failed:', error?.message || error);
      return null;
    }
  }

  /**
   * Try Google Geolocation API (direct HTTPS POST, bypasses Chromium's built-in service).
   * @param {string} apiKey - Google API key
   * @returns {Promise<{latitude: number, longitude: number}|null>}
   * @private
   */
  async _tryGoogleGeolocation(apiKey) {
    try {
      const res = await fetch(
        `https://www.googleapis.com/geolocation/v1/geolocate?key=${apiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ considerIp: true }),
          signal: AbortSignal.timeout(5000)
        }
      );
      if (!res.ok) {
        log.warn(`Google Geolocation API returned ${res.status}`);
        return null;
      }
      const data = await res.json();
      if (data.location?.lat != null && data.location?.lng != null) {
        return { latitude: data.location.lat, longitude: data.location.lng };
      }
      return null;
    } catch (error) {
      log.warn('Google Geolocation API failed:', error?.message || error);
      return null;
    }
  }

  /**
   * Try IP-based geolocation using free HTTPS providers (no API key needed).
   * Tries ipapi.co first, then freeipapi.com as fallback.
   * @returns {Promise<{latitude: number, longitude: number}|null>}
   * @private
   */
  async _tryIpGeolocation() {
    const providers = [
      {
        url: 'https://ipapi.co/json/',
        parse: (data) => data.latitude != null && data.longitude != null
          ? { latitude: data.latitude, longitude: data.longitude }
          : null
      },
      {
        url: 'https://freeipapi.com/api/json',
        parse: (data) => data.latitude != null && data.longitude != null
          ? { latitude: data.latitude, longitude: data.longitude }
          : null
      }
    ];

    for (const provider of providers) {
      try {
        const res = await fetch(provider.url, { signal: AbortSignal.timeout(5000) });
        if (!res.ok) continue;
        const data = await res.json();
        const location = provider.parse(data);
        if (location) return location;
      } catch (error) {
        log.warn(`IP geolocation (${provider.url}) failed:`, error?.message || error);
      }
    }
    return null;
  }

  /**
   * Re-evaluate current schedule and switch layouts if needed.
   * Called after location updates or other schedule-affecting changes.
   */
  checkSchedule() {
    const layoutFiles = this.schedule.getCurrentLayouts();
    this.emit(E.LAYOUTS_SCHEDULED, layoutFiles);
    this._evaluateAndSwitchLayout(layoutFiles, '');
  }

  /**
   * Use metric values pushed by the CMS (called by XMR wrapper), such as an
   * emergency alert, and evaluate the schedule again now and when they expire.
   * @param {Array<{metric: string, value: string, ttl: number}>} updates - ttl in seconds
   */
  updateCriteria(updates) {
    if (!this.schedule?.setCriteriaValues) return;
    this.schedule.setCriteriaValues(updates);
    this.checkSchedule();
    for (const ttl of new Set(updates.map(u => Number(u.ttl) || 0))) {
      if (ttl <= 0) continue;
      const timer = setTimeout(() => {
        this._criteriaTimers.delete(timer);
        this.checkSchedule();
      }, Math.min(ttl * 1000 + 500, 2 ** 31 - 1));
      this._criteriaTimers.add(timer);
    }
  }

  /**
   * Capture screenshot (called by XMR wrapper)
   * Emits event for platform layer to handle
   */
  async captureScreenshot() {
    log.info('Screenshot requested');
    this.emit(E.SCREENSHOT_REQUEST);
  }

  /**
   * Change to a specific layout (called by XMR wrapper)
   * Tracks override state so revertToSchedule() can undo it.
   * @param {number|string} layoutId
   * @param {Object} [options]
   * @param {number} [options.duration] - Seconds that it stays, repeated if it
   *   is shorter; without a duration it is played once
   * @param {string} [options.changeMode] - 'queue': after the pushed layout that
   *   is active now, if any; 'replace' (default): now, and forget the queued ones
   */
  async changeLayout(layoutId, options) {
    log.info('Layout change requested via XMR:', layoutId);
    const change = {
      layoutId: parseInt(layoutId, 10),
      type: 'change',
      duration: options?.duration || 0,
      changeMode: options?.changeMode || 'replace',
    };
    if (change.changeMode === 'queue' && this._layoutOverride?.type === 'change') {
      this._changeQueue.push(change);
      log.info(`Layout ${change.layoutId} waits for pushed layout ${this._layoutOverride.layoutId} to finish`);
      return;
    }
    this._changeQueue = [];
    this._startChange(change);
  }

  /** Give the screen to a pushed layout. Its time starts now. */
  _startChange(change) {
    this._layoutOverride = change;
    // Before the request: the platform may answer at once that it has failed
    this._scheduleAutoRevert(change.layoutId, change.duration, 'Layout override');
    this.currentLayoutId = null; // Force re-render
    this._requestLayout(change.layoutId);
  }

  /** Start the pushed layout that waits longest. @returns {boolean} false if none waits */
  _startQueuedChange() {
    const change = this._changeQueue.shift();
    if (change) this._startChange(change);
    return change !== undefined;
  }

  /** The time of the active override is over: the next pushed layout, or the schedule */
  _finishOverride() {
    if (!this._startQueuedChange()) this.revertToSchedule();
  }

  /**
   * Change to the layout with this code identifier (navLayout actions).
   * Layout ids change on every publish; codes do not. A number that is not
   * the code of any required layout is taken as a layout id.
   * @param {string} layoutCode
   */
  async changeLayoutByCode(layoutCode) {
    const code = String(layoutCode);
    const files = this._lastRequiredFiles.length > 0
      ? this._lastRequiredFiles
      : this._offlineCache.requiredFiles?.files || [];
    const layout = files.find(f => f.type === 'layout' && f.code === code);
    if (!layout && !/^\d+$/.test(code)) {
      log.warn('No layout with code:', code);
      return;
    }
    return this.changeLayout(layout ? layout.id : code);
  }

  /**
   * Push an overlay layout on top of current content (called by XMR wrapper)
   * @param {number|string} layoutId - Layout to overlay
   */
  async overlayLayout(layoutId, options) {
    log.info('Overlay layout requested via XMR:', layoutId);
    const id = parseInt(layoutId, 10);
    const duration = options?.duration || 0;
    this._changeQueue = []; // the overlay ends the override they wait for
    this._layoutOverride = { layoutId: id, type: 'overlay', duration };
    this.emit(E.OVERLAY_LAYOUT_REQUEST, id);
    this._scheduleAutoRevert(id, duration, 'Overlay');
  }

  /**
   * An overlay played for the duration of its layout (called by the platform layer).
   * A pushed overlay without a duration of its own ends now.
   */
  overlayPlayed(layoutId) {
    const override = this._layoutOverride;
    if (override?.type === 'overlay' && override.layoutId === layoutId && !override.duration) {
      this.revertToSchedule();
    }
  }

  /**
   * Revert to scheduled content after changeLayout/overlayLayout override.
   * Pushed layouts that wait in the queue are forgotten.
   */
  async revertToSchedule() {
    log.info('Reverting to scheduled content');
    const override = this._layoutOverride;
    this._layoutOverride = null;
    this._changeQueue = [];
    clearTimeout(this._autoRevertTimer);
    const running = this._preparingLayoutId ?? this.currentLayoutId;
    const scheduleRuns = override && running && running !== override.layoutId && this._findInQueue(running);
    if (override?.type === 'overlay' || scheduleRuns) {
      // The layout underneath never stopped, or the pushed one never got the screen
      this.emit(E.REVERT_TO_SCHEDULE);
      return;
    }
    this.currentLayoutId = null;
    this.emit(E.REVERT_TO_SCHEDULE);

    // Re-evaluate schedule to get the right layout
    const layoutFiles = this.schedule.getCurrentLayouts();
    if (layoutFiles.length > 0) {
      const layoutFile = layoutFiles[0];
      const layoutId = parseLayoutFile(layoutFile);
      this._requestLayout(layoutId);
    } else {
      this.emit(E.NO_LAYOUTS_SCHEDULED);
    }
  }

  /**
   * Purge all cached content and re-download (called by XMR wrapper)
   */
  async purgeAll() {
    log.info('Purge all cache requested via XMR');
    this._lastCheckRf = null;
    this._lastCheckSchedule = null;
    this.emit(E.PURGE_ALL_REQUEST);
    // Trigger immediate re-collection after purge
    return this.collectNow();
  }

  /**
   * Execute a command (HTTP only in browser context)
   * @param {string} commandCode - The command code from CMS
   * @param {Object} [commands] - Commands map, by default this display's commands from the CMS
   */
  async executeCommand(commandCode, commands = this.displayCommands) {
    log.info('Execute command requested:', commandCode);

    if (!commands || !commands[commandCode]) {
      log.warn('Unknown command code:', commandCode);
      this._lastCommandSuccess = false;
      this.emit(E.COMMAND_RESULT, { code: commandCode, success: false, reason: 'Unknown command' });
      return;
    }

    const command = commands[commandCode];
    const commandString = command.commandString || command.value || '';

    // Only HTTP commands are possible in a browser
    if (commandString.startsWith('http|')) {
      try {
        const status = await sendHttpCommand(commandString, command.layoutId);
        // The validation string is a regular expression for the output: here, the status
        const success = command.validationString
          ? new RegExp(command.validationString).test(String(status))
          : status >= 200 && status < 300;
        this._lastCommandSuccess = success;
        log.info(`HTTP command ${commandCode} result: ${status}`);
        this.emit(E.COMMAND_RESULT, { code: commandCode, success, status });
      } catch (error) {
        this._lastCommandSuccess = false;
        log.error(`HTTP command ${commandCode} failed:`, error);
        this.emit(E.COMMAND_RESULT, { code: commandCode, success: false, reason: error.message });
      }
    } else {
      // Emit event for platform layer (Electron/Chromium) to handle native commands
      // (shell, RS232, Android intent, etc.)
      log.info('Delegating non-HTTP command to platform layer:', commandCode);
      this.emit(E.EXECUTE_NATIVE_COMMAND, { code: commandCode, commandString, layoutId: command.layoutId });
    }
  }

  /**
   * Trigger a webhook action (called by XMR wrapper)
   * @param {string} triggerCode - The trigger code to fire
   */
  triggerWebhook(triggerCode) {
    log.info('Webhook trigger from XMR:', triggerCode);
    this.handleTrigger(triggerCode);
  }

  /**
   * Force refresh of data connectors (called by XMR wrapper)
   */
  refreshDataConnectors() {
    log.info('Data connector refresh requested via XMR');
    this.dataConnectorManager.refreshAll();
    this.emit('data-connectors-refreshed');
  }

  /**
   * Submit media inventory to CMS
   * Reports which files are cached and complete.
   * @param {Array} files - List of files from RequiredFiles
   */
  async submitMediaInventory(files) {
    if (!files || files.length === 0) return;

    try {
      // Build inventory XML: <files><file type="media" id="1" complete="1" md5="abc" lastChecked="123"/></files>
      // complete: use file.complete if set by caller (cache layer), default to "1"
      const now = Math.floor(Date.now() / 1000);
      const fileEntries = files
        .filter(f => ['media', 'layout', 'resource', 'dependency', 'widget'].includes(f.type))
        .map(f => {
          const complete = f.complete !== undefined ? (f.complete ? '1' : '0') : '1';
          const fileType = f.fileType ? ` fileType="${f.fileType}"` : '';
          return `<file type="${f.type}" id="${f.id}" complete="${complete}" md5="${f.md5 || ''}" lastChecked="${now}"${fileType}/>`;
        })
        .join('');
      const inventoryXml = `<files>${fileEntries}</files>`;

      await this.xmds.mediaInventory(inventoryXml);
      log.info(`Media inventory submitted: ${files.length} files`);
      this.emit('media-inventory-submitted', files.length);
    } catch (error) {
      log.warn('MediaInventory submission failed:', error);
    }
  }

  /**
   * BlackList a media file (report broken media to CMS)
   * @param {string|number} mediaId - The media ID
   * @param {string} type - File type ('media' or 'layout')
   * @param {string} reason - Reason for blacklisting
   */
  async blackList(mediaId, type, reason) {
    try {
      await this.xmds.blackList(mediaId, type, reason);
      this.emit('media-blacklisted', { mediaId, type, reason });
    } catch (error) {
      log.warn('BlackList failed:', error);
    }
  }

  /**
   * Report a layout render failure. After N consecutive failures
   * (default 3), the layout is blacklisted and skipped in schedule
   * evaluation. Blacklisted layouts are reported to CMS via the
   * BlackList XMDS method.
   *
   * @param {number} layoutId - The layout that failed
   * @param {string} reason - Human-readable failure description
   */
  reportLayoutFailure(layoutId, reason) {
    const id = Number(layoutId);
    this._statusCode = 3; // Error — layout failed to render

    const { blacklisted, failures } = this._layoutBlacklist.recordFailure(id, reason);
    if (blacklisted && failures === 3) {
      // Newly blacklisted (threshold just reached)
      this.emit('layout-blacklisted', { layoutId: id, reason, failures });
      this.blackList(id, 'layout', reason);
    }
  }

  reportLayoutSuccess(layoutId) {
    const wasBlacklisted = this._layoutBlacklist.recordSuccess(Number(layoutId));
    if (wasBlacklisted) {
      this.emit('layout-unblacklisted', { layoutId: Number(layoutId) });
    }
  }

  isLayoutBlacklisted(layoutId) {
    return this._layoutBlacklist.isBlacklisted(layoutId);
  }

  getBlacklistedLayouts() {
    return this._layoutBlacklist.getBlacklistedIds();
  }

  resetBlacklist() {
    if (this._layoutBlacklist.reset() > 0) {
      this.emit('blacklist-reset');
    }
  }

  /**
   * Check if currently in a layout override (from XMR changeLayout/overlayLayout)
   */
  isLayoutOverridden() {
    return this._layoutOverride !== null;
  }

  /**
   * Handle interactive trigger (from IC or touch events)
   * Looks up matching action in schedule and executes it
   * @param {string} triggerCode - The trigger code from the IC request
   */
  handleTrigger(triggerCode) {
    const action = this.schedule.findActionByTrigger(triggerCode);
    if (!action) {
      log.debug('No scheduled action matches trigger:', triggerCode);
      return;
    }

    log.info(`Action triggered: ${action.actionType} (trigger: ${triggerCode})`);

    switch (action.actionType) {
      case 'navLayout':
      case 'navigateToLayout':
        if (action.layoutCode) {
          this.changeLayoutByCode(action.layoutCode);
        }
        break;
      case 'navWidget':
      case 'navigateToWidget':
        this.emit(E.NAVIGATE_TO_WIDGET, action);
        break;
      case 'command':
        this.executeCommand(action.commandCode);
        break;
      default:
        log.warn('Unknown action type:', action.actionType);
    }
  }

  /**
   * Run the data connectors scheduled now, and check again when that changes.
   */
  updateDataConnectors() {
    this.dataConnectorManager.setConnectors(this.schedule.getDataConnectors());

    clearTimeout(this._dataConnectorTimer);
    const next = this.schedule.getNextDataConnectorChange?.();
    if (next) {
      const wait = Math.min(next.getTime() - Date.now() + 1000, 2 ** 31 - 1);
      this._dataConnectorTimer = setTimeout(() => this.updateDataConnectors(), wait);
    }
  }

  /**
   * Process scheduled commands from the CMS schedule.
   * Runs each command whose time has arrived, once (tracked by code+date key in
   * _executedCommands, saved to disk before the command runs), and sets a timer
   * for the next one. Commands more than MAX_COMMAND_DELAY_MS late are skipped.
   */
  async _processScheduledCommands() {
    clearTimeout(this._commandTimer);
    this._commandTimer = null;
    if (!this.schedule?.getCommands) return;

    const commands = this.schedule.getCommands();
    if (commands.length === 0) return;

    await this._offlineDbReady;
    if (!(await this._loadExecutedCommands())) {
      log.error('Scheduled commands not run: cannot tell which ones already ran');
      return;
    }

    const now = Date.now();
    const due = [];
    let nextTime = Infinity;

    for (const command of commands) {
      if (!command.code || !command.date) continue;

      // Unique key to track execution (same command can be scheduled multiple times)
      const commandKey = `${command.code}|${command.date}`;

      // Skip already executed commands
      if (this._executedCommands.has(commandKey)) continue;

      const commandTime = new Date(command.date).getTime();
      if (isNaN(commandTime)) {
        log.warn('Scheduled command has invalid date:', command.date);
        continue;
      }

      if (commandTime > now) {
        nextTime = Math.min(nextTime, commandTime);
      } else if (now - commandTime > MAX_COMMAND_DELAY_MS) {
        log.info(`Skipping scheduled command ${command.code}: too late (scheduled: ${command.date})`);
      } else if (this.schedule.matchesCriteria?.(command) === false) {
        log.info(`Scheduled command ${command.code} not run: its criteria are not met`);
      } else {
        this._executedCommands.add(commandKey);
        due.push({ command, commandKey });
      }
    }

    if (nextTime !== Infinity) {
      clearTimeout(this._commandTimer);
      this._commandTimer = setTimeout(
        () => this._processScheduledCommands(),
        Math.min(nextTime - now, MAX_COMMAND_WAIT_MS)
      );
    }

    if (due.length === 0) return;

    // Save first: a command such as reboot may end this process at once
    if (!(await this._saveExecutedCommands(now))) {
      for (const { commandKey } of due) this._executedCommands.delete(commandKey);
      log.error('Scheduled commands not run: could not save them as executed');
      return;
    }

    for (const { command } of due) {
      log.info(`Executing scheduled command: ${command.code} (scheduled: ${command.date})`);

      // Handle built-in commands directly
      if (command.code === 'collectNow') {
        // Trigger immediate collection on next tick (avoid re-entrance)
        setTimeout(() => this.collectNow().catch(e => log.error('collectNow command failed:', e)), 0);
      } else {
        // Emit event for platform layer to handle (reboot, restart, etc.)
        this.emit(E.SCHEDULED_COMMAND, command);
      }
    }
  }

  /** Save the executed commands to disk, dropping old ones. Resolves to false on failure. */
  _saveExecutedCommands(now) {
    for (const key of this._executedCommands) {
      const time = new Date(key.slice(key.lastIndexOf('|') + 1)).getTime();
      if (now - time > EXECUTED_COMMAND_KEEP_MS) this._executedCommands.delete(key);
    }
    return this._offlineSave('executedCommands', [...this._executedCommands], { durability: 'strict' });
  }

  /**
   * Fetch weather data from CMS and pass to schedule for criteria evaluation.
   * Non-blocking: weather fetch failure doesn't prevent schedule evaluation.
   */
  async _fetchWeatherData() {
    if (!this.xmds?.getWeather || !this.schedule?.setWeatherData) return;
    if (this.xmds.schemaVersion < 7) return; // GetWeather was added in XMDS v7

    try {
      const weatherJson = await this.xmds.getWeather();
      const weatherData = typeof weatherJson === 'string' ? JSON.parse(weatherJson) : weatherJson;
      if (weatherData?.error !== undefined) throw new Error(weatherData.message);
      this.schedule.setWeatherData(weatherData);
      log.info('Weather data updated:', Object.keys(weatherData).join(', '));
    } catch (e) {
      log.warn('GetWeather failed (non-critical):', e?.message || e);
    }
  }

  /**
   * Get the DataConnectorManager instance
   * Used by platform layer to serve data to widgets via IC /realtime
   * @returns {DataConnectorManager}
   */
  getDataConnectorManager() {
    return this.dataConnectorManager;
  }

  /**
   * Set the SyncManager instance for multi-display coordination.
   * Called by platform layer after RegisterDisplay returns syncConfig.
   *
   * @param {SyncManager} syncManager - SyncManager instance
   */
  setSyncManager(syncManager) {
    this.syncManager = syncManager;
    log.info('SyncManager attached:', syncManager.isLead ? 'LEAD' : 'FOLLOWER');
  }

  /**
   * Check if this display is part of a sync group
   * @returns {boolean}
   */
  isInSyncGroup() {
    return this.syncConfig !== null;
  }

  /**
   * Check if this display is the sync group leader
   * @returns {boolean}
   */
  isSyncLead() {
    return this.syncConfig?.isLead === true;
  }

  /**
   * Get sync configuration
   * @returns {Object|null} { syncGroup, syncPublisherPort, syncSwitchDelay, syncVideoPauseDelay, isLead }
   */
  getSyncConfig() {
    return this.syncConfig;
  }

  // ── Timeline (offline schedule prediction) ─────────────────────────

  // Duration flow: renderer is the single source of truth.
  // 1. Renderer calculates duration from widgets → emits layoutDurationUpdated
  // 2. recordLayoutDuration stores it (with final flag) → persisted to IDB
  // 3. On restart, IDB restores correct durations → queue uses them immediately
  // No XLF parsing needed in core — the renderer already does this.

  /**
   * Calculate and log the upcoming playback timeline (next 2 hours).
   * Emits 'timeline-updated' with the full timeline array.
   */
  logUpcomingTimeline() {
    if (!this.schedule.getLayoutsAtTime) return; // Schedule doesn't support time queries

    // Fingerprint inputs: schedule CRC + sorted durations + current layout + media status.
    // When unchanged, re-emit the cached timeline — avoids time drift from
    // re-simulating with a new Date.now() anchor on every collection cycle.
    const durationEntries = [...this._layoutDurations.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v}`)
      .join('|');
    const mediaStatusEntries = [...this._layoutMediaStatus.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}:${v.ready}:${v.missingKey}`)
      .join('|');
    const pendingEntries = [...this.pendingLayouts.keys()].sort().join(',');
    const queuePos = this.schedule.getQueuePosition() || 0;
    const fingerprint = `${this._lastCheckSchedule}|${durationEntries}|${this.currentLayoutId}|${queuePos}|${mediaStatusEntries}|${pendingEntries}`;

    if (fingerprint === this._lastTimelineFingerprint && this._lastTimeline) {
      this.emit(E.TIMELINE_UPDATED, this._lastTimeline);
      return;
    }

    const { queue } = this.schedule.getScheduleQueue(this._layoutDurations, this._queueOptions);
    const timeline = calculateTimeline(queue, this.schedule.getQueuePosition(), {
      currentLayoutStartedAt: this._lastLayoutChangeTime ? new Date(this._lastLayoutChangeTime) : null,
      defaultLayout: this.schedule.schedule?.default || null,
      durations: this._layoutDurations,
    });
    if (timeline.length === 0) return;

    // Annotate entries with missingMedia from pendingLayouts (high authority)
    // and _layoutMediaStatus (proactive check, lower authority)
    for (const entry of timeline) {
      const layoutId = parseInt(entry.layoutFile.replace('.xlf', ''), 10);
      const pendingMedia = this.pendingLayouts.get(layoutId);
      if (pendingMedia && pendingMedia.length > 0) {
        // pendingLayouts takes priority — definitively missing
        entry.missingMedia = pendingMedia.map(String);
      } else {
        const status = this._layoutMediaStatus.get(entry.layoutFile);
        if (status && !status.ready && status.missing.length > 0) {
          entry.missingMedia = status.missing.map(String);
        }
      }
    }

    this._lastTimelineFingerprint = fingerprint;
    this._lastTimeline = timeline;

    const lines = timeline.slice(0, 20).map(e => {
      const s = e.startTime.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const end = e.endTime.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      const missingTag = e.missingMedia ? ` [MISSING: ${e.missingMedia.length} files]` : '';
      return `  ${s}-${end}  Layout ${e.layoutFile} (${e.duration}s)${e.isDefault ? ' [default]' : ''}${missingTag}`;
    });

    // Log warnings for layouts with missing media
    for (const entry of timeline) {
      if (entry.missingMedia) {
        log.warn(`[Timeline] Layout ${entry.layoutFile}: ${entry.missingMedia.length} files missing`);
      }
    }

    log.info(`[Timeline] Next ${timeline.length} plays:\n${lines.join('\n')}`);
    this.emit(E.TIMELINE_UPDATED, timeline);
  }

  /**
   * Set media readiness status for a layout (proactive async check from platform layer).
   * No-ops if value is unchanged to avoid fingerprint churn.
   * @param {string} layoutFile - Layout file (e.g. '100.xlf')
   * @param {boolean} ready - Whether all media is cached
   * @param {string[]} [missing] - Array of missing media IDs/filenames
   */
  setLayoutMediaStatus(layoutFile, ready, missing = []) {
    const existing = this._layoutMediaStatus.get(layoutFile);
    const missingKey = missing.slice().sort().join(',');
    if (existing && existing.ready === ready && existing.missingKey === missingKey) return;

    this._layoutMediaStatus.set(layoutFile, { ready, missing, missingKey });
    // Invalidate fingerprint to force timeline recalculation
    this._lastTimelineFingerprint = null;
  }

  /**
   * Record/correct a layout's actual duration (e.g., from video loadedmetadata).
   * Updates the durations map and re-logs the timeline if it changed.
   * @param {string} file - Layout file or layout ID string
   * @param {number} duration - Actual duration in seconds
   * @param {boolean} [final=false] - True when all videos in the layout have been probed
   */
  recordLayoutDuration(file, duration, final = false) {
    // Normalize: store under both "492" and "492.xlf" forms so that
    // calculateTimeline (which looks up "492.xlf") and other callers
    // (which use "492") always find the corrected value.
    const id = String(file).replace('.xlf', '');
    const xlfKey = id + '.xlf';

    // Definitive duration — never overwrite once set
    if (this._finalDurations.has(id)) return;

    const prev = this._layoutDurations.get(file);
    if (prev === duration && !final) return; // No change

    this._layoutDurations.set(id, duration);
    this._layoutDurations.set(xlfKey, duration);

    if (final) {
      this._finalDurations.add(id);
      this._finalDurations.add(xlfKey);
    }

    log.debug(`[Timeline] Duration corrected: layout ${file} ${prev || '?'}s → ${duration}s${final ? ' (final)' : ''}`);

    // Invalidate the cached schedule queue so the next getScheduleQueue() call
    // rebuilds with corrected durations (affects queue log and period calculation).
    this.schedule.invalidateQueue();

    // Debounce timeline recalculation — multiple video loadedmetadata events
    // can fire within milliseconds; collapse them into one recalculation.
    if (this._timelineRecalcTimer) clearTimeout(this._timelineRecalcTimer);
    this._timelineRecalcTimer = setTimeout(() => {
      this._timelineRecalcTimer = null;
      this.logUpcomingTimeline();
      this._offlineSave('durations', [...this._layoutDurations.entries()]);
      this._offlineSave('finalDurations', [...this._finalDurations]);
      this._offlineSave('durationsVersion', 2);
    }, 500);
  }

  /**
   * Cleanup
   */
  cleanup() {
    if (this.collectionInterval) {
      clearInterval(this.collectionInterval);
      this.collectionInterval = null;
    }

    if (this._faultReportingInterval) {
      clearInterval(this._faultReportingInterval);
      this._faultReportingInterval = null;
    }

    if (this._timelineRecalcTimer) {
      clearTimeout(this._timelineRecalcTimer);
      this._timelineRecalcTimer = null;
    }

    clearTimeout(this._firstCollectionTimer);
    clearInterval(this._overlayTimer);
    clearTimeout(this._autoRevertTimer);
    this._changeQueue = [];
    clearTimeout(this._commandTimer);
    this._commandTimer = null;
    for (const timer of this._criteriaTimers) clearTimeout(timer);
    this._criteriaTimers.clear();

    if (this.xmr) {
      this.xmr.stop();
      this.xmr = null;
    }

    // Stop multi-display sync
    if (this.syncManager) {
      this.syncManager.stop();
      this.syncManager = null;
    }

    clearTimeout(this._dataConnectorTimer);
    this.dataConnectorManager.cleanup();

    // Emit cleanup-complete before removing listeners
    this.emit('cleanup-complete');
    this.removeAllListeners();
  }

  /**
   * Get current layout ID
   */
  getCurrentLayoutId() {
    return this.currentLayoutId;
  }

  /**
   * Get known duration for a layout (from video metadata or XLF parse).
   * @param {number|string} layoutId
   * @returns {number|undefined}
   */
  getLayoutDuration(layoutId) {
    const id = String(layoutId);
    return this._layoutDurations.get(`${id}.xlf`) || this._layoutDurations.get(id);
  }

  /**
   * Check if collecting
   */
  isCollecting() {
    return this.collecting;
  }

  /**
   * Get pending layouts
   */
  getPendingLayouts() {
    return Array.from(this.pendingLayouts.keys());
  }

}
