// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect } from 'vitest';
import { readMoment } from './time-window.js';

const iso = (text, timeZone) => {
  const moment = readMoment(text, timeZone);
  return moment === null ? null : new Date(moment).toISOString();
};

describe('readMoment', () => {
  it.each([
    ['2027-01-12T09:00:00Z', '2027-01-12T09:00:00.000Z'],
    ['2027-01-12T09:00:00z', '2027-01-12T09:00:00.000Z'],
    ['2027-01-12T09:00Z', '2027-01-12T09:00:00.000Z'],
    ['2027-01-12T09:00:00.25Z', '2027-01-12T09:00:00.250Z'],
    ['2027-01-12T09:00:00.123456Z', '2027-01-12T09:00:00.123Z'],
    ['2027-01-12T09:00:00+01:00', '2027-01-12T08:00:00.000Z'],
    ['2027-01-12T09:00:00-0530', '2027-01-12T14:30:00.000Z'],
    [' 2027-01-12T00:30+01:00 ', '2027-01-11T23:30:00.000Z'],
  ])('reads %s, the same in every zone', (text, expected) => {
    for (const zone of [undefined, 'Asia/Tokyo', 'America/New_York']) expect(iso(text, zone)).toBe(expected);
  });

  it.each([
    ['2027-01-12T09:00:00', 'Asia/Tokyo', '2027-01-12T00:00:00.000Z'],
    ['2027-01-12 09:00:00', 'Asia/Tokyo', '2027-01-12T00:00:00.000Z'],
    ['2027-01-12T09:00', 'Europe/Madrid', '2027-01-12T08:00:00.000Z'],
    ['2027-07-12T09:00', 'Europe/Madrid', '2027-07-12T07:00:00.000Z'],
    ['2027-01-12', 'Europe/Madrid', '2027-01-11T23:00:00.000Z'],
    ['2027-01-12', 'America/New_York', '2027-01-12T05:00:00.000Z'],
    ['2027-01-12', 'Asia/Kolkata', '2027-01-11T18:30:00.000Z'],
    ['2027-01-12', 'UTC', '2027-01-12T00:00:00.000Z'],
  ])('reads %s in the zone %s', (text, zone, expected) => {
    expect(iso(text, zone)).toBe(expected);
  });

  it('uses the zone of the computer when it is given none', () => {
    expect(readMoment('2027-01-12T09:30:15')).toBe(new Date(2027, 0, 12, 9, 30, 15).getTime());
    expect(readMoment('2027-07-12', '')).toBe(new Date(2027, 6, 12).getTime());
  });

  it.each([
    // Madrid, 28 March 2027: from 02:00 to 03:00. 31 October: from 03:00 to 02:00.
    ['2027-03-28T01:59', '2027-03-28T00:59:00.000Z'],
    ['2027-03-28T02:30', '2027-03-28T01:30:00.000Z'],
    ['2027-03-28T03:00', '2027-03-28T01:00:00.000Z'],
    ['2027-10-31T01:59', '2027-10-30T23:59:00.000Z'],
    ['2027-10-31T02:30', '2027-10-31T00:30:00.000Z'],
    ['2027-10-31T03:00', '2027-10-31T02:00:00.000Z'],
  ])('reads %s, when the summer time begins or ends', (text, expected) => {
    expect(iso(text, 'Europe/Madrid')).toBe(expected);
  });

  it.each([
    '', 'tomorrow', '09:00', '2027', '2027-1-12', '12/01/2027', '2026-02-30', '2027-13-01', '2027-00-10',
    '2027-01-12T24:00', '2027-01-12T09:60', '2027-01-12T09:00:00+25:00', '2027-01-12T09', '2027-01-12 to 2027-01-14', '{{begin}}',
  ])('does not read %j', (text) => {
    expect(readMoment(text, 'UTC')).toBeNull();
  });
});
