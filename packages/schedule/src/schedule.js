// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Schedule manager - determines which layouts to show
 */

import { createLogger } from '@xiboplayer/utils';
import { evaluateCriteria } from './criteria.js';
import { OverlayScheduler } from './overlays.js';
import { buildScheduleQueue, canSimulatedPlay, parseLayoutFile } from './timeline.js';

const log = createLogger('Schedule');

export class ScheduleManager {
  constructor(options = {}) {
    this.schedule = null;
    this.playHistory = new Map(); // Track plays per layout: layoutId -> [timestamps]
    this.interruptScheduler = options.interruptScheduler || null; // Optional interrupt scheduler
    this.displayProperties = options.displayProperties || {}; // CMS display custom properties
    this.weatherData = {}; // Weather data from GetWeather XMDS call
    this._overlays = new OverlayScheduler();
    this._overlays.setScheduleManager(this);
    this._criteriaValues = new Map(); // metric → { value, expires }, pushed by the CMS
    this.playerLocation = null; // { latitude, longitude } from Geolocation API
    this._layoutMetadata = new Map(); // layoutFile → { syncEvent, shareOfVoice, ... }
    this._lastSyncEvents = new Map(); // layoutId → the last of its synchronised events that played

    // Pre-calculated schedule queue (LCM-based deterministic timeline)
    this._scheduleQueue = null;      // { queue: [{layoutId, duration}], periodSeconds }
    this._queuePosition = 0;         // Current position in the queue
    this._queueLayoutSet = null;     // Stringified active layout set (for invalidation)
  }

  /**
   * Update schedule from XMDS
   */
  setSchedule(schedule) {
    this.schedule = schedule;
    this._overlays.setOverlays(schedule?.overlays);
    this._invalidateQueue();
  }

  /**
   * Update weather data for criteria evaluation
   * @param {Object} data - Parsed weather object { temperature, humidity, windSpeed, condition, cloudCover }
   */
  setWeatherData(data) {
    this.weatherData = data || {};
  }

  /**
   * Get the data connectors that are to run now, at most one per data set.
   * @param {Date} [now]
   * @returns {Array} Data connectors of the schedule
   */
  getDataConnectors(now = new Date()) {
    const active = new Map(); // data set → connector
    for (const connector of this.schedule?.dataConnectors || []) {
      if (!this.isTimeActive(connector, now) || !this.matchesCriteria(connector, now)) continue;
      if (connector.isGeoAware && !this.isWithinGeoFence(connector.geoLocation)) continue;
      const other = active.get(connector.dataSetId);
      if (!other || (connector.priority || 0) > (other.priority || 0)) active.set(connector.dataSetId, connector);
    }
    return [...active.values()];
  }

  /**
   * When the next data connector starts or ends.
   * @param {Date} [now]
   * @returns {Date|null}
   */
  getNextDataConnectorChange(now = new Date()) {
    const times = (this.schedule?.dataConnectors || [])
      .flatMap(({ fromdt, todt }) => [fromdt, todt])
      .map(time => new Date(time || NaN).getTime())
      .filter(time => time > now.getTime());
    return times.length > 0 ? new Date(Math.min(...times)) : null;
  }

  /**
   * Get dependants map: layoutId → filenames that must be cached before that layout plays.
   * Includes both per-layout and global dependants.
   * Used by download manager to prioritize sub-playlist media alongside its parent layout.
   * @returns {Map<number, string[]>} layoutId → dependant filenames
   */
  getDependantsMap() {
    const map = new Map();
    if (!this.schedule) return map;

    const globalDeps = this.schedule.dependants || [];

    const addLayout = (layout) => {
      const id = parseLayoutFile(layout.file || layout.id);
      const deps = [...globalDeps, ...(layout.dependants || [])];
      if (deps.length > 0) map.set(id, deps);
    };

    if (this.schedule.layouts) {
      for (const layout of this.schedule.layouts) addLayout(layout);
    }
    if (this.schedule.campaigns) {
      for (const campaign of this.schedule.campaigns) {
        for (const layout of campaign.layouts) addLayout(layout);
      }
    }

    return map;
  }

