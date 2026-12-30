// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect } from 'vitest';
import { parseDayPart, isInDayPart, minutesSinceDayPart, minutesOfDay, DEFAULT_DAY_PARTS } from './day-parts.js';

const at = (text) => {
  const [h, m] = text.split(':').map(Number);
  return h * 60 + m;
};
const plays = (value, time) => isInDayPart(parseDayPart(value), at(time));

describe('parseDayPart', () => {
  it.each([undefined, null, '', '  ', '*', 'all', 'Always'])('%j plays all day', (value) => {
    const part = parseDayPart(value);
    expect(part.always).toBe(true);
    expect(part.problem).toBeUndefined();
  });

  it('reads a name with its hours', () => {
    expect(parseDayPart('breakfast 07:30-10:45')).toMatchObject({
      always: false, ranges: [{ start: at('07:30'), end: at('10:45') }],
    });
  });

  it('reads hours without a name', () => {
    expect(parseDayPart('06:30-11:00').ranges).toEqual([{ start: at('06:30'), end: at('11:00') }]);
  });

  it.each(['9-17', '09:00 - 17:00', '9:00–17:00', '09:00—17:00', 'office 9 - 17'])('reads %j as 09:00 to 17:00', (value) => {
    expect(parseDayPart(value).ranges).toEqual([{ start: at('09:00'), end: at('17:00') }]);
  });

  it('gives a known name its default hours', () => {
    expect(parseDayPart('lunch').ranges).toEqual([{ start: at('13:00'), end: at('16:00') }]);
  });

  it('lets the hours in the design win over the default ones', () => {
    expect(plays('lunch 12:00-15:00', '12:30')).toBe(true);
    expect(plays('lunch 12:00-15:00', '15:30')).toBe(false);
  });

  it.each(['happy-hour', 'happy_hour', 'Happy Hour', ' HAPPY-HOUR '])('knows %j', (value) => {
    expect(plays(value, '18:00')).toBe(true);
    expect(plays(value, '12:00')).toBe(false);
  });

  it('joins the parts of a list', () => {
    const value = 'breakfast 07:00-10:00, 19:00-21:00';
    expect(plays(value, '08:00')).toBe(true);
    expect(plays(value, '12:00')).toBe(false);
    expect(plays(value, '20:00')).toBe(true);
  });

  it('keeps the names that contain digits or a hyphen with their hours', () => {
    expect(parseDayPart('late-bar 22:00-01:00').ranges).toEqual([{ start: at('22:00'), end: at('01:00') }]);
    expect(parseDayPart('shift-2 14-22').ranges).toEqual([{ start: at('14:00'), end: at('22:00') }]);
  });

  it.each(['emergency', '{{day_part}}', '17:00,20:00', 'lunch 25:00-26:00', 'lunch 12:75-13:00', 'lunch 12:00'])(
    'plays %j all day and says why', (value) => {
      const part = parseDayPart(value);
      expect(part.always).toBe(true);
      expect(part.problem).toBeTruthy();
    },
  );

  it('uses the good entries of a list and names the bad one', () => {
    const part = parseDayPart('lunch, nonsense');
    expect(part.ranges).toHaveLength(1);
    expect(part.problem).toContain('nonsense');
  });

  it('gives the same key to two spellings of the same hours', () => {
    expect(parseDayPart('lunch').key).toBe(parseDayPart('13:00-16:00').key);
    expect(parseDayPart('lunch').key).not.toBe(parseDayPart('dinner').key);
  });

  it('has only valid default hours', () => {
    for (const [name, hours] of Object.entries(DEFAULT_DAY_PARTS)) {
      expect(parseDayPart(`${name} ${hours}`), name).toMatchObject({ always: false });
      expect(parseDayPart(name).key).toBe(parseDayPart(hours).key);
    }
  });
});

describe('isInDayPart', () => {
  it('includes the first minute and excludes the last one', () => {
    expect(plays('07:00-11:00', '06:59')).toBe(false);
    expect(plays('07:00-11:00', '07:00')).toBe(true);
    expect(plays('07:00-11:00', '10:59')).toBe(true);
    expect(plays('07:00-11:00', '11:00')).toBe(false);
  });

  it('crosses midnight', () => {
    expect(plays('22:00-01:00', '21:59')).toBe(false);
    expect(plays('22:00-01:00', '23:30')).toBe(true);
    expect(plays('22:00-01:00', '00:00')).toBe(true);
    expect(plays('22:00-01:00', '00:59')).toBe(true);
    expect(plays('22:00-01:00', '01:00')).toBe(false);
  });

  it('accepts 24:00 as the end of the day', () => {
    expect(plays('20:00-24:00', '23:59')).toBe(true);
    expect(plays('20:00-24:00', '00:00')).toBe(false);
    expect(plays('00:00-24:00', '12:00')).toBe(true);
  });

  it('takes equal hours as the whole day', () => {
    expect(plays('07:00-07:00', '03:00')).toBe(true);
  });
});

describe('minutesSinceDayPart', () => {
  it('counts from the end of the part, over midnight too', () => {
    expect(minutesSinceDayPart(parseDayPart('07:00-11:00'), at('11:00'))).toBe(0);
    expect(minutesSinceDayPart(parseDayPart('07:00-11:00'), at('12:30'))).toBe(90);
    expect(minutesSinceDayPart(parseDayPart('19:00-22:00'), at('03:00'))).toBe(300);
  });

  it('counts from the last end of several parts', () => {
    expect(minutesSinceDayPart(parseDayPart('07:00-10:00, 13:00-15:00'), at('16:00'))).toBe(60);
  });
});

describe('minutesOfDay', () => {
  const winter = new Date('2026-01-15T10:30:00Z');

  it('reads the clock of the given time zone', () => {
    expect(minutesOfDay(winter, 'UTC')).toBe(at('10:30'));
    expect(minutesOfDay(winter, 'Europe/Madrid')).toBe(at('11:30'));
    expect(minutesOfDay(winter, 'Asia/Kolkata')).toBe(at('16:00'));
  });

  it('gives 0 at midnight', () => {
    expect(minutesOfDay(new Date('2026-01-15T00:00:00Z'), 'UTC')).toBe(0);
  });

  it('follows the summer time', () => {
    expect(minutesOfDay(new Date('2026-03-29T00:59:00Z'), 'Europe/Madrid')).toBe(at('01:59'));
    expect(minutesOfDay(new Date('2026-03-29T01:00:00Z'), 'Europe/Madrid')).toBe(at('03:00'));
  });

  it('uses the clock of the computer without a time zone', () => {
    expect(minutesOfDay(winter)).toBe(winter.getHours() * 60 + winter.getMinutes());
    expect(minutesOfDay(winter, '')).toBe(winter.getHours() * 60 + winter.getMinutes());
  });
});
