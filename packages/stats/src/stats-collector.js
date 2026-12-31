// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * StatsCollector - Proof of play tracking for Xibo CMS
 *
 * Tracks layout and widget playback for reporting to CMS via XMDS.
 * Uses IndexedDB for persistent storage across sessions.
 *
 * @module @xiboplayer/stats/collector
 */

import { createLogger, openIDB, queryByIndex, deleteByIds, countByIndex, trimOldest } from '@xiboplayer/utils';
import { formatDateTime, escapeXml } from './format-helpers.js';
import { DEFAULT_MAX_STATS, MAX_UNSAVED, TRIM_EVERY_WRITES, submissionBatchSize } from './storage-limits.js';

const log = createLogger('@xiboplayer/stats');

// IndexedDB configuration
const DB_BASE = 'xibo-player-stats';
const DB_VERSION = 1;
const STATS_STORE = 'stats';

/** Record with the plays that are running. It has no 'submitted': it is never sent. */
const RUNNING_ID = 'running';

/** How often the running plays are saved: a killed player loses at most this much of them */
const SAVE_RUNNING_MS = 5000;

/**
 * Stats collector for proof of play tracking
 *
 * Stores layout and widget playback statistics in IndexedDB.
 * Stats are submitted to CMS via XMDS SubmitStats API.
 *
 * @example
 * const collector = new StatsCollector();
 * await collector.init();
 *
 * // Track layout
 * await collector.startLayout(123, 456);
 * // ... layout plays ...
 * await collector.endLayout(123, 456);
 *
 * // Get stats for submission
 * const stats = await collector.getStatsForSubmission(50);
 * const xml = formatStats(stats);
 * // ... submit to CMS ...
 * await collector.clearSubmittedStats(stats);
 */
export class StatsCollector {
  /**
   * @param {string} [cmsId] - Optional CMS ID for namespaced IndexedDB
   * @param {Object} [options]
   * @param {number} [options.maxEntries] - Maximum stored stat records; the
   *   oldest are dropped beyond this (default: 100000)
   */
  constructor(cmsId, options = {}) {
    this.db = null;
    this._dbName = cmsId ? `${DB_BASE}-${cmsId}` : DB_BASE;
    this.inProgressStats = new Map(); // Track in-progress stats by key
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_STATS;
    this._writesSinceTrim = 0;
    this._unsaved = []; // Ended plays that could not be written yet
  }

  /**
   * Initialize IndexedDB
   *
   * Creates stats store with index on 'submitted' field for fast queries.
   * Safe to call multiple times (idempotent).
   *
   * @returns {Promise<void>}
   * @throws {Error} If IndexedDB is not available or initialization fails
   */
  async init() {
    if (this.db) {
      log.debug('Stats collector already initialized');
      return;
    }

    try {
      this.db = await openIDB(this._dbName, DB_VERSION, STATS_STORE, {
        keyPath: 'id',
        indexName: 'submitted',
        indexKey: 'submitted',
      });
      log.info('Stats database initialized');

      await this._endInterrupted().catch((err) => log.error('Failed to save interrupted plays:', err));
      setInterval(() => this._saveRunning(), SAVE_RUNNING_MS);

      // Drop any backlog beyond the limit left by earlier runs (in the
      // background, so a large backlog does not delay startup)
      this.trim().catch(() => {});
    } catch (err) {
      log.error('Failed to open stats database:', err);
      throw err;
    }
  }

  /**
   * Record where each layout and widget was played, as an engagement of its
   * statistic, for displays that move.
   * @param {(() => {latitude: number, longitude: number}|null)|null} provider -
   *   Returns the current position, or null not to record it
   */
  setLocationProvider(provider) {
    this._locationProvider = provider;
  }

  /** Current position as "latitude,longitude", or null if it is not known */
  _position() {
    const { latitude, longitude } = this._locationProvider?.() ?? {};
    const position = [parseFloat(latitude), parseFloat(longitude)];
    // 0,0 is what a CMS without a position sends
    if (!position.every(Number.isFinite) || position.every(n => n === 0)) return null;
    return position.join(',');
  }