  /**
   * Check if a schedule item is active based on recurrence rules.
   * Supports Week, Day, and Month recurrence types.
   */
  isRecurringScheduleActive(item, now) {
    // If no recurrence, it's not a recurring schedule
    if (!item.recurrenceType) {
      return true; // Not a recurring schedule, use date/time checks instead
    }

    // Check recurrence range first (applies to all types)
    if (item.recurrenceRange) {
      const rangeEnd = new Date(item.recurrenceRange);
      if (now > rangeEnd) {
        return false; // Recurrence has ended
      }
    }

    switch (item.recurrenceType) {
      case 'Week': {
        // Check if current day of week matches recurrenceRepeatsOn
        // recurrenceRepeatsOn format: "1,2,3,4,5" (1=Monday, 7=Sunday, ISO format)
        if (item.recurrenceRepeatsOn) {
          const currentDayOfWeek = this.getIsoDayOfWeek(now);
          const allowedDays = item.recurrenceRepeatsOn.split(',').map(d => parseInt(d.trim()));
          if (!allowedDays.includes(currentDayOfWeek)) {
            return false;
          }
        }
        return true;
      }

      case 'Day': {
        // Daily recurrence with optional interval (recurrenceDetail)
        // If recurrenceDetail > 1, only active every N days from fromdt
        const interval = item.recurrenceDetail || 1;
        if (interval > 1 && item.fromdt) {
          const startDate = new Date(item.fromdt);
          const diffMs = now.getTime() - startDate.getTime();
          const diffDays = Math.floor(diffMs / 86400000);
          if (diffDays < 0 || diffDays % interval !== 0) {
            return false;
          }
        }
        return true;
      }

      case 'Month': {
        // Monthly recurrence — recurrenceRepeatsOn is day-of-month (1-31)
        if (item.recurrenceRepeatsOn) {
          const allowedDays = item.recurrenceRepeatsOn.split(',').map(d => parseInt(d.trim()));
          const currentDayOfMonth = now.getDate();
          if (!allowedDays.includes(currentDayOfMonth)) {
            return false;
          }
        }
        // If recurrenceDetail > 1, only active every N months from fromdt
        const interval = item.recurrenceDetail || 1;
        if (interval > 1 && item.fromdt) {
          const startDate = new Date(item.fromdt);
          const monthsDiff = (now.getFullYear() - startDate.getFullYear()) * 12
            + now.getMonth() - startDate.getMonth();
          if (monthsDiff < 0 || monthsDiff % interval !== 0) {
            return false;
          }
        }
        return true;
      }

      default:
        log.debug(`Unsupported recurrence type: ${item.recurrenceType}`);
        return true; // Unknown type, fallback to date/time checks
    }
  }

  /**
   * Get ISO day of week (1=Monday, 7=Sunday)
   */
  getIsoDayOfWeek(date) {
    const day = date.getDay(); // 0=Sunday, 6=Saturday
    return day === 0 ? 7 : day; // Convert to ISO (1=Monday, 7=Sunday)
  }

  /**
   * Check if current time is within the schedule's time window
   * Handles both date ranges and time-of-day for dayparting
   */
  isTimeActive(item, now) {
    const from = item.fromdt ? new Date(item.fromdt) : null;
    const to = item.todt ? new Date(item.todt) : null;

    // For recurring schedules, check time-of-day instead of full datetime
    if (item.recurrenceType === 'Week' || item.recurrenceType === 'Day' || item.recurrenceType === 'Month') {
      // Extract time from fromdt/todt and compare with current time
      if (from && to) {
        const currentTime = now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
        const fromTime = from.getHours() * 3600 + from.getMinutes() * 60 + from.getSeconds();
        const toTime = to.getHours() * 3600 + to.getMinutes() * 60 + to.getSeconds();

        // Handle midnight crossing
        if (fromTime <= toTime) {
          // Normal case: 09:00 - 17:00
          return currentTime >= fromTime && currentTime <= toTime;
        } else {
          // Midnight crossing: 22:00 - 02:00
          return currentTime >= fromTime || currentTime <= toTime;
        }
      }
      return true;
    }

    // For non-recurring schedules, use full date/time comparison
    if (from && now < from) return false;
    if (to && now > to) return false;
    return true;
  }

