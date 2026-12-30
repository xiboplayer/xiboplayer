// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * LogReporter - CMS logging for xiboplayers
 *
 * Collects and submits logs to CMS via XMDS.
 * Uses IndexedDB for persistent storage across sessions.
 *
 * @module @xiboplayer/stats/logger
 */

import {
  createLogger, openIDB, queryByIndex, deleteByIds, countByIndex, trimOldest,
  mapCmsLogLevel, LOG_LEVELS,
} from '@xiboplayer/utils';
import { formatDateTime, escapeXml } from './format-helpers.js';
import { faultCode } from './fault-list.js';
import { DEFAULT_MAX_LOGS, TRIM_EVERY_WRITES, submissionBatchSize } from './storage-limits.js';

const log = createLogger('@xiboplayer/stats');

// IndexedDB configuration
const DB_BASE = 'xibo-player-logs';
const DB_VERSION = 1;
const LOGS_STORE = 'logs';

/**
 * Numeric threshold for a CMS log level ('trace', 'debug', 'info', 'error',
 * 'off', ...). Entries below the threshold are not stored.
 * @param {string} cmsLevel
 * @returns {number}
 */
function levelThreshold(cmsLevel) {
  const level = String(cmsLevel || '').toLowerCase();
  if (level === 'off') return LOG_LEVELS.NONE;
  if (level === 'trace') return LOG_LEVELS.DEBUG;
  return LOG_LEVELS[mapCmsLogLevel(level)];
}

/**
 * Log reporter for CMS logging
 *
 * Stores log entries in IndexedDB and submits to CMS via XMDS.
 * Supports multiple log levels: error, audit, info, debug.
 *
 * @example
 * const reporter = new LogReporter();
 * await reporter.init();
 *
 * // Log messages
 * await reporter.error('Failed to load layout', 'PLAYER');
 * await reporter.info('Layout loaded successfully', 'PLAYER');
 *
 * // Get logs for submission
 * const logs = await reporter.getLogsForSubmission(100);
 * const xml = formatLogs(logs);
 * // ... submit to CMS ...
 * await reporter.clearSubmittedLogs(logs);
 */
export class LogReporter {
  /**
   * @param {string} [cmsId] - Optional CMS ID for namespaced IndexedDB
   * @param {Object} [options]
   * @param {number} [options.maxEntries] - Maximum stored log records; the
   *   oldest are dropped beyond this (default: 10000)
   */
  constructor(cmsId, options = {}) {
    this.db = null;
    this._dbName = cmsId ? `${DB_BASE}-${cmsId}` : DB_BASE;
    this._reportedFaults = new Map(); // code -> timestamp (deduplication)
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_LOGS;
    this._threshold = LOG_LEVELS.DEBUG; // store everything until setLevel()
    this._writesSinceTrim = 0;
  }

  /**
   * Set the minimum level that is stored for submission, using the CMS
   * display profile value ('trace', 'debug', 'info', 'error', 'off').
   * Entries below it are dropped instead of stored. Player faults are
   * always stored.
   *
   * @param {string} cmsLevel - CMS log level
   */
  setLevel(cmsLevel) {
    this._threshold = levelThreshold(cmsLevel);
  }

  /**
   * Initialize IndexedDB
   *
   * Creates logs store with index on 'submitted' field for fast queries.
   * Safe to call multiple times (idempotent).
   *
   * @returns {Promise<void>}
   * @throws {Error} If IndexedDB is not available or initialization fails
   */
  async init() {
    if (this.db) {
      log.debug('Log reporter already initialized');
      return;
    }

    try {
      this.db = await openIDB(this._dbName, DB_VERSION, LOGS_STORE, {
        keyPath: 'id',
        indexName: 'submitted',
        indexKey: 'submitted',
      });
      log.info('Logs database initialized');

      // Drop any backlog beyond the limit left by earlier runs (in the
      // background, so a large backlog does not delay startup)
      this.trim().catch(() => {});
    } catch (err) {
      log.error('Failed to open logs database:', err);
      throw err;
    }
  }

