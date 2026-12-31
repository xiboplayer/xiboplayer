// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Schedule Manager Tests
 *
 * Tests for campaign support in schedule manager
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { ScheduleManager } from './schedule.js';

// Helper to create date strings
function dateStr(hoursOffset = 0) {
  const d = new Date();
  d.setHours(d.getHours() + hoursOffset);
  return d.toISOString();
}

describe('ScheduleManager - synchronised events', () => {
  const now = { fromdt: dateStr(-1), todt: dateStr(1) };
  const event = (scheduleid, file, extra = {}) => ({ id: file, file, scheduleid, priority: 0, syncEvent: true, ...now, ...extra });

  function managerWith(...layouts) {
    const manager = new ScheduleManager();
    manager.setSchedule({ default: '9', layouts, campaigns: [] });
    return manager;
  }

  it('finds the active synchronised event that has a layout', () => {
    const manager = managerWith(
      event('10', '1', { fromdt: dateStr(-3), todt: dateStr(-2) }),
      event('11', '1'),
      event('12', '1', { syncEvent: false, priority: 5 }),
      event('13', '2', { syncEvent: false }),
      event('14', '3', { fromdt: dateStr(2), todt: dateStr(3) }),
    );
    expect(manager.nextSyncEventId(1)).toBe('11');
    expect(manager.nextSyncEventId(1)).toBe('11');
    expect(manager.nextSyncEventId(2)).toBeUndefined();
    expect(manager.nextSyncEventId(3)).toBeUndefined();
    expect(manager.nextSyncEventId(9)).toBeUndefined();
    expect(new ScheduleManager().nextSyncEventId(1)).toBeUndefined();
  });

  it('takes in turns the events that have the same layout', () => {
    const manager = managerWith(event('11', '1'), event('12', '1'), event('13', '1', { priority: -1 }), event('14', '2'));
    const ids = [1, 2, 1, 1].map(id => manager.nextSyncEventId(id));
    expect(ids).toEqual(['11', '14', '12', '11']);
  });

  it('finds the layout of this display in an event, also a little before it starts', () => {
    const manager = managerWith(
      event('11', '1', { syncEvent: false }),
      event('11', '2'),
      event('12', '3', { fromdt: dateStr(1), todt: dateStr(2) }),
      event(undefined, '4'),
    );
    expect(manager.getSyncLayout(11)).toBe('2');
    expect(manager.getSyncLayout('12')).toBe('3');
    expect(manager.getSyncLayout('13')).toBeUndefined();
    expect(manager.getSyncLayout(undefined)).toBeUndefined();
    expect(new ScheduleManager().getSyncLayout('11')).toBeUndefined();
  });
});

describe('ScheduleManager - getScheduleId', () => {
  it('finds the event a layout is playing for', () => {
    const manager = new ScheduleManager();
    const now = { fromdt: dateStr(-1), todt: dateStr(1) };
    manager.setSchedule({
      default: '9',
      layouts: [
        { id: '1', file: '1', scheduleid: '11', priority: 0, ...now },
        { id: '2', file: '2', scheduleid: '20', priority: 0, fromdt: dateStr(-3), todt: dateStr(-2) },
        { id: '2', file: '2', scheduleid: '21', priority: 0, ...now },
        { id: '2', file: '2', scheduleid: '22', priority: 5, ...now },
      ],
      campaigns: [{ id: 'c', scheduleid: '30', priority: 0, ...now, layouts: [{ id: '3', file: '3', scheduleid: '30' }] }],
    });

    expect(manager.getScheduleId(1)).toBe(11);
    expect(manager.getScheduleId(2)).toBe(22);
    expect(manager.getScheduleId(3)).toBe(30);
    // The default layout, or one pushed over XMR, belongs to no event
    expect(manager.getScheduleId(9)).toBe(0);
    expect(new ScheduleManager().getScheduleId(1)).toBe(0);
  });

  it('keeps the event of a layout that is still playing after its end', () => {
    const manager = new ScheduleManager();
    manager.setSchedule({
      layouts: [{ id: '1', file: '1.xlf', scheduleid: '11', priority: 0, fromdt: dateStr(-3), todt: dateStr(-2) }],
    });
    expect(manager.getScheduleId(1)).toBe(11);
  });
});