  /**
   * Get current layouts to display
   * Returns array of layout files, prioritized
   *
   * Campaign behavior:
   * - Priority applies at campaign level, not individual layout level
   * - All layouts in a campaign share the campaign's priority
   * - Layouts within a campaign are returned in order for cycling
   * - Standalone layouts compete with campaigns at their own priority
   *
   * Dayparting behavior:
   * - Schedules can recur weekly on specific days (recurrenceType='Week')
   * - recurrenceRepeatsOn specifies days: "1,2,3,4,5" (Mon-Fri, ISO format)
   * - Time matching uses time-of-day for recurring schedules
   * - Non-recurring schedules use full date/time ranges
   *
   * Interrupt behavior (shareOfVoice):
   * - Layouts with shareOfVoice > 0 are interrupts
   * - They must play for a percentage of each hour
   * - Normal layouts fill remaining time
   * - Interrupts are interleaved with normal layouts
   */
  getCurrentLayouts() {
    return this._getLayoutsAt(new Date());
  }

  /**
   * Get the overlays to show now, on top of the layouts. As with layouts, those
   * with the highest priority, once the ones that cannot play now are left out.
   * @returns {Array} Overlay objects of the schedule
   */
  getCurrentOverlays() {
    const overlays = this._overlays.getCurrentOverlays()
      .filter(o => this.canPlayLayout(String(parseLayoutFile(o.file)), o.maxPlaysPerHour));
    return overlays.filter(o => (o.priority || 0) === (overlays[0].priority || 0)); // sorted by priority
  }

  /**
   * Get layouts active at a specific time.
   * Skips rate limiting and interrupt processing (those depend on real-time state).
   * Used by timeline calculator to predict future playback.
   * @param {Date} time - The time to evaluate
   * @returns {string[]} Layout files active at that time
   */
  getLayoutsAtTime(time) {
    return this._getLayoutsAt(time, { skipRateLimiting: true, skipInterrupts: true, quiet: true });
  }

  /**
   * Get ALL time-active layouts with metadata, without priority or rate-limit filtering.
   * Used by calculateTimeline() to simulate real playback with rate limiting and
   * priority fallback (e.g., when high-priority layouts hit maxPlaysPerHour, lower
   * priority layouts fill the gap).
   *
   * @param {Date} time - The time to evaluate
   * @returns {Array<{file: string, priority: number, maxPlaysPerHour: number}>}
   */
  getAllLayoutsAtTime(time) {
    if (!this.schedule) return [];

    const now = time;
    const results = [];

    // Standalone layouts
    if (this.schedule.layouts) {
      for (const layout of this.schedule.layouts) {
        if (!this.isRecurringScheduleActive(layout, now)) continue;
        if (!this.isTimeActive(layout, now)) continue;
        if (layout.criteria && layout.criteria.length > 0) {
          if (!this.matchesCriteria(layout, now)) continue;
        }
        if (layout.isGeoAware && layout.geoLocation) {
          if (!this.isWithinGeoFence(layout.geoLocation)) continue;
        }
        results.push({
          file: layout.file,
          priority: layout.priority || 0,
          maxPlaysPerHour: layout.maxPlaysPerHour || 0,
          duration: layout.duration || 0,
          scheduleid: layout.scheduleid,
          syncEvent: layout.syncEvent || false,
        });
      }
    }

    // Campaign layouts
    if (this.schedule.campaigns) {
      for (const campaign of this.schedule.campaigns) {
        if (!this.isRecurringScheduleActive(campaign, now)) continue;
        if (!this.isTimeActive(campaign, now)) continue;
        for (const layout of campaign.layouts) {
          results.push({
            file: layout.file,
            priority: campaign.priority || 0,
            maxPlaysPerHour: layout.maxPlaysPerHour || 0,
            duration: layout.duration || 0,
          });
        }
      }
    }

    return results;
  }

