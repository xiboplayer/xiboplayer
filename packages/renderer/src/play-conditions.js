// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Which items of a region may play now.
 *
 * An item may have a day part (see day-parts.js). An item without conditions
 * always fits. When none fits, the part that ended last stays until the next
 * one starts, so breakfast stays until lunch if the design leaves a gap. The
 * exception is a region with only one part: it is empty for the rest of the
 * day, because its item (the button of a happy hour) is wrong outside it.
 * RendererLite decides when a region must not be empty in spite of that.
 *
 * The answer depends only on the design and the time, so it is the same after
 * a restart.
 */
import { parseDayPart, isInDayPart, minutesSinceDayPart, minutesOfDay } from './day-parts.js';

const MINUTE = 60_000;

export class PlayConditions {
  /**
   * @param {Object} options
   * @param {{warn: Function}} options.log
   * @param {() => boolean} options.onCheck - Look at the regions again; returns
   *   whether any of them still depends on the time
   */
  constructor({ log, onCheck }) {
    this._log = log;
    this._onCheck = onCheck;
    this._givenTimeZone = '';
    this._timeZone = '';
    this._timer = null;
    this._parts = new Map(); // value of xp:day-part => parsed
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
    return items.some((item) => !this._partOf(item).always);
  }

  /**
   * @param {Array<{xpDayPart?: string|null}>} items
   * @returns {Set<number>} Indexes of the items that play now, possibly none
   */
  fitting(items) {
    const now = this._now();
    const fit = this._select(items, (part) => isInDayPart(part, now));
    if (fit.size > 0) return fit;
    const parts = new Set(items.map((item) => this._partOf(item).key));
    return parts.size > 1 ? this.lastToEnd(items) : fit;
  }

  /** @returns {Set<number>} Indexes of the items whose part ended last. Only when none fits. */
  lastToEnd(items) {
    const since = this.sinceEnd(items);
    const now = this._now();
    return this._select(items, (part) => minutesSinceDayPart(part, now) === since);
  }

  /** Minutes since the last part of the items ended. Only when none fits. */
  sinceEnd(items) {
    const now = this._now();
    return Math.min(...items.map((item) => minutesSinceDayPart(this._partOf(item), now)));
  }

  /** Look at the clock at every change of minute, for as long as a region needs it */
  watch() {
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this._onCheck()) this.watch();
    }, MINUTE - (Date.now() % MINUTE));
  }

  stop() {
    clearTimeout(this._timer);
    this._timer = null;
  }

  _now() {
    return minutesOfDay(new Date(), this._timeZone);
  }

  _select(items, test) {
    return new Set(items.flatMap((item, index) => (test(this._partOf(item)) ? [index] : [])));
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
