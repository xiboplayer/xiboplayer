// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/** Scheduled overlays as Xibo CMS sends them (lib/Xmds/Soap.php) */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { parseScheduleResponse } from '../../xmds/src/schedule-parser.js';
import { ScheduleManager } from './schedule.js';

const overlay = (file, { from = '1970-01-01 01:00:00', to = '2038-01-19 04:14:07', priority = 0, max = 0, inner = '' } = {}) =>
  `<overlay file="${file}" fromdt="${from}" todt="${to}" scheduleid="${file}0" priority="${priority}" duration="30" isGeoAware="0" geoLocation="" maxPlaysPerHour="${max}">${inner}</overlay>`;

describe('ScheduleManager.getCurrentOverlays', () => {
  let manager;
  const current = (...overlays) => {
    if (overlays.length > 0) {
      manager.setSchedule(parseScheduleResponse(
        `<schedule><default file="1"/><overlays>${overlays.join('')}</overlays></schedule>`));
    }
    return manager.getCurrentOverlays().map(o => o.file);
  };

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-29T12:00:00') });
    manager = new ScheduleManager();
  });
  afterEach(() => vi.useRealTimers());

  it('gives the overlays of this moment', () => {
    expect(manager.getCurrentOverlays()).toEqual([]);
    expect(current(
      overlay(5, { from: '2026-12-29 12:00:10', to: '2026-12-29 12:01:00' }),
      overlay(6, { from: '2026-12-29 11:00:00', to: '2026-12-29 12:00:30' }),
    )).toEqual(['6']);
    vi.advanceTimersByTime(15_000);
    expect(current()).toEqual(['5', '6']);
    vi.advanceTimersByTime(30_000);
    expect(current()).toEqual(['5']);
    vi.advanceTimersByTime(30_000);
    expect(current()).toEqual([]);
  });

  it('keeps those of the highest priority, as with layouts', () => {
    expect(current(overlay(5), overlay(6, { priority: 2 }), overlay(7, { priority: 2 }))).toEqual(['6', '7']);
  });

  it('applies criteria, with the weather and values pushed by the CMS', () => {
    const inner = '<criteria metric="emergency_alert_status" condition="eq" type="emergency_alert">actual_alerts</criteria>';
    expect(current(overlay(5), overlay(6, { priority: 9, inner }))).toEqual(['5']);
    manager.setCriteriaValues([{ metric: 'emergency_alert_status', value: 'actual_alerts', ttl: 60 }]);
    expect(current()).toEqual(['6']);
    vi.advanceTimersByTime(61_000);
    expect(current()).toEqual(['5']);
  });

  it('respects the plays per hour', () => {
    expect(current(overlay(5, { max: 2 }))).toEqual(['5']);
    manager.recordPlay('5');
    expect(current()).toEqual([]);
    vi.advanceTimersByTime(31 * 60_000);
    expect(current()).toEqual(['5']);
  });
});