  /**
   * Detect schedule conflicts: time windows where multiple layouts compete
   * and lower-priority ones are hidden.
   *
   * Scans the schedule in 1-minute increments over the given window.
   * At each point, collects all time-active layouts (after criteria/geofence
   * filtering but before priority filtering). If multiple priorities exist,
   * the lower-priority entries are reported as hidden.
   *
   * @param {Object} [options]
   * @param {Date}   [options.from]  - Start time (default: now)
   * @param {number} [options.hours] - Hours to scan (default: 24)
   * @returns {Array<{startTime: Date, endTime: Date, winner: {file: string, priority: number}, hidden: Array<{file: string, priority: number}>}>}
   */
  detectConflicts(options = {}) {
    const from = options.from || new Date();
    const hours = options.hours || 24;
    const to = new Date(from.getTime() + hours * 3600000);
    const stepMs = 60000; // 1-minute granularity
    const conflicts = [];
    let current = null; // Current conflict window being built

    for (let t = from.getTime(); t < to.getTime(); t += stepMs) {
      const time = new Date(t);
      const allLayouts = this.getAllLayoutsAtTime(time);

      if (allLayouts.length === 0) {
        // No layouts → close any open conflict
        if (current) { conflicts.push(current); current = null; }
        continue;
      }

      const maxPriority = Math.max(...allLayouts.map(l => l.priority));
      const hidden = allLayouts.filter(l => l.priority < maxPriority);

      if (hidden.length === 0) {
        // No conflict at this time
        if (current) { conflicts.push(current); current = null; }
        continue;
      }

      // Conflict exists — build or extend window
      const winners = allLayouts.filter(l => l.priority === maxPriority);
      const winnerKey = winners.map(w => w.file).sort().join(',');
      const hiddenKey = hidden.map(h => `${h.file}:${h.priority}`).sort().join(',');

      if (current && current._winnerKey === winnerKey && current._hiddenKey === hiddenKey) {
        // Same conflict continues — extend window
        current.endTime = new Date(t + stepMs);
      } else {
        // New or changed conflict
        if (current) conflicts.push(current);
        current = {
          startTime: new Date(t),
          endTime: new Date(t + stepMs),
          winner: { file: winners[0].file, priority: maxPriority },
          hidden: hidden.map(h => ({ file: h.file, priority: h.priority })),
          _winnerKey: winnerKey,
          _hiddenKey: hiddenKey,
        };
      }
    }

    if (current) conflicts.push(current);

    // Clean internal keys
    for (const c of conflicts) {
      delete c._winnerKey;
      delete c._hiddenKey;
    }

    return conflicts;
  }

  /**
   * Internal: evaluate schedule at a given time.
   * @param {Date} now - Time to evaluate
   * @param {Object} [options] - Options
   * @param {boolean} [options.skipRateLimiting] - Skip maxPlaysPerHour checks
   * @param {boolean} [options.skipInterrupts] - Skip interrupt/shareOfVoice processing
   */
  _getLayoutsAt(now, options = {}) {
    if (!this.schedule) {
      return [];
    }

    const { skipRateLimiting = false, skipInterrupts = false, quiet = false } = options;
    const _log = quiet ? () => {} : (...args) => log.info(...args);
    const activeItems = []; // Mix of campaign objects and standalone layouts

    // Track the highest priority of any time-active layout BEFORE rate-limit
    // filtering.  Used by advanceToNextLayout() to detect when only lower-
    // priority layouts remain (all high-priority ones are rate-limited) and
    // replay the current layout instead of downgrading.
    this._maxActivePriority = 0;

    // Find all active campaigns
    if (this.schedule.campaigns) {
      for (const campaign of this.schedule.campaigns) {
        // Check recurrence and time window
        if (!this.isRecurringScheduleActive(campaign, now)) {
          continue;
        }
        if (!this.isTimeActive(campaign, now)) {
          continue;
        }

        this._maxActivePriority = Math.max(this._maxActivePriority, campaign.priority || 0);

        // Campaign is active - add it as a single item with its priority
        activeItems.push({
          type: 'campaign',
          priority: campaign.priority,
          layouts: campaign.layouts, // Keep full layout objects for interrupt processing
          campaignId: campaign.id
        });
      }
    }

    // Find all active standalone layouts
    if (this.schedule.layouts) {
      for (const layout of this.schedule.layouts) {
        // Check recurrence and time window
        if (!this.isRecurringScheduleActive(layout, now)) {
          continue;
        }
        if (!this.isTimeActive(layout, now)) {
          continue;
        }

        // Check criteria conditions (date/time, display properties)
        if (layout.criteria && layout.criteria.length > 0) {
          if (!this.matchesCriteria(layout, now)) {
            _log('[Schedule] Layout', layout.id, 'filtered by criteria');
            continue;
          }
        }

        // Check geo-fencing
        if (layout.isGeoAware && layout.geoLocation) {
          if (!this.isWithinGeoFence(layout.geoLocation)) {
            _log('[Schedule] Layout', layout.id, 'filtered by geofence');
            continue;
          }
        }

        // Track priority before rate-limit filtering
        this._maxActivePriority = Math.max(this._maxActivePriority, layout.priority || 0);

        // Check max plays per hour (skip for future time queries)
        if (!skipRateLimiting && !this.canPlayLayout(layout.id, layout.maxPlaysPerHour)) {
          _log('[Schedule] Layout', layout.id, 'filtered by maxPlaysPerHour (limit:', layout.maxPlaysPerHour, ')');
          // Continue to check other layouts, but don't add this one
          continue;
        }

        activeItems.push({
          type: 'layout',
          priority: layout.priority || 0,
          layouts: [layout], // Keep full layout object for interrupt processing
          layoutId: layout.id
        });
      }
    }

    // If no active schedules, return default
    if (activeItems.length === 0) {
      return this.schedule.default ? [this.schedule.default] : [];
    }

    // Find maximum priority across all items (campaigns and layouts)
    const maxPriority = Math.max(...activeItems.map(item => item.priority));
    _log('[Schedule] Max priority:', maxPriority, 'from', activeItems.length, 'active items');

    // Collect all layouts from items with max priority
    const allLayouts = [];
    for (const item of activeItems) {
      if (item.priority === maxPriority) {
        _log('[Schedule] Including priority', item.priority, 'layouts:', item.layouts.map(l => l.file));
        // Add all layouts from this campaign or standalone layout
        allLayouts.push(...item.layouts);
      } else {
        _log('[Schedule] Skipping priority', item.priority, '< max', maxPriority);
      }
    }

    // Build layout metadata map (syncEvent, shareOfVoice, etc.)
    this._layoutMetadata.clear();
    for (const layout of allLayouts) {
      this._layoutMetadata.set(layout.file, {
        syncEvent: layout.syncEvent || false,
        shareOfVoice: layout.shareOfVoice || 0,
        scheduleid: layout.scheduleid,
        priority: layout.priority || 0,
      });
    }

    // Process interrupts if interrupt scheduler is available (skip for future time queries)
    if (!skipInterrupts && this.interruptScheduler) {
      const { normalLayouts, interruptLayouts } = this.interruptScheduler.separateLayouts(allLayouts);

      if (interruptLayouts.length > 0) {
        _log('[Schedule] Found', interruptLayouts.length, 'interrupt layouts with shareOfVoice');
        const processedLayouts = this.interruptScheduler.processInterrupts(normalLayouts, interruptLayouts);
        // Extract file IDs from processed layouts
        const result = processedLayouts.map(l => l.file);
        _log('[Schedule] Final layouts (with interrupts):', result);
        return result;
      }
    }

    // No interrupts, return layout files
    const result = allLayouts.map(l => l.file);
    _log('[Schedule] Final layouts:', result);
    return result;
  }

