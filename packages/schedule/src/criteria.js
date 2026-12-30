// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Criteria Evaluator
 *
 * Evaluates schedule criteria against current player state.
 * Criteria are conditions set in the CMS that determine whether
 * a layout/overlay should display on a given player.
 *
 * Metrics, looked up in this order:
 * - Date: dayOfWeek (Monday-Sunday), dayOfMonth (1-31), month (1-12), hour (0-23),
 *   isoDay (1=Monday, 7=Sunday)
 * - Values pushed by the CMS (XMR criteriaUpdate), such as emergency_alert_status,
 *   emergency_alert_category or a custom metric
 * - Weather (GetWeather), whose keys are the metric names: weather_condition,
 *   weather_temp_metric, weather_temp_imperial, weather_feels_like_metric,
 *   weather_feels_like_imperial, weather_humidity, weather_pressure,
 *   weather_wind_speed, weather_wind_direction, weather_wind_degrees,
 *   weather_visibility
 * - Display settings
 *
 * Conditions of the CMS: set, lt, lte, eq, neq, gt, gte, contains, ncontains.
 * Also startsWith, endsWith, in (comma-separated list) and the long names below.
 *
 * The CMS sends the group of the metric as type ("weather", "emergency_alert"),
 * so values are compared as numbers whenever both are numbers.
 */

import { createLogger } from '@xiboplayer/utils';

const log = createLogger('schedule:criteria');

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** Names used before the CMS ones → key in the weather data, current or older */
const OLD_WEATHER_METRICS = {
  weatherTemp: ['temperature', 'weather_temp_metric'],
  weatherHumidity: ['humidity', 'weather_humidity'],
  weatherWindSpeed: ['windSpeed', 'weather_wind_speed'],
  weatherCondition: ['condition', 'weather_condition'],
  weatherCloudCover: ['cloudCover'],
};

/** Long names of conditions → name in the CMS */
const OLD_CONDITIONS = {
  equals: 'eq',
  notEquals: 'neq',
  greaterThan: 'gt',
  greaterThanOrEquals: 'gte',
  lessThan: 'lt',
  lessThanOrEquals: 'lte',
  notContains: 'ncontains',
};

const _warned = new Set();
/** Criteria are evaluated all the time: log each problem once */
function warnOnce(message) {
  if (_warned.has(message)) return;
  _warned.add(message);
  log.warn(message);
}

/**
 * Get the current value of a metric
 * @param {string} metric - Metric name
 * @param {Date} now - Current date
 * @param {Object[]} sources - Values by metric name, in order of preference
 * @param {Object} weatherData - Weather data from GetWeather
 * @returns {string|null} Metric value or null if it has none
 */
function getMetricValue(metric, now, sources, weatherData) {
  switch (metric) {
    case 'dayOfWeek':
      return DAY_NAMES[now.getDay()];
    case 'dayOfMonth':
      return String(now.getDate());
    case 'month':
      return String(now.getMonth() + 1);
    case 'hour':
      return String(now.getHours());
    case 'isoDay':
      return String(now.getDay() === 0 ? 7 : now.getDay());
  }

  for (const source of sources) {
    if (source[metric] != null) return String(source[metric]);
  }
  for (const key of OLD_WEATHER_METRICS[metric] || []) {
    if (weatherData[key] != null) return String(weatherData[key]);
  }

  warnOnce(`No value for the metric "${metric}": schedule criteria that use it are not met`);
  return null;
}

/** @returns {number} NaN unless the whole text is a number */
function toNumber(text) {
  return text.trim() === '' ? NaN : Number(text);
}

/**
 * Evaluate a single condition
 * @param {string|null} actual - Current value of the metric
 * @param {string} condition - Condition operator
 * @param {string} expected - Expected value from criteria
 * @param {string} type - 'string', 'number', or the group of the metric in the CMS
 * @returns {boolean}
 */
function evaluateCondition(actual, condition, expected, type) {
  if (actual === null) return false;

  const operator = OLD_CONDITIONS[condition] || condition;
  const a = actual.toLowerCase();
  const e = expected.toLowerCase();
  const aNumber = toNumber(actual);
  const eNumber = toNumber(expected);
  const areNumbers = !isNaN(aNumber) && !isNaN(eNumber);
  if (type === 'number' && !areNumbers && operator !== 'set') return false;

  switch (operator) {
    case 'set': return true;
    case 'eq': return areNumbers ? aNumber === eNumber : a === e;
    case 'neq': return areNumbers ? aNumber !== eNumber : a !== e;
    case 'lt': return areNumbers && aNumber < eNumber;
    case 'lte': return areNumbers && aNumber <= eNumber;
    case 'gt': return areNumbers && aNumber > eNumber;
    case 'gte': return areNumbers && aNumber >= eNumber;
    case 'contains': return a.includes(e);
    case 'ncontains': return !a.includes(e);
    case 'startsWith': return a.startsWith(e);
    case 'endsWith': return a.endsWith(e);
    case 'in': return e.split(',').map(s => s.trim()).includes(a);
    default:
      warnOnce(`Unknown condition "${condition}" in schedule criteria: not met`);
      return false;
  }
}

/**
 * Evaluate all criteria for a schedule item.
 * All criteria must match (AND logic) for the item to display.
 *
 * @param {Array<{metric: string, condition: string, type: string, value: string}>} criteria
 * @param {Object} options
 * @param {Date} [options.now] - Current date (defaults to new Date())
 * @param {Object} [options.displayProperties] - Display property map from CMS
 * @param {Object} [options.weatherData] - Weather data from GetWeather XMDS call
 * @param {Object} [options.criteriaValues] - Values pushed by the CMS, by metric
 * @returns {boolean} True if all criteria match (or no criteria)
 */
export function evaluateCriteria(criteria, options = {}) {
  if (!criteria || criteria.length === 0) return true;

  const now = options.now || new Date();
  const displayProperties = options.displayProperties || {};
  const weatherData = options.weatherData || {};
  const sources = [options.criteriaValues || {}, weatherData, displayProperties];

  for (const criterion of criteria) {
    const actual = getMetricValue(criterion.metric, now, sources, weatherData);
    const matches = evaluateCondition(actual, criterion.condition, criterion.value, criterion.type);

    if (!matches) {
      log.debug(`Criteria failed: ${criterion.metric} ${criterion.condition} "${criterion.value}" (actual: "${actual}")`);
      return false;
    }
  }

  return true;
}
