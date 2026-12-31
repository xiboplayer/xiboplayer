// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for StatsCollector and formatStats
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StatsCollector, formatStats } from './stats-collector.js';
import { MAX_UNSAVED } from './storage-limits.js';

describe('StatsCollector', () => {
  let collector;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    collector = new StatsCollector();
    await collector.init();
    await collector.clearAllStats();
  });

  afterEach(async () => {
    if (collector && collector.db) {
      await collector.clearAllStats();
      collector.db.close();
    }
    vi.useRealTimers();
  });

  describe('constructor and initialization', () => {
    it('should create a new collector', () => {
      const c = new StatsCollector();
      expect(c).toBeDefined();
      expect(c.db).toBeNull();
      expect(c.inProgressStats).toBeInstanceOf(Map);
    });

    it('should initialize IndexedDB', async () => {
      const c = new StatsCollector();
      await c.init();
      expect(c.db).toBeDefined();
      expect(c.db.name).toBe('xibo-player-stats');
      c.db.close();
    });

    it('should be idempotent (safe to call init multiple times)', async () => {
      await collector.init();
      await collector.init();
      expect(collector.db).toBeDefined();
    });

    it('should handle missing IndexedDB gracefully', async () => {
      const originalIndexedDB = global.indexedDB;
      global.indexedDB = undefined;

      const c = new StatsCollector();
      await expect(c.init()).rejects.toThrow('IndexedDB not available');

      global.indexedDB = originalIndexedDB;
    });
  });

  describe('layout tracking', () => {
    it('should start tracking a layout', async () => {
      await collector.startLayout(123, 456);

      const key = 'layout-123';
      expect(collector.inProgressStats.has(key)).toBe(true);

      const stat = collector.inProgressStats.get(key);
      expect(stat.type).toBe('layout');
      expect(stat.layoutId).toBe(123);
      expect(stat.scheduleId).toBe(456);
      expect(stat.start).toBeInstanceOf(Date);
      expect(stat.end).toBeNull();
      expect(stat.count).toBe(1);
      expect(stat.submitted).toBe(0);
    });

    it('should warn on duplicate start', async () => {
      await collector.startLayout(123, 456);
      await collector.startLayout(123, 456);

      // Should still have only one entry
      expect(collector.inProgressStats.size).toBe(1);
    });

    it('should end tracking a layout', async () => {
      await collector.startLayout(123, 456);

      // Advance fake clock 100ms to ensure duration > 0 (no real wait)
      vi.setSystemTime(Date.now() + 100);

      await collector.endLayout(123, 456);

      // Should be removed from in-progress
      const key = 'layout-123';
      expect(collector.inProgressStats.has(key)).toBe(false);

      // Should be saved to database
      const stats = await collector.getAllStats();
      expect(stats.length).toBe(1);
      expect(stats[0].type).toBe('layout');
      expect(stats[0].layoutId).toBe(123);
      expect(stats[0].scheduleId).toBe(456);
      expect(stats[0].duration).toBeGreaterThanOrEqual(0); // Allow 0 for fast execution
      expect(stats[0].end).toBeInstanceOf(Date);
    });

    it('should handle end without start', async () => {
      // Should not throw
      await collector.endLayout(999, 888);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(0);
    });

    it('should calculate duration correctly', async () => {
      await collector.startLayout(123, 456);

      // Advance fake clock 1 second (no real wait)
      vi.setSystemTime(Date.now() + 1000);

      await collector.endLayout(123, 456);

      const stats = await collector.getAllStats();
      expect(stats[0].duration).toBeGreaterThanOrEqual(1);
      expect(stats[0].duration).toBeLessThan(2);
    });

    it('should track multiple layouts simultaneously', async () => {
      await collector.startLayout(123, 456);
      await collector.startLayout(789, 456);

      expect(collector.inProgressStats.size).toBe(2);

      await collector.endLayout(123, 456);
      expect(collector.inProgressStats.size).toBe(1);

      await collector.endLayout(789, 456);
      expect(collector.inProgressStats.size).toBe(0);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(2);
    });
  });

  describe('widget tracking', () => {
    it('should start tracking a widget', async () => {
      await collector.startWidget(111, 123, 456);

      const key = 'media-111-123';
      expect(collector.inProgressStats.has(key)).toBe(true);

      const stat = collector.inProgressStats.get(key);
      expect(stat.type).toBe('media');
      expect(stat.mediaId).toBe(111);
      expect(stat.layoutId).toBe(123);
      expect(stat.scheduleId).toBe(456);
      expect(stat.start).toBeInstanceOf(Date);
      expect(stat.end).toBeNull();
    });

    it('should end tracking a widget', async () => {
      await collector.startWidget(111, 123, 456);

      vi.setSystemTime(Date.now() + 100);

      await collector.endWidget(111, 123, 456);

      const key = 'media-111-123';
      expect(collector.inProgressStats.has(key)).toBe(false);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(1);
      expect(stats[0].type).toBe('media');
      expect(stats[0].mediaId).toBe(111);
      expect(stats[0].duration).toBeGreaterThanOrEqual(0); // Allow 0 for fast execution
    });

    it('should handle multiple widgets in same layout', async () => {
      await collector.startWidget(111, 123, 456);
      await collector.startWidget(222, 123, 456);
      await collector.startWidget(333, 123, 456);

      expect(collector.inProgressStats.size).toBe(3);

      await collector.endWidget(111, 123, 456);
      await collector.endWidget(222, 123, 456);
      await collector.endWidget(333, 123, 456);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(3);
      expect(stats.every(s => s.type === 'media')).toBe(true);
    });
  });

  describe('event tracking', () => {
    it('should record an event stat', async () => {
      await collector.recordEvent('touch', 123, 456, 789);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(1);
      expect(stats[0].type).toBe('event');
      expect(stats[0].tag).toBe('touch');
      expect(stats[0].layoutId).toBe(123);
      expect(stats[0].widgetId).toBe(456);
      expect(stats[0].scheduleId).toBe(789);
      expect(stats[0].duration).toBe(0);
      expect(stats[0].count).toBe(1);
      expect(stats[0].submitted).toBe(0);
      expect(stats[0].start).toBeInstanceOf(Date);
      expect(stats[0].end).toBeInstanceOf(Date);
    });

    it('should record multiple events', async () => {
      await collector.recordEvent('touch', 123, 456, 789);
      await collector.recordEvent('webhook', 123, 456, 789);
      await collector.recordEvent('touch', 123, 457, 789);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(3);
      expect(stats.every(s => s.type === 'event')).toBe(true);
    });

    it('should not store event in inProgressStats', async () => {
      await collector.recordEvent('touch', 123, 456, 789);

      expect(collector.inProgressStats.size).toBe(0);
    });

    it('should be retrievable for submission', async () => {
      await collector.recordEvent('touch', 123, 456, 789);

      const stats = await collector.getStatsForSubmission();
      expect(stats.length).toBe(1);
      expect(stats[0].type).toBe('event');
      expect(stats[0].tag).toBe('touch');
    });

    it('should handle missing db gracefully', async () => {
      const c = new StatsCollector();
      // Should not throw
      await c.recordEvent('touch', 123, 456, 789);
    });

    it('should coexist with layout and widget stats', async () => {
      await collector.startLayout(123, 789);
      await collector.endLayout(123, 789);
      await collector.startWidget(111, 123, 789);
      await collector.endWidget(111, 123, 789);
      await collector.recordEvent('touch', 123, 456, 789);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(3);
      expect(stats.some(s => s.type === 'layout')).toBe(true);
      expect(stats.some(s => s.type === 'media')).toBe(true);
      expect(stats.some(s => s.type === 'event')).toBe(true);
    });
  });

  describe('stats submission flow', () => {
    it('should get unsubmitted stats', async () => {
      // Create some stats
      await collector.startLayout(123, 456);
      await collector.endLayout(123, 456);

      await collector.startLayout(789, 456);
      await collector.endLayout(789, 456);

      const stats = await collector.getStatsForSubmission();
      expect(stats.length).toBe(2);
      expect(stats.every(s => s.submitted === 0)).toBe(true);
    });

    it('should respect limit parameter', async () => {
      // Create 5 stats
      for (let i = 0; i < 5; i++) {
        await collector.startLayout(100 + i, 456);
        await collector.endLayout(100 + i, 456);
      }

      const stats = await collector.getStatsForSubmission(3);
      expect(stats.length).toBe(3);
    });

    it('should return empty array when no unsubmitted stats', async () => {
      const stats = await collector.getStatsForSubmission();
      expect(stats).toEqual([]);
    });

    it('should clear submitted stats', async () => {
      // Create stats
      await collector.startLayout(123, 456);
      await collector.endLayout(123, 456);

      await collector.startLayout(789, 456);
      await collector.endLayout(789, 456);

      // Get stats
      const stats = await collector.getStatsForSubmission();
      expect(stats.length).toBe(2);

      // Clear them
      await collector.clearSubmittedStats(stats);

      // Verify they're gone
      const remaining = await collector.getAllStats();
      expect(remaining.length).toBe(0);
    });

    it('should handle clearing empty array', async () => {
      await collector.clearSubmittedStats([]);
      // Should not throw
    });

    it('should handle clearing null', async () => {
      await collector.clearSubmittedStats(null);
      // Should not throw
    });
  });

  describe('edge cases', () => {
    it('should handle operations without initialization', async () => {
      const c = new StatsCollector();

      // Should not throw, but should log warnings
      await c.startLayout(123, 456);
      await c.endLayout(123, 456);
      await c.startWidget(111, 123, 456);
      await c.endWidget(111, 123, 456);

      const stats = await c.getStatsForSubmission();
      expect(stats).toEqual([]);
    });

    it('should handle interrupted playback', async () => {
      // Start layout but never end it
      await collector.startLayout(123, 456);

      // Create a new collector (simulating app restart)
      const newCollector = new StatsCollector();
      await newCollector.init();

      // Should still be able to track new stats
      await newCollector.startLayout(789, 456);
      await newCollector.endLayout(789, 456);

      const stats = await newCollector.getAllStats();
      expect(stats.length).toBe(1);
      expect(stats[0].layoutId).toBe(789);

      newCollector.db.close();
    });

    it('should handle invalid stat IDs in clearSubmittedStats', async () => {
      const invalidStats = [
        { id: null, layoutId: 123 },
        { id: undefined, layoutId: 456 },
        { layoutId: 789 } // No id property
      ];

      // Should not throw
      await collector.clearSubmittedStats(invalidStats);
    });
  });

  describe('database operations', () => {
    it('should get all stats', async () => {
      // Create mixed stats
      await collector.startLayout(123, 456);
      await collector.endLayout(123, 456);

      await collector.startWidget(111, 123, 456);
      await collector.endWidget(111, 123, 456);

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(2);
      expect(stats.some(s => s.type === 'layout')).toBe(true);
      expect(stats.some(s => s.type === 'media')).toBe(true);
    });

    it('should clear all stats', async () => {
      // Create stats
      await collector.startLayout(123, 456);
      await collector.endLayout(123, 456);

      await collector.startWidget(111, 123, 456);
      await collector.endWidget(111, 123, 456);

      await collector.clearAllStats();

      const stats = await collector.getAllStats();
      expect(stats.length).toBe(0);
      expect(collector.inProgressStats.size).toBe(0);
    });
  });
});