  /**
   * Check if schedule needs update (every minute)
   */
  shouldCheckSchedule(lastCheck) {
    if (!lastCheck) return true;
    const elapsed = Date.now() - lastCheck;
    return elapsed >= 60000; // 1 minute
  }

  /**
   * Check if layout can play based on maxPlaysPerHour with even distribution.
   *
   * Instead of allowing bursts (3 plays back-to-back then nothing for 50 min),
   * plays are distributed evenly across the hour:
   *   maxPlaysPerHour=3 → minimum 20 min gap between plays
   *   maxPlaysPerHour=6 → minimum 10 min gap between plays
   *
   * Two checks:
   *   1. Total plays in sliding 1-hour window < maxPlaysPerHour
   *   2. Time since last play >= (60 / maxPlaysPerHour) minutes
   *
   * @param {string} layoutId - Layout ID to check
   * @param {number} maxPlaysPerHour - Maximum plays allowed per hour (0 = unlimited)
   * @returns {boolean} True if layout can play, false if exceeded limit
   */
  canPlayLayout(layoutId, maxPlaysPerHour) {
    const history = this.playHistory.get(layoutId) || [];
    return canSimulatedPlay(history, maxPlaysPerHour, Date.now());
  }

  /**
   * Record that a layout was played
   * @param {string} layoutId - Layout ID that was played
   */
  recordPlay(layoutId) {
    if (!this.playHistory.has(layoutId)) {
      this.playHistory.set(layoutId, []);
    }

    const history = this.playHistory.get(layoutId);
    history.push(Date.now());

    // Clean up old entries (older than 1 hour)
    const oneHourAgo = Date.now() - (60 * 60 * 1000);
    const cleaned = history.filter(timestamp => timestamp > oneHourAgo);
    this.playHistory.set(layoutId, cleaned);

    log.info(`Recorded play for layout ${layoutId} (${cleaned.length} plays in last hour)`);
  }

