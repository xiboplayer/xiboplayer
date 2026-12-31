// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * DisplaySettings - CMS display settings management
 *
 * Parses and applies configuration from RegisterDisplay response.
 * Based on upstream electron-player implementation.
 *
 * Architecture:
 * ┌─────────────────────────────────────────────────────┐
 * │ PlayerCore                                          │
 * │ - Receives RegisterDisplay response                 │
 * │ - Passes to DisplaySettings.applySettings()         │
 * └─────────────────────────────────────────────────────┘
 *                          ↓
 * ┌─────────────────────────────────────────────────────┐
 * │ DisplaySettings (this module)                       │
 * │ - Parse all CMS settings                            │
 * │ - Validate and normalize values                     │
 * │ - Apply collection interval                         │
 * │ - Check download windows                            │
 * │ - Handle screenshot requests                        │
 * │ - Emit events on changes                            │
 * └─────────────────────────────────────────────────────┘
 *                          ↓
 * ┌─────────────────────────────────────────────────────┐
 * │ Platform Layer (PWA/Electron/Mobile)                │
 * │ - Listen for setting change events                  │
 * │ - Update UI with display name                       │
 * │ - Handle screenshot requests                        │
 * │ - Respect download windows                          │
 * └─────────────────────────────────────────────────────┘
 *
 * Usage:
 *   const settings = new DisplaySettings();
 *   settings.applySettings(regResult.settings);
 *
 *   // Get settings
 *   const collectInterval = settings.getCollectInterval();
 *   const canDownload = settings.isInDownloadWindow();
 *
 *   // Listen for changes
 *   settings.on('interval-changed', (newInterval) => { ... });
 */

import { EventEmitter, createLogger } from '@xiboplayer/utils';

const log = createLogger('DisplaySettings');

export class DisplaySettings extends EventEmitter {
  constructor() {
    super();

    // Current settings (with defaults)
    this.settings = {
      // Collection
      collectInterval: 300, // seconds (5 minutes default)

      // Display info
      displayName: 'Unknown Display',
      displayTimeZone: null, // IANA name; null = the one of the computer
      sizeX: 1920,
      sizeY: 1080,

      // Player area from the display profile (sizeX/sizeY/offsetX/offsetY):
      // size and position of the player. 0 = full window (CMS default).
      playerArea: { width: 0, height: 0, left: 0, top: 0 },

      // Stats
      statsEnabled: false,
      aggregationLevel: 'Individual', // or 'Aggregate'
      recordGeoLocation: false, // add the position to each proof of play

      // Logging
      logLevel: 'error', // 'error', 'audit', 'info', 'debug'

      // XMR
      xmrNetworkAddress: null,
      xmrWebSocketAddress: null,
      xmrCmsKey: null,

      // Tell the CMS about every layout change, not only at each collection
      notifyCurrentLayout: true,

      // Features
      preventSleep: true,
      enableMouse: null, // null = the profile does not have the setting
      embeddedServerPort: 9696,
      screenshotInterval: 120, // seconds
      screenshotSize: 0, // pixels of the largest side, 0 = size of the screen

      // Download windows
      downloadStartWindow: null,
      downloadEndWindow: null,

      // Files downloaded at the same time, null = the CMS does not say
      maxConcurrentDownloads: null,

      // License
      licenceCode: null,

      // SSP (ad space)
      isSspEnabled: false,

      // Show a changed layout at once, not when it starts again
      expireModifiedLayouts: false,
    };
  }