  /**
   * Log a message
   *
   * Stores a log entry in IndexedDB for later submission to CMS.
   *
   * @param {string} level - Log level: 'error', 'audit', 'info', or 'debug'
   * @param {string} message - Log message
   * @param {string} category - Log category (default: 'PLAYER')
   * @param {Object} [extra] - Optional extra fields (alertType, eventType)
   * @returns {Promise<void>}
   */
  async log(level, message, category = 'PLAYER', extra = null) {
    if (!this.db) {
      // Use console directly — NOT the logger — to avoid infinite feedback loop.
      // The logger dispatches to log sinks, and this method IS the sink target.
      console.warn('[LogReporter] Database not initialized, dropping log entry');
      return;
    }

    // Validate log level
    const validLevels = ['error', 'warning', 'audit', 'info', 'debug'];
    if (!validLevels.includes(level)) {
      level = 'info';
    }

    // Only store what the configured level asks for (faults always)
    if (!extra?.alertType && LOG_LEVELS[mapCmsLogLevel(level)] < this._threshold) {
      return;
    }

    const logEntry = {
      level,
      message,
      category,
      timestamp: new Date(),
      submitted: 0 // Use 0/1 instead of boolean for IndexedDB compatibility
    };

    // Add alert fields for faults (triggers CMS dashboard alerts)
    if (extra) {
      if (extra.alertType) logEntry.alertType = extra.alertType;
      if (extra.eventType) logEntry.eventType = extra.eventType;
    }

    try {
      await this._saveLog(logEntry);
      this._afterWrite();
      // NOTE: Do NOT call log.debug() here — it dispatches to sinks, which call
      // logReporter.log() again, creating an infinite async loop.
    } catch (error) {
      // Use console directly to avoid feedback loop
      console.error('[LogReporter] Failed to save log entry:', error);
      throw error;
    }
  }

  /**
   * Report a fault to CMS (special log entry that triggers alerts)
   *
   * Faults are log entries with alertType/eventType fields that cause the
   * CMS to show alerts on the display dashboard and optionally send emails.
   * Deduplicates by code: same fault code won't be reported again within
   * the cooldown period (default 5 minutes).
   *
   * @param {string} code - Fault code (e.g., 'LAYOUT_LOAD_FAILED')
   * @param {string} reason - Human-readable description
   * @param {number} [cooldownMs=300000] - Dedup cooldown in ms (default 5 min)
   * @returns {Promise<void>}
   */
  async reportFault(code, reason, cooldownMs = 300000) {
    // Deduplication: skip if same code was reported recently
    const lastReported = this._reportedFaults.get(code);
    if (lastReported && (Date.now() - lastReported) < cooldownMs) {
      return;
    }

    this._reportedFaults.set(code, Date.now());

    await this.log('error', reason, 'event', {
      alertType: 'Player Fault',
      eventType: code
    });

    log.info(`Fault reported: ${code} - ${reason}`);
  }