describe('ScheduleManager - Campaigns', () => {
  let manager;

  beforeEach(() => {
    manager = new ScheduleManager();
  });

  describe('Campaign Priority', () => {
    it('should prioritize campaign over standalone layout when priority is higher', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 5, fromdt: dateStr(-1), todt: dateStr(1) }
        ],
        campaigns: [
          {
            id: '1',
            priority: 10,
            fromdt: dateStr(-1),
            todt: dateStr(1),
            layouts: [
              { file: '200' },
              { file: '201' },
              { file: '202' }
            ]
          }
        ]
      });

      const layouts = manager.getCurrentLayouts();

      expect(layouts).toHaveLength(3);
      expect(layouts[0]).toBe('200');
      expect(layouts[1]).toBe('201');
      expect(layouts[2]).toBe('202');
    });

    it('should include all layouts from multiple campaigns at same priority', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [
          {
            id: '1',
            priority: 10,
            fromdt: dateStr(-1),
            todt: dateStr(1),
            layouts: [
              { file: '100' },
              { file: '101' }
            ]
          },
          {
            id: '2',
            priority: 10,
            fromdt: dateStr(-1),
            todt: dateStr(1),
            layouts: [
              { file: '200' },
              { file: '201' }
            ]
          }
        ]
      });

      const layouts = manager.getCurrentLayouts();

      expect(layouts).toHaveLength(4);
      expect(layouts).toContain('100');
      expect(layouts).toContain('101');
      expect(layouts).toContain('200');
      expect(layouts).toContain('201');
    });

    it('should include both campaign and standalone layouts at same priority', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
          { file: '101', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) }
        ],
        campaigns: [
          {
            id: '1',
            priority: 10,
            fromdt: dateStr(-1),
            todt: dateStr(1),
            layouts: [
              { file: '200' },
              { file: '201' }
            ]
          }
        ]
      });

      const layouts = manager.getCurrentLayouts();

      expect(layouts).toHaveLength(4);
      expect(layouts).toContain('100');
      expect(layouts).toContain('101');
      expect(layouts).toContain('200');
      expect(layouts).toContain('201');
    });
  });

  describe('Campaign Time Windows', () => {
    it('should ignore campaign outside time window', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 5, fromdt: dateStr(-1), todt: dateStr(1) }
        ],
        campaigns: [
          {
            id: '1',
            priority: 10,
            fromdt: dateStr(-10), // Started 10 hours ago
            todt: dateStr(-5),    // Ended 5 hours ago
            layouts: [
              { file: '200' },
              { file: '201' }
            ]
          }
        ]
      });

      const layouts = manager.getCurrentLayouts();

      expect(layouts).toHaveLength(1);
      expect(layouts[0]).toBe('100');
    });
  });

  describe('Default Layout', () => {
    it('should return default layout when no schedules active', () => {
      manager.setSchedule({
        default: '999',
        layouts: [],
        campaigns: []
      });

      const layouts = manager.getCurrentLayouts();

      expect(layouts).toHaveLength(1);
      expect(layouts[0]).toBe('999');
    });
  });

  describe('Campaign Layout Order', () => {
    it('should preserve layout order within campaign', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [
          {
            id: '1',
            priority: 10,
            fromdt: dateStr(-1),
            todt: dateStr(1),
            layouts: [
              { file: '205' },
              { file: '203' },
              { file: '204' },
              { file: '201' },
              { file: '202' }
            ]
          }
        ]
      });

      const layouts = manager.getCurrentLayouts();

      expect(layouts).toHaveLength(5);
      expect(layouts[0]).toBe('205');
      expect(layouts[1]).toBe('203');
      expect(layouts[2]).toBe('204');
      expect(layouts[3]).toBe('201');
      expect(layouts[4]).toBe('202');
    });
  });
});