describe('formatStats', () => {
  it('keeps every value inside its attribute', () => {
    const nasty = '"><stat a="';
    const xml = formatStats([{
      type: nasty, start: new Date(0), end: new Date(0), scheduleId: nasty, layoutId: nasty, widgetId: nasty,
      tag: nasty, count: nasty, duration: nasty, engagements: [{ tag: nasty, duration: nasty, count: nasty }],
    }, {
      type: 'event', start: new Date(0), end: new Date(0), scheduleId: 1, layoutId: 2, widgetId: nasty, tag: nasty, count: 1, duration: 0,
    }]);
    const doc = new DOMParser().parseFromString(xml, 'text/xml');
    expect(doc.querySelector('parsererror')).toBeNull();
    expect(doc.querySelectorAll('stat')).toHaveLength(2);
    expect(doc.querySelector('stat').getAttribute('duration')).toBe(nasty);
    expect(doc.querySelector('engagement').getAttribute('count')).toBe(nasty);
  });

  it('should format empty stats', () => {
    const xml = formatStats([]);
    expect(xml).toBe('<stats></stats>');
  });

  it('should format null stats', () => {
    const xml = formatStats(null);
    expect(xml).toBe('<stats></stats>');
  });

  it('should format layout stat', () => {
    const stats = [{
      type: 'layout',
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:05:00Z'),
      duration: 300,
      count: 1
    }];

    const xml = formatStats(stats);
    expect(xml).toContain('<stats>');
    expect(xml).toContain('</stats>');
    expect(xml).toContain('type="layout"');
    expect(xml).toContain('layoutid="123"');
    expect(xml).toContain('scheduleid="456"');
    expect(xml).toContain('duration="300"');
    expect(xml).toContain('count="1"');
    expect(xml).toContain('fromdt=');
    expect(xml).toContain('todt=');
  });

  it('should format media stat', () => {
    const stats = [{
      type: 'media',
      mediaId: 789,
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:01:00Z'),
      duration: 60,
      count: 1
    }];

    const xml = formatStats(stats);
    expect(xml).toContain('type="media"');
    expect(xml).toContain('mediaid="789"');
    expect(xml).toContain('layoutid="123"');
    expect(xml).toContain('duration="60"');
  });

  it('should format multiple stats', () => {
    const stats = [
      {
        type: 'layout',
        layoutId: 123,
        scheduleId: 456,
        start: new Date('2026-02-10T12:00:00Z'),
        end: new Date('2026-02-10T12:05:00Z'),
        duration: 300,
        count: 1
      },
      {
        type: 'media',
        mediaId: 789,
        layoutId: 123,
        scheduleId: 456,
        start: new Date('2026-02-10T12:00:00Z'),
        end: new Date('2026-02-10T12:01:00Z'),
        duration: 60,
        count: 1
      }
    ];

    const xml = formatStats(stats);
    const statCount = (xml.match(/<stat /g) || []).length;
    expect(statCount).toBe(2);
  });

  it('should escape XML special characters', () => {
    const stats = [{
      type: 'layout',
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:00:00Z'),
      duration: 0,
      count: 1
    }];

    const xml = formatStats(stats);
    // Should not contain unescaped characters
    expect(xml).not.toContain('&amp;amp;');
    expect(xml).not.toContain('&lt;lt;');
  });

  it('should format dates correctly', () => {
    const stats = [{
      type: 'layout',
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:34:56Z'),
      end: new Date('2026-02-10T12:35:56Z'),
      duration: 60,
      count: 1
    }];

    const xml = formatStats(stats);
    // Should contain date in YYYY-MM-DD HH:MM:SS format
    expect(xml).toMatch(/fromdt="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"/);
    expect(xml).toMatch(/todt="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"/);
  });

  it('should format event stat', () => {
    const stats = [{
      type: 'event',
      tag: 'touch',
      layoutId: 123,
      widgetId: 456,
      scheduleId: 789,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:00:00Z'),
      duration: 0,
      count: 1
    }];

    const xml = formatStats(stats);
    expect(xml).toContain('type="event"');
    expect(xml).toContain('tag="touch"');
    expect(xml).toContain('mediaid="456"');
    expect(xml).toContain('layoutid="123"');
    expect(xml).toContain('scheduleid="789"');
    expect(xml).toContain('duration="0"');
  });

  it('should escape XML in event tag', () => {
    const stats = [{
      type: 'event',
      tag: 'touch&click<script>',
      layoutId: 123,
      widgetId: 456,
      scheduleId: 789,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:00:00Z'),
      duration: 0,
      count: 1
    }];

    const xml = formatStats(stats);
    expect(xml).toContain('tag="touch&amp;click&lt;script&gt;"');
  });

  it('should handle missing end date', () => {
    const stats = [{
      type: 'layout',
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:00:00Z'),
      end: null,
      duration: 0,
      count: 1
    }];

    const xml = formatStats(stats);
    // Should use start date for both fromdt and todt
    expect(xml).toContain('fromdt=');
    expect(xml).toContain('todt=');
  });

  it('should include widgetId for media stats with no mediaId (native widgets)', () => {
    const stats = [{
      type: 'media',
      mediaId: null,
      widgetId: 42,
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:01:00Z'),
      duration: 60,
      count: 1
    }];

    const xml = formatStats(stats);
    expect(xml).toContain('type="media"');
    expect(xml).toContain('mediaid="42"');
  });

  it('should send the widget id as mediaid, which is what the CMS looks up', () => {
    const stats = [{
      type: 'media',
      mediaId: 789,
      widgetId: 42,
      layoutId: 123,
      scheduleId: 456,
      start: new Date('2026-02-10T12:00:00Z'),
      end: new Date('2026-02-10T12:01:00Z'),
      duration: 60,
      count: 1
    }];

    const xml = formatStats(stats);
    expect(xml).toContain('mediaid="42"');
    expect(xml).not.toContain('789');
  });
});