  /**
   * Start tracking a layout
   *
   * Creates a new layout stat entry and tracks it as in-progress.
   * If a layout with the same ID is already in progress (replay),
   * silently ends the previous cycle and starts a new one.
   *
   * @param {number} layoutId - Layout ID from CMS
   * @param {number} scheduleId - Schedule ID that triggered this layout
   * @param {Object} [options] - Options
   * @param {boolean} [options.enableStat=true] - Whether stats are enabled for this layout
   * @returns {Promise<void>}
   */
  async startLayout(layoutId, scheduleId, options) {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return;
    }

    // Respect enableStat flag from XLF (layout/widget level stat suppression)
    if (options?.enableStat === false) {
      log.debug(`Stats disabled for layout ${layoutId} (enableStat=false)`);
      return;
    }

    // Key excludes scheduleId: only one layout instance can be in-progress at a time,
    // and scheduleId may change mid-play when a collection cycle completes.
    const key = `layout-${layoutId}`;

    // Layout replay: end previous cycle silently before starting new one
    const prev = this._finish(key);

    const stat = {
      type: 'layout',
      layoutId,
      scheduleId,
      start: new Date(),
      end: null,
      duration: 0,
      count: 1,
      submitted: 0 // Use 0/1 instead of boolean for IndexedDB compatibility
    };

    this.inProgressStats.set(key, stat);
    log.debug(`Started tracking layout ${layoutId} (schedule ${scheduleId})`);