describe('ScheduleManager - Schedule Queue (LCM-based)', () => {
  let manager;
  const durations = new Map();

  beforeEach(() => {
    manager = new ScheduleManager();
    durations.clear();
    durations.set('100', 60);
    durations.set('200', 60);
    durations.set('300', 60);
    durations.set('999', 60);
  });

  it('should build a queue with unlimited layouts and default', () => {
    manager.setSchedule({
      default: '999',
      layouts: [
        { file: '100', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
        { file: '200', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
      ],
      campaigns: []
    });

    const { queue } = manager.getScheduleQueue(durations);

    // Should include all layouts
    expect(queue.length).toBeGreaterThan(0);
    const layoutIds = queue.map(e => e.layoutId);
    expect(layoutIds).toContain('100');
    expect(layoutIds).toContain('200');
  });

  it('should return only default when no layouts are scheduled', () => {
    manager.setSchedule({
      default: '999',
      layouts: [],
      campaigns: []
    });

    const { queue } = manager.getScheduleQueue(durations);

    expect(queue).toHaveLength(1);
    expect(queue[0].layoutId).toBe('999');
  });

  it('should return empty queue when no schedule set', () => {
    const { queue } = manager.getScheduleQueue(durations);

    expect(queue).toEqual([]);
  });

  it('should place rate-limited layouts at even intervals', () => {
    durations.set('472', 219);
    manager.setSchedule({
      default: '999',
      layouts: [
        { file: '472', priority: 10, maxPlaysPerHour: 3, fromdt: dateStr(-1), todt: dateStr(1) },
      ],
      campaigns: []
    });

    const { queue, periodSeconds } = manager.getScheduleQueue(durations);

    // With maxPlaysPerHour=3, interval=1200s, LCM=1200s
    expect(periodSeconds).toBe(1200);
    // Should have exactly 1 play of 472 in a 1200s period
    const plays472 = queue.filter(e => e.layoutId === '472');
    expect(plays472).toHaveLength(1);
    // Gaps filled by default
    const defaultPlays = queue.filter(e => e.layoutId === '999');
    expect(defaultPlays.length).toBeGreaterThan(0);
  });

  it('should pop entries in order and wrap around', () => {
    manager.setSchedule({
      default: '999',
      layouts: [
        { file: '100', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
        { file: '200', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
      ],
      campaigns: []
    });

    const { queue } = manager.getScheduleQueue(durations);
    const firstPop = manager.popNextFromQueue(durations);
    const secondPop = manager.popNextFromQueue(durations);

    expect(firstPop.layoutId).toBe(queue[0].layoutId);
    expect(secondPop.layoutId).toBe(queue[1].layoutId);

    // Pop through entire queue to test wrap-around
    for (let i = 2; i < queue.length; i++) {
      manager.popNextFromQueue(durations);
    }
    const wrapped = manager.popNextFromQueue(durations);
    expect(wrapped.layoutId).toBe(queue[0].layoutId);
  });

  it('should invalidate queue on schedule change', () => {
    manager.setSchedule({
      default: '999',
      layouts: [
        { file: '100', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
      ],
      campaigns: []
    });

    manager.popNextFromQueue(durations); // advance position

    // Change schedule — should reset
    manager.setSchedule({
      default: '999',
      layouts: [
        { file: '200', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
      ],
      campaigns: []
    });

    const { queue } = manager.getScheduleQueue(durations);
    expect(queue.map(e => e.layoutId)).toContain('200');
    expect(queue.map(e => e.layoutId)).not.toContain('100');
  });

  it('should cache queue and return same result for unchanged schedule', () => {
    manager.setSchedule({
      default: '999',
      layouts: [
        { file: '100', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
      ],
      campaigns: []
    });

    const result1 = manager.getScheduleQueue(durations);
    const result2 = manager.getScheduleQueue(durations);

    expect(result1).toBe(result2); // Same reference (cached)
  });

  it('should include campaign layouts in queue', () => {
    durations.set('205', 60);
    durations.set('203', 60);
    manager.setSchedule({
      default: '999',
      layouts: [],
      campaigns: [
        {
          id: '1',
          priority: 10,
          fromdt: dateStr(-1),
          todt: dateStr(1),
          layouts: [
            { file: '205' },
            { file: '203' },
          ]
        }
      ]
    });

    const { queue } = manager.getScheduleQueue(durations);
    const layoutIds = queue.map(e => e.layoutId);
    expect(layoutIds).toContain('205');
    expect(layoutIds).toContain('203');
  });
});

describe('ScheduleManager - Actions and Commands', () => {
  let manager;

  beforeEach(() => {
    manager = new ScheduleManager();
  });

  describe('getActiveActions()', () => {
    it('should return actions within time window', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'trigger1',
            layoutCode: '123',
            fromdt: dateStr(-1),
            todt: dateStr(1),
            priority: 1,
            scheduleId: '1'
          }
        ],
        commands: []
      });

      const actions = manager.getActiveActions();

      expect(actions).toHaveLength(1);
      expect(actions[0].triggerCode).toBe('trigger1');
      expect(actions[0].actionType).toBe('navLayout');
    });

    it('should exclude actions outside time window', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'expired',
            layoutCode: '123',
            fromdt: dateStr(-10),
            todt: dateStr(-5),
            priority: 1,
            scheduleId: '2'
          }
        ],
        commands: []
      });

      const actions = manager.getActiveActions();

      expect(actions).toHaveLength(0);
    });

    it('should return multiple active actions', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'trigger1',
            layoutCode: '100',
            fromdt: dateStr(-1),
            todt: dateStr(1),
            priority: 1,
            scheduleId: '1'
          },
          {
            actionType: 'command',
            triggerCode: 'trigger2',
            commandCode: 'restart',
            fromdt: dateStr(-2),
            todt: dateStr(2),
            priority: 5,
            scheduleId: '2'
          }
        ],
        commands: []
      });

      const actions = manager.getActiveActions();

      expect(actions).toHaveLength(2);
    });

    it('should return empty array when no actions exist', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: []
      });

      const actions = manager.getActiveActions();

      expect(actions).toEqual([]);
    });

    it('should return empty array when schedule is null', () => {
      const actions = manager.getActiveActions();

      expect(actions).toEqual([]);
    });

    it('should filter mixed active and expired actions', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'active1',
            layoutCode: '100',
            fromdt: dateStr(-1),
            todt: dateStr(1),
            priority: 1,
            scheduleId: '1'
          },
          {
            actionType: 'navLayout',
            triggerCode: 'expired1',
            layoutCode: '200',
            fromdt: dateStr(-10),
            todt: dateStr(-5),
            priority: 1,
            scheduleId: '2'
          },
          {
            actionType: 'command',
            triggerCode: 'active2',
            commandCode: 'collectNow',
            fromdt: dateStr(-2),
            todt: dateStr(2),
            priority: 1,
            scheduleId: '3'
          }
        ],
        commands: []
      });

      const actions = manager.getActiveActions();

      expect(actions).toHaveLength(2);
      expect(actions.map(a => a.triggerCode)).toContain('active1');
      expect(actions.map(a => a.triggerCode)).toContain('active2');
      expect(actions.map(a => a.triggerCode)).not.toContain('expired1');
    });
  });

  describe('findActionByTrigger()', () => {
    it('should find matching action by trigger code', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'trigger1',
            layoutCode: '123',
            fromdt: dateStr(-1),
            todt: dateStr(1),
            priority: 1,
            scheduleId: '1'
          },
          {
            actionType: 'command',
            triggerCode: 'trigger2',
            commandCode: 'restart',
            fromdt: dateStr(-1),
            todt: dateStr(1),
            priority: 2,
            scheduleId: '2'
          }
        ],
        commands: []
      });

      const action = manager.findActionByTrigger('trigger2');

      expect(action).not.toBeNull();
      expect(action.triggerCode).toBe('trigger2');
      expect(action.actionType).toBe('command');
    });

    it('should return null when no matching action found', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'trigger1',
            layoutCode: '123',
            fromdt: dateStr(-1),
            todt: dateStr(1),
            priority: 1,
            scheduleId: '1'
          }
        ],
        commands: []
      });

      const action = manager.findActionByTrigger('nonexistent');

      expect(action).toBeNull();
    });

    it('should not find expired action even if trigger matches', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [
          {
            actionType: 'navLayout',
            triggerCode: 'trigger1',
            layoutCode: '123',
            fromdt: dateStr(-10),
            todt: dateStr(-5),
            priority: 1,
            scheduleId: '1'
          }
        ],
        commands: []
      });

      const action = manager.findActionByTrigger('trigger1');

      expect(action).toBeNull();
    });

    it('should return null when schedule has no actions', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: []
      });

      const action = manager.findActionByTrigger('trigger1');

      expect(action).toBeNull();
    });
  });

  describe('getCommands()', () => {
    it('should return command list', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [],
        commands: [
          { code: 'collectNow', date: '2026-02-11' },
          { code: 'reboot', date: '2026-02-12' }
        ]
      });

      const commands = manager.getCommands();

      expect(commands).toHaveLength(2);
      expect(commands[0].code).toBe('collectNow');
      expect(commands[0].date).toBe('2026-02-11');
      expect(commands[1].code).toBe('reboot');
      expect(commands[1].date).toBe('2026-02-12');
    });

    it('should return empty array when no commands', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: [],
        actions: [],
        commands: []
      });

      const commands = manager.getCommands();

      expect(commands).toEqual([]);
    });

    it('should return empty array when commands property is missing', () => {
      manager.setSchedule({
        default: '0',
        layouts: [],
        campaigns: []
      });

      const commands = manager.getCommands();

      expect(commands).toEqual([]);
    });

    it('should return empty array when schedule is null', () => {
      const commands = manager.getCommands();

      expect(commands).toEqual([]);
    });
  });

  describe('Conflict Detection', () => {
    it('should detect no conflicts when all layouts share the same priority', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 5, fromdt: dateStr(-1), todt: dateStr(1) },
          { file: '101', priority: 5, fromdt: dateStr(-1), todt: dateStr(1) },
        ],
        campaigns: [],
      });

      const conflicts = manager.detectConflicts({ hours: 2 });
      expect(conflicts).toEqual([]);
    });

    it('should detect conflict when higher-priority layout hides lower-priority', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 5, fromdt: dateStr(-1), todt: dateStr(1) },
          { file: '101', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
        ],
        campaigns: [],
      });

      const conflicts = manager.detectConflicts({ hours: 2 });
      expect(conflicts.length).toBeGreaterThan(0);
      expect(conflicts[0].winner.file).toBe('101');
      expect(conflicts[0].winner.priority).toBe(10);
      expect(conflicts[0].hidden).toEqual([{ file: '100', priority: 5 }]);
    });

    it('should detect conflict between campaign and standalone layout', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 3, fromdt: dateStr(-1), todt: dateStr(1) },
        ],
        campaigns: [
          {
            id: '1',
            priority: 8,
            fromdt: dateStr(-1),
            todt: dateStr(1),
            layouts: [{ file: '200' }],
          },
        ],
      });

      const conflicts = manager.detectConflicts({ hours: 2 });
      expect(conflicts.length).toBeGreaterThan(0);
      expect(conflicts[0].winner.priority).toBe(8);
      expect(conflicts[0].hidden[0].file).toBe('100');
    });

    it('should return empty array when no schedule is set', () => {
      const conflicts = manager.detectConflicts();
      expect(conflicts).toEqual([]);
    });

    it('should merge consecutive minutes into a single conflict window', () => {
      manager.setSchedule({
        default: '0',
        layouts: [
          { file: '100', priority: 5, fromdt: dateStr(-1), todt: dateStr(1) },
          { file: '101', priority: 10, fromdt: dateStr(-1), todt: dateStr(1) },
        ],
        campaigns: [],
      });

      const conflicts = manager.detectConflicts({ hours: 2 });
      // Should be 1 merged window, not 120 individual minutes
      expect(conflicts.length).toBe(1);
      const windowMs = conflicts[0].endTime.getTime() - conflicts[0].startTime.getTime();
      // Window should span most of the 2-hour scan (overlap runs for ~2h)
      expect(windowMs).toBeGreaterThanOrEqual(60 * 60 * 1000); // at least 1 hour
    });
  });

  describe('getDependantsMap', () => {
    it('should return empty map when no schedule', () => {
      const map = manager.getDependantsMap();
      expect(map.size).toBe(0);
    });

    it('should collect per-layout dependants from standalone layouts', () => {
      manager.setSchedule({
        layouts: [
          { file: '472.xlf', dependants: ['11.pdf', 'video.mp4'] },
          { file: '500.xlf', dependants: ['logo.png'] },
        ],
        campaigns: [],
      });
      const map = manager.getDependantsMap();
      expect(map.get(472)).toEqual(['11.pdf', 'video.mp4']);
      expect(map.get(500)).toEqual(['logo.png']);
    });

    it('should collect per-layout dependants from campaign layouts', () => {
      manager.setSchedule({
        layouts: [],
        campaigns: [
          {
            id: 'c1',
            layouts: [
              { file: '300.xlf', dependants: ['font.woff2'] },
            ],
          },
        ],
      });
      const map = manager.getDependantsMap();
      expect(map.get(300)).toEqual(['font.woff2']);
    });

    it('should merge global dependants with per-layout dependants', () => {
      manager.setSchedule({
        dependants: ['global-font.woff2'],
        layouts: [
          { file: '472.xlf', dependants: ['11.pdf'] },
        ],
        campaigns: [],
      });
      const map = manager.getDependantsMap();
      expect(map.get(472)).toEqual(['global-font.woff2', '11.pdf']);
    });

    it('should skip layouts with no dependants', () => {
      manager.setSchedule({
        layouts: [
          { file: '100.xlf', dependants: [] },
          { file: '200.xlf', dependants: ['bg.jpg'] },
        ],
        campaigns: [],
      });
      const map = manager.getDependantsMap();
      expect(map.has(100)).toBe(false);
      expect(map.get(200)).toEqual(['bg.jpg']);
    });

    it('should handle file IDs without .xlf extension', () => {
      manager.setSchedule({
        layouts: [{ file: '472', dependants: ['11.pdf'] }],
        campaigns: [],
      });
      const map = manager.getDependantsMap();
      expect(map.get(472)).toEqual(['11.pdf']);
    });
  });
});