describe('Widgets that show the same media', () => {
  it('should be tracked separately', async () => {
    const collector = new StatsCollector('same-media');
    await collector.init();
    await collector.clearAllStats();
    await collector.startWidget(789, 1, 2, '41');
    await collector.startWidget(789, 1, 2, '42');
    await collector.endWidget(789, 1, 2, '41');
    await collector.endWidget(789, 1, 2, '42');

    const xml = formatStats(await collector.getAllStats());
    expect(xml.match(/mediaid="\d+"/g)).toEqual(['mediaid="41"', 'mediaid="42"']);
  });
});

describe('Aggregated submission', () => {
  it('should send each play once', async () => {
    const collector = new StatsCollector('aggregate-once');
    await collector.init();
    await collector.clearAllStats();
    const hour = new Date('2026-02-10T12:00:00Z').getTime();
    for (let i = 0; i < 5; i++) {
      await collector._saveStat({
        type: 'layout', layoutId: 1, scheduleId: 2, count: 1, duration: 10, submitted: 0,
        start: new Date(hour + i * 60000), end: new Date(hour + i * 60000 + 10000),
      });
    }

    let plays = 0;
    for (let collect = 0; collect < 5; collect++) {
      const stats = await collector.getAggregatedStatsForSubmission(50);
      plays += stats.reduce((sum, s) => sum + s.count, 0);
      await collector.clearSubmittedStats(stats);
    }
    expect(plays).toBe(5);
    expect(await collector.getAllStats()).toEqual([]);
  });
});