  /**
   * Apply settings from RegisterDisplay response
   * @param {Object} settings - Raw settings from CMS
   * @returns {Object} Applied settings with changes
   */
  applySettings(settings) {
    if (!settings) {
      log.warn('No settings provided');
      return { changed: [], settings: this.settings };
    }

    const changes = [];
    const oldInterval = this.settings.collectInterval;

    // Parse all settings with defaults
    // Handle both lowercase and CamelCase (uppercase first letter)
    this.settings.collectInterval = this.parseCollectInterval(settings.collectInterval || settings.CollectInterval);
    this.settings.displayName = settings.displayName || settings.DisplayName || this.settings.displayName;
    this.settings.displayTimeZone = (settings.displayTimeZone ?? settings.DisplayTimeZone ?? this.settings.displayTimeZone) || null;
    this.settings.sizeX = parseInt(settings.sizeX || settings.SizeX || this.settings.sizeX);
    this.settings.sizeY = parseInt(settings.sizeY || settings.SizeY || this.settings.sizeY);
    this.settings.playerArea = {
      width: this.parseInteger(settings.sizeX ?? settings.SizeX),
      height: this.parseInteger(settings.sizeY ?? settings.SizeY),
      left: this.parseInteger(settings.offsetX ?? settings.OffsetX),
      top: this.parseInteger(settings.offsetY ?? settings.OffsetY),
    };

    // Stats
    this.settings.statsEnabled = this.parseBoolean(settings.statsEnabled || settings.StatsEnabled);
    this.settings.aggregationLevel = settings.aggregationLevel || settings.AggregationLevel || this.settings.aggregationLevel;
    this.settings.recordGeoLocation = this.parseBoolean(settings.isRecordGeoLocationOnProofOfPlay ?? settings.IsRecordGeoLocationOnProofOfPlay);

    // Logging
    this.settings.logLevel = settings.logLevel || settings.LogLevel || this.settings.logLevel;

    // XMR
    this.settings.xmrNetworkAddress = settings.xmrNetworkAddress || settings.XmrNetworkAddress || this.settings.xmrNetworkAddress;
    this.settings.xmrWebSocketAddress = settings.xmrWebSocketAddress || settings.XmrWebSocketAddress || this.settings.xmrWebSocketAddress;
    this.settings.xmrCmsKey = settings.xmrCmsKey || settings.XmrCmsKey || this.settings.xmrCmsKey;

    this.settings.notifyCurrentLayout = this.parseBoolean(settings.sendCurrentLayoutAsStatusUpdate ?? settings.SendCurrentLayoutAsStatusUpdate, true);

    // Features
    this.settings.preventSleep = this.parseBoolean(settings.preventSleep || settings.PreventSleep, true);
    this.settings.enableMouse = this.parseBoolean(settings.enableMouse ?? settings.EnableMouse, null);
    this.settings.embeddedServerPort = parseInt(settings.embeddedServerPort || settings.EmbeddedServerPort || this.settings.embeddedServerPort);
    this.settings.screenshotInterval = this.parseScreenshotInterval(settings);
    this.settings.screenshotSize = this.parseScreenshotSize(settings.screenShotSize ?? settings.ScreenShotSize);

    // Download windows
    this.settings.downloadStartWindow = settings.downloadStartWindow || settings.DownloadStartWindow || this.settings.downloadStartWindow;
    this.settings.downloadEndWindow = settings.downloadEndWindow || settings.DownloadEndWindow || this.settings.downloadEndWindow;
    this.settings.maxConcurrentDownloads = this.parseMaxDownloads(settings.maxConcurrentDownloads ?? settings.MaxConcurrentDownloads);

    // License
    this.settings.licenceCode = settings.licenceCode || settings.LicenceCode || this.settings.licenceCode;

    // SSP
    this.settings.isSspEnabled = this.parseBoolean(settings.isAdspaceEnabled || settings.IsAdspaceEnabled);

    // Changed layouts
    this.settings.expireModifiedLayouts = this.parseBoolean(settings.expireModifiedLayouts ?? settings.ExpireModifiedLayouts);

    // Detect changes
    if (oldInterval !== this.settings.collectInterval) {
      changes.push('collectInterval');
      this.emit('interval-changed', this.settings.collectInterval);
    }

    // Emit generic settings-applied event
    this.emit('settings-applied', this.settings, changes);

    log.info('Applied settings:', {
      collectInterval: this.settings.collectInterval,
      displayName: this.settings.displayName,
      statsEnabled: this.settings.statsEnabled,
      changes
    });

    return { changed: changes, settings: this.settings };
  }