  /**
   * Check if a layout file is a sync event (part of multi-display sync group)
   * @param {string} layoutFile - Layout file identifier (e.g., '123')
   * @returns {boolean}
   */
  isSyncEvent(layoutFile) {
    const meta = this._layoutMetadata.get(layoutFile);
    return meta?.syncEvent === true;
  }

  /**
   * Get the id of the synchronised event that a layout is about to play for.
   * If several events have the layout, each play is for the next of them.
   * @param {string|number} layoutId
   * @returns {string|number|undefined} undefined if no such event is active
   */
  nextSyncEventId(layoutId) {
    const id = parseLayoutFile(layoutId);
    const events = this.getAllLayoutsAtTime(new Date())
      .filter(event => event.syncEvent && parseLayoutFile(event.file) === id);
    const priority = Math.max(...events.map(event => event.priority));
    const ids = events.filter(event => event.priority === priority).map(event => event.scheduleid);
    const next = ids[(ids.indexOf(this._lastSyncEvents.get(id)) + 1) % ids.length];
    this._lastSyncEvents.set(id, next);
    return next;
  }

  /**
   * Get the layout that this display has in a synchronised event. The lead says
   * when the event is active: the clock of this display may differ a little.
   * @param {string|number} [scheduleId]
   * @returns {string|undefined} undefined if this display does not have the event
   */
  getSyncLayout(scheduleId) {
    if (scheduleId === undefined || scheduleId === null) return undefined;
    const event = this.schedule?.layouts?.find(layout => layout.syncEvent && String(layout.scheduleid) === String(scheduleId));
    return event && String(parseLayoutFile(event.file || event.id));
  }

  /**
   * Get the id of the schedule event a layout is playing for (proof of play).
   * If several events have the layout, the active one with the highest priority.
   * @param {string|number} layoutId
   * @returns {number} 0 if no event has it, e.g. the default layout
   */
  getScheduleId(layoutId) {
    const id = parseLayoutFile(layoutId);
    const has = (layout) => parseLayoutFile(layout.file || layout.id) === id;
    const events = [
      ...(this.schedule?.layouts || []).filter(has),
      ...(this.schedule?.campaigns || []).filter(c => c.layouts?.some(has)),
    ];
    const now = new Date();
    const active = events.filter(e => this.isRecurringScheduleActive(e, now) && this.isTimeActive(e, now));
    const [event] = (active.length > 0 ? active : events)
      .sort((a, b) => (b.priority || 0) - (a.priority || 0));
    return parseInt(event?.scheduleid, 10) || 0;
  }

  /**
   * Set metric values pushed by the CMS (XMR criteriaUpdate).
   * @param {Array<{metric: string, value: string, ttl: number}>} updates - ttl in seconds
   */
  setCriteriaValues(updates) {
    for (const { metric, value, ttl } of updates) {
      if (!metric) continue;
      this._criteriaValues.set(metric, { value, expires: Date.now() + (Number(ttl) || 0) * 1000 });
    }
  }

  /**
   * Whether the criteria of a schedule item (layout, command, action) are met.
   * @param {{ criteria?: Array }} item
   * @param {Date} [now]
   * @returns {boolean}
   */
  matchesCriteria(item, now = new Date()) {
    if (!item.criteria?.length) return true;
    const criteriaValues = {};
    for (const [metric, { value, expires }] of this._criteriaValues) {
      if (expires > now.getTime()) criteriaValues[metric] = value;
    }
    return evaluateCriteria(item.criteria, {
      now, displayProperties: this.displayProperties, weatherData: this.weatherData, criteriaValues,
    });
  }

  /**
   * Get metadata for a layout file (syncEvent, shareOfVoice, etc.)
   * @param {string} layoutFile - Layout file identifier
   * @returns {Object|null} Metadata or null if not found
   */
  getLayoutMetadata(layoutFile) {
    return this._layoutMetadata.get(layoutFile) || null;
  }