describe('_splitAtHourBoundaries', () => {
  let collector;

  beforeEach(async () => {
    collector = new StatsCollector();
    await collector.init();
  });

  afterEach(() => {
    if (collector?.db) collector.db.close();
  });

  it('should not split a stat within the same hour', () => {
    const stat = {
      type: 'layout', layoutId: 1, scheduleId: 1, count: 1, submitted: 0,
      start: new Date('2026-02-10T12:10:00Z'),
      end: new Date('2026-02-10T12:50:00Z'),
      duration: 2400
    };
    const parts = collector._splitAtHourBoundaries(stat);
    expect(parts).toHaveLength(1);
    expect(parts[0].duration).toBe(2400);
  });

  it('should split a stat spanning two hours', () => {
    const stat = {
      type: 'layout', layoutId: 1, scheduleId: 1, count: 1, submitted: 0,
      start: new Date('2026-02-10T12:50:00Z'),
      end: new Date('2026-02-10T13:10:00Z'),
      duration: 1200
    };
    const parts = collector._splitAtHourBoundaries(stat);
    expect(parts).toHaveLength(2);
    expect(parts[0].duration).toBe(600);  // 12:50 → 13:00
    expect(parts[1].duration).toBe(600);  // 13:00 → 13:10
    expect(parts[0].end.toISOString()).toBe('2026-02-10T13:00:00.000Z');
    expect(parts[1].start.toISOString()).toBe('2026-02-10T13:00:00.000Z');
  });

  it('should split a stat spanning three hours', () => {
    const stat = {
      type: 'layout', layoutId: 1, scheduleId: 1, count: 1, submitted: 0,
      start: new Date('2026-02-10T11:30:00Z'),
      end: new Date('2026-02-10T13:15:00Z'),
      duration: 6300
    };
    const parts = collector._splitAtHourBoundaries(stat);
    expect(parts).toHaveLength(3);
    expect(parts[0].duration).toBe(1800); // 11:30 → 12:00
    expect(parts[1].duration).toBe(3600); // 12:00 → 13:00
    expect(parts[2].duration).toBe(900);  // 13:00 → 13:15
    // Durations sum to original
    const total = parts.reduce((s, p) => s + p.duration, 0);
    expect(total).toBe(6300);
  });

  it('should split at day boundary (midnight)', () => {
    const stat = {
      type: 'layout', layoutId: 1, scheduleId: 1, count: 1, submitted: 0,
      start: new Date('2026-02-10T23:50:00Z'),
      end: new Date('2026-02-11T00:10:00Z'),
      duration: 1200
    };
    const parts = collector._splitAtHourBoundaries(stat);
    expect(parts).toHaveLength(2);
    expect(parts[0].duration).toBe(600);
    expect(parts[1].duration).toBe(600);
  });

  it('should preserve all stat fields in split records', () => {
    const stat = {
      type: 'media', layoutId: 5, mediaId: 42, scheduleId: 7, count: 1, submitted: 0,
      start: new Date('2026-02-10T12:50:00Z'),
      end: new Date('2026-02-10T13:10:00Z'),
      duration: 1200
    };
    const parts = collector._splitAtHourBoundaries(stat);
    for (const part of parts) {
      expect(part.type).toBe('media');
      expect(part.layoutId).toBe(5);
      expect(part.mediaId).toBe(42);
      expect(part.scheduleId).toBe(7);
      expect(part.count).toBe(1);
      expect(part.submitted).toBe(0);
    }
  });
});