  /**
   * Get unsubmitted fault entries for dedicated fault submission.
   * Returns log entries that have alertType='Player Fault' and submitted=0.
   * These are the high-priority entries that should be submitted faster
   * than the normal log collection cycle.
   *
   * @param {number} [limit=10] - Maximum faults to return per batch
   * @returns {Promise<Array>} Array of fault log objects
   */
  async getFaultsForSubmission(limit = 10) {
    if (!this.db) return [];

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([LOGS_STORE], 'readonly');
      const store = transaction.objectStore(LOGS_STORE);
      const index = store.index('submitted');

      const request = index.openCursor(IDBKeyRange.only(0));
      const faults = [];

      request.onsuccess = (event) => {
        const cursor = event.target.result;

        if (cursor && faults.length < limit) {
          if (cursor.value.alertType === 'Player Fault') {
            faults.push(cursor.value);
          }
          cursor.continue();
        } else {
          resolve(faults);
        }
      };

      request.onerror = () => {
        log.error('Failed to retrieve faults:', request.error);
        reject(new Error(`Failed to retrieve faults: ${request.error}`));
      };
    });
  }

  /**
   * Log an error message
   *
   * Shorthand for log('error', message, category)
   *
   * @param {string} message - Error message
   * @param {string} category - Log category (default: 'PLAYER')
   * @returns {Promise<void>}
   */
  async error(message, category = 'PLAYER') {
    return this.log('error', message, category);
  }

  /**
   * Log an audit message
   *
   * Shorthand for log('audit', message, category)
   *
   * @param {string} message - Audit message
   * @param {string} category - Log category (default: 'PLAYER')
   * @returns {Promise<void>}
   */
  async audit(message, category = 'PLAYER') {
    return this.log('audit', message, category);
  }

  /**
   * Log an info message
   *
   * Shorthand for log('info', message, category)
   *
   * @param {string} message - Info message
   * @param {string} category - Log category (default: 'PLAYER')
   * @returns {Promise<void>}
   */
  async info(message, category = 'PLAYER') {
    return this.log('info', message, category);
  }

  /**
   * Log a debug message
   *
   * Shorthand for log('debug', message, category)
   *
   * @param {string} message - Debug message
   * @param {string} category - Log category (default: 'PLAYER')
   * @returns {Promise<void>}
   */
  async debug(message, category = 'PLAYER') {
    return this.log('debug', message, category);
  }

  /** @see queryByIndex in @xiboplayer/utils/idb */
  _queryByIndex(storeName, indexName, keyValue, limit) {
    return queryByIndex(this.db, storeName, indexName, keyValue, limit);
  }

  /** @see deleteByIds in @xiboplayer/utils/idb */
  _deleteByIds(storeName, records) {
    return deleteByIds(this.db, storeName, records.map(r => r.id));
  }

  /**
   * Count the newly written records and trim the store every
   * TRIM_EVERY_WRITES writes.
   * @private
   */
  _afterWrite() {
    if (++this._writesSinceTrim >= TRIM_EVERY_WRITES) {
      this._writesSinceTrim = 0;
      this.trim().catch(() => {});
    }
  }

  /**
   * Delete the oldest log records beyond `maxEntries`.
   *
   * @returns {Promise<number>} Number of deleted records
   */
  async trim() {
    if (!this.db) return 0;
    try {
      const deleted = await trimOldest(this.db, LOGS_STORE, this.maxEntries);
      if (deleted > 0) {
        // console, not the logger: logger output is fed back into this reporter
        console.warn(`[LogReporter] Dropped ${deleted} oldest log records (limit ${this.maxEntries})`);
      }
      return deleted;
    } catch (error) {
      console.error('[LogReporter] Failed to trim logs:', error);
      throw error;
    }
  }

  /**
   * Batch size for the next submission: 50, or 300 while 500 or more
   * logs are waiting (backlog).
   *
   * @returns {Promise<number>}
   */
  async getSubmissionBatchSize() {
    if (!this.db) return submissionBatchSize(0);
    const pending = await countByIndex(this.db, LOGS_STORE, 'submitted', IDBKeyRange.only(0));
    return submissionBatchSize(pending);
  }

  /**
   * Get logs ready for submission to CMS
   *
   * Returns unsubmitted logs up to the spec limit of 50 per batch.
   *
   * @param {number} [limit=50] - Maximum number of logs to return (spec max: 50)
   * @returns {Promise<Array>} Array of log objects
   */
  async getLogsForSubmission(limit = 50) {
    if (!this.db) {
      log.warn('Logs database not initialized');
      return [];
    }

    const logs = await this._queryByIndex(LOGS_STORE, 'submitted', IDBKeyRange.only(0), limit);
    log.debug(`Retrieved ${logs.length} unsubmitted logs (limit: ${limit})`);
    return logs;
  }

  /**
   * Clear submitted logs from database
   *
   * Deletes logs that were successfully submitted to CMS.
   *
   * @param {Array} logs - Array of log objects to delete
   * @returns {Promise<void>}
   */
  async clearSubmittedLogs(logs) {
    if (!this.db || !logs?.length) return;
    const deleted = await this._deleteByIds(LOGS_STORE, logs);
    log.debug(`Deleted ${deleted} submitted logs`);
  }

  /**
   * Get all logs (for debugging)
   *
   * @returns {Promise<Array>} All logs in database
   */
  async getAllLogs() {
    if (!this.db) {
      log.warn('Logs database not initialized');
      return [];
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([LOGS_STORE], 'readonly');
      const store = transaction.objectStore(LOGS_STORE);
      const request = store.getAll();

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = () => {
        log.error('Failed to get all logs:', request.error);
        reject(new Error(`Failed to get all logs: ${request.error}`));
      };
    });
  }

  /**
   * Clear all logs (for testing)
   *
   * @returns {Promise<void>}
   */
  async clearAllLogs() {
    if (!this.db) {
      log.warn('Logs database not initialized');
      return;
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([LOGS_STORE], 'readwrite');
      const store = transaction.objectStore(LOGS_STORE);
      const request = store.clear();

      request.onsuccess = () => {
        log.debug('Cleared all logs');
        resolve();
      };

      request.onerror = () => {
        log.error('Failed to clear all logs:', request.error);
        reject(new Error(`Failed to clear logs: ${request.error}`));
      };
    });
  }

  /**
   * Save a log entry to IndexedDB
   * @private
   */
  async _saveLog(logEntry) {
    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([LOGS_STORE], 'readwrite');
      const store = transaction.objectStore(LOGS_STORE);
      const request = store.add(logEntry);

      request.onsuccess = () => {
        resolve(request.result);
      };

      request.onerror = () => {
        // Check for quota exceeded error
        if (request.error.name === 'QuotaExceededError') {
          console.warn('[LogReporter] IndexedDB quota exceeded - cleaning old logs');
          this._cleanOldLogs().then(() => {
            // Retry once after cleanup
            const retryRequest = store.add(logEntry);
            retryRequest.onsuccess = () => resolve(retryRequest.result);
            retryRequest.onerror = () => reject(retryRequest.error);
          }).catch(reject);
        } else {
          reject(request.error);
        }
      };
    });
  }

  /**
   * Clean old logs when quota is exceeded
   * Deletes oldest 100 submitted logs
   * @private
   */
  async _cleanOldLogs() {
    if (!this.db) {
      return;
    }

    return new Promise((resolve, reject) => {
      const transaction = this.db.transaction([LOGS_STORE], 'readwrite');
      const store = transaction.objectStore(LOGS_STORE);
      const index = store.index('submitted');

      // Get oldest 100 submitted logs (use 1 for boolean true in IndexedDB)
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

          console.log(`[LogReporter] Cleaned ${toDelete.length} old logs due to quota`);
          resolve();
        }
      };

      request.onerror = () => {
        console.error('[LogReporter] Failed to clean old logs:', request.error);
        reject(request.error);
      };
    });
  }
}

