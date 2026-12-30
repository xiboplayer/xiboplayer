// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Which items of a region may play now. An item without conditions always may.
 *
 * Day part (`xpDayPart`, see day-parts.js): when no item fits, the part that
 * ended last stays until the next one starts, so breakfast stays until lunch if
 * the design leaves a gap. The exception is a region with only one part: it is
 * empty for the rest of the day, because its item (the button of a happy hour)
 * is wrong outside it. RendererLite decides when a region must not be empty in
 * spite of that. The answer depends only on the design and the time, so it is
 * the same after a restart.
 *
 * Data (`xpMatch`: the value of `xpJsonpath` in `xpDatasource`): an item with
 * another value never plays, even if the region is empty then: the screen must
 * not say what the data denies. As long as no value is known, the items without
 * a data condition play; if there are none, one item stays on screen. The last
 * known value counts until a new one arrives.
 *
 * A shell command shows nothing, so it never stays in the place of an item: it
 * has its turn only during its part, and only when its data is known to match.
 */
import { parseDayPart, isInDayPart, minutesSinceDayPart, minutesOfDay } from './day-parts.js';

const MINUTE = 60_000;

/** @typedef {{type?: string, xpDayPart?: string|null, xpMatch?: string|null, xpDatasource?: string|null, xpJsonpath?: string|null}} Item */

const sourceKey = ({ xpDatasource, xpJsonpath }) => `${xpDatasource || ''}\n${xpJsonpath || ''}`;

/** @param {Item} item */
export const isCommand = ({ type }) => type === 'shellcommand';

export class PlayConditions {
  /**
   * @param {Object} options
   * @param {{warn: Function}} options.log
   * @param {() => boolean} options.onCheck - Look at the regions again; returns
   *   whether any of them depends on the time
   */
  constructor({ log, onCheck }) {
    this._log = log;
    this._onCheck = onCheck;
    this._givenTimeZone = '';
    this._timeZone = '';
    this._timer = null;
    this._parts = new Map(); // value of xp:day-part => parsed
    this._client = null;
    this._sources = new Map(); // address and path => { value, unsubscribe }
  }

  /** @param {{subscribe: Function}|null} client - DatasourceClient, or null for none */
  setClient(client) {
    this.keepSources([]);
    this._client = client;
    this._onCheck();
  }

  /** @param {string|null|undefined} name - IANA name; empty for the time zone of the computer */
  setTimeZone(name) {
    let timeZone = name || '';
    if (timeZone === this._givenTimeZone) return;
    this._givenTimeZone = timeZone;
    try {
      minutesOfDay(new Date(), timeZone);
    } catch (_err) {
      this._log.warn(`Unknown time zone "${timeZone}": the day parts use the one of this computer`);
      timeZone = '';
    }
    if (timeZone === this._timeZone) return;
    this._timeZone = timeZone;
    this._onCheck();
  }

  /** Whether any of the items has a condition */
  apply(items) {
    return items.some((item) => item.xpMatch) || this.dependOnTime(items);
  }

  /** Whether any of the items has a day part */
  dependOnTime(items) {
    return items.some((item) => !this._partOf(item).always);
  }

  /**
   * @param {Item[]} items
   * @param {number} [current] - Index of the item on screen
   * @returns {Set<number>} Indexes of the items that play now, possibly none
   */
  fitting(items, current = 0) {
    const now = this._now();
    const fit = this._select(items, current, (item) => isInDayPart(this._partOf(item), now));
    if (fit.size > 0) return fit;
    const parts = new Set(items.map((item) => this._partOf(item)).filter((part) => !part.always).map((part) => part.key));
    return parts.size > 1 ? this.lastToEnd(items, current) : fit;
  }

  /** @returns {Set<number>} Indexes of the items whose part ended last. Only when none fits. */
  lastToEnd(items, current = 0) {
    const since = this.sinceEnd(items);
    const now = this._now();
    return this._select(items, current, (item) => !isCommand(item) && minutesSinceDayPart(this._partOf(item), now) === since);
  }

  /** Minutes since the last part of the items ended. Only when none fits. */
  sinceEnd(items) {
    const now = this._now();
    const possible = items.filter((item) => !isCommand(item) && this._matches(item) !== false);
    return Math.min(...possible.map((item) => minutesSinceDayPart(this._partOf(item), now)));
  }

  /** Look at the clock at every change of minute, for as long as a region needs it */
  watch() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this._onCheck()) this.watch();
    }, MINUTE - (Date.now() % MINUTE));
  }

  /** End the subscriptions to data that none of these items needs */
  keepSources(items) {
    const needed = new Set(items.map(sourceKey));
    for (const [key, source] of this._sources) {
      if (needed.has(key)) continue;
      source.unsubscribe?.();
      this._sources.delete(key);
    }
  }

  stop() {
    clearTimeout(this._timer);
    this._timer = null;
    this.keepSources([]);
  }

  _now() {
    return minutesOfDay(new Date(), this._timeZone);
  }

  /** The items that pass the test, as far as the data allows them */
  _select(items, current, test) {
    const allowed = [];
    const unknown = [];
    items.forEach((item, index) => {
      const matches = this._matches(item);
      if (matches === false || !test(item)) return;
      if (matches === undefined && isCommand(item)) return;
      (matches ? allowed : unknown).push(index);
    });
    if (allowed.length > 0 || unknown.length === 0) return new Set(allowed);
    return new Set([unknown.includes(current) ? current : unknown[0]]);
  }

  /** @returns {boolean|undefined} undefined as long as no value is known */
  _matches(item) {
    if (!item.xpMatch) return true;
    const { value } = this._sourceOf(item);
    return value === undefined ? undefined : String(value).trim() === item.xpMatch.trim();
  }

  _sourceOf(item) {
    const key = sourceKey(item);
    let source = this._sources.get(key);
    if (!source) {
      source = { value: undefined, unsubscribe: null };
      this._sources.set(key, source);
      this._subscribe(source, item);
    }
    return source;
  }

  _subscribe(source, { xpDatasource: url, xpJsonpath: jsonpath }) {
    if (!url || url.includes('{{')) {
      this._log.warn(`Data condition without a usable address (${url || 'none'}): its value stays unknown`);
      return;
    }
    if (!this._client) return;
    let isStarting = true; // A known value arrives inside subscribe()
    source.unsubscribe = this._client.subscribe(url, (value) => {
      if (value === undefined || value === null || value === source.value) return;
      source.value = value;
      if (!isStarting) this._onCheck();
    }, { jsonpath: jsonpath || undefined });
    isStarting = false;
  }

  _partOf({ xpDayPart }) {
    let part = this._parts.get(xpDayPart);
    if (!part) {
      part = parseDayPart(xpDayPart);
      if (part.problem) this._log.warn(`Day part "${xpDayPart}": ${part.problem}`);
      this._parts.set(xpDayPart, part);
    }
    return part;
  }
}