describe('StatsCollector storage limits', () => {
  let collector;

  beforeEach(async () => {
    collector = new StatsCollector('limits-test', { maxEntries: 20 });
    await collector.init();
    await collector.clearAllStats();
  });

  afterEach(async () => {
    if (collector?.db) {
      await collector.clearAllStats();
      collector.db.close();
    }
  });

  it('keeps only the newest maxEntries stats', async () => {
    for (let i = 0; i < 30; i++) {
      await collector.recordEvent(`tag ${i}`, 1, 2, 3);
    }

    const deleted = await collector.trim();

    expect(deleted).toBe(10);
    const stats = await collector.getAllStats();
    expect(stats).toHaveLength(20);
    expect(stats[0].tag).toBe('tag 10');
    expect(stats[19].tag).toBe('tag 29');
  });

  it('trims automatically while recording', async () => {
    for (let i = 0; i < 100; i++) {
      await collector.recordEvent(`tag ${i}`, 1, 2, 3);
    }

    await vi.waitFor(async () => {
      expect((await collector.getAllStats()).length).toBe(20);
    });
  });

  it('defaults to a limit of 100000 stats', () => {
    expect(new StatsCollector().maxEntries).toBe(100000);
  });

  it('uses a batch size of 50 normally and 300 with a backlog of 500 or more', async () => {
    const c = new StatsCollector('batch-test');
    await c.init();
    await c.clearAllStats();

    expect(await c.getSubmissionBatchSize()).toBe(50);

    for (let i = 0; i < 500; i++) {
      await c.recordEvent('touch', 1, 2, 3);
    }
    expect(await c.getSubmissionBatchSize()).toBe(300);

    const batch = await c.getStatsForSubmission(await c.getSubmissionBatchSize());
    expect(batch).toHaveLength(300);

    await c.clearAllStats();
    c.db.close();
  });
});