/**
 * Format logs as XML for XMDS submission
 *
 * Converts array of log objects to XML format expected by CMS.
 *
 * XML format (spec-compliant):
 * ```xml
 * <logs>
 *   <log date="2026-02-10 12:00:00" category="error">
 *     <thread>main</thread>
 *     <method>collect</method>
 *     <message>Failed to load layout 123</message>
 *     <scheduleID>0</scheduleID>
 *   </log>
 * </logs>
 * ```
 *
 * @param {Array} logs - Array of log objects from getLogsForSubmission()
 * @param {Object} [options]
 * @param {boolean} [options.faultsAsEvents=true] - Write player faults as events, which the
 *   CMS turns into alerts. Pass false if it also gets them from ReportFaults.
 * @returns {string} XML string for XMDS SubmitLog
 *
 * @example
 * const logs = await reporter.getLogsForSubmission(100);
 * const xml = formatLogs(logs);
 * await xmds.submitLog(xml);
 */
export function formatLogs(logs, { faultsAsEvents = true } = {}) {
  if (!logs || logs.length === 0) {
    return '<logs></logs>';
  }

  const logElements = logs.map((logEntry) => {
    // Format date as "YYYY-MM-DD HH:MM:SS"
    const date = formatDateTime(logEntry.timestamp);

    // A fault becomes an alert in the CMS: category "event" and these child elements.
    // alertType "both" is an event that starts and ends at once.
    const isEvent = faultsAsEvents && Boolean(logEntry.alertType);
    const eventEls = isEvent
      ? `\n    <eventType>${escapeXml(logEntry.alertType)}</eventType>\n    <alertType>both</alertType>\n    <refId>${faultCode(logEntry.eventType)}</refId>`
      : '';

    // Spec categories for the rest: only "error" and "audit" are valid
    const category = isEvent ? 'event' : (logEntry.level === 'error' || logEntry.level === 'audit')
      ? logEntry.level : 'audit';

    // Build attributes on <log> element
    const attrs = [
      `date="${escapeXml(date)}"`,
      `category="${escapeXml(category)}"`
    ];

    // Build child elements (spec format: thread, method, message, scheduleID)
    const thread = escapeXml(logEntry.thread || 'main');
    const method = escapeXml(logEntry.method || logEntry.category || 'PLAYER');
    const message = escapeXml(logEntry.message);
    const scheduleId = escapeXml(String(logEntry.scheduleId || '0'));

    return `  <log ${attrs.join(' ')}>\n    <thread>${thread}</thread>\n    <method>${method}</method>\n    <message>${message}</message>\n    <scheduleID>${scheduleId}</scheduleID>${eventEls}\n  </log>`;
  });

  return `<logs>\n${logElements.join('\n')}\n</logs>`;
}

/**
 * Format fault log entries as JSON for XMDS ReportFaults submission.
 *
 * Converts fault log objects (from getFaultsForSubmission) into the JSON
 * string format expected by xmds.reportFaults().
 *
 * @param {Array} faults - Array of fault log objects from getFaultsForSubmission()
 * @returns {string} JSON string for XMDS ReportFaults
 *
 * @example
 * const faults = await reporter.getFaultsForSubmission();
 * if (faults.length > 0) {
 *   const json = formatFaults(faults);
 *   await xmds.reportFaults(json);
 * }
 */
export function formatFaults(faults) {
  if (!faults || faults.length === 0) return '[]';

  return JSON.stringify(faults.map(f => ({
    code: f.eventType || 'UNKNOWN',
    reason: f.message || '',
    date: formatDateTime(f.timestamp),
    layoutId: f.scheduleId || 0
  })));
}