  /**
   * Get (or build) the deterministic schedule queue.
   *
   * Uses LCM-based even distribution to pre-calculate a repeating cycle where
   * each rate-limited layout plays at evenly spaced intervals and gaps are
   * filled by unlimited layouts and the CMS default.
   *
   * The queue is cached and only rebuilt when:
   * - The schedule changes (setSchedule)
   * - The active layout set changes (time boundary crossed)
   * - durations are updated
   *
   * @param {Map<string, number>} durations - layoutFile → duration in seconds
   * @param {Object} [options]
   * @param {Set<string>} [options.dynamicLayouts] - Set of layout files with useDuration=0
   * @returns {{ queue: Array<{layoutId: string, duration: number}>, periodSeconds: number }}
   */
  getScheduleQueue(durations, options = {}) {
    const allLayouts = this.getAllLayoutsAtTime(new Date());
    const layoutSetKey = allLayouts.map(l => `${l.file}:${l.priority}:${l.maxPlaysPerHour}`).sort().join('|');

    // Return cached queue if the active layout set hasn't changed
    if (this._scheduleQueue && this._queueLayoutSet === layoutSetKey) {
      return this._scheduleQueue;
    }

    const result = buildScheduleQueue(allLayouts, durations, {
      defaultLayout: this.schedule?.default || null,
      defaultDuration: 60,
      dynamicLayouts: options.dynamicLayouts || new Set(),
    });

    const prevLayoutSet = this._queueLayoutSet;
    this._scheduleQueue = result;
    this._queueLayoutSet = layoutSetKey;

    // Position only resets when we get a genuinely new set of layouts.
    // Duration corrections rebuild the queue but don't change position.
    if (prevLayoutSet !== layoutSetKey) {
      this._queuePosition = 0;
    }

    if (result.queue.length > 0) {
      log.info(`[Schedule] Built queue: ${result.queue.length} entries, period ${result.periodSeconds}s (pos ${this._queuePosition})`);
      log.info(`[Schedule] Queue: ${result.queue.map(e => `${e.layoutId}(${e.duration}s)`).join(' → ')}`);
    }

    return result;
  }

  /**
   * Pop the next entry from the schedule queue.
   * Wraps around at the end (the LCM period guarantees the pattern repeats).
   *
   * @param {Map<string, number>} durations - layoutFile → duration in seconds
   * @param {Object} [options]
   * @param {Set<string>} [options.dynamicLayouts] - Dynamic layout set
   * @returns {{ layoutId: string, duration: number } | null}
   */
  popNextFromQueue(durations, options = {}) {
    const { queue } = this.getScheduleQueue(durations, options);
    if (queue.length === 0) return null;

    const entry = queue[this._queuePosition % queue.length];
    this._queuePosition = (this._queuePosition + 1) % queue.length;
    return entry;
  }

  /**
   * Peek at the next entry in the schedule queue without advancing.
   *
   * @param {Map<string, number>} durations - layoutFile → duration in seconds
   * @param {Object} [options]
   * @returns {{ layoutId: string, duration: number } | null}
   */
  /**
   * Get current queue position.
   * @returns {number}
   */
  getQueuePosition() {
    return this._queuePosition;
  }

  /**
   * Rewind the queue by N positions (wraps around).
   * Used by advanceToPreviousLayout to go back in the schedule.
   * @param {number} steps - Number of positions to rewind
   * @param {Map<string, number>} durations
   * @param {Object} [options]
   * @returns {{ layoutId: string, duration: number } | null}
   */
  rewindQueue(steps, durations, options = {}) {
    const { queue } = this.getScheduleQueue(durations, options);
    if (queue.length === 0) return null;
    this._queuePosition = (this._queuePosition - steps + queue.length * steps) % queue.length;
    const entry = queue[this._queuePosition];
    this._queuePosition = (this._queuePosition + 1) % queue.length;
    return entry;
  }

  peekNextInQueue(durations, options = {}) {
    const { queue } = this.getScheduleQueue(durations, options);
    if (queue.length === 0) return null;
    return queue[this._queuePosition % queue.length];
  }

  /**
   * Peek at the entry after the current one (two positions ahead).
   * Used for preloading.
   *
   * @param {Map<string, number>} durations
   * @param {Object} [options]
   * @returns {{ layoutId: string, duration: number } | null}
   */
  peekAfterNext(durations, options = {}) {
    const { queue } = this.getScheduleQueue(durations, options);
    if (queue.length <= 1) return null;
    return queue[(this._queuePosition + 1) % queue.length];
  }

  /**
   * Public API to invalidate the cached schedule queue.
   * Called by PlayerCore when layout durations are corrected at runtime.
   */
  invalidateQueue() {
    this._invalidateQueue();
  }