describe('Location on proof of play', () => {
  let collector;
  let location;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-04T10:00:00Z'));
    collector = new StatsCollector();
    await collector.init();
    await collector.clearAllStats();
    location = { latitude: 41.3874, longitude: 2.1686 };
    collector.setLocationProvider(() => location);
  });

  afterEach(async () => {
    await collector.clearAllStats();
    collector.db.close();
    vi.useRealTimers();
  });

  async function playLayout(seconds) {
    await collector.startLayout(7, 3);
    vi.setSystemTime(Date.now() + seconds * 1000);
    await collector.endLayout(7, 3);
  }

  const engagements = (xml) => [...new DOMParser().parseFromString(xml, 'text/xml')
    .querySelectorAll('stats > stat > engagements > engagement')]
    .map(e => [e.getAttribute('tag'), e.getAttribute('duration'), e.getAttribute('count')]);

  it('adds the position to layouts and widgets', async () => {
    await playLayout(10);
    await collector.startWidget(5, 7, 3, 55);
    await collector.endWidget(5, 7, 3, 55);
    const xml = formatStats(await collector.getStatsForSubmission());
    expect(engagements(xml)).toEqual([
      ['LOCATION:41.3874,2.1686', '10', '1'],
      ['LOCATION:41.3874,2.1686', '0', '1'],
    ]);
  });

  it('sends none while the position is unknown, or not wanted', async () => {
    location = null;
    await playLayout(10);
    location = { latitude: '0', longitude: '0' };
    await playLayout(10);
    collector.setLocationProvider(null);
    await playLayout(10);
    const xml = formatStats(await collector.getStatsForSubmission());
    expect(xml.match(/<stat /g)).toHaveLength(3);
    expect(xml).not.toContain('engagement');
  });

  it('keeps one engagement per position when statistics are aggregated', async () => {
    await playLayout(10);
    await playLayout(20);
    location = { latitude: 40.4168, longitude: -3.7038 };
    await playLayout(5);
    const stats = await collector.getAggregatedStatsForSubmission();
    expect(stats).toHaveLength(1);
    expect(engagements(formatStats(stats))).toEqual([
      ['LOCATION:41.3874,2.1686', '30', '2'],
      ['LOCATION:40.4168,-3.7038', '5', '1'],
    ]);
  });
});