describe('ScheduleManager - data connectors', () => {
  const now = new Date('2026-05-04T12:00:00');
  const at = (time) => `2026-05-04 ${time}:00`;
  const connector = (dataSetId, fields = {}) =>
    ({ dataSetId, js: `dataSet_${dataSetId}.js`, dataParams: '', priority: 0, criteria: [], ...fields });
  const active = (connectors, setup = () => {}) => {
    const manager = new ScheduleManager();
    manager.setSchedule({ layouts: [], campaigns: [], dataConnectors: connectors });
    setup(manager);
    return manager.getDataConnectors(now).map(c => [c.dataSetId, c.dataParams]);
  };

  it('returns those scheduled now', () => {
    expect(active([
      connector('1', { fromdt: at('09:00'), todt: at('17:00') }),
      connector('2', { fromdt: at('13:00'), todt: at('17:00') }),
      connector('3', { fromdt: at('09:00'), todt: at('11:00') }),
    ])).toEqual([['1', '']]);
  });

  it('returns those without times: the REST API does not send them', () => {
    expect(active([connector('1')])).toEqual([['1', '']]);
  });

  it('runs one per data set: the one with the highest priority', () => {
    expect(active([
      connector('1', { dataParams: 'a', priority: 1 }),
      connector('1', { dataParams: 'b', priority: 5 }),
      connector('1', { dataParams: 'c', priority: 2 }),
    ])).toEqual([['1', 'b']]);
  });

  it('follows the criteria and the geofence', () => {
    const wet = connector('1', { criteria: [{ metric: 'alert', condition: 'eq', type: 'x', value: 'rain' }] });
    const near = connector('2', { isGeoAware: true, geoLocation: '41.38,2.16' });
    expect(active([wet, near], m => m.setLocation(40.41, -3.70))).toEqual([]);
    expect(active([wet, near], m => {
      m.setCriteriaValues([{ metric: 'alert', value: 'rain', ttl: 1e9 }]);
      m.setLocation(41.38, 2.16);
    })).toEqual([['1', ''], ['2', '']]);
  });

  it('tells when the next one starts or ends', () => {
    const manager = new ScheduleManager();
    expect(manager.getNextDataConnectorChange(now)).toBeNull();
    manager.setSchedule({
      dataConnectors: [
        connector('1', { fromdt: at('09:00'), todt: at('17:00') }),
        connector('2', { fromdt: at('13:00'), todt: at('18:00') }),
        connector('3', { fromdt: at('09:00'), todt: at('11:00') }),
        connector('4'),
      ],
    });
    expect(manager.getNextDataConnectorChange(now)).toEqual(new Date('2026-05-04T13:00:00'));
    expect(manager.getNextDataConnectorChange(new Date('2026-05-04T18:00:00'))).toBeNull();
  });
});