    if (prev) {
      await this._saveStatSplit(prev);
      log.debug(`Layout ${layoutId} replay - ended previous cycle (${prev.duration}s)`);
    }
  }

  /**
   * End tracking a layout
   *
   * Finalizes the layout stat entry and saves it to IndexedDB.
   * Calculates duration in seconds.
   *
   * @param {number} layoutId - Layout ID from CMS
   * @param {number} scheduleId - Schedule ID that triggered this layout
   * @returns {Promise<void>}
   */
  async endLayout(layoutId, scheduleId) {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return;
    }

    const key = `layout-${layoutId}`;
    const stat = this._finish(key);

    if (!stat) {
      log.debug(`Layout ${layoutId} not found in progress (may have been ended by replay)`);
      return;
    }

    // Save to database (splitting at hour boundaries for CMS aggregation)
    try {
      await this._saveStatSplit(stat);
      log.debug(`Ended tracking layout ${layoutId} (${stat.duration}s)`);
    } catch (error) {
      log.error(`Failed to save layout stat ${layoutId}:`, error);
      throw error;
    }
  }

  /**
   * Start tracking a widget/media
   *
   * Creates a new media stat entry and tracks it as in-progress.
   * If a widget with the same key is already in progress (replay),
   * silently ends the previous cycle and starts a new one.
   *
   * @param {number} mediaId - Media ID from CMS
   * @param {number} layoutId - Parent layout ID
   * @param {number} scheduleId - Schedule ID
   * @param {string|number} [widgetId] - Widget ID (for non-library widgets with no mediaId)
   * @param {Object} [options] - Options
   * @param {boolean} [options.enableStat=true] - Whether stats are enabled for this widget
   * @returns {Promise<void>}
   */
  async startWidget(mediaId, layoutId, scheduleId, widgetId, options) {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return;
    }

    // Respect enableStat flag from XLF (layout/widget level stat suppression)
    if (options?.enableStat === false) {
      log.debug(`Stats disabled for widget ${mediaId} (enableStat=false)`);
      return;
    }

    // Key excludes scheduleId: it may change mid-play during collection cycles.
    const key = this._widgetKey(mediaId, layoutId, widgetId);

    // Widget replay: end previous cycle silently before starting new one
    const prev = this._finish(key);

    const stat = {
      type: 'media',
      mediaId,
      widgetId: widgetId || null,
      layoutId,
      scheduleId,
      start: new Date(),
      end: null,
      duration: 0,
      count: 1,
      submitted: 0 // Use 0/1 instead of boolean for IndexedDB compatibility
    };

    this.inProgressStats.set(key, stat);
    log.debug(`Started tracking widget ${mediaId} in layout ${layoutId}`);

    if (prev) {
      await this._saveStatSplit(prev);
      log.debug(`Widget ${mediaId} replay - ended previous cycle (${prev.duration}s)`);
    }
  }

  /**
   * End the play in progress under this key and forget it before anything is
   * written: the next play of the same key can start or end during the write.
   * @returns {Object|undefined} The ended play
   */
  _finish(key) {
    const stat = this.inProgressStats.get(key);
    if (!stat) return undefined;
    this.inProgressStats.delete(key);
    stat.end = new Date();
    stat.duration = Math.floor((stat.end - stat.start) / 1000);
    return stat;
  }

  /** In-progress key: two widgets of a layout can show the same media */
  _widgetKey(mediaId, layoutId, widgetId) {
    return widgetId ? `widget-${widgetId}-${layoutId}` : `media-${mediaId}-${layoutId}`;
  }

  /**
   * End tracking a widget/media
   *
   * Finalizes the media stat entry and saves it to IndexedDB.
   * Calculates duration in seconds.
   *
   * @param {number} mediaId - Media ID from CMS
   * @param {number} layoutId - Parent layout ID
   * @param {number} scheduleId - Schedule ID
   * @param {string|number} [widgetId] - Widget ID, as given to startWidget()
   * @returns {Promise<void>}
   */
  async endWidget(mediaId, layoutId, scheduleId, widgetId) {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return;
    }

    const key = this._widgetKey(mediaId, layoutId, widgetId);
    const stat = this._finish(key);

    if (!stat) {
      log.debug(`Widget ${mediaId} not found in progress (expected during layout transitions)`);
      return;
    }

    // Save to database (splitting at hour boundaries for CMS aggregation)
    try {
      await this._saveStatSplit(stat);
      log.debug(`Ended tracking widget ${mediaId} (${stat.duration}s)`);
    } catch (error) {
      log.error(`Failed to save widget stat ${mediaId}:`, error);
      throw error;
    }
  }

  /**
   * Record an event stat (point-in-time engagement data)
   *
   * Creates an instant stat entry with no duration. Used for tracking
   * interactive touches, webhook triggers, and other engagement events.
   * Unlike layout/widget stats, events have no start/end cycle.
   *
   * @param {string} tag - Event tag describing the interaction (e.g. 'touch', 'webhook')
   * @param {number} layoutId - Layout ID where the event occurred
   * @param {number} widgetId - Widget ID that triggered the event
   * @param {number} scheduleId - Schedule ID for the current schedule
   * @returns {Promise<void>}
   */
  async recordEvent(tag, layoutId, widgetId, scheduleId) {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return;
    }

    const now = new Date();
    const stat = {
      type: 'event',
      tag,
      layoutId,
      widgetId,
      scheduleId,
      start: now,
      end: now,
      duration: 0,
      count: 1,
      submitted: 0
    };

    try {
      await this._saveStat(stat);
      log.debug(`Recorded event '${tag}' for widget ${widgetId} in layout ${layoutId}`);
    } catch (error) {
      log.error(`Failed to record event '${tag}':`, error);
      throw error;
    }
  }

  /** @see queryByIndex in @xiboplayer/utils/idb */
  _queryByIndex(storeName, indexName, keyValue, limit) {
    return queryByIndex(this.db, storeName, indexName, keyValue, limit);
  }

  /** @see deleteByIds in @xiboplayer/utils/idb */
  _deleteByIds(storeName, records) {
    // An aggregated record stands for all the rows it was built from
    return deleteByIds(this.db, storeName, records.flatMap(r => r._rawIds ?? [r.id]));
  }

  /**
   * Delete the oldest stat records beyond `maxEntries`.
   *
   * @returns {Promise<number>} Number of deleted records
   */
  async trim() {
    if (!this.db) return 0;
    try {
      const deleted = await trimOldest(this.db, STATS_STORE, this.maxEntries);
      if (deleted > 0) {
        log.warn(`Dropped ${deleted} oldest stat records (limit ${this.maxEntries})`);
      }
      return deleted;
    } catch (error) {
      log.error('Failed to trim stats:', error);
      throw error;
    }
  }

  /**
   * Batch size for the next submission: 50, or 300 while 500 or more
   * stats are waiting (backlog).
   *
   * @returns {Promise<number>}
   */
  async getSubmissionBatchSize() {
    if (!this.db) return submissionBatchSize(0);
    const pending = await countByIndex(this.db, STATS_STORE, 'submitted', IDBKeyRange.only(0));
    return submissionBatchSize(pending);
  }

  /**
   * Get stats ready for submission to CMS
   *
   * Returns unsubmitted stats up to the specified limit.
   * Stats are ordered by ID (oldest first).
   *
   * @param {number} limit - Maximum number of stats to return (default: 50)
   * @returns {Promise<Array>} Array of stat objects
   */
  async getStatsForSubmission(limit = 50) {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return [];
    }

    const stats = await this._queryByIndex(STATS_STORE, 'submitted', IDBKeyRange.only(0), limit);
    log.debug(`Retrieved ${stats.length} unsubmitted stats`);
    return stats;
  }

  /**
   * Clear submitted stats from database
   *
   * Deletes stats that were successfully submitted to CMS.
   *
   * @param {Array} stats - Array of stat objects to delete
   * @returns {Promise<void>}
   */
  async clearSubmittedStats(stats) {
    if (!this.db || !stats?.length) return;
    const deleted = await this._deleteByIds(STATS_STORE, stats);
    log.debug(`Deleted ${deleted} submitted stats`);
  }

  /**
   * Get aggregated stats for submission
   *
   * Groups stats by (type, layoutId, mediaId, scheduleId, hour) and sums
   * durations/counts. Used when CMS aggregationLevel is 'Aggregate'.
   *
   * @param {number} limit - Maximum number of raw stats to read (default: 50)
   * @returns {Promise<Array>} Aggregated stat objects
   */
  async getAggregatedStatsForSubmission(limit = 50) {
    const rawStats = await this.getStatsForSubmission(limit);
    if (rawStats.length === 0) return [];

    // Group by (type, layoutId, mediaId, scheduleId, hour)
    const groups = new Map();
    for (const stat of rawStats) {
      const hour = stat.start instanceof Date
        ? stat.start.toISOString().slice(0, 13)
        : new Date(stat.start).toISOString().slice(0, 13);
      const key = `${stat.type}|${stat.layoutId}|${stat.mediaId || ''}|${stat.widgetId || ''}|${stat.tag || ''}|${stat.scheduleId}|${hour}`;

      if (groups.has(key)) {
        const group = groups.get(key);
        group.count += stat.count || 1;
        group.duration += stat.duration || 0;
        // Keep earliest start and latest end
        const statStart = stat.start instanceof Date ? stat.start : new Date(stat.start);
        const statEnd = stat.end instanceof Date ? stat.end : new Date(stat.end || stat.start);
        if (statStart < group.start) group.start = statStart;
        if (statEnd > group.end) group.end = statEnd;
        group._rawIds.push(stat.id);
        for (const { tag, duration, count } of stat.engagements ?? []) {
          const same = group.engagements?.find(e => e.tag === tag);
          if (same) {
            same.duration += duration;
            same.count += count;
          } else {
            group.engagements = [...group.engagements ?? [], { tag, duration, count }];
          }
        }
      } else {
        groups.set(key, {
          ...stat,
          ...(stat.engagements && { engagements: stat.engagements.map(e => ({ ...e })) }),
          start: stat.start instanceof Date ? stat.start : new Date(stat.start),
          end: stat.end instanceof Date ? stat.end : new Date(stat.end || stat.start),
          count: stat.count || 1,
          _rawIds: [stat.id]
        });
      }
    }

    return Array.from(groups.values());
  }

  /**
   * Get all stats (for debugging)
   *
   * @returns {Promise<Array>} All stats in database
   */
  async getAllStats() {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return [];
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([STATS_STORE], 'readonly');
      const store = transaction.objectStore(STATS_STORE);
      const request = store.getAll();

      request.onsuccess = () => {
        resolve(request.result.filter(stat => stat.id !== RUNNING_ID));
      };

      request.onerror = () => {
        log.error('Failed to get all stats:', request.error);
        reject(new Error(`Failed to get all stats: ${request.error}`));
      };
    });
  }

  /**
   * Clear all stats (for testing)
   *
   * @returns {Promise<void>}
   */
  async clearAllStats() {
    if (!this.db) {
      log.warn('Stats database not initialized');
      return;
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([STATS_STORE], 'readwrite');
      const store = transaction.objectStore(STATS_STORE);
      const request = store.clear();

      request.onsuccess = () => {
        log.debug('Cleared all stats');
        this.inProgressStats.clear();
        this._unsaved = [];
        resolve();
      };

      request.onerror = () => {
        log.error('Failed to clear all stats:', request.error);
        reject(new Error(`Failed to clear stats: ${request.error}`));
      };
    });
  }

  /**
   * Save stats to IndexedDB: all of them or none
   * @param {Object[]} stats
   * @private
   */
  async _saveStats(stats) {
    try {
      await this._writeStats(stats);
    } catch (error) {
      if (error?.name !== 'QuotaExceededError') throw error;
      log.error('IndexedDB quota exceeded - cleaning old stats');
      await this._cleanOldStats();
      await this._writeStats(stats); // Retry once after cleanup
    }
    this._afterWrite(stats.length);
  }

  /** @private */
  _saveStat(stat) {
    return this._saveStats([stat]);
  }

  /** @private */
  _writeStats(stats) {
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([STATS_STORE], 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error('Write aborted'));
      try {
        const store = transaction.objectStore(STATS_STORE);
        for (const stat of stats) store.add(stat);
        // In the same transaction, so that a play is either running or ended
        const plays = [...this.inProgressStats.values()];
        if (plays.length > 0) store.put({ id: RUNNING_ID, seen: new Date(), plays });
        else store.delete(RUNNING_ID);
        transaction.commit(); // Now: the page may be closing
      } catch (error) {
        reject(error);
        transaction.abort();
      }
    });
  }

  /**
   * Count the newly written records and trim the store every
   * TRIM_EVERY_WRITES writes.
   * @private
   */
  _afterWrite(count) {
    this._writesSinceTrim += count;
    if (this._writesSinceTrim >= TRIM_EVERY_WRITES) {
      this._writesSinceTrim = 0;
      this.trim().catch(() => {});
    }
  }

  /**
   * Split a stat record at hour boundaries.
   * If a stat spans multiple hours (e.g. 12:50→13:10), it is split into
   * separate records at each hour boundary for correct CMS aggregation.
   * Returns an array of one or more stat objects.
   * @param {Object} stat - Finalized stat with start, end, duration
   * @returns {Object[]}
   * @private
   */
  _splitAtHourBoundaries(stat) {
    const start = stat.start;
    const end = stat.end;

    // No split needed if start and end are in the same hour
    if (start.getFullYear() === end.getFullYear() &&
        start.getMonth() === end.getMonth() &&
        start.getDate() === end.getDate() &&
        start.getHours() === end.getHours()) {
      return [stat];
    }

    const results = [];
    let segStart = new Date(start.getTime());

    while (segStart < end) {
      // Next hour boundary: top of the next hour from segStart
      const nextHour = new Date(segStart.getTime());
      nextHour.setMinutes(0, 0, 0);
      nextHour.setHours(nextHour.getHours() + 1);

      const segEnd = nextHour < end ? nextHour : end;
      const duration = Math.floor((segEnd - segStart) / 1000);

      results.push({
        ...stat,
        start: new Date(segStart.getTime()),
        end: new Date(segEnd.getTime()),
        duration,
        count: 1
      });

      segStart = segEnd;
    }

    return results;
  }

  /**
   * Save a stat to IndexedDB, splitting at hour boundaries first.
   * What cannot be written is kept and written with the next stat.
   * @param {Object} stat - Finalized stat with start, end, duration
   * @private
   */
  async _saveStatSplit(stat) {
    const parts = this._splitAtHourBoundaries(stat);
    const position = this._position();
    for (const part of parts) {
      if (position) part.engagements = [{ tag: `LOCATION:${position}`, duration: part.duration, count: 1 }];
    }
    await this._saveWithUnsaved(parts);
  }

  /** @private */
  async _saveWithUnsaved(parts = []) {
    const stats = [...this._unsaved, ...parts];
    this._unsaved = [];
    try {
      await this._saveStats(stats);
    } catch (error) {
      this._unsaved = [...stats, ...this._unsaved].slice(-MAX_UNSAVED);
      throw error;
    }
  }

  /** Save the running plays, and the ended ones that could not be written yet */
  _saveRunning() {
    if (this.inProgressStats.size === 0 && this._unsaved.length === 0) return;
    this._saveWithUnsaved().catch((err) => log.debug('Running plays not saved:', err));
  }

  /**
   * End the plays that were running when the player was killed or lost its
   * power, at the last time they were seen.
   * @private
   */
  async _endInterrupted() {
    const record = await new Promise((resolve, reject) => {
      const request = this.db.transaction([STATS_STORE], 'readonly').objectStore(STATS_STORE).get(RUNNING_ID);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    if (!record) return;

    log.info(`Saving ${record.plays.length} plays that were interrupted at ${formatDateTime(record.seen)}`);
    await this._saveWithUnsaved(record.plays.flatMap((stat) => {
      const end = new Date(Math.max(stat.start, record.seen));
      return this._splitAtHourBoundaries({ ...stat, end, duration: Math.floor((end - stat.start) / 1000) });
    }));
  }

  /**
   * Clean old stats when quota is exceeded
   * Deletes oldest 100 submitted stats
   * @private
   */
  async _cleanOldStats() {
    if (!this.db) {
      return;
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([STATS_STORE], 'readwrite');
      const store = transaction.objectStore(STATS_STORE);
      const index = store.index('submitted');

      // Get oldest 100 submitted stats (use 1 for boolean true in IndexedDB)
      const request = index.openCursor(1);
      const toDelete = [];

      request.onsuccess = (event) => {
        const cursor = event.target.result;

        if (cursor && toDelete.length < 100) {
          toDelete.push(cursor.value.id);
          cursor.continue();
        } else {
          // Delete collected IDs
          toDelete.forEach((id) => {
            store.delete(id);
          });

          log.info(`Cleaned ${toDelete.length} old stats due to quota`);
          resolve();
        }
      };

      request.onerror = () => {
        log.error('Failed to clean old stats:', request.error);
        reject(request.error);
      };
    });
  }
}