describe('Each play counts once', () => {
  let collector;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(2026, 5, 1, 12, 0, 0));
    collector = new StatsCollector();
    await collector.init();
    await collector.clearAllStats();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await collector.clearAllStats();
    collector.db.close();
    vi.useRealTimers();
  });

  const pass = (seconds) => vi.advanceTimersByTime(seconds * 1000);
  const durations = async () => (await collector.getAllStats()).map(s => s.duration);

  /** Let the next `times` writes fail after `after` more records */
  function failWrites(times, after = 0, name = 'UnknownError') {
    const add = IDBObjectStore.prototype.add;
    let written = 0;
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(function (record) {
      if (written++ >= after && times > 0) {
        times--;
        throw new DOMException('disk trouble', name);
      }
      return add.call(this, record);
    });
  }

  // The renderer reports the end of a play and the start of the next one in
  // the same moment: neither call waits until the other has written.
  it('when a layout starts again in the moment it ends', async () => {
    await collector.startLayout(1, 7);
    pass(10);
    await Promise.all([collector.endLayout(1, 7), collector.startLayout(1, 7)]);
    pass(20);
    await collector.endLayout(1, 7);

    expect(await durations()).toEqual([10, 20]);
  });

  it('when a widget starts again in the moment it ends', async () => {
    await collector.startWidget(5, 1, 7, 50);
    pass(10);
    await Promise.all([collector.endWidget(5, 1, 7, 50), collector.startWidget(5, 1, 7, 50)]);
    pass(20);
    await collector.endWidget(5, 1, 7, 50);

    expect(await durations()).toEqual([10, 20]);
  });

  it('when a layout is started again while it plays, and ends before that is written', async () => {
    await collector.startLayout(1, 7);
    pass(10);
    const restarted = collector.startLayout(1, 7);
    pass(3);
    await Promise.all([restarted, collector.endLayout(1, 7)]);

    expect(await durations()).toEqual([10, 3]);
    expect(collector.inProgressStats.size).toBe(0);
  });

  it('when a widget is started again while it plays, and ends before that is written', async () => {
    await collector.startWidget(5, 1, 7, 50);
    pass(10);
    const restarted = collector.startWidget(5, 1, 7, 50);
    pass(3);
    await Promise.all([restarted, collector.endWidget(5, 1, 7, 50)]);

    expect(await durations()).toEqual([10, 3]);
    expect(collector.inProgressStats.size).toBe(0);
  });

  it('when its end is reported twice', async () => {
    await collector.startLayout(1, 7);
    await collector.startWidget(5, 1, 7, 50);
    pass(10);
    await Promise.all([
      collector.endWidget(5, 1, 7, 50), collector.endWidget(5, 1, 7, 50),
      collector.endLayout(1, 7), collector.endLayout(1, 7),
    ]);

    expect(await durations()).toEqual([10, 10]);
  });

  it('when it could not be written at first', async () => {
    await collector.startLayout(1, 7);
    pass(10);
    failWrites(1);
    await expect(collector.endLayout(1, 7)).rejects.toThrow();
    pass(60);
    await collector.startLayout(1, 7);
    pass(20);
    await collector.endLayout(1, 7);

    expect(await durations()).toEqual([10, 20]);
  });

  it('when the database was full at first', async () => {
    await collector.startLayout(1, 7);
    pass(10);
    failWrites(1, 0, 'QuotaExceededError');
    await collector.endLayout(1, 7);

    expect(await durations()).toEqual([10]);
  });

  it('when the page closes: the write does not wait for anything', async () => {
    await collector.startLayout(1, 7);
    const commit = vi.spyOn(IDBTransaction.prototype, 'commit');
    const ended = collector.endLayout(1, 7);

    expect(commit).toHaveBeenCalledOnce();
    await ended;
  });

  it('when the browser takes a write back', async () => {
    vi.spyOn(IDBTransaction.prototype, 'commit').mockImplementationOnce(() => {});
    const add = IDBObjectStore.prototype.add;
    vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementationOnce(function (record) {
      const request = add.call(this, record);
      request.onsuccess = () => this.transaction.abort();
      return request;
    });
    await collector.startLayout(1, 7);
    pass(10);
    await expect(collector.endLayout(1, 7)).rejects.toThrow();
    await collector.startLayout(1, 7);
    pass(20);
    await collector.endLayout(1, 7);

    expect(await durations()).toEqual([10, 20]);
  });

  it('keeps the newest ones when nothing can be written for a long time', async () => {
    failWrites(MAX_UNSAVED + 2);
    for (let i = 0; i <= MAX_UNSAVED + 2; i++) {
      await collector.startLayout(i, 7);
      await collector.endLayout(i, 7).catch(() => {});
    }

    const saved = (await collector.getAllStats()).map(s => s.layoutId);
    expect(saved).toHaveLength(MAX_UNSAVED + 1);
    expect(saved[0]).toBe(2);
    expect(saved.at(-1)).toBe(MAX_UNSAVED + 2);
  });

  it('when only a part of it could be written', async () => {
    vi.setSystemTime(new Date(2026, 5, 1, 12, 59, 50));
    await collector.startLayout(1, 7);
    pass(30);
    failWrites(1, 1);
    await expect(collector.endLayout(1, 7)).rejects.toThrow();
    await collector.startLayout(2, 7);
    pass(5);
    await collector.endLayout(2, 7);

    expect((await collector.getAllStats()).map(s => [s.layoutId, s.duration]))
      .toEqual([[1, 10], [1, 20], [2, 5]]);
  });

  it('when it ends between reading the records and deleting the sent ones', async () => {
    for (const read of ['getStatsForSubmission', 'getAggregatedStatsForSubmission']) {
      await collector.startLayout(1, 7);
      pass(10);
      await collector.endLayout(1, 7);

      const sent = await collector[read]();
      expect(sent.map(s => s.duration)).toEqual([10]);
      await collector.startLayout(1, 7);
      pass(20);
      await collector.endLayout(1, 7);
      await collector.clearSubmittedStats(sent);

      const next = await collector[read]();
      expect(next.map(s => s.duration)).toEqual([20]);
      await collector.clearSubmittedStats(next);
    }
    expect(await durations()).toEqual([]);
  });

  it('when the player starts again with records not sent yet', async () => {
    await collector.startLayout(1, 7);
    pass(10);
    await collector.endLayout(1, 7);
    collector.db.close();

    collector = new StatsCollector();
    await collector.init();
    expect((await collector.getStatsForSubmission()).map(s => s.duration)).toEqual([10]);
  });
});

