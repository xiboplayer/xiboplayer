// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for LogReporter and formatLogs
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { LogReporter, formatLogs, formatFaults } from './log-reporter.js';

describe('LogReporter', () => {
  let reporter;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    reporter = new LogReporter();
    await reporter.init();
    await reporter.clearAllLogs();
  });

  afterEach(async () => {
    if (reporter && reporter.db) {
      await reporter.clearAllLogs();
      reporter.db.close();
    }
    vi.useRealTimers();
  });

  describe('constructor and initialization', () => {
    it('should create a new reporter', () => {
      const r = new LogReporter();
      expect(r).toBeDefined();
      expect(r.db).toBeNull();
    });

    it('should initialize IndexedDB', async () => {
      const r = new LogReporter();
      await r.init();
      expect(r.db).toBeDefined();
      expect(r.db.name).toBe('xibo-player-logs');
      r.db.close();
    });

    it('should be idempotent', async () => {
      await reporter.init();
      await reporter.init();
      expect(reporter.db).toBeDefined();
    });

    it('should handle missing IndexedDB gracefully', async () => {
      const originalIndexedDB = global.indexedDB;
      global.indexedDB = undefined;

      const r = new LogReporter();
      await expect(r.init()).rejects.toThrow('IndexedDB not available');

      global.indexedDB = originalIndexedDB;
    });
  });

  describe('log entry creation', () => {
    it('should log an error message', async () => {
      await reporter.log('error', 'Test error', 'PLAYER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('error');
      expect(logs[0].message).toBe('Test error');
      expect(logs[0].category).toBe('PLAYER');
      expect(logs[0].timestamp).toBeInstanceOf(Date);
      expect(logs[0].submitted).toBe(0);
    });

    it('should log an audit message', async () => {
      await reporter.log('audit', 'User logged in', 'AUTH');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('audit');
      expect(logs[0].category).toBe('AUTH');
    });

    it('should log an info message', async () => {
      await reporter.log('info', 'Layout loaded', 'RENDERER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('info');
    });

    it('should log a debug message', async () => {
      await reporter.log('debug', 'Debug info', 'CACHE');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('debug');
    });

    it('should use default category', async () => {
      await reporter.log('info', 'Test message');

      const logs = await reporter.getAllLogs();
      expect(logs[0].category).toBe('PLAYER');
    });

    it('should handle invalid log level', async () => {
      await reporter.log('invalid', 'Test message', 'PLAYER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('info'); // Should default to 'info'
    });

    it('should log multiple messages', async () => {
      await reporter.log('error', 'Error 1', 'PLAYER');
      await reporter.log('info', 'Info 1', 'PLAYER');
      await reporter.log('debug', 'Debug 1', 'PLAYER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(3);
    });
  });

  describe('shorthand methods', () => {
    it('should use error() shorthand', async () => {
      await reporter.error('Test error', 'PLAYER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('error');
      expect(logs[0].message).toBe('Test error');
    });

    it('should use audit() shorthand', async () => {
      await reporter.audit('User action', 'AUTH');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('audit');
    });

    it('should use info() shorthand', async () => {
      await reporter.info('Info message', 'PLAYER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('info');
    });

    it('should use debug() shorthand', async () => {
      await reporter.debug('Debug message', 'CACHE');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('debug');
    });

    it('should use default category in shorthand', async () => {
      await reporter.error('Test error');

      const logs = await reporter.getAllLogs();
      expect(logs[0].category).toBe('PLAYER');
    });
  });

  describe('log submission flow', () => {
    it('should get unsubmitted logs', async () => {
      await reporter.error('Error 1', 'PLAYER');
      await reporter.info('Info 1', 'PLAYER');

      const logs = await reporter.getLogsForSubmission();
      expect(logs.length).toBe(2);
      expect(logs.every(l => l.submitted === 0)).toBe(true);
    });

    it('should respect limit parameter', async () => {
      for (let i = 0; i < 10; i++) {
        await reporter.info(`Message ${i}`, 'PLAYER');
      }

      const logs = await reporter.getLogsForSubmission(5);
      expect(logs.length).toBe(5);
    });

    it('should return empty array when no unsubmitted logs', async () => {
      const logs = await reporter.getLogsForSubmission();
      expect(logs).toEqual([]);
    });

    it('should clear submitted logs', async () => {
      await reporter.error('Error 1', 'PLAYER');
      await reporter.info('Info 1', 'PLAYER');

      const logs = await reporter.getLogsForSubmission();
      expect(logs.length).toBe(2);

      await reporter.clearSubmittedLogs(logs);

      const remaining = await reporter.getAllLogs();
      expect(remaining.length).toBe(0);
    });

    it('should handle clearing empty array', async () => {
      await reporter.clearSubmittedLogs([]);
      // Should not throw
    });

    it('should handle clearing null', async () => {
      await reporter.clearSubmittedLogs(null);
      // Should not throw
    });

    it('should handle invalid log IDs in clearSubmittedLogs', async () => {
      const invalidLogs = [
        { id: null, message: 'Test' },
        { id: undefined, message: 'Test' },
        { message: 'Test' } // No id property
      ];

      // Should not throw
      await reporter.clearSubmittedLogs(invalidLogs);
    });
  });

  describe('edge cases', () => {
    it('should handle operations without initialization', async () => {
      const r = new LogReporter();

      // Should not throw, but should log warnings
      await r.log('error', 'Test', 'PLAYER');
      await r.error('Test');
      await r.info('Test');

      const logs = await r.getLogsForSubmission();
      expect(logs).toEqual([]);
    });
  });

  describe('fault reporting', () => {
    it('should report a fault with alertType and eventType', async () => {
      await reporter.reportFault('LAYOUT_LOAD_FAILED', 'Failed to load layout 123');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].level).toBe('error');
      expect(logs[0].message).toBe('Failed to load layout 123');
      expect(logs[0].alertType).toBe('Player Fault');
      expect(logs[0].eventType).toBe('LAYOUT_LOAD_FAILED');
    });

    it('should deduplicate same fault code within cooldown', async () => {
      await reporter.reportFault('LAYOUT_LOAD_FAILED', 'First failure', 60000);
      await reporter.reportFault('LAYOUT_LOAD_FAILED', 'Second failure', 60000);
      await reporter.reportFault('LAYOUT_LOAD_FAILED', 'Third failure', 60000);

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1); // Only first one logged
      expect(logs[0].message).toBe('First failure');
    });

    it('should allow different fault codes independently', async () => {
      await reporter.reportFault('LAYOUT_LOAD_FAILED', 'Layout error', 60000);
      await reporter.reportFault('MEDIA_DOWNLOAD_FAILED', 'Media error', 60000);

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(2);
      expect(logs[0].eventType).toBe('LAYOUT_LOAD_FAILED');
      expect(logs[1].eventType).toBe('MEDIA_DOWNLOAD_FAILED');
    });

    it('should allow same fault after cooldown expires', async () => {
      // Report first fault
      await reporter.reportFault('TEST_FAULT', 'First', 1); // 1ms cooldown

      // Advance fake clock past cooldown (no real wait)
      vi.setSystemTime(Date.now() + 10);

      await reporter.reportFault('TEST_FAULT', 'Second', 1);

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(2);
    });

    it('should use default 5-minute cooldown', async () => {
      // Just verify reportFault works with default cooldown (don't wait 5 min)
      await reporter.reportFault('TEST_FAULT', 'Test reason');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(1);
      expect(logs[0].alertType).toBe('Player Fault');
    });
  });

  describe('getFaultsForSubmission', () => {
    it('should return only fault entries (not regular logs)', async () => {
      await reporter.info('Normal log', 'PLAYER');
      await reporter.error('Regular error', 'PLAYER');
      await reporter.reportFault('LAYOUT_FAIL', 'Layout failed');
      await reporter.reportFault('MEDIA_FAIL', 'Media failed');

      const faults = await reporter.getFaultsForSubmission();
      expect(faults.length).toBe(2);
      expect(faults.every(f => f.alertType === 'Player Fault')).toBe(true);
    });

    it('should respect limit parameter', async () => {
      await reporter.reportFault('FAULT_1', 'Fault 1', 1);
      vi.setSystemTime(Date.now() + 5);
      await reporter.reportFault('FAULT_2', 'Fault 2', 1);
      vi.setSystemTime(Date.now() + 5);
      await reporter.reportFault('FAULT_3', 'Fault 3', 1);

      const faults = await reporter.getFaultsForSubmission(2);
      expect(faults.length).toBe(2);
    });

    it('should return empty array when no faults exist', async () => {
      await reporter.info('Normal log', 'PLAYER');
      await reporter.error('Regular error', 'PLAYER');

      const faults = await reporter.getFaultsForSubmission();
      expect(faults).toEqual([]);
    });

    it('should not return faults that have been cleared', async () => {
      await reporter.reportFault('TEST_FAULT', 'Test');

      const faults = await reporter.getFaultsForSubmission();
      expect(faults.length).toBe(1);

      await reporter.clearSubmittedLogs(faults);

      const remaining = await reporter.getFaultsForSubmission();
      expect(remaining).toEqual([]);
    });

    it('should return empty array when db is not initialized', async () => {
      const r = new LogReporter();
      const faults = await r.getFaultsForSubmission();
      expect(faults).toEqual([]);
    });
  });

  describe('database operations', () => {
    it('should get all logs', async () => {
      await reporter.error('Error 1', 'PLAYER');
      await reporter.info('Info 1', 'CACHE');
      await reporter.debug('Debug 1', 'RENDERER');

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(3);
      expect(logs.some(l => l.level === 'error')).toBe(true);
      expect(logs.some(l => l.level === 'info')).toBe(true);
      expect(logs.some(l => l.level === 'debug')).toBe(true);
    });

    it('should clear all logs', async () => {
      await reporter.error('Error 1', 'PLAYER');
      await reporter.info('Info 1', 'PLAYER');

      await reporter.clearAllLogs();

      const logs = await reporter.getAllLogs();
      expect(logs.length).toBe(0);
    });
  });
});

describe('formatLogs', () => {
  it('should format empty logs', () => {
    const xml = formatLogs([]);
    expect(xml).toBe('<logs></logs>');
  });

  it('should format null logs', () => {
    const xml = formatLogs(null);
    expect(xml).toBe('<logs></logs>');
  });

  it('should format a single log entry', () => {
    const logs = [{
      level: 'error',
      message: 'Test error',
      category: 'PLAYER',
      timestamp: new Date('2026-02-10T12:00:00Z')
    }];

    const xml = formatLogs(logs);
    expect(xml).toContain('<logs>');
    expect(xml).toContain('</logs>');
    expect(xml).toContain('category="error"');
    expect(xml).toContain('<message>Test error</message>');
    expect(xml).toContain('<method>PLAYER</method>');
    expect(xml).toContain('<thread>main</thread>');
    expect(xml).toContain('<scheduleID>0</scheduleID>');
    expect(xml).toContain('date=');
  });

  it('should format multiple log entries', () => {
    const logs = [
      {
        level: 'error',
        message: 'Error 1',
        category: 'PLAYER',
        timestamp: new Date('2026-02-10T12:00:00Z')
      },
      {
        level: 'info',
        message: 'Info 1',
        category: 'CACHE',
        timestamp: new Date('2026-02-10T12:01:00Z')
      }
    ];

    const xml = formatLogs(logs);
    const logCount = (xml.match(/<log /g) || []).length;
    expect(logCount).toBe(2);
  });

  it('should escape XML special characters in message', () => {
    const logs = [{
      level: 'error',
      message: 'Error: <tag> & "quote" & \'apostrophe\'',
      category: 'PLAYER',
      timestamp: new Date('2026-02-10T12:00:00Z')
    }];

    const xml = formatLogs(logs);
    expect(xml).toContain('&lt;tag&gt;');
    expect(xml).toContain('&amp;');
    expect(xml).toContain('&quot;');
    expect(xml).toContain('&apos;');
  });

  it('should escape XML special characters in method', () => {
    const logs = [{
      level: 'error',
      message: 'Test',
      category: 'PLAYER<>',
      timestamp: new Date('2026-02-10T12:00:00Z')
    }];

    const xml = formatLogs(logs);
    // category field from log entry becomes <method> child element
    expect(xml).toContain('<method>PLAYER&lt;&gt;</method>');
  });

  it('should format dates correctly', () => {
    const logs = [{
      level: 'info',
      message: 'Test',
      category: 'PLAYER',
      timestamp: new Date('2026-02-10T12:34:56Z')
    }];

    const xml = formatLogs(logs);
    // Should contain date in YYYY-MM-DD HH:MM:SS format
    expect(xml).toMatch(/date="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"/);
  });

  it('should map log levels to spec categories (error/audit only)', () => {
    const logs = [
      { level: 'error', message: 'Error', category: 'PLAYER', timestamp: new Date() },
      { level: 'audit', message: 'Audit', category: 'PLAYER', timestamp: new Date() },
      { level: 'info', message: 'Info', category: 'PLAYER', timestamp: new Date() },
      { level: 'debug', message: 'Debug', category: 'PLAYER', timestamp: new Date() }
    ];

    const xml = formatLogs(logs);
    // Spec only allows "error" and "audit" as categories
    expect(xml).toContain('category="error"');
    expect(xml).toContain('category="audit"');
    // info and debug should be mapped to "audit"
    const auditCount = (xml.match(/category="audit"/g) || []).length;
    expect(auditCount).toBe(3); // audit + info + debug
  });

  it('should include alertType and eventType in XML output for faults', () => {
    const logs = [{
      level: 'error',
      message: 'Layout failed to load',
      category: 'PLAYER',
      timestamp: new Date('2026-02-10T12:00:00Z'),
      alertType: 'Player Fault',
      eventType: 'LAYOUT_LOAD_FAILED'
    }];

    // The CMS makes an alert of category "event" with these child elements
    const doc = new DOMParser().parseFromString(formatLogs(logs), 'text/xml');
    const el = doc.querySelector('log');
    expect(el.getAttribute('category')).toBe('event');
    expect(el.querySelector('eventType').textContent).toBe('Player Fault');
    expect(el.querySelector('alertType').textContent).toBe('both');
    expect(el.querySelector('refId').textContent).toBe('5000');
    expect(el.querySelector('message').textContent).toBe('Layout failed to load');
  });

  it('should write faults as plain errors when the CMS gets them from ReportFaults', () => {
    const xml = formatLogs([{
      level: 'error', message: 'Layout failed to load', timestamp: new Date(),
      alertType: 'Player Fault', eventType: 'LAYOUT_LOAD_FAILED'
    }], { faultsAsEvents: false });
    expect(xml).toContain('category="error"');
    expect(xml).toContain('Layout failed to load');
    expect(xml).not.toContain('alertType');
  });

  it('should not include alertType/eventType when not present', () => {
    const logs = [{
      level: 'info',
      message: 'Normal log',
      category: 'PLAYER',
      timestamp: new Date('2026-02-10T12:00:00Z')
    }];

    const xml = formatLogs(logs);
    expect(xml).not.toContain('alertType');
    expect(xml).not.toContain('eventType');
  });

  it('should handle mixed logs with and without fault fields', () => {
    const logs = [
      {
        level: 'error',
        message: 'Fault log',
        category: 'PLAYER',
        timestamp: new Date('2026-02-10T12:00:00Z'),
        alertType: 'Player Fault',
        eventType: 'TEST_FAULT'
      },
      {
        level: 'info',
        message: 'Normal log',
        category: 'PLAYER',
        timestamp: new Date('2026-02-10T12:01:00Z')
      }
    ];

    const xml = formatLogs(logs);
    const logCount = (xml.match(/<log /g) || []).length;
    expect(logCount).toBe(2);
    // First log is a fault
    expect(xml.match(/category="\w+"/g)).toEqual(['category="event"', 'category="audit"']);
  });

  it('should handle long messages', () => {
    const longMessage = 'A'.repeat(1000);
    const logs = [{
      level: 'error',
      message: longMessage,
      category: 'PLAYER',
      timestamp: new Date()
    }];

    const xml = formatLogs(logs);
    expect(xml).toContain(longMessage);
  });

  it('should use custom thread, method, and scheduleId when provided', () => {
    const logs = [{
      level: 'error',
      message: 'Widget failed',
      category: 'RENDERER',
      thread: 'worker-2',
      method: 'renderWidget',
      scheduleId: 42,
      timestamp: new Date('2026-02-10T12:00:00Z')
    }];

    const xml = formatLogs(logs);
    expect(xml).toContain('<thread>worker-2</thread>');
    expect(xml).toContain('<method>renderWidget</method>');
    expect(xml).toContain('<scheduleID>42</scheduleID>');
  });

  it('should produce spec-compliant XML structure with child elements', () => {
    const logs = [{
      level: 'error',
      message: 'Test',
      category: 'PLAYER',
      timestamp: new Date('2026-02-10T12:00:00Z')
    }];

    const xml = formatLogs(logs);
    // Should NOT have message as attribute (old format)
    expect(xml).not.toMatch(/message="/);
    // Should have message as child element (spec format)
    expect(xml).toMatch(/<message>Test<\/message>/);
    // Should have closing </log> tag (not self-closing)
    expect(xml).toContain('</log>');
  });
});

describe('formatFaults', () => {
  it('should format empty faults', () => {
    expect(formatFaults([])).toBe('[]');
    expect(formatFaults(null)).toBe('[]');
  });

  it('should format fault entries as JSON', () => {
    const faults = [{
      eventType: 'LAYOUT_LOAD_FAILED',
      message: 'Failed to load layout 123',
      timestamp: new Date('2026-02-10T12:00:00Z'),
      scheduleId: 5
    }];

    const json = formatFaults(faults);
    const parsed = JSON.parse(json);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].code).toBe('LAYOUT_LOAD_FAILED');
    expect(parsed[0].reason).toBe('Failed to load layout 123');
    expect(parsed[0].date).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    expect(parsed[0].layoutId).toBe(5);
  });

  it('should handle missing fields with defaults', () => {
    const faults = [{ timestamp: new Date() }];

    const json = formatFaults(faults);
    const parsed = JSON.parse(json);
    expect(parsed[0].code).toBe('UNKNOWN');
    expect(parsed[0].reason).toBe('');
    expect(parsed[0].layoutId).toBe(0);
  });

  it('should format multiple faults', () => {
    const faults = [
      { eventType: 'FAULT_1', message: 'First', timestamp: new Date(), scheduleId: 1 },
      { eventType: 'FAULT_2', message: 'Second', timestamp: new Date(), scheduleId: 2 }
    ];

    const json = formatFaults(faults);
    const parsed = JSON.parse(json);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].code).toBe('FAULT_1');
    expect(parsed[1].code).toBe('FAULT_2');
  });
});

