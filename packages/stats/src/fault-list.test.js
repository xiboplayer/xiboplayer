// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { FaultList, faultCode } from './fault-list.js';

const MINUTE = 60000;

describe('faultCode', () => {
  it('gives the CMS a number', () => {
    expect(faultCode('LAYOUT_LOAD_FAILED')).toBe(5000);
    expect(faultCode('5002')).toBe(5002); // sent by a widget
    expect(faultCode(2001)).toBe(2001);
    expect(faultCode('SOMETHING_NEW')).toBe(9000);
  });
});

describe('FaultList', () => {
  let list;
  let reportFaults;
  const sent = () => reportFaults.mock.calls.map(([json]) => JSON.parse(json));

  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-12-29T10:00:00') });
    reportFaults = vi.fn(async () => true);
    list = new FaultList();
  });

  afterEach(() => vi.useRealTimers());

  it('sends all active faults on each change, with numeric codes', async () => {
    list.add('LAYOUT_LOAD_FAILED', 'Layout 7 failed', { layoutId: 7 });
    await list.submit(reportFaults);
    list.add('COMMAND_FAILED', 'Command REBOOT failed');
    await list.submit(reportFaults);

    expect(sent()).toEqual([
      [{ code: 5000, reason: 'Layout 7 failed', date: '2026-12-29 10:00:00', expires: '2026-12-29 11:00:00', layoutId: 7 }],
      [expect.objectContaining({ code: 5000 }), expect.objectContaining({ code: 9002 })],
    ]);
  });

  it('clears the faults of an earlier run on the first submission, then only sends changes', async () => {
    await list.submit(reportFaults);
    await list.submit(reportFaults);
    expect(sent()).toEqual([[]]);
  });

  it('sends an empty list once the last fault is cleared or expires', async () => {
    list.add('LAYOUT_LOAD_FAILED', 'x', { layoutId: 7 });
    list.add('LAYOUT_LOAD_FAILED', 'x', { layoutId: 8 });
    await list.submit(reportFaults);
    list.clear('LAYOUT_LOAD_FAILED', { layoutId: 7 });
    await list.submit(reportFaults);
    expect(sent().at(-1).map(f => f.layoutId)).toEqual([8]);

    vi.advanceTimersByTime(61 * MINUTE);
    await list.submit(reportFaults);
    expect(sent().at(-1)).toEqual([]);
  });

  it('keeps a fault that repeats, without sending it every time', async () => {
    for (let i = 0; i < 120; i++) {
      list.add('COLLECTION_FAILED', `attempt ${i}`);
      await list.submit(reportFaults);
      vi.advanceTimersByTime(MINUTE);
    }
    expect(sent().every(faults => faults.length === 1)).toBe(true);
    expect(sent().length).toBeLessThan(6);
    // What the CMS has never expires while the fault lasts
    expect(new Date(sent().at(-1)[0].expires).getTime()).toBeGreaterThan(Date.now());
  });

  it('tries again when the CMS did not take the list', async () => {
    list.add('COMMAND_FAILED', 'x');
    await list.submit(vi.fn(async () => { throw new Error('offline'); }));
    await list.submit(vi.fn(async () => false));
    await list.submit(reportFaults);
    expect(sent()).toHaveLength(1);
  });
});