describe('What the CMS gets', () => {
  let collector;
  let cms;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(2026, 5, 1, 12, 0, 0));
    cms = [];
    collector = new StatsCollector();
    await collector.init();
    await collector.clearAllStats();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await collector.clearAllStats();
    collector.db.close();
    vi.useRealTimers();
  });

  const pass = (seconds) => vi.advanceTimersByTimeAsync(seconds * 1000);

  /** Send as the player does: records go only when the CMS has accepted them */
  async function send(accepted = true) {
    const stats = await collector.getStatsForSubmission();
    if (!accepted) return;
    const xml = new DOMParser().parseFromString(formatStats(stats), 'text/xml');
    for (const stat of xml.querySelectorAll('stat')) {
      const [layout, from, to, duration, count] = ['layoutid', 'fromdt', 'todt', 'duration', 'count']
        .map(name => stat.getAttribute(name));
      cms.push(`${layout}: ${from.slice(11)} to ${to.slice(11)}, ${duration} s, ${count}x`);
    }
    await collector.clearSubmittedStats(stats);
  }

  /** The process ends without a word, and the player starts again later */
  async function killAndStart(secondsLater = 60) {
    collector.db.close();
    await pass(secondsLater);
    collector = new StatsCollector();
    await collector.init();
  }

  it('one play', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    await collector.endLayout(1, 7);
    await send();
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:00:30, 30 s, 1x']);
  });

  it('a layout that follows itself, then another one', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    await Promise.all([collector.endLayout(1, 7), collector.startLayout(1, 7)]);
    await pass(30);
    await Promise.all([collector.endLayout(1, 7), collector.startLayout(2, 8)]);
    await pass(10);
    await collector.endLayout(2, 8);
    await send();
    await send();

    expect(cms).toEqual([
      '1: 12:00:00 to 12:00:30, 30 s, 1x',
      '1: 12:00:30 to 12:01:00, 30 s, 1x',
      '2: 12:01:00 to 12:01:10, 10 s, 1x',
    ]);
  });

  it('a play that was not accepted the first time', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    await collector.endLayout(1, 7);
    await send(false);
    await send();
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:00:30, 30 s, 1x']);
  });

  it('nothing of a play that goes on', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    await send();
    expect(await collector.getAllStats()).toEqual([]);
    await pass(30);
    await collector.endLayout(1, 7);
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:01:00, 60 s, 1x']);
  });

  it('the play that is cut when the page closes', async () => {
    await collector.startLayout(1, 7);
    await pass(32);
    await collector.endLayout(1, 7);
    await killAndStart();
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:00:32, 32 s, 1x']);
  });

  it('the plays that are cut when the player is killed, to the last time they were seen', async () => {
    await collector.startLayout(1, 7);
    await collector.startWidget(5, 1, 7, 50);
    await pass(32);
    await killAndStart();
    await collector.startLayout(2, 8);
    await pass(10);
    await collector.endLayout(2, 8);
    await send();
    await send();

    expect(cms).toEqual([
      '1: 12:00:00 to 12:00:30, 30 s, 1x',
      '1: 12:00:00 to 12:00:30, 30 s, 1x', // the widget
      '2: 12:01:32 to 12:01:42, 10 s, 1x',
    ]);
  });

  it('each play once when the player is killed just after a layout ended', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    await Promise.all([collector.endLayout(1, 7), collector.startLayout(2, 8)]);
    await pass(1);
    await collector.startWidget(5, 2, 8, 50);
    await pass(2);
    await collector.endWidget(5, 2, 8, 50);
    await killAndStart();
    await send();

    expect(cms).toEqual([
      '1: 12:00:00 to 12:00:30, 30 s, 1x',
      '2: 12:00:31 to 12:00:33, 2 s, 1x', // the widget
      '2: 12:00:30 to 12:00:33, 3 s, 1x',
    ]);
  });

  it('a cut play once when the player is killed again before it could send', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    await killAndStart();
    await killAndStart();
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:00:30, 30 s, 1x']);
  });

  it('a cut play that could not be written at the next start', async () => {
    await collector.startLayout(1, 7);
    await pass(30);
    const add = vi.spyOn(IDBObjectStore.prototype, 'add').mockImplementation(() => {
      throw new DOMException('disk trouble', 'UnknownError');
    });
    await killAndStart();
    expect(add).toHaveBeenCalled();
    await killAndStart();
    add.mockRestore();
    await pass(10);
    await vi.waitFor(async () => expect(await collector.getAllStats()).toHaveLength(1));
    await killAndStart();
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:00:30, 30 s, 1x']);
  });

  it('no negative time of a cut play when the clock was set back', async () => {
    await collector.startLayout(1, 7);
    vi.setSystemTime(new Date(2026, 5, 1, 11, 0, 0));
    await pass(30);
    await killAndStart();
    await send();

    expect(cms).toEqual(['1: 12:00:00 to 12:00:00, 0 s, 1x']);
  });

  it('a cut play that crossed the full hour, in the parts of each hour', async () => {
    vi.setSystemTime(new Date(2026, 5, 1, 12, 59, 40));
    await collector.startLayout(1, 7);
    await pass(30);
    await killAndStart();
    await send();

    expect(cms.map(row => row.slice(0, -4))).toEqual([
      '1: 12:59:40 to 13:00:00, 20 s',
      '1: 13:00:00 to 13:00:10, 10 s',
    ]);
  });
});