  /**
   * Invalidate the cached queue (called on schedule change, time boundaries, etc.)
   */
  _invalidateQueue() {
    this._scheduleQueue = null;
    // Keep _queueLayoutSet so getScheduleQueue() can detect whether the
    // layout set actually changed.  Position only resets on new layouts.
    // Resetting on every setSchedule() caused the player to replay position 0
    // endlessly because collections happen more often than layout cycles.
  }

  /**
   * Check if any current layouts are sync events
   * @returns {boolean}
   */
  hasSyncEvents() {
    for (const meta of this._layoutMetadata.values()) {
      if (meta.syncEvent) return true;
    }
    return false;
  }

  /**
   * Get currently active actions (within their time window)
   * @returns {Array} Active action objects
   */
  getActiveActions() {
    if (!this.schedule?.actions) return [];

    const now = new Date();
    return this.schedule.actions.filter(action => this.isTimeActive(action, now) && this.matchesCriteria(action, now));
  }

  /**
   * Get scheduled commands
   * @returns {Array} Command objects
   */
  getCommands() {
    return this.schedule?.commands || [];
  }

  /**
   * Find action by trigger code
   * @param {string} triggerCode - The trigger code to match
   * @returns {Object|null} Matching action or null
   */
  findActionByTrigger(triggerCode) {
    const activeActions = this.getActiveActions();
    return activeActions.find(a => a.triggerCode === triggerCode) || null;
  }

  /**
   * Clear play history (useful for testing or reset)
   */
  clearPlayHistory() {
    this.playHistory.clear();
    log.info('Play history cleared');
  }

  /**
   * Set player's current GPS location (from Geolocation API or XMR command)
   * @param {number} latitude
   * @param {number} longitude
   */
  setLocation(latitude, longitude) {
    this.playerLocation = { latitude, longitude };
    log.info(`Location set: ${latitude}, ${longitude}`);
  }

  /**
   * Set display properties from CMS (custom fields for criteria evaluation)
   * @param {Object} properties - Key-value map of display properties
   */
  setDisplayProperties(properties) {
    this.displayProperties = properties || {};
  }

  /**
   * Check if player is within a geo-fence.
   * geoLocation format from CMS: "lat,lng" (point + default radius)
   * or "lat1,lng1;lat2,lng2;..." (polygon — future)
   *
   * Default radius: 500 meters (Xibo default for point geofences)
   *
   * @param {string} geoLocation - Geo-fence specification from CMS
   * @param {number} [defaultRadius=500] - Default radius in meters for point geofences
   * @returns {boolean} True if within geofence or no location available
   */
  isWithinGeoFence(geoLocation, defaultRadius = 500) {
    if (!this.playerLocation) {
      // No location available — be permissive, show the content
      log.debug('No player location, skipping geofence check');
      return true;
    }

    if (!geoLocation) return true;

    // Parse "lat,lng" format
    const parts = geoLocation.split(',').map(s => parseFloat(s.trim()));
    if (parts.length < 2 || isNaN(parts[0]) || isNaN(parts[1])) {
      log.warn('Invalid geoLocation format:', geoLocation);
      return true; // Invalid format, be permissive
    }

    const fenceLat = parts[0];
    const fenceLng = parts[1];
    const radius = parts[2] || defaultRadius; // Optional 3rd param: radius in meters

    const distance = this.haversineDistance(
      this.playerLocation.latitude, this.playerLocation.longitude,
      fenceLat, fenceLng
    );

    const within = distance <= radius;
    log.info(`Geofence: ${distance.toFixed(0)}m from (${fenceLat},${fenceLng}), radius ${radius}m → ${within ? 'WITHIN' : 'OUTSIDE'}`);
    return within;
  }

  /**
   * Haversine formula: calculate distance between two GPS coordinates
   * @param {number} lat1 - Latitude 1 (degrees)
   * @param {number} lon1 - Longitude 1 (degrees)
   * @param {number} lat2 - Latitude 2 (degrees)
   * @param {number} lon2 - Longitude 2 (degrees)
   * @returns {number} Distance in meters
   */
  haversineDistance(lat1, lon1, lat2, lon2) {
    const R = 6371000; // Earth radius in meters
    const toRad = deg => deg * Math.PI / 180;

    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);

    const a = Math.sin(dLat / 2) ** 2 +
              Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
              Math.sin(dLon / 2) ** 2;

    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }
}

export const scheduleManager = new ScheduleManager();