/**
 * Format stats as XML for XMDS submission
 *
 * Converts array of stat objects to XML format expected by CMS.
 *
 * XML format:
 * ```xml
 * <stats>
 *   <stat type="layout" fromdt="2026-02-10 12:00:00" todt="2026-02-10 12:05:00"
 *         scheduleid="123" layoutid="456" count="1" duration="300" />
 *   <stat type="media" fromdt="2026-02-10 12:00:00" todt="2026-02-10 12:01:00"
 *         scheduleid="123" layoutid="456" mediaid="789" count="1" duration="60" />
 * </stats>
 * ```
 * where mediaid is the widget id.
 *
 * @param {Array} stats - Array of stat objects from getStatsForSubmission()
 * @returns {string} XML string for XMDS SubmitStats
 *
 * @example
 * const stats = await collector.getStatsForSubmission(50);
 * const xml = formatStats(stats);
 * await xmds.submitStats(xml);
 */
export function formatStats(stats) {
  if (!stats || stats.length === 0) {
    return '<stats></stats>';
  }

  const statElements = stats.map((stat) => {
    // Format dates as "YYYY-MM-DD HH:MM:SS"
    const fromdt = formatDateTime(stat.start);
    const todt = formatDateTime(stat.end || stat.start);

    // Build attributes
    const attrs = [
      `type="${escapeXml(stat.type)}"`,
      `fromdt="${escapeXml(fromdt)}"`,
      `todt="${escapeXml(todt)}"`,
      `scheduleid="${escapeXml(String(stat.scheduleId))}"`,
      `layoutid="${escapeXml(String(stat.layoutId))}"`,
    ];

    // Despite its name, the CMS takes mediaid as the widget id, and finds the
    // library media itself. Rows saved by older versions have no widgetId.
    if (stat.type === 'media' || stat.type === 'event') {
      const widgetId = stat.widgetId || stat.mediaId;
      if (widgetId) {
        attrs.push(`mediaid="${escapeXml(String(widgetId))}"`);
      }
    }

    if (stat.type === 'event' && stat.tag) {
      attrs.push(`tag="${escapeXml(stat.tag)}"`);
    }

    // Add count and duration
    attrs.push(`count="${escapeXml(String(stat.count))}"`);
    attrs.push(`duration="${escapeXml(String(stat.duration))}"`);

    if (stat.engagements?.length) {
      const engagements = stat.engagements.map(e =>
        `<engagement tag="${escapeXml(e.tag)}" duration="${escapeXml(String(e.duration))}" count="${escapeXml(String(e.count))}" />`);
      return `  <stat ${attrs.join(' ')}><engagements>${engagements.join('')}</engagements></stat>`;
    }
    return `  <stat ${attrs.join(' ')} />`;
  });

  return `<stats>\n${statElements.join('\n')}\n</stats>`;
}

