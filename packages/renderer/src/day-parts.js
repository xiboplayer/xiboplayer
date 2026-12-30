// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Day parts: the hours of the day in which an item plays (`xp:day-part`).
 *
 * The hours travel in the design, so they also work without network:
 *
 *   xp:day-part="lunch 12:00-15:00"     a name with its hours
 *   xp:day-part="12:00-15:00"           only the hours
 *   xp:day-part="lunch"                 a known name, with its default hours
 *   xp:day-part="07:00-10:00, 19-21"    several parts
 *   xp:day-part="22:00-01:00"           over midnight
 *
 * The end is not included. Nothing, `*`, `all` and `always` mean all day.
 * A value that cannot be read also plays all day: a mistake in the hours must
 * not take an item off the screen for good.
 */

/** Hours of the names that a design may use without giving its own. */
export const DEFAULT_DAY_PARTS = Object.freeze({
  // Meals
  breakfast: '07:00-11:00',
  brunch: '11:00-13:00',
  lunch: '13:00-16:00',
  dinner: '19:00-22:00',
  'happy-hour': '17:00-20:00',
  'late-bar': '22:00-01:00',
  late: '22:00-01:00',
  // The day
  'early-morning': '05:00-07:00',
  morning: '06:30-12:00',
  'mid-morning': '11:00-13:00',
  midday: '12:00-14:00',
  afternoon: '14:00-18:00',
  evening: '18:00-23:00',
  night: '23:00-06:30',
  'late-night': '23:00-06:30',
  overnight: '00:00-05:00',
  'business-hours': '09:00-18:00',
});

const DAY = 24 * 60;
const HOURS = /(?:^|\s)(\d{1,2})(?::(\d{2}))?\s*[-–—]\s*(\d{1,2})(?::(\d{2}))?$/;
const ALL_DAY = new Set(['', '*', 'all', 'always']);

const modDay = (minutes) => ((minutes % DAY) + DAY) % DAY;

/** @returns {{start: number, end: number}|null} minutes of the day, or null if they are not hours */
function readHours(text) {
  const match = HOURS.exec(text);
  if (!match) return null;
  const [, h1, m1 = '0', h2, m2 = '0'] = match;
  if (Number(m1) > 59 || Number(m2) > 59) return null;
  const start = Number(h1) * 60 + Number(m1);
  const end = Number(h2) * 60 + Number(m2);
  if (start >= DAY || end > DAY) return null;
  return { start, end };
}

/** @returns {{start: number, end: number}|null} */
function readEntry(entry) {
  const own = readHours(entry);
  if (own) return own;
  const name = entry.toLowerCase().replace(/[\s_]+/g, '-');
  return Object.hasOwn(DEFAULT_DAY_PARTS, name) ? readHours(DEFAULT_DAY_PARTS[name]) : null;
}

/**
 * Read the value of `xp:day-part`.
 *
 * @param {string|null|undefined} value
 * @returns {{always: boolean, ranges: Array<{start: number, end: number}>, key: string, problem?: string}}
 *   `key` is the same for two values with the same hours; `problem` says what could not be read
 */
export function parseDayPart(value) {
  const text = String(value ?? '').trim();
  const always = { always: true, ranges: [], key: '' };
  if (ALL_DAY.has(text.toLowerCase())) return always;

  const ranges = [];
  const unread = [];
  for (const entry of text.split(',').map((part) => part.trim())) {
    const range = readEntry(entry);
    if (range) ranges.push(range);
    else unread.push(entry);
  }
  const problem = unread.length ? `no hours for "${unread.join('", "')}"` : undefined;
  if (ranges.length === 0) return { ...always, problem };

  const key = ranges.map(({ start, end }) => `${start}-${end}`).sort().join();
  return { always: false, ranges, key, ...(problem && { problem }) };
}

/**
 * @param {ReturnType<typeof parseDayPart>} part
 * @param {number} minutes - Minute of the day (see minutesOfDay)
 * @returns {boolean}
 */
export function isInDayPart(part, minutes) {
  if (part.always) return true;
  return part.ranges.some(({ start, end }) => (
    // Equal hours: the whole day
    modDay(minutes - start) < (modDay(end - start) || DAY)
  ));
}

/**
 * Minutes since a day part ended for the last time. Only for a part that is
 * not on now.
 * @param {ReturnType<typeof parseDayPart>} part
 * @param {number} minutes
 * @returns {number}
 */
export function minutesSinceDayPart(part, minutes) {
  return Math.min(...part.ranges.map(({ end }) => modDay(minutes - end)));
}

const clocks = new Map();

function clockOf(timeZone) {
  let clock = clocks.get(timeZone);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    clocks.set(timeZone, clock);
  }
  return clock;
}

/**
 * The time on the wall, in minutes since midnight.
 * @param {Date} date
 * @param {string} [timeZone] - IANA name; without it, the time zone of the computer
 * @returns {number}
 * @throws {RangeError} when the time zone does not exist
 */
export function minutesOfDay(date, timeZone) {
  if (!timeZone) return date.getHours() * 60 + date.getMinutes();
  const parts = clockOf(timeZone).formatToParts(date);
  const read = (type) => Number(parts.find((part) => part.type === type).value);
  return read('hour') * 60 + read('minute');
}