describe('LogReporter storage limits', () => {
  let reporter;

  beforeEach(async () => {
    reporter = new LogReporter('limits-test', { maxEntries: 20 });
    await reporter.init();
    await reporter.clearAllLogs();
  });

  afterEach(async () => {
    if (reporter?.db) {
      await reporter.clearAllLogs();
      reporter.db.close();
    }
  });

  async function logAllLevels() {
    await reporter.log('debug', 'debug message');
    await reporter.log('info', 'info message');
    await reporter.log('audit', 'audit message');
    await reporter.log('warning', 'warning message');
    await reporter.log('error', 'error message');
  }

  const levels = async () => (await reporter.getAllLogs()).map(l => l.level);

  describe('setLevel', () => {
    it('stores every level until a level is set', async () => {
      await logAllLevels();
      expect(await levels()).toEqual(['debug', 'info', 'audit', 'warning', 'error']);
    });

    it('stores only errors at CMS level "error"', async () => {
      reporter.setLevel('error');
      await logAllLevels();
      expect(await levels()).toEqual(['error']);
    });

    it('stores info and above at CMS level "info"', async () => {
      reporter.setLevel('info');
      await logAllLevels();
      expect(await levels()).toEqual(['info', 'audit', 'warning', 'error']);
    });

    it('stores everything at CMS levels "debug" and "trace"', async () => {
      reporter.setLevel('trace');
      await logAllLevels();
      expect((await levels()).length).toBe(5);

      await reporter.clearAllLogs();
      reporter.setLevel('debug');
      await logAllLevels();
      expect((await levels()).length).toBe(5);
    });

    it('stores nothing at CMS level "off"', async () => {
      reporter.setLevel('off');
      await logAllLevels();
      expect(await levels()).toEqual([]);
    });

    it('always stores player faults', async () => {
      reporter.setLevel('off');
      await reporter.reportFault('LAYOUT_LOAD_FAILED', 'Layout 1 failed');

      const logs = await reporter.getAllLogs();
      expect(logs).toHaveLength(1);
      expect(logs[0].alertType).toBe('Player Fault');
    });

    it('follows level changes', async () => {
      reporter.setLevel('error');
      await reporter.log('info', 'dropped');
      reporter.setLevel('info');
      await reporter.log('info', 'kept');

      const logs = await reporter.getAllLogs();
      expect(logs.map(l => l.message)).toEqual(['kept']);
    });
  });

  describe('trim', () => {
    it('keeps only the newest maxEntries logs', async () => {
      for (let i = 0; i < 30; i++) {
        await reporter.error(`message ${i}`);
      }

      const deleted = await reporter.trim();

      expect(deleted).toBe(10);
      const logs = await reporter.getAllLogs();
      expect(logs).toHaveLength(20);
      expect(logs[0].message).toBe('message 10');
      expect(logs[19].message).toBe('message 29');
    });

    it('trims automatically while logging', async () => {
      for (let i = 0; i < 100; i++) {
        await reporter.error(`message ${i}`);
      }

      await vi.waitFor(async () => {
        expect((await reporter.getAllLogs()).length).toBe(20);
      });
    });

    it('trims a backlog left by an earlier run on init', async () => {
      const big = new LogReporter('limits-test', { maxEntries: 1000 });
      await big.init();
      for (let i = 0; i < 30; i++) {
        await big.error(`old ${i}`);
      }
      big.db.close();

      const small = new LogReporter('limits-test', { maxEntries: 5 });
      await small.init();
      await vi.waitFor(async () => {
        expect((await small.getAllLogs()).length).toBe(5);
      });
      small.db.close();
    });

    it('defaults to a limit of 10000 logs', () => {
      expect(new LogReporter().maxEntries).toBe(10000);
    });
  });

  describe('getSubmissionBatchSize', () => {
    it('returns 50 normally and 300 with a backlog of 500 or more', async () => {
      const r = new LogReporter('batch-test');
      await r.init();
      await r.clearAllLogs();

      expect(await r.getSubmissionBatchSize()).toBe(50);

      for (let i = 0; i < 499; i++) {
        await r.error(`message ${i}`);
      }
      expect(await r.getSubmissionBatchSize()).toBe(50);

      await r.error('message 499');
      expect(await r.getSubmissionBatchSize()).toBe(300);

      await r.clearAllLogs();
      r.db.close();
    });

    it('returns 50 without a database', async () => {
      expect(await new LogReporter().getSubmissionBatchSize()).toBe(50);
    });
  });
});