  /**
   * Parse collection interval (seconds).
   *
   * The CMS sends the chosen interval minus a few seconds, different for each
   * display, so that they do not all collect together: "1 minute" arrives as
   * 57. A value under the minimum therefore means "as often as allowed", not
   * "no value".
   *
   * @param {*} value - Raw value from CMS
   * @returns {number} Collection interval in seconds, always 60..86400
   */
  parseCollectInterval(value) {
    const interval = parseInt(value, 10);

    if (isNaN(interval) || interval <= 0) {
      return 300; // no usable value: 5 minutes
    }

    if (interval < 60) {
      return 60;
    }

    if (interval > 86400) {
      return 86400; // 24 hours max
    }

    return interval;
  }

  /**
   * Parse the screenshot interval.
   * The Xibo CMS display profile sends `screenShotRequestInterval` in minutes
   * (0 = automatic screenshots disabled, the CMS default). It takes precedence
   * over the legacy `screenshotInterval` key (seconds).
   * @param {Object} settings - Raw settings from CMS
   * @returns {number} Interval in seconds (0 = disabled)
   */
  parseScreenshotInterval(settings) {
    const cmsMinutes = settings.screenShotRequestInterval ?? settings.ScreenShotRequestInterval;
    if (cmsMinutes !== undefined && cmsMinutes !== null && cmsMinutes !== '') {
      const minutes = parseInt(cmsMinutes, 10);
      return Number.isNaN(minutes) || minutes < 0 ? 0 : minutes * 60;
    }

    const seconds = parseInt(settings.screenshotInterval || settings.ScreenshotInterval || this.settings.screenshotInterval, 10);
    return Number.isNaN(seconds) ? 0 : seconds;
  }

  /**
   * Parse the screenshot size. The webOS, Tizen and ChromeOS profiles send the
   * number of an option (1 to 3) instead of pixels: those mean nothing here.
   * @param {*} value - Raw value from CMS
   * @returns {number} Pixels of the largest side (0 = size of the screen)
   */
  parseScreenshotSize(value) {
    const pixels = this.parseInteger(value);
    return pixels > 3 ? pixels : 0;
  }

  /**
   * Parse the number of files to download at the same time.
   * @param {*} value - Raw value from CMS
   * @returns {number|null} At least 1, or null if the CMS does not set it
   */
  parseMaxDownloads(value) {
    const files = this.parseInteger(value, null);
    return files === null ? null : Math.max(1, files);
  }

  /**
   * Parse boolean setting
   * @param {*} value - Raw value from CMS (string '1' or '0', or boolean)
   * @param {boolean} defaultValue - Default if not set
   * @returns {boolean}
   */
  parseBoolean(value, defaultValue = false) {
    if (value === true || value === false) {
      return value;
    }

    if (value === '1' || value === 1) {
      return true;
    }

    if (value === '0' || value === 0) {
      return false;
    }

    return defaultValue;
  }

