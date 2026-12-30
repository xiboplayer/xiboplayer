// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DataConnectorManager } from './data-connectors.js';

describe('DataConnectorManager', () => {
  let manager;
  let runs; // every connector that was started: { connector, host, stop }

  const connector = (dataSetId, dataParams = '') => ({ dataSetId, dataParams, js: `dataSet_${dataSetId}.js` });
  const running = () => runs.filter(r => r.stop.mock.calls.length === 0).map(r => r.connector.dataSetId);

  beforeEach(() => {
    vi.useFakeTimers();
    runs = [];
    manager = new DataConnectorManager();
    manager.setRunner((c, host) => {
      const run = { connector: c, host, stop: vi.fn() };
      runs.push(run);
      return run;
    });
  });

  afterEach(() => {
    manager.cleanup();
    vi.useRealTimers();
  });

  describe('which connectors run', () => {
    it('starts and stops them with the schedule', () => {
      manager.setConnectors([connector('1'), connector('2')]);
      expect(running()).toEqual(['1', '2']);
      manager.setConnectors([connector('2'), connector('3')]);
      expect(running()).toEqual(['2', '3']);
      manager.setConnectors([]);
      expect(running()).toEqual([]);
    });

    it('does not disturb one that stays the same', () => {
      manager.setConnectors([connector('1', 'room%3D1')]);
      manager.setConnectors([{ ...connector('1', 'room%3D1'), scheduleid: '99' }]);
      expect(runs).toHaveLength(1);
    });

    it('restarts one whose parameters change', () => {
      manager.setConnectors([connector('1', 'room%3D1')]);
      manager.setConnectors([connector('1', 'room%3D2')]);
      expect(runs).toHaveLength(2);
      expect(running()).toEqual(['1']);
      expect(runs[1].connector.dataParams).toBe('room%3D2');
    });

    it('restarts one whose script changes, and only that one', () => {
      manager.setConnectors([connector('1'), connector('2')]);
      manager.scriptChanged('dataSet_2.js');
      expect(runs.map(r => r.connector.dataSetId)).toEqual(['1', '2', '2']);
      manager.scriptChanged('dataSet_7.js');
      expect(runs).toHaveLength(3);
    });

    it('starts those already scheduled when the runner arrives', () => {
      const late = new DataConnectorManager();
      late.setConnectors([connector('1')]);
      const run = vi.fn(() => ({ stop: vi.fn() }));
      late.setRunner(run);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('ignores entries without a data set or a script', () => {
      manager.setConnectors([{ dataSetId: '', js: 'x.js' }, { dataSetId: '1', js: '' }, null].filter(Boolean));
      expect(runs).toHaveLength(0);
      expect(() => manager.setConnectors(null)).not.toThrow();
    });
  });

  describe('data', () => {
    beforeEach(() => manager.setConnectors([connector('1'), connector('2')]));

    it('keeps what a connector sets, under a text key', () => {
      expect(manager.getData('1')).toBeNull();
      runs[0].host.setData(1, '[{"a":1}]');
      expect(manager.getData('1')).toBe('[{"a":1}]');
      expect(manager.getAvailableKeys()).toEqual(['1']);
    });

    it('stores objects as JSON', () => {
      runs[0].host.setData('rooms', [{ free: true }]);
      expect(manager.getData('rooms')).toBe('[{"free":true}]');
    });

    it('refuses data without a key, too large, or under too many keys', () => {
      const { host } = runs[0];
      expect(() => host.setData('', 'x')).toThrow(/key/);
      expect(() => host.setData('big', 'x'.repeat(6 * 1024 * 1024))).toThrow(/large/);
      for (let i = 0; i < 100; i++) host.setData(`k${i}`, 'x');
      expect(() => host.setData('one more', 'x')).toThrow(/many/);
      host.setData('k5', 'again');
      expect(manager.getData('k5')).toBe('again');
    });

    it('tells the widgets when the connector says so, at most once a second per key', () => {
      const changed = vi.fn();
      manager.on('data-changed', changed);
      const { host } = runs[0];
      host.setData('1', 'a');
      expect(changed).not.toHaveBeenCalled();
      host.notify('1');
      host.notify(1);
      host.notify('1');
      host.notify('other');
      expect(changed.mock.calls.flat()).toEqual(['1', 'other']);
      vi.advanceTimersByTime(1000);
      expect(changed.mock.calls.flat()).toEqual(['1', 'other', '1']);
      vi.advanceTimersByTime(5000);
      expect(changed).toHaveBeenCalledTimes(3);
    });

    it('keeps the data while a connector restarts', () => {
      runs[0].host.setData('1', 'a');
      manager.refreshAll();
      expect(running()).toEqual(['1', '2']);
      expect(runs).toHaveLength(4);
      expect(manager.getData('1')).toBe('a');
    });

    it('drops the data of a connector that ends, so that widgets go back to the CMS data', () => {
      const changed = vi.fn();
      manager.on('data-changed', changed);
      runs[0].host.setData('1', 'a');
      runs[1].host.setData('2', 'b');
      manager.setConnectors([connector('2')]);
      expect(manager.getData('1')).toBeNull();
      expect(manager.getData('2')).toBe('b');
      expect(changed.mock.calls.flat()).toEqual(['1']);
    });

    it('ignores a connector that goes on after it was stopped', () => {
      const { host } = runs[0];
      manager.setConnectors([]);
      expect(() => host.setData('1', 'late')).toThrow(/stopped/);
      expect(manager.getData('1')).toBeNull();
    });
  });

  describe('schedule criteria', () => {
    it('passes them on together, once a second at most', () => {
      const criteria = vi.fn();
      manager.on('criteria', criteria);
      manager.setConnectors([connector('1')]);
      const { host } = runs[0];
      host.setCriteria('queue', '5', 60);
      host.setCriteria('queue', '6', 60);
      host.setCriteria('door', 'open', 30);
      host.setCriteria('', 'x', 1);
      vi.advanceTimersByTime(1000);
      expect(criteria.mock.calls).toEqual([[[
        { metric: 'queue', value: '6', ttl: 60 },
        { metric: 'door', value: 'open', ttl: 30 },
      ]]]);
    });
  });

  it('stops everything on cleanup', () => {
    manager.setConnectors([connector('1')]);
    runs[0].host.setData('1', 'a');
    manager.cleanup();
    expect(running()).toEqual([]);
    expect(manager.getAvailableKeys()).toEqual([]);
  });
});
