// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Schedule criteria as Xibo CMS sends them: conditions from
 * lib/Entity/ScheduleCriteria.php, metrics from its weather and alert connectors.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parseScheduleResponse } from '../../xmds/src/schedule-parser.js';
import { evaluateCriteria } from './criteria.js';
import { ScheduleManager } from './schedule.js';

// GetWeather answer: the keys are the metric names
const weatherData = {
  weather_condition: 'rain',
  weather_temp_imperial: 68,
  weather_feels_like_imperial: 66,
  weather_temp_metric: 20,
  weather_feels_like_metric: 19,
  weather_humidity: 9,
  weather_pressure: 10.13,
  weather_wind_speed: 7.5,
  weather_wind_degrees: 45,
  weather_wind_direction: 'NE',
  weather_visibility: 10,
};

const matches = (metric, condition, value, options = { weatherData }, type = 'weather') =>
  evaluateCriteria([{ metric, condition, type, value }], options);

describe('CMS conditions', () => {
  it.each([
    ['eq', '20', true], ['eq', '20.0', true], ['eq', '21', false],
    ['neq', '21', true], ['neq', '20', false],
    ['lt', '100', true], ['lt', '20', false],
    ['lte', '20', true], ['lte', '9', false],
    ['gt', '9', true], ['gt', '20', false],
    ['gte', '20', true], ['gte', '100', false],
    ['contains', '2', true], ['contains', '3', false],
    ['ncontains', '3', true], ['ncontains', '2', false],
    ['set', '', true],
  ])('weather_temp_metric 20 %s "%s" is %s', (condition, value, expected) => {
    expect(matches('weather_temp_metric', condition, value)).toBe(expected);
  });

  it('never matches a metric without a value', () => {
    for (const condition of ['set', 'eq', 'neq', 'lt', 'gt', 'contains', 'ncontains']) {
      expect(matches('emergency_alert_status', condition, 'x')).toBe(false);
      expect(matches('weather_wind_speed', condition, '1', { weatherData: { weather_wind_speed: null } })).toBe(false);
    }
  });

  it('does not compare text by size', () => {
    expect(matches('weather_condition', 'gt', '5')).toBe(false);
  });
});

describe('CMS metrics', () => {
  it.each(Object.entries(weatherData))('%s is read from the weather', (metric, value) => {
    expect(matches(metric, 'eq', String(value))).toBe(true);
    expect(matches(metric, 'eq', 'other')).toBe(false);
  });

  it('keeps accepting the old names', () => {
    expect(matches('weatherTemp', 'greaterThan', '9', { weatherData }, 'number')).toBe(true);
    expect(matches('weatherTemp', 'lessThanOrEquals', '5', { weatherData: { temperature: 5 } }, 'number')).toBe(true);
    expect(matches('weatherCondition', 'notEquals', 'Clear', { weatherData }, 'string')).toBe(true);
    expect(matches('weatherHumidity', 'equals', '9', { weatherData }, 'number')).toBe(true);
    expect(matches('weatherWindSpeed', 'greaterThanOrEquals', '7.5', { weatherData }, 'number')).toBe(true);
    expect(matches('weatherCondition', 'notContains', 'sun', { weatherData }, 'string')).toBe(true);
  });
});

describe('Unknown criteria', () => {
  let warn;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => warn.mockRestore());

  it('are logged once', () => {
    for (let i = 0; i < 3; i++) {
      expect(matches('weather_temp_metric', 'resembles', '20')).toBe(false);
      expect(matches('no_such_metric', 'eq', '20')).toBe(false);
    }
    const lines = warn.mock.calls.map(args => args.join(' '));
    expect(lines.filter(l => l.includes('resembles'))).toHaveLength(1);
    expect(lines.filter(l => l.includes('no_such_metric'))).toHaveLength(1);
  });
});

describe('Schedule from the CMS', () => {
  const xml = `<?xml version="1.0"?>
<schedule generated="2026-12-29 10:00:00" filterFrom="2026-12-29 10:00:00" filterTo="2026-12-31 10:00:00">
  <default file="1" duration="60"/>
  <layout file="10" fromdt="1970-01-01 01:00:00" todt="2038-01-19 04:14:07" scheduleid="5" priority="1" duration="30">
    <criteria metric="weather_temp_metric" condition="gte" type="weather">18</criteria>
    <criteria metric="weather_condition" condition="eq" type="weather">rain</criteria>
  </layout>
  <layout file="11" fromdt="1970-01-01 01:00:00" todt="2038-01-19 04:14:07" scheduleid="6" priority="9" duration="30">
    <criteria metric="emergency_alert_status" condition="eq" type="emergency_alert">actual_alerts</criteria>
  </layout>
  <command date="2026-12-29 10:00:00" scheduleid="7" code="REBOOT">
    <criteria metric="weather_condition" condition="eq" type="weather">snow</criteria>
  </command>
  <actions>
    <action fromdt="1970-01-01 01:00:00" todt="2038-01-19 04:14:07" scheduleid="8" priority="0" duration="0" isGeoAware="0" triggerCode="go" actionType="command" commandCode="X">
      <criteria metric="weather_condition" condition="eq" type="weather">snow</criteria>
    </action>
  </actions>
</schedule>`;
  let manager;

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-29T12:00:00') });
    manager = new ScheduleManager();
    manager.setSchedule(parseScheduleResponse(xml));
  });
  afterEach(() => vi.useRealTimers());

  const playing = () => {
    const queue = manager.getScheduleQueue(new Map()).queue.map(e => String(e.layoutId));
    expect(manager.getCurrentLayouts().map(String)).toEqual([...new Set(queue)]);
    return queue[0];
  };

  it('plays an event with a condition when it is met', () => {
    expect(playing()).toBe('1');
    manager.setWeatherData(weatherData);
    expect(playing()).toBe('10');
    manager.setWeatherData({ ...weatherData, weather_temp_metric: 17 });
    expect(playing()).toBe('1');
  });

  it('uses values pushed by the CMS until they expire', () => {
    manager.setCriteriaValues([
      { metric: 'emergency_alert_status', value: 'actual_alerts', ttl: 240 },
      { metric: 'emergency_alert_category', value: 'Fire', ttl: 60 },
    ]);
    expect(playing()).toBe('11');
    vi.advanceTimersByTime(239_000);
    expect(playing()).toBe('11');
    vi.advanceTimersByTime(2_000);
    expect(playing()).toBe('1');
  });

  it('applies conditions to commands and actions too', () => {
    const [command] = manager.getCommands();
    manager.setWeatherData(weatherData);
    expect(manager.matchesCriteria(command)).toBe(false);
    expect(manager.findActionByTrigger('go')).toBeNull();
    manager.setWeatherData({ ...weatherData, weather_condition: 'snow' });
    expect(manager.matchesCriteria(command)).toBe(true);
    expect(manager.findActionByTrigger('go')).toMatchObject({ commandCode: 'X' });
  });
});
