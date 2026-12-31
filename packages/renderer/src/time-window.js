// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The moments between which an item plays (`xpBegin`, `xpEnd`).
 *
 *   2027-01-12T09:00:00Z         a moment
 *   2027-01-12T09:00:00+01:00    the same, with another zone
 *   2027-01-12T09:00:00          the time of the display; so is 2027-01-12 09:00
 *   2027-01-12                   midnight of that day, the time of the display
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const MOMENT = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d{1,3})\d*)?)?\s*(Z|[+-]\d{2}:?\d{2})?)?$/i;

const clocks = new Map();

function clockOf(timeZone) {
  let clock = clocks.get(timeZone);
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-GB', {
      timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    clocks.set(timeZone, clock);
  }
  return clock;
}

/** How far the wall clock of a zone is ahead of UTC, in milliseconds */
function offsetAt(time, timeZone) {
  const read = Object.fromEntries(clockOf(timeZone).formatToParts(time).map(({ type, value }) => [type, Number(value)]));
  const wall = Date.UTC(read.year, read.month - 1, read.day, read.hour, read.minute, read.second);
  return wall - Math.floor(time / 1000) * 1000;
}

/**
 * The moment at which the wall clock of a zone shows a time. When the clock
 * goes back and shows it twice, the first one; when it jumps over it, the time
 * counts from before the jump. Date does the same for the zone of the computer.
 * @param {number} wall - That time, as if it were UTC
 */
function momentOf(wall, timeZone) {
  if (!timeZone) {
    const utc = new Date(wall);
    return new Date(
      utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate(),
      utc.getUTCHours(), utc.getUTCMinutes(), utc.getUTCSeconds(), utc.getUTCMilliseconds(),
    ).getTime();
  }
  const before = wall - offsetAt(wall - DAY, timeZone);
  const after = wall - offsetAt(wall + DAY, timeZone);
  const isShown = (time) => time + offsetAt(time, timeZone) === wall;
  return !isShown(before) && isShown(after) ? after : before;
}

/**
 * Read the value of `xpBegin` or `xpEnd`.
 * @param {string} text
 * @param {string} [timeZone] - IANA name; without it, the time zone of the computer
 * @returns {number|null} Milliseconds since 1970, or null when it is not a date
 */
export function readMoment(text, timeZone) {
  const match = MOMENT.exec(text.trim());
  if (!match) return null;
  const [, date, time = '00:00', seconds = '00', fraction = '', zone] = match;
  const written = `${date}T${time}:${seconds}.${fraction.padEnd(3, '0')}Z`;
  const wall = Date.parse(written);
  // 30 February is not a date, also where Date makes 2 March of it
  if (Number.isNaN(wall) || new Date(wall).toISOString() !== written) return null;
  if (!zone) return momentOf(wall, timeZone);
  if (/z/i.test(zone)) return wall;
  const [hours, minutes] = [zone.slice(1, 3), zone.slice(-2)].map(Number);
  if (hours > 23 || minutes > 59) return null;
  return wall - (zone[0] === '-' ? -1 : 1) * (hours * HOUR + minutes * 60_000);
}