  /**
   * Parse integer setting
   * @param {*} value - Raw value from CMS (string or number)
   * @param {number} defaultValue - Default if not set or not a number
   * @returns {number}
   */
  parseInteger(value, defaultValue = 0) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : defaultValue;
  }

  /**
   * Get collection interval in seconds
   * @returns {number}
   */
  getCollectInterval() {
    return this.settings.collectInterval;
  }

  /**
   * Get display name
   * @returns {string}
   */
  getDisplayName() {
    return this.settings.displayName;
  }

  /**
   * Get the time zone of the display
   * @returns {string|null} IANA name; null to use the one of the computer
   */
  getTimeZone() {
    return this.settings.displayTimeZone;
  }

  /**
   * Get display size
   * @returns {{ width: number, height: number }}
   */
  getDisplaySize() {
    return {
      width: this.settings.sizeX,
      height: this.settings.sizeY
    };
  }

  /**
   * Get the player area from the display profile (sizeX, sizeY, offsetX,
   * offsetY), with the rules of the .NET player: if width or height is set,
   * the player uses that size at the given offset, and a width or height of
   * 0 means the full window in that direction. Both 0 (the CMS default)
   * means the full window.
   *
   * @returns {{ left: number, top: number, width: number, height: number } | null}
   *   null for the full window
   */
  getPlayerArea() {
    const { width, height, left, top } = this.settings.playerArea;
    if (width <= 0 && height <= 0) {
      return null;
    }
    return { left, top, width: Math.max(0, width), height: Math.max(0, height) };
  }

  /**
   * Check if stats are enabled
   * @returns {boolean}
   */
  isStatsEnabled() {
    return this.settings.statsEnabled;
  }

  /**
   * Get all settings
   * @returns {Object}
   */
  getAllSettings() {
    return { ...this.settings };
  }

  /**
   * Get a specific setting by key
   * @param {string} key - Setting key
   * @param {*} defaultValue - Default value if not set
   * @returns {*}
   */
  getSetting(key, defaultValue = null) {
    return this.settings[key] !== undefined ? this.settings[key] : defaultValue;
  }

  /**
   * Check if current time is within download window
   * @returns {boolean}
   */
  isInDownloadWindow() {
    // If no download window configured, always allow
    // CMS sends ":" when unconfigured, treat as empty
    if (!this.settings.downloadStartWindow || !this.settings.downloadEndWindow ||
        this.settings.downloadStartWindow === ':' || this.settings.downloadEndWindow === ':') {
      return true;
    }

    try {
      const now = new Date();
      const currentTime = now.getHours() * 60 + now.getMinutes();

      const start = this.parseTimeWindow(this.settings.downloadStartWindow);
      const end = this.parseTimeWindow(this.settings.downloadEndWindow);

      // Equal start and end (e.g. the CMS default 00:00 - 00:00) means no restriction
      if (start === end) {
        return true;
      }

      // Handle overnight window (e.g., 22:00 - 06:00)
      if (start > end) {
        // Overnight: allow if AFTER start OR BEFORE end
        return currentTime >= start || currentTime < end;
      } else {
        // Same day: allow if AFTER start AND BEFORE end
        return currentTime >= start && currentTime < end;
      }
    } catch (error) {
      log.warn('Failed to parse download window:', error);
      return true; // Allow downloads if parsing fails
    }
  }

  /**
   * Parse time window string to minutes since midnight
   * @param {string} timeStr - Time string (e.g., "14:30", "22:00")
   * @returns {number} Minutes since midnight
   */
  parseTimeWindow(timeStr) {
    if (!timeStr || typeof timeStr !== 'string') {
      throw new Error('Invalid time window format');
    }

    const parts = timeStr.split(':');
    if (parts.length !== 2) {
      throw new Error('Invalid time window format (expected HH:MM)');
    }

    const hours = parseInt(parts[0], 10);
    const minutes = parseInt(parts[1], 10);

    if (isNaN(hours) || isNaN(minutes) || hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
      throw new Error('Invalid time window values');
    }

    return hours * 60 + minutes;
  }

  /**
   * Get next download window start time
   * @returns {Date|null} Next window start, or null if always allowed
   */
  getNextDownloadWindow() {
    if (!this.settings.downloadStartWindow || !this.settings.downloadEndWindow ||
        this.settings.downloadStartWindow === ':' || this.settings.downloadEndWindow === ':') {
      return null;
    }

    try {
      const now = new Date();
      const currentTime = now.getHours() * 60 + now.getMinutes();
      const start = this.parseTimeWindow(this.settings.downloadStartWindow);
      const end = this.parseTimeWindow(this.settings.downloadEndWindow);

      // Equal start and end means downloads are always allowed
      if (start === end) {
        return null;
      }

      const nextWindow = new Date(now);

      if (currentTime < start) {
        // Window is later today
        nextWindow.setHours(Math.floor(start / 60), start % 60, 0, 0);
      } else {
        // Window is tomorrow
        nextWindow.setDate(nextWindow.getDate() + 1);
        nextWindow.setHours(Math.floor(start / 60), start % 60, 0, 0);
      }

      return nextWindow;
    } catch (error) {
      log.warn('Failed to calculate next download window:', error);
      return null;
    }
  }

  /**
   * Check if screenshot interval has elapsed
   * @param {Date} lastScreenshot - Last screenshot timestamp
   * @returns {boolean}
   */
  shouldTakeScreenshot(lastScreenshot) {
    if (!(this.settings.screenshotInterval > 0)) {
      return false;
    }

    if (!lastScreenshot) {
      return true;
    }

    const elapsed = (Date.now() - lastScreenshot.getTime()) / 1000;
    return elapsed >= this.settings.screenshotInterval;
  }
}
