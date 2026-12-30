// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * What one round of the queue holds when no layout has a limit of plays.
 */

import { describe, it, expect } from 'vitest';
import { buildScheduleQueue } from './timeline.js';

const layout = (file, priority = 0) => ({ file, priority, maxPlaysPerHour: 0 });
const files = ({ queue }) => queue.map((entry) => entry.layoutId);

describe('one round of the queue without limits of plays', () => {
  it('plays each layout once, and not the first one again for the time of the default', () => {
    const durations = new Map([['1.xlf', 10], ['2.xlf', 20], ['0.xlf', 60]]);

    const round = buildScheduleQueue([layout('1.xlf'), layout('2.xlf')], durations, { defaultLayout: '0.xlf' });

    expect(files(round)).toEqual(['1.xlf', '2.xlf']);
    expect(round.periodSeconds).toBe(30);
  });

  it('does not count the time of layouts with a lower priority', () => {
    const durations = new Map([['1.xlf', 10], ['2.xlf', 10], ['low.xlf', 15]]);

    const round = buildScheduleQueue([layout('1.xlf', 5), layout('low.xlf'), layout('2.xlf', 5)], durations);

    expect(files(round)).toEqual(['1.xlf', '2.xlf']);
  });

  it('plays the default layout when nothing else can play', () => {
    const round = buildScheduleQueue([], new Map([['0.xlf', 45]]), { defaultLayout: '0.xlf' });

    expect(files(round)).toEqual(['0.xlf']);
    expect(round.periodSeconds).toBe(45);
  });

  // Whatever the priorities and times are: the layouts of the highest priority,
  // each once, in the order of the schedule, and the period is their time.
  it('holds for every mix of priorities and times', () => {
    for (let seed = 1; seed <= 300; seed++) {
      let state = seed;
      const next = (limit) => {
        state = (state * 48271) % 2147483647;
        return state % limit;
      };
      const layouts = Array.from({ length: 1 + next(6) }, (_, i) => layout(`${i}.xlf`, next(3)));
      const durations = new Map(layouts.map(({ file }) => [file, 1 + next(90)]));
      durations.set('default.xlf', 1 + next(90));
      const highest = Math.max(...layouts.map(({ priority }) => priority));
      const expected = layouts.filter(({ priority }) => priority === highest).map(({ file }) => file);

      const round = buildScheduleQueue(layouts, durations, { defaultLayout: 'default.xlf' });

      expect(files(round), `seed ${seed}`).toEqual(expected);
      expect(round.periodSeconds, `seed ${seed}`).toBe(expected.reduce((sum, file) => sum + durations.get(file), 0));
    }
  });
});
