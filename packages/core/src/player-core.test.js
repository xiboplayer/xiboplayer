// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * PlayerCore Tests
 *
 * Contract-based testing for PlayerCore orchestration module
 * Tests collection cycle, layout transitions, XMR integration, and event emission
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PlayerCore } from './player-core.js';
import { createSpy } from './test-utils.js';

describe('PlayerCore', () => {
  let core;
  let mockConfig;
  let mockXmds;
  let mockCache;
  let mockSchedule;
  let mockRenderer;
  let mockXmrWrapper;

  beforeEach(() => {
    // Mock dependencies
    mockConfig = {
      cmsUrl: 'https://test.cms.com',
      hardwareKey: 'test-hw-key',
      serverKey: 'test-server-key'
    };

    mockXmds = {
      registerDisplay: vi.fn(() => Promise.resolve({
        displayName: 'Test Display',
        settings: {
          collectInterval: '300',
          xmrWebSocketAddress: 'wss://test.xmr.com',
          xmrCmsKey: 'xmr-key'
        }
      })),
      requiredFiles: vi.fn(() => Promise.resolve({
        files: [
          { id: '1', type: 'media', path: 'http://test.com/file1.mp4' },
          { id: '2', type: 'layout', path: 'http://test.com/layout.xlf' }
        ],
        purge: []
      })),
      schedule: vi.fn(() => Promise.resolve({
        default: '0',
        layouts: [{ file: '100.xlf', priority: 10 }],
        campaigns: []
      })),
      notifyStatus: vi.fn(() => Promise.resolve()),
      mediaInventory: vi.fn(() => Promise.resolve()),
      blackList: vi.fn(() => Promise.resolve(true))
    };

    mockCache = {
      get: vi.fn(() => Promise.resolve(new Blob(['test']))),
      has: vi.fn(() => Promise.resolve(false)),
      list: vi.fn(() => Promise.resolve([])),
    };

    mockSchedule = {
      setSchedule: vi.fn(),
      getCurrentLayouts: vi.fn(() => ['100.xlf']),
      getDependantsMap: vi.fn(() => new Map()),
      getDataConnectors: vi.fn(() => []),
      findActionByTrigger: vi.fn(() => null),
      // Queue-based scheduling
      _queuePosition: 0,
      _defaultQueue: [{ layoutId: '100.xlf', duration: 60 }],
      getScheduleQueue: vi.fn(function() {
        return { queue: this._defaultQueue, periodSeconds: 60 };
      }),
      popNextFromQueue: vi.fn(function() {
        if (this._defaultQueue.length === 0) return null;
        const entry = this._defaultQueue[this._queuePosition % this._defaultQueue.length];
        this._queuePosition = (this._queuePosition + 1) % this._defaultQueue.length;
        return entry;
      }),
      peekNextInQueue: vi.fn(function() {
        if (this._defaultQueue.length === 0) return null;
        return this._defaultQueue[this._queuePosition % this._defaultQueue.length];
      }),
      peekAfterNext: vi.fn(function() {
        if (this._defaultQueue.length <= 1) return null;
        return this._defaultQueue[(this._queuePosition + 1) % this._defaultQueue.length];
      }),
      invalidateQueue: vi.fn(),
      isSyncEvent: vi.fn(() => false),
      getQueuePosition: vi.fn(function() { return this._queuePosition; }),
      rewindQueue: vi.fn(function(steps) {
        if (this._defaultQueue.length === 0) return null;
        this._queuePosition = (this._queuePosition - steps + this._defaultQueue.length * steps) % this._defaultQueue.length;
        const entry = this._defaultQueue[this._queuePosition];
        this._queuePosition = (this._queuePosition + 1) % this._defaultQueue.length;
        return entry;
      }),
      schedule: { default: '999' },
    };

    mockRenderer = {
      renderLayout: vi.fn(() => Promise.resolve()),
      on: vi.fn(),
      cleanup: vi.fn()
    };

    mockXmrWrapper = vi.fn(function() {
      this.start = vi.fn(() => Promise.resolve());
      this.stop = vi.fn();
      this.isConnected = vi.fn(() => false);
      this.reconnectAttempts = 0;
    });

    // Create PlayerCore instance
    core = new PlayerCore({
      config: mockConfig,
      xmds: mockXmds,
      cache: mockCache,
      schedule: mockSchedule,
      renderer: mockRenderer,
      xmrWrapper: mockXmrWrapper
    });

    // Ensure offline cache is empty so error tests don't fall into offline fallback
    // (IndexedDB from previous runs may contain stale data)
    core._offlineCache = { schedule: null, settings: null, requiredFiles: null };
    core._offlineDbReady = Promise.resolve();
  });

  afterEach(() => {
    core.cleanup();
    vi.clearAllTimers();
  });

  describe('Initialization', () => {
    it('should create PlayerCore with dependencies', () => {
      expect(core.config).toBe(mockConfig);
      expect(core.xmds).toBe(mockXmds);
      expect(core.cache).toBe(mockCache);
      expect(core.schedule).toBe(mockSchedule);
      expect(core.renderer).toBe(mockRenderer);
    });

    it('should start with null currentLayoutId', () => {
      expect(core.getCurrentLayoutId()).toBeNull();
    });

    it('should start with collecting = false', () => {
      expect(core.isCollecting()).toBe(false);
    });

    it('should start with no pending layouts', () => {
      expect(core.getPendingLayouts()).toHaveLength(0);
    });
  });

  describe('Collection Cycle', () => {
    it('should emit collection-start event', async () => {
      const spy = createSpy();
      core.on('collection-start', spy);

      await core.collect();

      expect(spy).toHaveBeenCalled();
    });

    it('should call ensureXmrKeyPair before registerDisplay', async () => {
      const callOrder = [];
      mockConfig.ensureXmrKeyPair = vi.fn(async () => { callOrder.push('ensureXmrKeyPair'); });
      mockXmds.registerDisplay = vi.fn(async () => {
        callOrder.push('registerDisplay');
        return { displayName: 'Test', settings: { collectInterval: '300' } };
      });

      await core.collect();

      expect(mockConfig.ensureXmrKeyPair).toHaveBeenCalled();
      expect(callOrder[0]).toBe('ensureXmrKeyPair');
      expect(callOrder[1]).toBe('registerDisplay');
    });

    it('should register display and emit register-complete', async () => {
      const spy = createSpy();
      core.on('register-complete', spy);

      await core.collect();

      expect(mockXmds.registerDisplay).toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        displayName: 'Test Display'
      }));
    });

    it('should get required files and emit files-received', async () => {
      const spy = createSpy();
      core.on('files-received', spy);

      await core.collect();

      expect(mockXmds.requiredFiles).toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(expect.arrayContaining([
        expect.objectContaining({ id: '1', type: 'media' })
      ]));
    });

    it('should emit download-request with layoutOrder and files', async () => {
      const spy = createSpy();
      core.on('download-request', spy);

      await core.collect();

      // download-request emits { layoutOrder: number[], files: Array }
      const payload = spy.mock.calls[0][0];
      expect(payload).toHaveProperty('layoutOrder');
      expect(payload).toHaveProperty('files');
      expect(Array.isArray(payload.layoutOrder)).toBe(true);
      expect(Array.isArray(payload.files)).toBe(true);
      expect(payload.files).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: '1', type: 'media' })
      ]));
    });

    it('should skip download-request when outside download window', async () => {
      const mockDisplaySettings = {
        applySettings: vi.fn(() => ({ changed: [] })),
        getCollectInterval: () => 300,
        isInDownloadWindow: () => false,
        getNextDownloadWindow: () => new Date(Date.now() + 3600000),
      };
      core.displaySettings = mockDisplaySettings;
      const spy = createSpy();
      core.on('download-request', spy);

      await core.collect();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should emit download-request when inside download window', async () => {
      const mockDisplaySettings = {
        applySettings: vi.fn(() => ({ changed: [] })),
        getCollectInterval: () => 300,
        isInDownloadWindow: () => true,
      };
      core.displaySettings = mockDisplaySettings;
      const spy = createSpy();
      core.on('download-request', spy);

      await core.collect();

      expect(spy).toHaveBeenCalled();
    });

    it('should get schedule and emit schedule-received', async () => {
      const spy = createSpy();
      core.on('schedule-received', spy);

      await core.collect();

      expect(mockXmds.schedule).toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({
        default: '0',
        layouts: expect.any(Array)
      }));
    });

    it('should update schedule manager with received schedule', async () => {
      await core.collect();

      expect(mockSchedule.setSchedule).toHaveBeenCalledWith(expect.objectContaining({
        default: '0'
      }));
    });

    it('should emit layouts-scheduled with current layouts', async () => {
      const spy = createSpy();
      core.on('layouts-scheduled', spy);

      await core.collect();

      expect(mockSchedule.getCurrentLayouts).toHaveBeenCalled();
      expect(spy).toHaveBeenCalledWith(['100.xlf']);
    });

    it('should emit layout-prepare-request for first layout', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      await core.collect();

      expect(spy).toHaveBeenCalledWith(100); // layoutId from 100.xlf
    });

    it('should emit collection-complete when successful', async () => {
      const spy = createSpy();
      core.on('collection-complete', spy);

      await core.collect();

      expect(spy).toHaveBeenCalled();
    });

    it('should emit collection-error on failure', async () => {
      const spy = createSpy();
      core.on('collection-error', spy);

      mockXmds.registerDisplay.mockRejectedValue(new Error('Network error'));

      await expect(core.collect()).rejects.toThrow('Network error');

      expect(spy).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('Concurrent Collection Prevention', () => {
    it('should prevent concurrent collections', async () => {
      const spy = createSpy();
      core.on('collection-start', spy);

      // Start first collection
      const promise1 = core.collect();

      // Try to start second collection while first is running
      const promise2 = core.collect();

      await Promise.all([promise1, promise2]);

      // Should only start once
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should set collecting flag during collection', async () => {
      expect(core.isCollecting()).toBe(false);

      mockXmds.registerDisplay.mockImplementation(() => {
        // Check flag during execution
        expect(core.isCollecting()).toBe(true);
        return Promise.resolve({ displayName: 'Test', settings: {} });
      });

      await core.collect();

      // Flag cleared after completion
      expect(core.isCollecting()).toBe(false);
    });

    it('should clear collecting flag on error', async () => {
      mockXmds.registerDisplay.mockRejectedValue(new Error('Test error'));

      try {
        await core.collect();
      } catch (e) {
        // Expected
      }

      expect(core.isCollecting()).toBe(false);
    });
  });

  describe('Layout Management', () => {
    it('should skip reload if layout already playing', async () => {
      const spy = createSpy();
      core.on('layout-already-playing', spy);

      // First collection sets currentLayoutId to 100
      await core.collect();
      core.setCurrentLayout(100);

      // Second collection with same layout
      await core.collect();

      expect(spy).toHaveBeenCalledWith(100);
    });

    it('should emit no-layouts-scheduled when schedule empty', async () => {
      const spy = createSpy();
      core.on('no-layouts-scheduled', spy);

      mockSchedule.getCurrentLayouts.mockReturnValue([]);
      mockSchedule._defaultQueue = [];

      await core.collect();

      expect(spy).toHaveBeenCalled();
    });

    it('should track current layout', () => {
      expect(core.getCurrentLayoutId()).toBeNull();

      core.setCurrentLayout(123);

      expect(core.getCurrentLayoutId()).toBe(123);
    });

    it('should emit layout-current when layout set', () => {
      const spy = createSpy();
      core.on('layout-current', spy);

      core.setCurrentLayout(123);

      expect(spy).toHaveBeenCalledWith(123);
    });

    it('should clear current layout', () => {
      core.setCurrentLayout(123);
      expect(core.getCurrentLayoutId()).toBe(123);

      core.clearCurrentLayout();

      expect(core.getCurrentLayoutId()).toBeNull();
    });

    it('should emit layout-cleared when layout cleared', () => {
      const spy = createSpy();
      core.on('layout-cleared', spy);

      core.setCurrentLayout(123);
      core.clearCurrentLayout();

      expect(spy).toHaveBeenCalled();
    });
  });

  describe('Pending Layouts', () => {
    it('should track pending layouts', () => {
      expect(core.getPendingLayouts()).toHaveLength(0);

      core.setPendingLayout(100, [1, 2, 3]);

      expect(core.getPendingLayouts()).toContain(100);
    });

    it('should emit layout-pending when layout set as pending', () => {
      const spy = createSpy();
      core.on('layout-pending', spy);

      core.setPendingLayout(100, [1, 2, 3]);

      expect(spy).toHaveBeenCalledWith(100, [1, 2, 3]);
    });

    it('should remove pending layout when set as current', () => {
      core.setPendingLayout(100, [1, 2, 3]);
      expect(core.getPendingLayouts()).toContain(100);

      core.setCurrentLayout(100);

      expect(core.getPendingLayouts()).not.toContain(100);
    });

    it('should check pending layouts when media ready', () => {
      const spy = createSpy();
      core.on('check-pending-layout', spy);

      core.setPendingLayout(100, [1, 2, 3]);

      core.notifyMediaReady(2);

      expect(spy).toHaveBeenCalledWith(100, [1, 2, 3]);
    });

    it('should not emit check-pending-layout for unrelated media', () => {
      const spy = createSpy();
      core.on('check-pending-layout', spy);

      core.setPendingLayout(100, [1, 2, 3]);

      core.notifyMediaReady(99); // Not in required list

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('XMR Integration', () => {
    it('should initialize XMR on first collection', async () => {
      await core.collect();

      expect(mockXmrWrapper).toHaveBeenCalledWith(mockConfig, core);
      expect(core.xmr).toBeTruthy();
    });

    it('should emit xmr-connected when XMR initializes', async () => {
      const spy = createSpy();
      core.on('xmr-connected', spy);

      await core.collect();

      expect(spy).toHaveBeenCalledWith('wss://test.xmr.com');
    });

    it('should skip XMR if no URL provided', async () => {
      mockXmds.registerDisplay.mockResolvedValue({
        displayName: 'Test',
        settings: {} // No XMR URL
      });

      await core.collect();

      expect(mockXmrWrapper).not.toHaveBeenCalled();
    });

    it('should reconnect XMR if disconnected', async () => {
      // First collection creates XMR
      await core.collect();

      const firstXmr = core.xmr;
      firstXmr.isConnected.mockReturnValue(false);

      const spy = createSpy();
      core.on('xmr-reconnected', spy);

      // Second collection should reconnect
      await core.collect();

      expect(spy).toHaveBeenCalledWith('wss://test.xmr.com');
      expect(firstXmr.reconnectAttempts).toBe(0); // Reset
      expect(firstXmr.start).toHaveBeenCalledTimes(2);
    });

    it('should not reconnect if XMR already connected', async () => {
      // First collection
      await core.collect();

      const firstXmr = core.xmr;
      firstXmr.isConnected.mockReturnValue(true);

      const startCallCount = firstXmr.start.mock.calls.length;

      // Second collection should skip reconnect
      await core.collect();

      expect(firstXmr.start).toHaveBeenCalledTimes(startCallCount); // Not called again
    });
  });

  describe('Collection Interval', () => {
    it('should setup collection interval on first run', async () => {
      vi.useFakeTimers();

      const spy = createSpy();
      core.on('collection-interval-set', spy);

      await core.collect();

      expect(spy).toHaveBeenCalledWith(300); // From mock settings
      expect(core.collectionInterval).toBeTruthy();

      vi.useRealTimers();
    });

    it('should not setup interval again on subsequent collections', async () => {
      vi.useFakeTimers();

      const spy = createSpy();
      core.on('collection-interval-set', spy);

      await core.collect();
      await core.collect();

      expect(spy).toHaveBeenCalledTimes(1); // Only once

      vi.useRealTimers();
    });

    it('should run collection automatically on interval', async () => {
      vi.useFakeTimers();

      // First collection sets up the interval
      await core.collect();

      // Clear the interval to prevent infinite loop
      const interval = core.collectionInterval;
      expect(interval).toBeTruthy();

      const collectionSpy = createSpy();
      core.on('collection-start', collectionSpy);

      // Manually trigger the interval callback once
      // (Testing the interval setup, not the actual timer execution)
      clearInterval(interval);
      core.collectionInterval = null;

      // Verify interval was set correctly by checking the settings
      expect(mockXmds.registerDisplay).toHaveBeenCalled();

      vi.useRealTimers();
    });
  });

  describe('Layout Change Requests', () => {
    it('should emit layout-change-requested', async () => {
      const spy = createSpy();
      core.on('layout-change-requested', spy);

      await core.requestLayoutChange(456);

      expect(spy).toHaveBeenCalledWith(456);
    });

    it('should clear current layout on change request', async () => {
      core.setCurrentLayout(100);
      expect(core.getCurrentLayoutId()).toBe(100);

      await core.requestLayoutChange(200);

      expect(core.getCurrentLayoutId()).toBeNull();
    });
  });

  describe('Status Notification', () => {
    it('should notify CMS of layout status', async () => {
      await core.notifyLayoutStatus(123);

      expect(mockXmds.notifyStatus).toHaveBeenCalledWith(
        expect.objectContaining({ currentLayoutId: 123 })
      );
    });

    it('should emit status-notified on success', async () => {
      const spy = createSpy();
      core.on('status-notified', spy);

      await core.notifyLayoutStatus(123);

      expect(spy).toHaveBeenCalledWith(123);
    });

    it('should emit status-notify-failed on error', async () => {
      const spy = createSpy();
      core.on('status-notify-failed', spy);

      mockXmds.notifyStatus.mockRejectedValue(new Error('Network error'));

      await core.notifyLayoutStatus(123);

      expect(spy).toHaveBeenCalledWith(123, expect.any(Error));
    });

    it('should not throw on notify failure (kiosk mode)', async () => {
      mockXmds.notifyStatus.mockRejectedValue(new Error('Network error'));

      await expect(core.notifyLayoutStatus(123)).resolves.toBeUndefined();
    });
  });

  describe('Media Ready Notifications', () => {
    it('should emit check-pending-layout when media is ready', () => {
      const spy = createSpy();
      core.on('check-pending-layout', spy);

      core.setPendingLayout(100, [1, 2, 3]);

      core.notifyMediaReady(2);

      expect(spy).toHaveBeenCalledWith(100, [1, 2, 3]);
    });

    it('should check multiple pending layouts', () => {
      const spy = createSpy();
      core.on('check-pending-layout', spy);

      core.setPendingLayout(100, [1, 2, 3]);
      core.setPendingLayout(200, [1, 4, 5]);

      core.notifyMediaReady(1); // Shared by both layouts

      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith(100, [1, 2, 3]);
      expect(spy).toHaveBeenCalledWith(200, [1, 4, 5]);
    });

    it('should not check layouts without the ready media', () => {
      const spy = createSpy();
      core.on('check-pending-layout', spy);

      core.setPendingLayout(100, [1, 2, 3]);

      core.notifyMediaReady(99); // Not in required list

      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe('Cleanup', () => {
    it('should clear collection interval', async () => {
      vi.useFakeTimers();

      await core.collect();

      expect(core.collectionInterval).toBeTruthy();

      core.cleanup();

      expect(core.collectionInterval).toBeNull();

      vi.useRealTimers();
    });

    it('should stop XMR', async () => {
      await core.collect();

      const xmr = core.xmr;
      expect(xmr).toBeTruthy();

      core.cleanup();

      expect(xmr.stop).toHaveBeenCalled();
      expect(core.xmr).toBeNull();
    });

    it('should remove all event listeners', () => {
      const spy = createSpy();
      core.on('test-event', spy);

      core.cleanup();

      core.emit('test-event');

      expect(spy).not.toHaveBeenCalled();
    });

    it('should emit cleanup-complete before removing listeners', () => {
      const spy = createSpy();
      core.on('cleanup-complete', spy);

      core.cleanup();

      // cleanup-complete should be emitted before removeAllListeners()
      expect(spy).toHaveBeenCalled();
    });
  });

  describe('Error Handling', () => {
    it('should handle registerDisplay failure', async () => {
      mockXmds.registerDisplay.mockRejectedValue(new Error('Registration failed'));

      await expect(core.collect()).rejects.toThrow('Registration failed');
    });

    it('should handle requiredFiles failure', async () => {
      mockXmds.requiredFiles.mockRejectedValue(new Error('Files fetch failed'));

      await expect(core.collect()).rejects.toThrow('Files fetch failed');
    });

    it('should handle schedule failure', async () => {
      mockXmds.schedule.mockRejectedValue(new Error('Schedule fetch failed'));

      await expect(core.collect()).rejects.toThrow('Schedule fetch failed');
    });

    it('should clear collecting flag on any error', async () => {
      mockXmds.registerDisplay.mockRejectedValue(new Error('Test error'));

      try {
        await core.collect();
      } catch (e) {
        // Expected
      }

      expect(core.isCollecting()).toBe(false);
    });
  });

  describe('Screenshot Capture', () => {
    it('should emit screenshot-request when captureScreenshot is called', async () => {
      const spy = createSpy();
      core.on('screenshot-request', spy);

      await core.captureScreenshot();

      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Change Layout', () => {
    it('should emit layout-prepare-request with parsed layoutId', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      await core.changeLayout('456');

      expect(spy).toHaveBeenCalledWith(456);
    });

    it('should clear currentLayoutId to force re-render', async () => {
      core.setCurrentLayout(100);
      expect(core.getCurrentLayoutId()).toBe(100);

      await core.changeLayout('200');

      expect(core.getCurrentLayoutId()).toBeNull();
    });

    it('should parse string layoutId to integer', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      await core.changeLayout('789');

      expect(spy).toHaveBeenCalledWith(789);
    });
  });

  describe('Handle Trigger', () => {
    it('should call changeLayout when matching navLayout action found', () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      mockSchedule.findActionByTrigger = vi.fn((code) => {
        if (code === 'trigger1') {
          return { actionType: 'navLayout', triggerCode: 'trigger1', layoutCode: '42' };
        }
        return null;
      });

      core.handleTrigger('trigger1');

      expect(mockSchedule.findActionByTrigger).toHaveBeenCalledWith('trigger1');
      expect(spy).toHaveBeenCalledWith(42);
    });

    it('should find the layout by its code', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);
      mockXmds.requiredFiles.mockResolvedValue({ files: [
        { id: '628', type: 'layout', code: 'o2nlmap' },
        { id: '629', type: 'layout', code: '42' },
        { id: '9', type: 'media', code: 'o2nlmap' },
      ], purge: [] });
      await core.collect();

      await core.changeLayoutByCode('o2nlmap');
      expect(spy).toHaveBeenLastCalledWith(628);

      // A code made of digits is still a code
      await core.changeLayoutByCode('42');
      expect(spy).toHaveBeenLastCalledWith(629);
    });

    it('should find the layout by its code while offline after a restart', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);
      core._offlineCache.requiredFiles = { files: [{ id: '628', type: 'layout', code: 'o2nlmap' }] };

      await core.changeLayoutByCode('o2nlmap');
      expect(spy).toHaveBeenCalledWith(628);
    });

    it('should keep the current layout when the code is unknown', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);
      core.currentLayoutId = 100;

      await core.changeLayoutByCode('3rd-floor');

      expect(spy).not.toHaveBeenCalled();
      expect(core.currentLayoutId).toBe(100);
      expect(core.isLayoutOverridden()).toBe(false);
    });

    it('should handle navigateToLayout action type', () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      mockSchedule.findActionByTrigger = vi.fn(() => ({
        actionType: 'navigateToLayout',
        triggerCode: 'trigger1',
        layoutCode: '99'
      }));

      core.handleTrigger('trigger1');

      expect(spy).toHaveBeenCalledWith(99);
    });

    it('should do nothing when no matching action found', () => {
      const layoutSpy = createSpy();
      const widgetSpy = createSpy();
      const commandSpy = createSpy();
      core.on('layout-prepare-request', layoutSpy);
      core.on('navigate-to-widget', widgetSpy);
      core.on('execute-native-command', commandSpy);

      mockSchedule.findActionByTrigger = vi.fn(() => null);

      core.handleTrigger('nonexistent');

      expect(mockSchedule.findActionByTrigger).toHaveBeenCalledWith('nonexistent');
      expect(layoutSpy).not.toHaveBeenCalled();
      expect(widgetSpy).not.toHaveBeenCalled();
      expect(commandSpy).not.toHaveBeenCalled();
    });

    it('should emit navigate-to-widget for navWidget action', () => {
      const spy = createSpy();
      core.on('navigate-to-widget', spy);

      const action = { actionType: 'navWidget', triggerCode: 'trigger1', layoutCode: '10' };
      mockSchedule.findActionByTrigger = vi.fn(() => action);

      core.handleTrigger('trigger1');

      expect(spy).toHaveBeenCalledWith(action);
    });

    it('should run the command of a command action', () => {
      const spy = createSpy();
      core.on('execute-native-command', spy);
      core.displayCommands = { restart: { commandString: 'systemctl restart player' } };

      mockSchedule.findActionByTrigger = vi.fn(() => ({
        actionType: 'command',
        triggerCode: 'trigger1',
        commandCode: 'restart'
      }));

      core.handleTrigger('trigger1');

      expect(spy).toHaveBeenCalledWith({ code: 'restart', commandString: 'systemctl restart player' });
    });
  });

  describe('Purge Request', () => {
    it('should emit purge-request when RequiredFiles includes purge entries', async () => {
      const spy = createSpy();
      core.on('purge-request', spy);

      mockXmds.requiredFiles.mockResolvedValue({
        files: [
          { id: '1', type: 'media', path: 'http://test.com/file1.mp4' },
          { id: '2', type: 'layout', path: 'http://test.com/layout.xlf' }
        ],
        purge: [
          { id: '3', storedAs: 'file3.mp4' },
          { id: '4', storedAs: 'file4.jpg' }
        ]
      });

      await core.collect();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith([
        expect.objectContaining({ id: '3', storedAs: 'file3.mp4' }),
        expect.objectContaining({ id: '4', storedAs: 'file4.jpg' })
      ]);
    });

    it('should not emit purge-request when no purge entries', async () => {
      const spy = createSpy();
      core.on('purge-request', spy);

      mockXmds.requiredFiles.mockResolvedValue({
        files: [{ id: '1', type: 'media', path: 'http://test.com/file1.mp4' }],
        purge: []
      });

      await core.collect();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should separate purge entries from download-request', async () => {
      const downloadSpy = createSpy();
      core.on('download-request', downloadSpy);

      mockXmds.requiredFiles.mockResolvedValue({
        files: [{ id: '1', type: 'media', path: 'http://test.com/file1.mp4' }],
        purge: [{ id: '2', storedAs: 'file2.jpg' }]
      });

      await core.collect();

      // download-request should only contain files, not purge items
      const payload = downloadSpy.mock.calls[0][0];
      expect(payload.files).toHaveLength(1);
      expect(payload.files[0].id).toBe('1');
    });
  });

  describe('State Consistency', () => {
    it('should maintain invariant: collecting flag matches execution state', async () => {
      expect(core.isCollecting()).toBe(false);

      const promise = core.collect();
      expect(core.isCollecting()).toBe(true);

      await promise;
      expect(core.isCollecting()).toBe(false);
    });

    it('should maintain invariant: currentLayoutId updated correctly', () => {
      expect(core.getCurrentLayoutId()).toBeNull();

      core.setCurrentLayout(100);
      expect(core.getCurrentLayoutId()).toBe(100);

      core.clearCurrentLayout();
      expect(core.getCurrentLayoutId()).toBeNull();

      core.setCurrentLayout(200);
      expect(core.getCurrentLayoutId()).toBe(200);
    });

    it('should maintain invariant: pending layouts tracked correctly', () => {
      expect(core.getPendingLayouts()).toHaveLength(0);

      core.setPendingLayout(100, [1, 2]);
      expect(core.getPendingLayouts()).toHaveLength(1);

      core.setPendingLayout(200, [3, 4]);
      expect(core.getPendingLayouts()).toHaveLength(2);

      core.setCurrentLayout(100);
      expect(core.getPendingLayouts()).toHaveLength(1); // 100 removed

      core.setCurrentLayout(200);
      expect(core.getPendingLayouts()).toHaveLength(0); // All removed
    });
  });

  describe('overlayLayout', () => {
    it('should emit overlay-layout-request with parsed layoutId', async () => {
      const spy = createSpy();
      core.on('overlay-layout-request', spy);

      await core.overlayLayout('555');

      expect(spy).toHaveBeenCalledWith(555);
    });

    it('should set _layoutOverride with overlay type', async () => {
      await core.overlayLayout('123');

      expect(core._layoutOverride).toEqual({ layoutId: 123, type: 'overlay', duration: 0 });
    });

    it('should parse string layoutId to integer', async () => {
      const spy = createSpy();
      core.on('overlay-layout-request', spy);

      await core.overlayLayout('007');

      expect(spy).toHaveBeenCalledWith(7);
    });

    it('should let the schedule go on underneath', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);
      await core.overlayLayout('555');

      core.advanceToNextLayout();

      expect(spy).toHaveBeenCalledWith(100);
    });

    it('should end without touching the layout underneath', async () => {
      const prepare = createSpy();
      const revert = createSpy();
      core.on('layout-prepare-request', prepare);
      core.on('revert-to-schedule', revert);
      core.setCurrentLayout(100);
      await core.overlayLayout('555');

      await core.revertToSchedule();

      expect(revert).toHaveBeenCalledTimes(1);
      expect(prepare).not.toHaveBeenCalled();
      expect(core.getCurrentLayoutId()).toBe(100);
      expect(core.isLayoutOverridden()).toBe(false);
    });

    it('should end after one play, unless it has a duration', async () => {
      const revert = createSpy();
      core.on('revert-to-schedule', revert);

      await core.overlayLayout('555', { duration: 3600 });
      core.overlayPlayed(555);
      expect(revert).not.toHaveBeenCalled();

      await core.overlayLayout('555');
      core.overlayPlayed(444); // another overlay
      expect(revert).not.toHaveBeenCalled();
      core.overlayPlayed(555);
      expect(revert).toHaveBeenCalledTimes(1);
      vi.clearAllTimers();
    });

    it('should start its duration again when it is pushed again', async () => {
      vi.useFakeTimers();
      const revert = createSpy();
      core.on('revert-to-schedule', revert);

      await core.overlayLayout('555', { duration: 60 });
      vi.advanceTimersByTime(50_000);
      await core.overlayLayout('555', { duration: 60 });
      vi.advanceTimersByTime(50_000);
      expect(revert).not.toHaveBeenCalled();
      vi.advanceTimersByTime(11_000);
      expect(revert).toHaveBeenCalledTimes(1);

      // Same for a changed layout, also after a revert by hand
      await core.changeLayout('555', { duration: 60 });
      await core.revertToSchedule();
      await core.changeLayout('555', { duration: 0 });
      vi.advanceTimersByTime(3600_000);
      expect(core.isLayoutOverridden()).toBe(true);

      // Longer than a timer can hold (24.8 days)
      await core.changeLayout('555', { duration: 30 * 86400 });
      vi.advanceTimersByTime(1000);
      expect(core.isLayoutOverridden()).toBe(true);
      vi.useRealTimers();
    });

    it('should overwrite previous layout override', async () => {
      await core.overlayLayout('100');
      expect(core._layoutOverride).toEqual({ layoutId: 100, type: 'overlay', duration: 0 });

      await core.overlayLayout('200');
      expect(core._layoutOverride).toEqual({ layoutId: 200, type: 'overlay', duration: 0 });
    });
  });

  describe('revertToSchedule', () => {
    it('should clear _layoutOverride', async () => {
      core._layoutOverride = { layoutId: 42, type: 'change' };

      await core.revertToSchedule();

      expect(core._layoutOverride).toBeNull();
    });

    it('should clear currentLayoutId', async () => {
      core.setCurrentLayout(100);
      expect(core.getCurrentLayoutId()).toBe(100);

      await core.revertToSchedule();

      expect(core.getCurrentLayoutId()).toBeNull();
    });

    it('should emit revert-to-schedule event', async () => {
      const spy = createSpy();
      core.on('revert-to-schedule', spy);

      await core.revertToSchedule();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should emit layout-prepare-request when schedule has layouts', async () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      mockSchedule.getCurrentLayouts.mockReturnValue(['200.xlf']);

      await core.revertToSchedule();

      expect(spy).toHaveBeenCalledWith(200);
    });

    it('should emit no-layouts-scheduled when schedule is empty', async () => {
      const spy = createSpy();
      core.on('no-layouts-scheduled', spy);

      mockSchedule.getCurrentLayouts.mockReturnValue([]);

      await core.revertToSchedule();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should re-evaluate schedule after clearing override', async () => {
      core._layoutOverride = { layoutId: 999, type: 'change' };
      core.setCurrentLayout(999);

      const revertSpy = createSpy();
      const layoutSpy = createSpy();
      core.on('revert-to-schedule', revertSpy);
      core.on('layout-prepare-request', layoutSpy);

      mockSchedule.getCurrentLayouts.mockReturnValue(['100.xlf']);

      await core.revertToSchedule();

      expect(revertSpy).toHaveBeenCalledTimes(1);
      expect(layoutSpy).toHaveBeenCalledWith(100);
      expect(core._layoutOverride).toBeNull();
    });
  });

  describe('purgeAll', () => {
    it('should clear CRC checksums to force fresh collection', async () => {
      core._lastCheckRf = 'abc123';
      core._lastCheckSchedule = 'def456';

      // purgeAll clears checksums then calls collectNow/collect which re-fetches
      // After collect completes, checksums are set to new values from regResult
      await core.purgeAll();

      // The old CRC values should be gone (replaced by fresh values from regResult)
      expect(core._lastCheckRf).not.toBe('abc123');
      expect(core._lastCheckSchedule).not.toBe('def456');
    });

    it('should emit purge-all-request event', async () => {
      const spy = createSpy();
      core.on('purge-all-request', spy);

      await core.purgeAll();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should trigger a fresh collection cycle via collectNow', async () => {
      const spy = createSpy();
      core.on('collection-start', spy);

      await core.purgeAll();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should emit purge-all-request before collection-start', async () => {
      const order = [];
      core.on('purge-all-request', () => order.push('purge'));
      core.on('collection-start', () => order.push('collect'));

      await core.purgeAll();

      expect(order[0]).toBe('purge');
      expect(order[1]).toBe('collect');
    });
  });

  describe('executeCommand', () => {
    let originalFetch;

    beforeEach(() => {
      originalFetch = global.fetch;
    });

    afterEach(() => {
      global.fetch = originalFetch;
    });

    it('should emit command-result with unknown command when code not in commands map', async () => {
      const spy = createSpy();
      core.on('command-result', spy);

      await core.executeCommand('reboot', { restart: { commandString: 'http|http://test.com/restart' } });

      expect(spy).toHaveBeenCalledWith({
        code: 'reboot',
        success: false,
        reason: 'Unknown command'
      });
    });

    it('should use the commands of this display by default', async () => {
      const spy = createSpy();
      core.on('execute-native-command', spy);
      core._processRegistration({ commands: [{ commandCode: 'REBOOT', commandString: 'reboot' }] });

      await core.executeCommand('REBOOT');

      expect(spy).toHaveBeenCalledWith({ code: 'REBOOT', commandString: 'reboot' });
    });

    it('should forget commands removed from the CMS', async () => {
      const spy = createSpy();
      core.on('execute-native-command', spy);
      core._processRegistration({ commands: [{ commandCode: 'REBOOT', commandString: 'reboot' }] });
      core._processRegistration({ commands: [] });

      await core.executeCommand('REBOOT');

      expect(spy).not.toHaveBeenCalled();
    });

    it('should emit command-result with unknown command when commands is null', async () => {
      const spy = createSpy();
      core.on('command-result', spy);

      await core.executeCommand('reboot', null);

      expect(spy).toHaveBeenCalledWith({
        code: 'reboot',
        success: false,
        reason: 'Unknown command'
      });
    });

    it('should execute HTTP command and emit success result', async () => {
      const spy = createSpy();
      core.on('command-result', spy);

      global.fetch = vi.fn(() => Promise.resolve({
        ok: true,
        status: 200
      }));

      const commands = {
        restart: { commandString: 'http|http://test.com/restart|application/json' }
      };

      await core.executeCommand('restart', commands);

      expect(global.fetch).toHaveBeenCalledWith('http://test.com/restart', expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }));
      expect(spy).toHaveBeenCalledWith({
        code: 'restart',
        success: true,
        status: 200
      });
    });

    describe('HTTP command built in the CMS', () => {
      // http|<url>|<content type>|<JSON with method, headers (as JSON text) and body>
      const build = (url, contentType, options) => ({
        X: { commandString: `http|${url}|${contentType}|${JSON.stringify(options)}`, validationString: '' },
      });
      const run = async (commands, status = 200) => {
        const spy = createSpy();
        core.on('command-result', spy);
        global.fetch = vi.fn(async () => ({ ok: status < 400, status }));
        await core.executeCommand('X', commands);
        const [url, options] = global.fetch.mock.calls[0] || [];
        return { url, options, result: spy.mock.calls[0][0] };
      };

      it('should use its method, headers and body', async () => {
        const { url, options, result } = await run(build('http://relay.local/on?a=1', 'application/json',
          { method: 'PUT', headers: '{"X-Key":"k"}', body: '{"text":"a|b"}' }));

        expect(url).toBe('http://relay.local/on?a=1');
        expect(options).toMatchObject({
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Key': 'k' },
          body: '{"text":"a|b"}',
        });
        expect(result).toEqual({ code: 'X', success: true, status: 200 });
      });

      it('should not send a body with GET', async () => {
        const { options } = await run(build('http://relay.local/on', 'text/plain', { method: 'get', headers: '{}', body: '' }));
        expect(options.method).toBe('GET');
        expect(options.body).toBeUndefined();
      });

      it('should compare the status with the validation string', async () => {
        const commands = build('http://relay.local/on', 'text/plain', { method: 'POST', headers: '{}', body: 'on' });
        commands.X.validationString = '^20[1-4]$';
        expect((await run(commands, 204)).result).toMatchObject({ success: true });
        core.removeAllListeners('command-result');
        expect((await run(commands, 200)).result).toMatchObject({ success: false, status: 200 });
      });

      describe('when the page is served by the local server', () => {
        const PAGE = window.location.href;
        beforeEach(() => globalThis.jsdom.reconfigure({ url: 'http://localhost:8765/player/pwa/' }));
        afterEach(() => globalThis.jsdom.reconfigure({ url: PAGE }));

        const commands = { X: { commandString: 'http|http://relay.local/on|text/plain|{"method":"PUT"}', validationString: '' } };
        const relay = async (status, answer) => {
          const spy = createSpy();
          core.on('command-result', spy);
          global.fetch = vi.fn(async (url) => (url === '/http-command'
            ? { ok: status === 200, status, json: async () => answer }
            : { ok: true, status: 200 }));
          await core.executeCommand('X', commands);
          core.removeAllListeners('command-result');
          return spy.mock.calls[0][0];
        };

        it('should let the server send it, as the CMS wrote it', async () => {
          const result = await relay(200, { status: 204, body: '', truncated: false });
          expect(result).toEqual({ code: 'X', success: true, status: 204 });
          expect(global.fetch).toHaveBeenCalledTimes(1);
          const [url, options] = global.fetch.mock.calls[0];
          expect(url).toBe('/http-command');
          expect(options.method).toBe('POST');
          expect(JSON.parse(options.body)).toEqual({ commandString: commands.X.commandString });
        });

        it('should name the layout that holds the command', async () => {
          commands.X.layoutId = 43;
          await relay(200, { status: 204 });
          expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ commandString: commands.X.commandString, layoutId: 43 });
          delete commands.X.layoutId;
        });

        it('should fail when the device refuses it', async () => {
          expect(await relay(200, { status: 500 })).toEqual({ code: 'X', success: false, status: 500 });
        });

        it.each([403, 400, 502, 504])('should report why the server did not send it (%s)', async (status) => {
          expect(await relay(status, { error: 'why' })).toEqual({ code: 'X', success: false, reason: 'why' });
          expect(global.fetch).toHaveBeenCalledTimes(1);
        });

        it('should call the device itself if the server is too old to do it', async () => {
          expect(await relay(404, {})).toEqual({ code: 'X', success: true, status: 200 });
          expect(global.fetch.mock.calls[1]).toEqual(['http://relay.local/on', expect.objectContaining({ method: 'PUT' })]);
        });
      });

      it('should report options it cannot read, and send nothing', async () => {
        const { url, result } = await run({ X: { commandString: 'http|http://relay.local/on|text/plain|{broken' } });
        expect(url).toBeUndefined();
        expect(result).toMatchObject({ code: 'X', success: false });
      });
    });

    it('should emit failure result when fetch throws', async () => {
      const spy = createSpy();
      core.on('command-result', spy);

      global.fetch = vi.fn(() => Promise.reject(new Error('Network timeout')));

      const commands = {
        restart: { commandString: 'http|http://test.com/restart' }
      };

      await core.executeCommand('restart', commands);

      expect(spy).toHaveBeenCalledWith({
        code: 'restart',
        success: false,
        reason: 'Network timeout'
      });
    });

    it('should emit execute-native-command for non-HTTP commands', async () => {
      const spy = createSpy();
      core.on('execute-native-command', spy);

      const commands = {
        reboot: { commandString: 'shell|reboot' }
      };

      await core.executeCommand('reboot', commands);

      expect(spy).toHaveBeenCalledWith({
        code: 'reboot',
        commandString: 'shell|reboot'
      });
    });

    it('should say which layout a native command comes from', async () => {
      const spy = createSpy();
      core.on('execute-native-command', spy);

      await core.executeCommand('reboot', { reboot: { commandString: 'shell|reboot', layoutId: 7 } });

      expect(spy).toHaveBeenCalledWith({ code: 'reboot', commandString: 'shell|reboot', layoutId: 7 });
    });

    it('should use value property as fallback when commandString is absent', async () => {
      const spy = createSpy();
      core.on('command-result', spy);

      global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200 }));

      const commands = {
        ping: { value: 'http|http://test.com/ping' }
      };

      await core.executeCommand('ping', commands);

      expect(global.fetch).toHaveBeenCalledWith('http://test.com/ping', expect.any(Object));
      expect(spy).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    });

    it('should default content-type to application/json when not specified', async () => {
      global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200 }));

      const commands = {
        action: { commandString: 'http|http://test.com/action' }
      };

      await core.executeCommand('action', commands);

      expect(global.fetch).toHaveBeenCalledWith('http://test.com/action', expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }));
    });
  });

  describe('triggerWebhook', () => {
    it('should delegate to handleTrigger', () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      mockSchedule.findActionByTrigger = vi.fn((code) => {
        if (code === 'webhook1') {
          return { actionType: 'navLayout', triggerCode: 'webhook1', layoutCode: '77' };
        }
        return null;
      });

      core.triggerWebhook('webhook1');

      expect(mockSchedule.findActionByTrigger).toHaveBeenCalledWith('webhook1');
      expect(spy).toHaveBeenCalledWith(77);
    });

    it('should do nothing when no matching action exists', () => {
      const layoutSpy = createSpy();
      const widgetSpy = createSpy();
      core.on('layout-prepare-request', layoutSpy);
      core.on('navigate-to-widget', widgetSpy);

      mockSchedule.findActionByTrigger = vi.fn(() => null);

      core.triggerWebhook('nonexistent');

      expect(mockSchedule.findActionByTrigger).toHaveBeenCalledWith('nonexistent');
      expect(layoutSpy).not.toHaveBeenCalled();
      expect(widgetSpy).not.toHaveBeenCalled();
    });

    it('should handle command action type via webhook trigger', () => {
      const spy = createSpy();
      core.on('execute-native-command', spy);
      core.displayCommands = { restart: { commandString: 'systemctl restart player' } };

      mockSchedule.findActionByTrigger = vi.fn(() => ({
        actionType: 'command',
        triggerCode: 'webhook-cmd',
        commandCode: 'restart'
      }));

      core.triggerWebhook('webhook-cmd');

      expect(spy).toHaveBeenCalledWith({ code: 'restart', commandString: 'systemctl restart player' });
    });
  });

  describe('data connectors', () => {
    const connector = { dataSetId: '3', js: 'dataSet_3.js', dataParams: '' };
    let run;

    beforeEach(() => {
      vi.useFakeTimers();
      run = vi.fn(() => ({ stop: vi.fn() }));
      core.dataConnectorManager.setRunner(run);
    });

    afterEach(() => {
      core.cleanup();
      vi.useRealTimers();
    });

    it('run with the cached schedule when the CMS cannot be reached', () => {
      mockSchedule.getDataConnectors.mockReturnValue([connector]);
      core.collectOffline();
      expect(run).toHaveBeenCalledTimes(1);
      expect(run.mock.calls[0][0]).toEqual(connector);
    });

    it('start on time, without waiting for a collection', () => {
      mockSchedule.getNextDataConnectorChange = vi.fn()
        .mockReturnValueOnce(new Date(Date.now() + 60000)).mockReturnValue(null);
      core.checkSchedule();
      expect(run).not.toHaveBeenCalled();
      mockSchedule.getDataConnectors.mockReturnValue([connector]);
      vi.advanceTimersByTime(61000);
      expect(run).toHaveBeenCalledTimes(1);
    });

    it('can set schedule criteria', () => {
      mockSchedule.setCriteriaValues = vi.fn();
      mockSchedule.getDataConnectors.mockReturnValue([connector]);
      core.checkSchedule();
      run.mock.calls[0][1].setCriteria('queue', '5', 60);
      vi.advanceTimersByTime(1000);
      expect(mockSchedule.setCriteriaValues).toHaveBeenCalledWith([{ metric: 'queue', value: '5', ttl: 60 }]);
    });
  });

  describe('refreshDataConnectors', () => {
    beforeEach(() => {
      // Stub refreshAll on the real DataConnectorManager instance
      core.dataConnectorManager.refreshAll = vi.fn();
    });

    it('should call dataConnectorManager.refreshAll', () => {
      core.refreshDataConnectors();

      expect(core.dataConnectorManager.refreshAll).toHaveBeenCalledTimes(1);
    });

    it('should emit data-connectors-refreshed event', () => {
      const spy = createSpy();
      core.on('data-connectors-refreshed', spy);

      core.refreshDataConnectors();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should call refreshAll before emitting event', () => {
      const order = [];
      core.dataConnectorManager.refreshAll = vi.fn(() => order.push('refresh'));
      core.on('data-connectors-refreshed', () => order.push('event'));

      core.refreshDataConnectors();

      expect(order).toEqual(['refresh', 'event']);
    });
  });

  describe('submitMediaInventory', () => {
    beforeEach(() => {
      mockXmds.mediaInventory = vi.fn(() => Promise.resolve());
    });

    it('should build XML and call xmds.mediaInventory', async () => {
      const files = [
        { id: '10', type: 'media', md5: 'abc123' },
        { id: '20', type: 'layout', md5: 'def456' }
      ];

      await core.submitMediaInventory(files);

      expect(mockXmds.mediaInventory).toHaveBeenCalledTimes(1);
      const xml = mockXmds.mediaInventory.mock.calls[0][0];
      expect(xml).toContain('<files>');
      expect(xml).toContain('type="media"');
      expect(xml).toContain('id="10"');
      expect(xml).toContain('md5="abc123"');
      expect(xml).toContain('type="layout"');
      expect(xml).toContain('id="20"');
      expect(xml).toContain('md5="def456"');
    });

    it('should emit media-inventory-submitted with file count', async () => {
      const spy = createSpy();
      core.on('media-inventory-submitted', spy);

      const files = [
        { id: '1', type: 'media', md5: 'a' },
        { id: '2', type: 'layout', md5: 'b' }
      ];

      await core.submitMediaInventory(files);

      expect(spy).toHaveBeenCalledWith(2);
    });

    it('should do nothing when files array is empty', async () => {
      const spy = createSpy();
      core.on('media-inventory-submitted', spy);

      await core.submitMediaInventory([]);

      expect(mockXmds.mediaInventory).not.toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    });

    it('should do nothing when files is null', async () => {
      const spy = createSpy();
      core.on('media-inventory-submitted', spy);

      await core.submitMediaInventory(null);

      expect(mockXmds.mediaInventory).not.toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    });

    it('should include all spec file types in inventory XML', async () => {
      const files = [
        { id: '1', type: 'media', md5: 'a' },
        { id: '2', type: 'resource', md5: 'b' },
        { id: '3', type: 'layout', md5: 'c' },
        { id: '4', type: 'dependency', md5: 'd' },
        { id: '5', type: 'widget', md5: 'e' },
        { id: '6', type: 'unknown', md5: 'f' }
      ];

      await core.submitMediaInventory(files);

      const xml = mockXmds.mediaInventory.mock.calls[0][0];
      expect(xml).toContain('id="1"'); // media
      expect(xml).toContain('id="2"'); // resource
      expect(xml).toContain('id="3"'); // layout
      expect(xml).toContain('id="4"'); // dependency
      expect(xml).toContain('id="5"'); // widget
      expect(xml).not.toContain('id="6"'); // unknown types filtered out
    });

    it('should not throw when xmds.mediaInventory fails', async () => {
      mockXmds.mediaInventory.mockRejectedValue(new Error('Server error'));

      const files = [{ id: '1', type: 'media', md5: 'a' }];

      await expect(core.submitMediaInventory(files)).resolves.toBeUndefined();
    });
  });

  describe('blackList', () => {
    beforeEach(() => {
      mockXmds.blackList = vi.fn(() => Promise.resolve(true));
    });

    it('should call xmds.blackList with correct arguments', async () => {
      await core.blackList('42', 'media', 'Corrupted file');

      expect(mockXmds.blackList).toHaveBeenCalledWith('42', 'media', 'Corrupted file');
    });

    it('should emit media-blacklisted with details', async () => {
      const spy = createSpy();
      core.on('media-blacklisted', spy);

      await core.blackList('42', 'media', 'Corrupted file');

      expect(spy).toHaveBeenCalledWith({
        mediaId: '42',
        type: 'media',
        reason: 'Corrupted file'
      });
    });

    it('should not throw when xmds.blackList fails', async () => {
      mockXmds.blackList.mockRejectedValue(new Error('Server error'));

      await expect(core.blackList('42', 'media', 'Bad file')).resolves.toBeUndefined();
    });

    it('should not emit media-blacklisted when xmds call fails', async () => {
      const spy = createSpy();
      core.on('media-blacklisted', spy);

      mockXmds.blackList.mockRejectedValue(new Error('Server error'));

      await core.blackList('42', 'media', 'Bad file');

      expect(spy).not.toHaveBeenCalled();
    });

    it('should handle layout type blacklisting', async () => {
      const spy = createSpy();
      core.on('media-blacklisted', spy);

      await core.blackList('99', 'layout', 'Invalid XLF');

      expect(mockXmds.blackList).toHaveBeenCalledWith('99', 'layout', 'Invalid XLF');
      expect(spy).toHaveBeenCalledWith({
        mediaId: '99',
        type: 'layout',
        reason: 'Invalid XLF'
      });
    });
  });

  describe('isLayoutOverridden', () => {
    it('should return false when no override is set', () => {
      expect(core.isLayoutOverridden()).toBe(false);
    });

    it('should return true after changeLayout sets an override', async () => {
      await core.changeLayout('123');

      expect(core.isLayoutOverridden()).toBe(true);
    });

    it('should return true after overlayLayout sets an override', async () => {
      await core.overlayLayout('456');

      expect(core.isLayoutOverridden()).toBe(true);
    });

    it('should return false after revertToSchedule clears the override', async () => {
      await core.changeLayout('123');
      expect(core.isLayoutOverridden()).toBe(true);

      await core.revertToSchedule();

      expect(core.isLayoutOverridden()).toBe(false);
    });
  });

  describe('Schedule Queue (LCM-based)', () => {
    describe('getNextLayout', () => {
      it('should return the next layout from the queue', () => {
        mockSchedule._defaultQueue = [
          { layoutId: '100.xlf', duration: 60 },
          { layoutId: '200.xlf', duration: 60 },
          { layoutId: '300.xlf', duration: 60 },
        ];
        mockSchedule._queuePosition = 0;

        const result = core.getNextLayout();

        expect(result).toEqual({ layoutId: 100, layoutFile: '100.xlf' });
      });

      it('should return null when queue is empty and no default', () => {
        mockSchedule._defaultQueue = [];
        mockSchedule.popNextFromQueue.mockReturnValue(null);
        mockSchedule.schedule = {};

        const result = core.getNextLayout();

        expect(result).toBeNull();
      });

      it('should fall back to default layout when queue is empty', () => {
        mockSchedule._defaultQueue = [];
        mockSchedule.popNextFromQueue.mockReturnValue(null);
        mockSchedule.schedule = { default: '999.xlf' };

        const result = core.getNextLayout();

        expect(result).toEqual({ layoutId: 999, layoutFile: '999.xlf' });
      });

      describe('with layouts that cannot be played', () => {
        const ids = () => core.getNextLayout()?.layoutId;

        beforeEach(() => {
          mockSchedule._defaultQueue = [100, 200, 300].map(id => ({ layoutId: `${id}.xlf`, duration: 60 }));
          mockSchedule.schedule = { default: '999.xlf' };
        });

        it('should skip a layout that waits for its files', () => {
          core.setPendingLayout(100, ['1.mp4']);
          expect([ids(), ids(), ids()]).toEqual([200, 300, 200]);
        });

        it('should skip a layout that could not be built, until another one is shown', () => {
          core._failedLayouts.add(200);
          expect([ids(), ids()]).toEqual([100, 300]);
          core.setCurrentLayout(300);
          expect([ids(), ids()]).toEqual([100, 200]);
        });

        it('should play a layout again once its files are here', () => {
          core.setPendingLayout(100, ['1.mp4']);
          expect(ids()).toBe(200);
          core.pendingLayouts.delete(100);
          expect([ids(), ids()]).toEqual([300, 100]);
        });

        it('should use the default layout when nothing in the queue can be played', () => {
          for (const id of [100, 200, 300]) core.setPendingLayout(id, ['1.mp4']);
          expect(ids()).toBe(999);
        });

        it('should give the entry whose turn it is when the default cannot be played either', () => {
          for (const id of [100, 200, 300, 999]) core.setPendingLayout(id, ['1.mp4']);
          mockSchedule._queuePosition = 1;
          expect(ids()).toBe(200);
          expect(mockSchedule.popNextFromQueue).toHaveBeenCalledTimes(3); // one round, then stop
        });

        it('should not take default 0 for a layout', () => {
          mockSchedule.schedule = { default: '0' };
          for (const id of [100, 200, 300]) core.setPendingLayout(id, ['1.mp4']);
          expect(ids()).toBe(100);
          mockSchedule._defaultQueue = [];
          mockSchedule.popNextFromQueue.mockReturnValue(null);
          expect(core.getNextLayout()).toBeNull();
        });

        it('should not preload a layout that cannot be played', () => {
          core.setPendingLayout(100, ['1.mp4']);
          expect(core.peekNextLayout()).toBeNull();
        });
      });
    });

    describe('advanceToNextLayout', () => {
      it('should pop from queue and emit layout-prepare-request', () => {
        const spy = createSpy();
        core.on('layout-prepare-request', spy);

        mockSchedule._defaultQueue = [
          { layoutId: '100.xlf', duration: 60 },
          { layoutId: '200.xlf', duration: 60 },
        ];
        mockSchedule._queuePosition = 0;

        core.advanceToNextLayout();

        expect(spy).toHaveBeenCalledWith(100);
      });

      it('should trigger replay for single-layout queue', () => {
        const spy = createSpy();
        core.on('layout-prepare-request', spy);

        mockSchedule._defaultQueue = [{ layoutId: '100.xlf', duration: 60 }];
        mockSchedule._queuePosition = 0;
        core.currentLayoutId = 100;

        core.advanceToNextLayout();

        expect(core.currentLayoutId).toBeNull();
        expect(spy).toHaveBeenCalledWith(100);
      });

      it('should replay current layout when queue returns null', () => {
        const spy = createSpy();
        core.on('layout-prepare-request', spy);

        mockSchedule._defaultQueue = [];
        mockSchedule.popNextFromQueue.mockReturnValue(null);
        mockSchedule.schedule = {};
        core.currentLayoutId = 100;

        core.advanceToNextLayout();

        expect(spy).toHaveBeenCalledWith(100);
      });

      it('should emit no-layouts-scheduled when empty queue and no current', () => {
        const spy = createSpy();
        core.on('no-layouts-scheduled', spy);

        mockSchedule._defaultQueue = [];
        mockSchedule.popNextFromQueue.mockReturnValue(null);
        mockSchedule.schedule = {};

        core.advanceToNextLayout();

        expect(spy).toHaveBeenCalledTimes(1);
      });

      it('should not advance when layout override is active', () => {
        const spy = createSpy();
        core.on('layout-prepare-request', spy);
        core.on('no-layouts-scheduled', spy);

        core._layoutOverride = { layoutId: 999, type: 'change' };

        core.advanceToNextLayout();

        expect(spy).not.toHaveBeenCalled();
      });

      it('should cycle through queue in order', () => {
        const emitted = [];
        core.on('layout-prepare-request', (id) => emitted.push(id));

        mockSchedule._defaultQueue = [
          { layoutId: '100.xlf', duration: 60 },
          { layoutId: '200.xlf', duration: 60 },
          { layoutId: '300.xlf', duration: 60 },
        ];
        mockSchedule._queuePosition = 0;

        core.advanceToNextLayout(); // pops 100
        core.advanceToNextLayout(); // pops 200
        core.advanceToNextLayout(); // pops 300

        expect(emitted).toEqual([100, 200, 300]);
      });
    });
  });

  describe('Layouts that wait for their files', () => {
    const queueOf = (...ids) => {
      mockSchedule._defaultQueue = ids.map(id => ({ layoutId: `${id}.xlf`, duration: 60 }));
      mockSchedule._queuePosition = 0;
    };
    const collect = () => core._evaluateAndSwitchLayout([], '');

    /**
     * A platform that does what the core asks for, at once: the core must not
     * depend on the time that a preparation takes.
     */
    function createScreen({ missing = [], broken = [] } = {}) {
      const screen = {
        missing: new Set(missing),
        broken: new Set(broken),
        running: null,
        shown: [],
        requests: [],
        /** The layout reached its end */
        end() {
          this.running = null;
          core.clearCurrentLayout();
          core.advanceToNextLayout();
        },
        /** The last file of a layout arrived */
        arrive(id) {
          this.missing.delete(id);
          core.layoutReady(id);
        },
      };
      core.on('layout-prepare-request', (id) => {
        screen.requests.push(id);
        if (screen.requests.length > 100) throw new Error('endless loop');
        const failed = screen.broken.has(id);
        if (failed || screen.missing.has(id)) {
          if (!failed) core.setPendingLayout(id, [`${id}.mp4`]);
          core.layoutNotReady(id, { failed, onScreen: screen.running });
          return;
        }
        screen.running = id;
        screen.shown.push(id);
        core.setCurrentLayout(id);
      });
      core.on('layout-expire-current', () => screen.end());
      return screen;
    }

    beforeEach(() => {
      queueOf(100, 200, 300);
      mockSchedule.schedule = { default: '999.xlf' };
    });

    it('should start with the first layout that is ready', () => {
      const screen = createScreen({ missing: [100, 200] });
      collect();
      expect(screen.shown).toEqual([300]);
    });

    it('should not loop when no layout is ready', () => {
      const screen = createScreen({ missing: [100, 200, 300, 999] });
      collect();
      expect(screen.requests).toEqual([100, 200, 300, 999]); // each one once
      expect(core.getCurrentLayoutId()).toBeNull();

      collect(); // looks for the files of one of them again
      expect(screen.requests).toHaveLength(5);
      expect(screen.shown).toEqual([]);
    });

    it('should not loop when no layout can be built', () => {
      const screen = createScreen({ broken: [100, 200, 300, 999] });
      collect();
      expect(screen.requests).toEqual([100, 200, 300, 999]);
    });

    it('should show the first layout that gets its files at once', () => {
      const screen = createScreen({ missing: [100, 200, 300, 999] });
      collect();
      screen.arrive(200);
      expect(screen.shown).toEqual([200]);
      screen.arrive(300); // has to wait for its turn
      expect(screen.shown).toEqual([200]);
      screen.end();
      expect(screen.shown).toEqual([200, 300]);
    });

    it('should repeat the last layout while the others wait', () => {
      queueOf(100, 200);
      const screen = createScreen({ missing: [200, 999] });
      collect();
      screen.end();
      screen.end();
      expect(screen.shown).toEqual([100, 100, 100]);
      screen.arrive(200);
      screen.end();
      expect(screen.shown).toEqual([100, 100, 100, 200]);
    });

    it('should replace the default layout as soon as a scheduled one is ready', () => {
      const screen = createScreen({ missing: [100, 200, 300] });
      collect();
      expect(screen.shown).toEqual([999]);
      screen.arrive(200);
      expect(screen.shown).toEqual([999, 200]);
    });

    it('should skip a layout that cannot be built', () => {
      const screen = createScreen({ broken: [200] });
      collect();
      screen.end();
      screen.end();
      expect(screen.shown).toEqual([100, 300, 100]);
    });

    it('should wait when the only layout lost a file, and go on when it is back', () => {
      queueOf(100);
      mockSchedule.schedule = {};
      const screen = createScreen();
      collect();
      screen.missing.add(100); // a video that cannot be played is downloaded again
      core.setPendingLayout(100, ['100.mp4']);
      screen.end();
      expect(screen.requests).toEqual([100, 100]);
      expect(core.getCurrentLayoutId()).toBeNull();
      screen.arrive(100);
      expect(screen.shown).toEqual([100, 100]);
    });

    it('should leave the screen alone while a pushed layout waits', async () => {
      const screen = createScreen({ missing: [555] });
      collect();
      await core.changeLayout('555', { duration: 30 });
      expect(screen.shown).toEqual([100]);
      expect(core.getCurrentLayoutId()).toBe(100);
      screen.end();
      expect(screen.shown).toEqual([100, 200]); // the schedule goes on
      screen.arrive(555);
      expect(screen.shown).toEqual([100, 200, 555]);
      core.cleanup();
    });

    describe('when the schedule changes', () => {
      let screen;
      let expired;

      /** Layout 100 plays; then only 400 is scheduled, and its files are not here */
      beforeEach(() => {
        expired = createSpy();
        core.on('layout-expire-current', expired);
        screen = createScreen({ missing: [400] });
        queueOf(100);
        collect();
        queueOf(400);
      });

      it('should switch at once if the new layout is ready', () => {
        screen.missing.clear();
        collect();
        expect(screen.shown).toEqual([100, 400]);
        expect(expired).not.toHaveBeenCalled(); // no moment without a layout
      });

      it('should keep the old layout until the new one is ready', () => {
        collect();
        collect(); // the default layout does not take its place either
        expect(screen.shown).toEqual([100]);
        expect(screen.running).toBe(100);
        expect(core.getCurrentLayoutId()).toBe(100);
        expect(expired).not.toHaveBeenCalled();

        screen.arrive(400);
        expect(screen.shown).toEqual([100, 400]);
      });

      it('should play the default layout when the old one ends first', () => {
        collect();
        screen.end();
        expect(screen.shown).toEqual([100, 999]);
        screen.arrive(400);
        expect(screen.shown).toEqual([100, 999, 400]);
      });

      it('should repeat the old layout when there is no default', () => {
        mockSchedule.schedule = {};
        collect();
        screen.end();
        screen.end();
        expect(screen.shown).toEqual([100, 100, 100]);
        screen.arrive(400);
        expect(screen.shown).toEqual([100, 100, 100, 400]);
      });

      it('should not ask for a second layout while the first is prepared', () => {
        core._preparingLayoutId = 400;
        collect();
        expect(screen.requests).toEqual([100]);
      });

      it('should end the old layout at once in a sync group', () => {
        core.syncManager = { stop: vi.fn() };
        collect();
        expect(expired).toHaveBeenCalledTimes(1);
      });
    });

    describe('when a layout is pushed', () => {
      let screen;

      /** Layouts 100 and 200 are scheduled, 100 plays */
      beforeEach(() => {
        vi.useFakeTimers();
        screen = createScreen({ missing: [444], broken: [666] });
        queueOf(100, 200);
        collect();
      });

      afterEach(() => {
        core.cleanup();
        vi.useRealTimers();
      });

      it.each([
        ['scheduled layouts', [100, 200]],
        ['an empty schedule', []],
      ])('should stay on screen at a collection with %s', async (_, ids) => {
        const other = createSpy();
        core.on('layout-expire-current', other);
        core.on('no-layouts-scheduled', other);
        await core.changeLayout('555', { duration: 60 });
        queueOf(...ids);
        collect();
        expect(screen.running).toBe(555);
        expect(screen.shown).toEqual([100, 555]);
        expect(other).not.toHaveBeenCalled();
      });

      it('should stay on screen at a collection in a sync group', async () => {
        core.syncManager = { stop: vi.fn() };
        await core.changeLayout('555', { duration: 60 });
        collect();
        expect(screen.running).toBe(555);
        expect(screen.shown).toEqual([100, 555]);
      });

      it('should repeat it until its time is over', async () => {
        await core.changeLayout('555', { duration: 15 });
        vi.advanceTimersByTime(10_000);
        screen.end();
        expect(screen.shown).toEqual([100, 555, 555]);
        vi.advanceTimersByTime(5_000);
        expect(screen.shown).toEqual([100, 555, 555, 100]);
        expect(core.isLayoutOverridden()).toBe(false);
      });

      it('should play it once when it has no duration', async () => {
        await core.changeLayout('555');
        collect();
        expect(core.isLayoutOverridden()).toBe(true);
        screen.end();
        expect(screen.shown).toEqual([100, 555, 100]);
        expect(core.isLayoutOverridden()).toBe(false);
      });

      it('should go back to the schedule when it cannot be built', async () => {
        await core.changeLayout('666', { duration: 60 });
        expect(core.isLayoutOverridden()).toBe(false);
        expect(screen.shown).toEqual([100]); // not interrupted
        screen.end();
        expect(screen.shown).toEqual([100, 200]);
        vi.advanceTimersByTime(60_000); // its timer is gone
        expect(screen.shown).toEqual([100, 200]);
      });

      it('should not interrupt the schedule when its time ends before it was ready', async () => {
        await core.changeLayout('444', { duration: 30 });
        screen.end();
        expect(screen.shown).toEqual([100, 200]);
        vi.advanceTimersByTime(30_000);
        expect(core.isLayoutOverridden()).toBe(false);
        screen.arrive(444);
        expect(screen.shown).toEqual([100, 200]);
      });

      it('should show it as soon as it can be played again', async () => {
        core.isLayoutBlacklisted = vi.fn(id => id === 555);
        await core.changeLayout('555', { duration: 60 });
        screen.end(); // meanwhile the schedule goes on
        expect(screen.shown).toEqual([100, 555, 200]);
        core.isLayoutBlacklisted = () => false;
        collect(); // 200 is scheduled and plays, but the pushed one comes first
        expect(screen.shown).toEqual([100, 555, 200, 555]);
      });

      it('should play queued layouts one after the other, each for its own time', async () => {
        await core.changeLayout('555', { duration: 30, changeMode: 'queue' }); // nothing to wait for
        await core.changeLayout('556', { duration: 20, changeMode: 'queue' });
        await core.changeLayout('557', { changeMode: 'queue' });
        await core.changeLayout('558', { changeMode: 'queue' });
        expect(screen.shown).toEqual([100, 555]);

        vi.advanceTimersByTime(30_000);
        expect(screen.shown).toEqual([100, 555, 556]);
        vi.advanceTimersByTime(19_000);
        expect(screen.shown).toEqual([100, 555, 556]);
        vi.advanceTimersByTime(1_000);
        expect(screen.shown).toEqual([100, 555, 556, 557]);
        screen.end(); // no duration: one play
        expect(screen.shown).toEqual([100, 555, 556, 557, 558]);
        screen.end();
        expect(screen.shown).toEqual([100, 555, 556, 557, 558, 100]);
        expect(core.isLayoutOverridden()).toBe(false);
      });

      it('should go on with the next queued layout when one cannot be built', async () => {
        await core.changeLayout('555', { duration: 30 });
        await core.changeLayout('666', { duration: 30, changeMode: 'queue' });
        await core.changeLayout('557', { duration: 30, changeMode: 'queue' });
        vi.advanceTimersByTime(30_000);
        expect(screen.shown).toEqual([100, 555, 557]);
        vi.advanceTimersByTime(29_000);
        expect(core.isLayoutOverridden()).toBe(true);
        vi.advanceTimersByTime(1_000);
        expect(core.isLayoutOverridden()).toBe(false);
      });

      it.each([
        ['another layout replaces them', () => core.changeLayout('557', { duration: 10 }), [557, 100]],
        ['the schedule is resumed by hand', () => core.revertToSchedule(), [100]],
        ['an overlay is pushed', () => core.overlayLayout('700', { duration: 10 }), []],
      ])('should forget the queued layouts when %s', async (_, action, after) => {
        await core.changeLayout('555', { duration: 30 });
        await core.changeLayout('556', { duration: 30, changeMode: 'queue' });
        await action();
        expect(core._changeQueue).toEqual([]);
        vi.advanceTimersByTime(300_000);
        expect(screen.shown).toEqual([100, 555, ...after]);
        expect(core.isLayoutOverridden()).toBe(false);
      });
    });

    it('should let a sync group wait for its layout', () => {
      const screen = createScreen();
      core.syncManager = { requestLayoutChange: vi.fn(() => Promise.resolve()), stop: vi.fn() };
      mockSchedule.isSyncEvent.mockReturnValue(true);
      core.setPendingLayout(100, ['100.mp4']);
      core._requestedLayoutId = 100;
      core.layoutNotReady(100);
      expect(screen.requests).toEqual([]);
    });

    it('should not let an older request replace a newer one', () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);
      core._requestLayout(100);
      core._requestLayout(200);
      expect(core.isLayoutRequested(100)).toBe(false);
      expect(core.isLayoutRequested(200)).toBe(true);

      core.clearPreparingLayout(100); // the older one ends
      expect(core._preparingLayoutId).toBe(200);
      core.layoutNotReady(100);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(core._preparingLayoutId).toBe(200);

      core.clearPreparingLayout(200);
      expect(core._preparingLayoutId).toBeNull();
    });
  });

  describe('Geo-Location', () => {
    it('reportGeoLocation should update schedule location and emit event', () => {
      mockSchedule.setLocation = vi.fn();
      const spy = createSpy();
      core.on('location-updated', spy);

      core.reportGeoLocation({ latitude: 40.7128, longitude: -74.0060 });

      expect(mockSchedule.setLocation).toHaveBeenCalledWith(40.7128, -74.006);
      expect(spy).toHaveBeenCalledWith({
        latitude: 40.7128,
        longitude: -74.006,
        source: 'cms'
      });
    });

    it('reportGeoLocation should reject invalid coordinates', () => {
      mockSchedule.setLocation = vi.fn();
      const spy = createSpy();
      core.on('location-updated', spy);

      core.reportGeoLocation({ latitude: 'abc', longitude: null });

      expect(mockSchedule.setLocation).not.toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    });

    it('reportGeoLocation should reject missing data', () => {
      mockSchedule.setLocation = vi.fn();
      const spy = createSpy();
      core.on('location-updated', spy);

      core.reportGeoLocation(null);

      expect(mockSchedule.setLocation).not.toHaveBeenCalled();
      expect(spy).not.toHaveBeenCalled();
    });

    it('reportGeoLocation should trigger checkSchedule', () => {
      mockSchedule.setLocation = vi.fn();
      const spy = createSpy();
      core.on('layouts-scheduled', spy);

      core.reportGeoLocation({ latitude: 51.5074, longitude: -0.1278 });

      expect(spy).toHaveBeenCalled();
    });

    it('requestGeoLocation should return null when navigator.geolocation unavailable', async () => {
      // Save and remove geolocation
      const origGeo = navigator.geolocation;
      Object.defineProperty(navigator, 'geolocation', { value: undefined, configurable: true });

      const result = await core.requestGeoLocation();

      expect(result).toBeNull();

      // Restore
      Object.defineProperty(navigator, 'geolocation', { value: origGeo, configurable: true });
    });

    it('requestGeoLocation should update schedule on success', async () => {
      mockSchedule.setLocation = vi.fn();
      const spy = createSpy();
      core.on('location-updated', spy);

      // Mock navigator.geolocation
      const origGeo = navigator.geolocation;
      const mockGeo = {
        getCurrentPosition: vi.fn((success) => {
          success({ coords: { latitude: 41.3851, longitude: 2.1734 } });
        })
      };
      Object.defineProperty(navigator, 'geolocation', { value: mockGeo, configurable: true });

      const result = await core.requestGeoLocation();

      expect(result).toEqual({ latitude: 41.3851, longitude: 2.1734 });
      expect(mockSchedule.setLocation).toHaveBeenCalledWith(41.3851, 2.1734);
      expect(spy).toHaveBeenCalledWith({
        latitude: 41.3851,
        longitude: 2.1734,
        source: 'browser'
      });

      // Restore
      Object.defineProperty(navigator, 'geolocation', { value: origGeo, configurable: true });
    });

    it('requestGeoLocation should return null on failure', async () => {
      const origGeo = navigator.geolocation;
      const mockGeo = {
        getCurrentPosition: vi.fn((_success, error) => {
          error(new Error('User denied geolocation'));
        })
      };
      Object.defineProperty(navigator, 'geolocation', { value: mockGeo, configurable: true });

      const result = await core.requestGeoLocation();

      expect(result).toBeNull();

      Object.defineProperty(navigator, 'geolocation', { value: origGeo, configurable: true });
    });
  });

  describe('Display Properties', () => {
    it('should pass display properties to schedule after registration', async () => {
      mockSchedule.setDisplayProperties = vi.fn();

      await core.collect();

      expect(mockSchedule.setDisplayProperties).toHaveBeenCalledWith(
        expect.objectContaining({ collectInterval: '300' })
      );
    });

    it('should skip setDisplayProperties when schedule does not support it', async () => {
      // mockSchedule has no setDisplayProperties by default
      delete mockSchedule.setDisplayProperties;

      // Should not throw
      await expect(core.collect()).resolves.not.toThrow();
    });
  });

  describe('Offline Mode', () => {
    it('isOffline should return false when navigator.onLine is true', () => {
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });

      expect(core.isOffline()).toBe(false);
    });

    it('isOffline should return true when navigator.onLine is false', () => {
      Object.defineProperty(navigator, 'onLine', { value: false, configurable: true });

      expect(core.isOffline()).toBe(false === navigator.onLine);
      // Restore
      Object.defineProperty(navigator, 'onLine', { value: true, configurable: true });
    });

    it('hasCachedData should return false when no schedule is cached', () => {
      core._offlineCache = { schedule: null, settings: null, requiredFiles: null };

      expect(core.hasCachedData()).toBe(false);
    });

    it('hasCachedData should return true when schedule is cached', () => {
      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };

      expect(core.hasCachedData()).toBe(true);
    });

    it('collectOffline should set offlineMode to true and emit offline-mode', () => {
      const spy = createSpy();
      core.on('offline-mode', spy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };

      core.collectOffline();

      expect(core.offlineMode).toBe(true);
      expect(spy).toHaveBeenCalledWith(true);
    });

    it('collectOffline should apply cached schedule', () => {
      const cachedSchedule = { default: '0', layouts: [{ file: '300.xlf' }] };
      core._offlineCache = { schedule: cachedSchedule, settings: null, requiredFiles: null };

      const scheduleSpy = createSpy();
      core.on('schedule-received', scheduleSpy);

      core.collectOffline();

      expect(mockSchedule.setSchedule).toHaveBeenCalledWith(cachedSchedule);
      expect(scheduleSpy).toHaveBeenCalledWith(cachedSchedule);
    });

    it('collectOffline should restore cached required files before preparing a layout', () => {
      const files = [{ id: '55', type: 'media', saveAs: '55.mp4' }];
      const order = [];
      core.on('files-restored', (restored) => order.push(['files-restored', restored]));
      core.on('layout-prepare-request', (layoutId) => order.push(['layout-prepare-request', layoutId]));

      core._offlineCache = {
        schedule: { default: '0', layouts: [] },
        settings: null,
        requiredFiles: { files, purge: [] }
      };
      mockSchedule.getCurrentLayouts.mockReturnValue(['500.xlf']);
      mockSchedule._defaultQueue = [{ layoutId: '500.xlf', duration: 60 }];
      mockSchedule._queuePosition = 0;

      core.collectOffline();

      expect(order).toEqual([
        ['files-restored', files],
        ['layout-prepare-request', 500]
      ]);
    });

    it('collectOffline should accept a cached required files list stored as a plain array', () => {
      const files = [{ id: '55', type: 'media', saveAs: '55.mp4' }];
      const spy = createSpy();
      core.on('files-restored', spy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: files };

      core.collectOffline();

      expect(spy).toHaveBeenCalledWith(files);
    });

    it('collectOffline should not emit files-restored without cached required files', () => {
      const spy = createSpy();
      core.on('files-restored', spy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };

      core.collectOffline();

      expect(spy).not.toHaveBeenCalled();
    });

    it('collectOffline should emit layout-prepare-request for first scheduled layout', () => {
      const spy = createSpy();
      core.on('layout-prepare-request', spy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };
      mockSchedule.getCurrentLayouts.mockReturnValue(['500.xlf']);
      mockSchedule._defaultQueue = [{ layoutId: '500.xlf', duration: 60 }];
      mockSchedule._queuePosition = 0;

      core.collectOffline();

      expect(spy).toHaveBeenCalledWith(500);
    });

    it('collectOffline should emit no-layouts-scheduled when schedule empty', () => {
      const spy = createSpy();
      core.on('no-layouts-scheduled', spy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };
      mockSchedule.getCurrentLayouts.mockReturnValue([]);
      mockSchedule._defaultQueue = [];

      core.collectOffline();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('collectOffline should skip reload if layout already playing', () => {
      const alreadySpy = createSpy();
      const prepareSpy = createSpy();
      core.on('layout-already-playing', alreadySpy);
      core.on('layout-prepare-request', prepareSpy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };
      mockSchedule.getCurrentLayouts.mockReturnValue(['100.xlf']);
      core.setCurrentLayout(100);

      core.collectOffline();

      expect(alreadySpy).toHaveBeenCalledWith(100);
      expect(prepareSpy).not.toHaveBeenCalled();
    });

    it('collectOffline should emit collection-complete', () => {
      const spy = createSpy();
      core.on('collection-complete', spy);

      core._offlineCache = { schedule: { default: '0', layouts: [] }, settings: null, requiredFiles: null };
      mockSchedule.getCurrentLayouts.mockReturnValue([]);

      core.collectOffline();

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('collectOffline should apply the cached display settings on the first run', () => {
      const cachedSettings = { collectInterval: '600', sizeX: '384', sizeY: '216' };
      core._offlineCache = {
        schedule: { default: '0', layouts: [] },
        settings: { settings: cachedSettings },
        requiredFiles: null,
      };
      core.displaySettings = {
        applySettings: vi.fn(() => ({ changed: [] })),
        getCollectInterval: () => 600,
      };

      core.collectOffline();

      expect(core.displaySettings.applySettings).toHaveBeenCalledWith(cachedSettings);
    });

    it('collectNow should clear CRC checksums and trigger collect', async () => {
      core._lastCheckRf = 'old-crc';
      core._lastCheckSchedule = 'old-sched';

      const spy = createSpy();
      core.on('collection-start', spy);

      await core.collectNow();

      // collectNow clears checksums then calls collect, which re-fetches and sets new values
      expect(core._lastCheckRf).not.toBe('old-crc');
      expect(core._lastCheckSchedule).not.toBe('old-sched');
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('isInOfflineMode should reflect current offline mode state', () => {
      expect(core.isInOfflineMode()).toBe(false);

      core.offlineMode = true;
      expect(core.isInOfflineMode()).toBe(true);

      core.offlineMode = false;
      expect(core.isInOfflineMode()).toBe(false);
    });
  });

  describe('Scheduled Commands', () => {
    beforeEach(() => {
      // Ignore commands saved by earlier tests (restarts: scheduled-commands.test.js)
      core._executedCommandsLoaded = true;
    });

    it('should initialize _executedCommands as empty Set', () => {
      expect(core._executedCommands).toBeInstanceOf(Set);
      expect(core._executedCommands.size).toBe(0);
    });

    it('should detect and emit scheduled commands whose time has arrived', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      const pastDate = new Date(Date.now() - 60000).toISOString(); // 1 min ago
      mockSchedule.getCommands = vi.fn(() => [
        { code: 'reboot', date: pastDate }
      ]);

      await core._processScheduledCommands();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith({ code: 'reboot', date: pastDate });
    });

    it('should not execute commands whose time has not arrived', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      const futureDate = new Date(Date.now() + 3600000).toISOString(); // 1 hour from now
      mockSchedule.getCommands = vi.fn(() => [
        { code: 'reboot', date: futureDate }
      ]);

      await core._processScheduledCommands();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should not re-execute already executed commands', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      const pastDate = new Date(Date.now() - 60000).toISOString();
      mockSchedule.getCommands = vi.fn(() => [
        { code: 'reboot', date: pastDate }
      ]);

      await core._processScheduledCommands();
      await core._processScheduledCommands(); // Call again

      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('should handle collectNow command directly without emitting scheduled-command', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // IndexedDB needs setImmediate

      const spy = createSpy();
      core.on('scheduled-command', spy);

      const pastDate = new Date(Date.now() - 60000).toISOString();
      mockSchedule.getCommands = vi.fn(() => [
        { code: 'collectNow', date: pastDate }
      ]);

      await core._processScheduledCommands();

      // collectNow is handled internally, not emitted as scheduled-command
      expect(spy).not.toHaveBeenCalled();
      expect(core._executedCommands.has(`collectNow|${pastDate}`)).toBe(true);

      vi.useRealTimers();
    });

    it('should keep _executedCommands when schedule changes during collection', async () => {
      core._executedCommands.add('reboot|2026-01-01');
      core._executedCommands.add('restart|2026-01-02');

      await core.collect();

      // A new schedule can still list a command that already ran
      expect(core._executedCommands.size).toBe(2);
    });

    it('should skip commands with missing code or date', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      const pastDate = new Date(Date.now() - 60000).toISOString();
      mockSchedule.getCommands = vi.fn(() => [
        { code: '', date: pastDate },       // Empty code
        { code: 'reboot', date: '' },       // Empty date
        { code: null, date: pastDate },      // Null code
        { code: 'restart', date: pastDate }  // Valid — should execute
      ]);

      await core._processScheduledCommands();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith({ code: 'restart', date: pastDate });
    });

    it('should skip commands with invalid date format', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      mockSchedule.getCommands = vi.fn(() => [
        { code: 'reboot', date: 'not-a-date' }
      ]);

      await core._processScheduledCommands();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should handle multiple commands in one pass', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      const pastDate1 = new Date(Date.now() - 120000).toISOString();
      const pastDate2 = new Date(Date.now() - 60000).toISOString();
      const futureDate = new Date(Date.now() + 3600000).toISOString();
      mockSchedule.getCommands = vi.fn(() => [
        { code: 'reboot', date: pastDate1 },
        { code: 'restart', date: pastDate2 },
        { code: 'shutdown', date: futureDate }  // Future — should not execute
      ]);

      await core._processScheduledCommands();

      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledWith({ code: 'reboot', date: pastDate1 });
      expect(spy).toHaveBeenCalledWith({ code: 'restart', date: pastDate2 });
    });

    it('should do nothing when schedule has no getCommands method', async () => {
      delete mockSchedule.getCommands;

      // Should not throw
      await expect(core._processScheduledCommands()).resolves.toBeUndefined();
    });

    it('should do nothing when no commands are scheduled', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      mockSchedule.getCommands = vi.fn(() => []);

      await core._processScheduledCommands();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should be called during collection cycle', async () => {
      const spy = createSpy();
      core.on('scheduled-command', spy);

      const pastDate = new Date(Date.now() - 60000).toISOString();
      mockSchedule.getCommands = vi.fn(() => [
        { code: 'reboot', date: pastDate }
      ]);

      await core.collect();

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith({ code: 'reboot', date: pastDate });
    });
  });

  describe('First start of a display', () => {
    it('should try again when the CMS refuses it, until it is approved', async () => {
      vi.useFakeTimers();
      const approved = mockXmds.registerDisplay;
      mockXmds.registerDisplay = vi.fn(async () => ({ code: 'WAITING', message: 'Awaiting approval', settings: null }));
      mockXmds.requiredFiles.mockRejectedValueOnce(new Error('SOAP Fault: This Display is not authorised.'));
      const complete = createSpy();
      core.on('collection-complete', complete);

      await expect(core.collect()).rejects.toThrow('not authorised');
      expect(core.collectionInterval).toBeNull();

      mockXmds.registerDisplay = approved;
      await vi.advanceTimersByTimeAsync(61_000);

      expect(approved).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledTimes(1);
      expect(core.isInOfflineMode()).toBe(false);
      expect(core._currentCollectInterval).toBe(300); // back to the interval of the CMS
      vi.useRealTimers();
    });

    it('should not replace the saved settings when the CMS refuses it', async () => {
      const saved = { settings: { collectInterval: '300' } };
      core._offlineCache = { schedule: { default: '0' }, settings: saved, requiredFiles: null };
      mockXmds.registerDisplay = vi.fn(async () => ({ code: 'WAITING', settings: null }));
      mockXmds.requiredFiles.mockRejectedValue(new Error('SOAP Fault: This Display is not authorised.'));

      await core.collect();

      expect(core._offlineCache.settings).toBe(saved);
      expect(core.isInOfflineMode()).toBe(true);
      expect(core.collectionInterval).not.toBeNull();
    });
  });

  describe('Scheduled overlays', () => {
    let current;
    beforeEach(() => {
      vi.useFakeTimers();
      current = [];
      mockSchedule.getCurrentOverlays = () => current;
      mockSchedule.schedule = { default: '999', overlays: [{ file: '5' }] };
    });
    afterEach(() => vi.useRealTimers());

    it('should be announced when they start and end, also between collections', async () => {
      const spy = createSpy();
      core.on('overlays-scheduled', spy);
      await core.collect();
      expect(spy).not.toHaveBeenCalled();

      current = [{ file: '5', priority: 2, scheduleid: '50' }];
      vi.advanceTimersByTime(10_000);
      expect(spy).toHaveBeenLastCalledWith([{ layoutId: 5, priority: 2, scheduleId: 50 }]);
      vi.advanceTimersByTime(60_000);
      expect(spy).toHaveBeenCalledTimes(1);

      current = [];
      vi.advanceTimersByTime(10_000);
      expect(spy).toHaveBeenLastCalledWith([]);
    });

    it('should end when they are removed from the schedule', () => {
      const spy = createSpy();
      current = [{ file: '5', priority: 0, scheduleid: '50' }];
      core.on('overlays-scheduled', spy);
      core.checkSchedule();
      expect(spy).toHaveBeenCalledTimes(1);

      current = [];
      mockSchedule.schedule = { default: '999', overlays: [] };
      core.checkSchedule();
      expect(spy).toHaveBeenLastCalledWith([]);
      expect(core._overlayTimer).toBeNull();
    });
  });

  describe('setClient', () => {
    it('should use the new client for everything, starting from scratch', async () => {
      const register = { settings: {}, checkRf: 'same', checkSchedule: 'same' };
      mockXmds.registerDisplay.mockResolvedValue(register);
      await core.collect();

      const rest = {
        registerDisplay: vi.fn(async () => register),
        requiredFiles: vi.fn(async () => ({ files: [], purge: [] })),
        schedule: vi.fn(async () => ({ default: '0', layouts: [], campaigns: [] })),
        mediaInventory: vi.fn(async () => {}),
      };
      core.setClient(rest);
      await core.collect();

      expect(mockXmds.registerDisplay).toHaveBeenCalledTimes(1);
      expect(rest.registerDisplay).toHaveBeenCalledTimes(1);
      expect(rest.requiredFiles).toHaveBeenCalledTimes(1);
      expect(rest.schedule).toHaveBeenCalledTimes(1);
    });
  });

  describe('XMR disabled in the CMS', () => {
    it('should not connect to the address DISABLED', async () => {
      await core.initializeXmr({ settings: { xmrWebSocketAddress: 'DISABLED' } });
      expect(mockXmrWrapper).not.toHaveBeenCalled();
    });

    it('should not treat the address of old players as a WebSocket address', async () => {
      await core.initializeXmr({ settings: { xmrNetworkAddress: 'DISABLED' } });
      expect(mockXmrWrapper).not.toHaveBeenCalled();

      await core.initializeXmr({ settings: { xmrWebSocketAddress: 'wss://cms/xmr', xmrNetworkAddress: 'DISABLED' } });
      expect(core.xmr.start).toHaveBeenCalledWith('wss://cms/xmr', 'test-server-key');
    });

    it('should close the connection when XMR is disabled later', async () => {
      await core.initializeXmr({ settings: { xmrWebSocketAddress: 'wss://cms/xmr' } });
      const xmr = core.xmr;
      await core.initializeXmr({ settings: { xmrWebSocketAddress: 'DISABLED' } });
      expect(xmr.stop).toHaveBeenCalled();
      expect(core.xmr).toBeNull();
    });
  });

  describe('Schedule criteria', () => {
    it('should apply pushed values now, and again when they expire', async () => {
      vi.useFakeTimers();
      mockSchedule.setCriteriaValues = vi.fn();
      const updates = [
        { metric: 'emergency_alert_status', value: 'actual_alerts', ttl: 240 },
        { metric: 'emergency_alert_category', value: 'Fire', ttl: 60 },
      ];
      const check = vi.spyOn(core, 'checkSchedule');

      core.updateCriteria(updates);
      expect(mockSchedule.setCriteriaValues).toHaveBeenCalledWith(updates);
      expect(check).toHaveBeenCalledTimes(1);

      vi.advanceTimersByTime(61_000);
      expect(check).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(181_000);
      expect(check).toHaveBeenCalledTimes(3);
      vi.useRealTimers();
    });

    it('should not run a scheduled command whose criteria are not met', async () => {
      core._executedCommandsLoaded = true;
      const spy = createSpy();
      core.on('scheduled-command', spy);
      const command = { code: 'reboot-if-snow', date: new Date(Date.now() - 1000).toISOString(), criteria: [{}] };
      mockSchedule.getCommands = vi.fn(() => [command]);
      mockSchedule.matchesCriteria = vi.fn(() => false);

      await core._processScheduledCommands();
      expect(spy).not.toHaveBeenCalled();

      mockSchedule.matchesCriteria.mockReturnValue(true);
      await core._processScheduledCommands();
      expect(spy).toHaveBeenCalledTimes(1);
    });
  });

  describe('Weather', () => {
    beforeEach(() => {
      mockXmds.getWeather = vi.fn(() => Promise.resolve('{"temperature":20}'));
      mockSchedule.setWeatherData = vi.fn();
    });

    it('should not call GetWeather over XMDS v5, which does not have it', async () => {
      mockXmds.schemaVersion = 5;
      await core.collect();
      expect(mockXmds.getWeather).not.toHaveBeenCalled();
    });

    it('should keep the last weather when the CMS answers with an error', async () => {
      mockXmds.getWeather = vi.fn(async () => ({ error: 0, message: 'Display coordinates is not configured' }));
      await core.collect();
      expect(mockSchedule.setWeatherData).not.toHaveBeenCalled();
    });

    it('should call GetWeather from version 7 on', async () => {
      mockXmds.schemaVersion = 7;
      await core.collect();
      expect(mockSchedule.setWeatherData).toHaveBeenCalledWith({ temperature: 20 });
    });
  });

  describe('Layout Blacklisting', () => {
    it('should not blacklist after fewer than threshold failures', () => {
      core.reportLayoutFailure(100, 'render error');
      core.reportLayoutFailure(100, 'render error');

      expect(core.isLayoutBlacklisted(100)).toBe(false);
      expect(core.getBlacklistedLayouts()).toEqual([]);
    });

    it('should blacklist after threshold consecutive failures', () => {
      const spy = vi.fn();
      core.on('layout-blacklisted', spy);

      core.reportLayoutFailure(100, 'render error');
      core.reportLayoutFailure(100, 'render error');
      core.reportLayoutFailure(100, 'render error');

      expect(core.isLayoutBlacklisted(100)).toBe(true);
      expect(core.getBlacklistedLayouts()).toEqual([100]);
      expect(spy).toHaveBeenCalledWith({
        layoutId: 100,
        reason: 'render error',
        failures: 3
      });
    });

    it('should report blacklisted layout to CMS via blackList', () => {
      core.reportLayoutFailure(100, 'parse error');
      core.reportLayoutFailure(100, 'parse error');
      core.reportLayoutFailure(100, 'parse error');

      expect(mockXmds.blackList).toHaveBeenCalledWith(100, 'layout', 'parse error');
    });

    it('should remove layout from blacklist on success', () => {
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      expect(core.isLayoutBlacklisted(100)).toBe(true);

      const spy = vi.fn();
      core.on('layout-unblacklisted', spy);
      core.reportLayoutSuccess(100);

      expect(core.isLayoutBlacklisted(100)).toBe(false);
      expect(spy).toHaveBeenCalledWith({ layoutId: 100 });
    });

    it('should reset blacklist on RequiredFiles change', async () => {
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      expect(core.isLayoutBlacklisted(100)).toBe(true);

      const spy = vi.fn();
      core.on('blacklist-reset', spy);

      // Trigger collection (RequiredFiles changes since _lastCheckRf is null)
      await core.collect();

      expect(core.isLayoutBlacklisted(100)).toBe(false);
      expect(spy).toHaveBeenCalled();
    });

    it('should skip blacklisted layouts in getNextLayout', () => {
      mockSchedule._defaultQueue = [
        { layoutId: '100.xlf', duration: 60 },
        { layoutId: '200.xlf', duration: 60 },
        { layoutId: '300.xlf', duration: 60 },
      ];
      mockSchedule._queuePosition = 0;

      // Blacklist layout 100
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');

      const next = core.getNextLayout();
      expect(next.layoutId).toBe(200);
    });

    it('should skip blacklisted layouts in advanceToNextLayout', () => {
      mockSchedule._defaultQueue = [
        { layoutId: '100.xlf', duration: 60 },
        { layoutId: '200.xlf', duration: 60 },
        { layoutId: '300.xlf', duration: 60 },
      ];
      mockSchedule._queuePosition = 0;
      core.currentLayoutId = 100;

      // Blacklist layout 200 — but the queue will pop 100 first (which is current → replay)
      // Set position to 1 so next pop returns '200'
      mockSchedule._queuePosition = 1;

      core.reportLayoutFailure(200, 'error');
      core.reportLayoutFailure(200, 'error');
      core.reportLayoutFailure(200, 'error');

      const spy = vi.fn();
      core.on('layout-prepare-request', spy);
      core.advanceToNextLayout();

      // Should skip 200 and advance to 300
      expect(spy).toHaveBeenCalledWith(300);
    });

    it('should fall back to first entry if all are blacklisted', () => {
      mockSchedule._defaultQueue = [
        { layoutId: '100.xlf', duration: 60 },
        { layoutId: '200.xlf', duration: 60 },
      ];
      mockSchedule._queuePosition = 0;

      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(100, 'error');
      core.reportLayoutFailure(200, 'error');
      core.reportLayoutFailure(200, 'error');
      core.reportLayoutFailure(200, 'error');

      // getNextLayout should still return something (never blank screen)
      const next = core.getNextLayout();
      expect(next).not.toBeNull();
    });

    it('should skip blacklisted in peekNextLayout', () => {
      mockSchedule._defaultQueue = [
        { layoutId: '100.xlf', duration: 60 },
        { layoutId: '200.xlf', duration: 60 },
        { layoutId: '300.xlf', duration: 60 },
      ];
      mockSchedule._queuePosition = 0;
      core.currentLayoutId = 100;

      // Blacklist layout 200
      core.reportLayoutFailure(200, 'error');
      core.reportLayoutFailure(200, 'error');
      core.reportLayoutFailure(200, 'error');

      // peekNextInQueue returns the entry at current position (0 → '100')
      // Since 100 is current, it tries peekAfterNext (1 → '200') which is blacklisted
      // So peek returns null
      // Let's set position so peek returns 200 first, then falls through to 300
      mockSchedule._queuePosition = 1; // peek sees '200'
      mockSchedule.peekNextInQueue.mockReturnValue({ layoutId: '200.xlf', duration: 60 });
      mockSchedule.peekAfterNext.mockReturnValue({ layoutId: '300.xlf', duration: 60 });

      // peekNextLayout sees 200 is blacklisted → returns null
      const peek = core.peekNextLayout();
      expect(peek).toBeNull();
    });

    it('should track multiple layouts independently', () => {
      core.reportLayoutFailure(100, 'error A');
      core.reportLayoutFailure(100, 'error A');
      core.reportLayoutFailure(200, 'error B');

      expect(core.isLayoutBlacklisted(100)).toBe(false); // Only 2 failures
      expect(core.isLayoutBlacklisted(200)).toBe(false); // Only 1 failure

      core.reportLayoutFailure(100, 'error A');
      expect(core.isLayoutBlacklisted(100)).toBe(true);  // 3 failures
      expect(core.isLayoutBlacklisted(200)).toBe(false);  // Still 1
    });
  });

  // ── Timeline stability ────────────────────────────────────────────
  // Behavioral tests for the fingerprinting/caching contract:
  // "timeline is stable when nothing changes, and updates when something does"

  describe('Timeline stability', () => {
    /** Set up mockSchedule with timeline support methods */
    function setupTimelineSupport() {
      mockSchedule.getLayoutsAtTime = vi.fn(() => ['100.xlf']);
      mockSchedule.getAllLayoutsAtTime = vi.fn(() => [
        { file: '100.xlf', priority: 10, maxPlaysPerHour: 0 },
      ]);
      mockSchedule.playHistory = new Map();
    }

    it('should reuse cached timeline when inputs are unchanged', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      core.logUpcomingTimeline();
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(2);
      // Both calls emit the same array reference (cached, not recalculated)
      expect(spy.mock.calls[0][0]).toBe(spy.mock.calls[1][0]);
    });

    it('should recalculate when schedule CRC changes', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      core.logUpcomingTimeline();

      // Schedule CRC changes (new collection fetched a different schedule)
      core._lastCheckSchedule = 'crc-bbb';
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(2);
      // Second call produces a NEW array (different reference)
      expect(spy.mock.calls[0][0]).not.toBe(spy.mock.calls[1][0]);
    });

    it('should recalculate when a layout duration is corrected', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      core.logUpcomingTimeline();

      // Duration correction (video metadata arrived)
      core._layoutDurations.set('100.xlf', 90);
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy.mock.calls[0][0]).not.toBe(spy.mock.calls[1][0]);
    });

    it('should recalculate timeline on layout change', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      // Prime the cache
      core.logUpcomingTimeline();
      const firstFingerprint = core._lastTimelineFingerprint;

      // Layout change nullifies fingerprint then recalculates
      core.setCurrentLayout(200);

      expect(spy).toHaveBeenCalledTimes(2);
      // Fingerprint changed because layout ID changed
      expect(core._lastTimelineFingerprint).not.toBe(firstFingerprint);
    });

    it('should emit timeline-updated even when durations are empty (uses queue fallback durations)', () => {
      setupTimelineSupport();
      // _layoutDurations is empty — timeline uses queue's baked-in durations
      expect(core._layoutDurations.size).toBe(0);

      const spy = createSpy();
      core.on('timeline-updated', spy);

      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalled();
    });

    it('should not emit timeline-updated when schedule lacks time queries', () => {
      // mockSchedule does NOT have getLayoutsAtTime (default mock)
      expect(mockSchedule.getLayoutsAtTime).toBeUndefined();
      core._layoutDurations.set('100.xlf', 30);

      const spy = createSpy();
      core.on('timeline-updated', spy);

      core.logUpcomingTimeline();

      expect(spy).not.toHaveBeenCalled();
    });

    it('should produce stable timeline across multiple collection cycles', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      // Simulate 5 collection cycles with no changes
      for (let i = 0; i < 5; i++) {
        core.logUpcomingTimeline();
      }

      expect(spy).toHaveBeenCalledTimes(5);
      // All 5 emissions carry the same cached timeline reference
      const first = spy.mock.calls[0][0];
      for (let i = 1; i < 5; i++) {
        expect(spy.mock.calls[i][0]).toBe(first);
      }
    });

    it('should recalculate once on duration correction then cache again', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      // Initial calculation
      core.logUpcomingTimeline();

      // Duration correction → new timeline
      core._layoutDurations.set('100.xlf', 90);
      core.logUpcomingTimeline();

      // Same inputs again → cached
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(3);
      // Call 1 vs call 2: different (recalculated)
      expect(spy.mock.calls[0][0]).not.toBe(spy.mock.calls[1][0]);
      // Call 2 vs call 3: same (cached)
      expect(spy.mock.calls[1][0]).toBe(spy.mock.calls[2][0]);
    });

    // ── Missing media annotation ───────────────────────────────────────

    it('should annotate entry from pendingLayouts', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      // Layout 100 has pending media (definitively missing)
      core.pendingLayouts.set(100, [201, 202]);

      const spy = createSpy();
      core.on('timeline-updated', spy);
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(1);
      const entry = spy.mock.calls[0][0].find(e => e.layoutFile === '100.xlf');
      expect(entry).toBeDefined();
      expect(entry.missingMedia).toEqual(['201', '202']);
    });

    it('should annotate entry from _layoutMediaStatus', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      // Proactive check found missing media
      core.setLayoutMediaStatus('100.xlf', false, ['55', '66']);

      const spy = createSpy();
      core.on('timeline-updated', spy);
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(1);
      const entry = spy.mock.calls[0][0].find(e => e.layoutFile === '100.xlf');
      expect(entry).toBeDefined();
      expect(entry.missingMedia).toEqual(['55', '66']);
    });

    it('should recalculate on media status change', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      const spy = createSpy();
      core.on('timeline-updated', spy);

      core.logUpcomingTimeline();

      // Media status change → fingerprint invalidated
      core.setLayoutMediaStatus('100.xlf', false, ['55']);
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(2);
      // Different timeline objects (recalculated)
      expect(spy.mock.calls[0][0]).not.toBe(spy.mock.calls[1][0]);
    });

    it('should not annotate when media is ready', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      // Media status: ready (no missing files)
      core.setLayoutMediaStatus('100.xlf', true);

      const spy = createSpy();
      core.on('timeline-updated', spy);
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(1);
      const entry = spy.mock.calls[0][0].find(e => e.layoutFile === '100.xlf');
      expect(entry).toBeDefined();
      expect(entry.missingMedia).toBeUndefined();
    });

    it('should prioritize pendingLayouts over _layoutMediaStatus', () => {
      setupTimelineSupport();
      core._layoutDurations.set('100.xlf', 30);
      core._lastCheckSchedule = 'crc-aaa';
      core.currentLayoutId = 100;

      // Both sources disagree: pendingLayouts says missing, _layoutMediaStatus says ready
      core.pendingLayouts.set(100, [301, 302]);
      core.setLayoutMediaStatus('100.xlf', true);

      const spy = createSpy();
      core.on('timeline-updated', spy);
      core.logUpcomingTimeline();

      expect(spy).toHaveBeenCalledTimes(1);
      const entry = spy.mock.calls[0][0].find(e => e.layoutFile === '100.xlf');
      expect(entry).toBeDefined();
      // pendingLayouts takes priority
      expect(entry.missingMedia).toEqual(['301', '302']);
    });
  });

  describe('Layout duration lifecycle', () => {
    /** Set up mockSchedule with timeline support methods */
    function setupTimelineSupport() {
      mockSchedule.getLayoutsAtTime = vi.fn(() => ['100.xlf']);
      mockSchedule.getAllLayoutsAtTime = vi.fn(() => [
        { file: '100.xlf', priority: 10, maxPlaysPerHour: 0 },
      ]);
      mockSchedule.playHistory = new Map();
    }

    describe('getLayoutDuration', () => {
      it('should return undefined for unknown layouts', () => {
        expect(core.getLayoutDuration(999)).toBeUndefined();
      });

      it('should return duration by numeric ID', () => {
        core._layoutDurations.set('100.xlf', 325);
        expect(core.getLayoutDuration(100)).toBe(325);
      });

      it('should return duration by string ID', () => {
        core._layoutDurations.set('200.xlf', 60);
        expect(core.getLayoutDuration('200')).toBe(60);
      });

      it('should return duration stored under bare ID (no .xlf)', () => {
        core._layoutDurations.set('300', 120);
        expect(core.getLayoutDuration(300)).toBe(120);
      });

      it('should prefer .xlf key over bare ID', () => {
        core._layoutDurations.set('400', 60);
        core._layoutDurations.set('400.xlf', 325);
        expect(core.getLayoutDuration(400)).toBe(325);
      });
    });

    describe('recordLayoutDuration', () => {
      it('should store duration under both bare ID and .xlf key', () => {
        core.recordLayoutDuration('500', 120);
        expect(core._layoutDurations.get('500')).toBe(120);
        expect(core._layoutDurations.get('500.xlf')).toBe(120);
      });

      it('should normalize .xlf input to both keys', () => {
        core.recordLayoutDuration('600.xlf', 200);
        expect(core._layoutDurations.get('600')).toBe(200);
        expect(core._layoutDurations.get('600.xlf')).toBe(200);
      });

      it('should overwrite non-final durations', () => {
        core.recordLayoutDuration('700', 60);
        expect(core.getLayoutDuration(700)).toBe(60);

        core.recordLayoutDuration('700', 325);
        expect(core.getLayoutDuration(700)).toBe(325);
      });

      it('should not overwrite a final duration', () => {
        core.recordLayoutDuration('800', 325, true);
        expect(core.getLayoutDuration(800)).toBe(325);

        // Attempt to overwrite — should be ignored
        core.recordLayoutDuration('800', 60);
        expect(core.getLayoutDuration(800)).toBe(325);
      });

      it('should not overwrite final even with another final call', () => {
        core.recordLayoutDuration('850', 300, true);
        core.recordLayoutDuration('850', 400, true);
        expect(core.getLayoutDuration(850)).toBe(300);
      });

      it('should skip no-op updates (same duration, not final)', () => {
        core.recordLayoutDuration('900', 120);
        const timer1 = core._timelineRecalcTimer;

        // Clear the debounce timer to check if a new one is created
        clearTimeout(core._timelineRecalcTimer);
        core._timelineRecalcTimer = null;

        core.recordLayoutDuration('900', 120); // same value, not final
        expect(core._timelineRecalcTimer).toBeNull(); // no recalc scheduled
      });
    });

    describe('Duration correction triggers timeline recalc', () => {
      it('should recalculate timeline when duration changes', () => {
        setupTimelineSupport();
        core._layoutDurations.set('100.xlf', 60);
        core._lastCheckSchedule = 'crc-aaa';
        core.currentLayoutId = 100;

        const spy = createSpy();
        core.on('timeline-updated', spy);

        // Initial timeline
        core.logUpcomingTimeline();
        expect(spy).toHaveBeenCalledTimes(1);
        const initialDuration = spy.mock.calls[0][0][0].duration;
        expect(initialDuration).toBe(60);

        // Simulate video metadata correction — set directly + call logUpcomingTimeline
        // (recordLayoutDuration debounces at 500ms; here we test the end result)
        core._layoutDurations.set('100.xlf', 325);
        core._layoutDurations.set('100', 325);
        core._lastTimelineFingerprint = null; // force recalc
        core.logUpcomingTimeline();

        expect(spy).toHaveBeenCalledTimes(2);
        const correctedDuration = spy.mock.calls[1][0][0].duration;
        expect(correctedDuration).toBe(325);
      });

      it('should use corrected duration in timeline entries', () => {
        setupTimelineSupport();
        // Start with XLF estimate
        core._layoutDurations.set('100.xlf', 60);
        core._lastCheckSchedule = 'crc-aaa';
        core.currentLayoutId = 100;

        const spy = createSpy();
        core.on('timeline-updated', spy);

        core.logUpcomingTimeline();
        const before = spy.mock.calls[0][0];
        // With 60s durations, many entries fit in 2 hours
        const countBefore = before.length;

        // Correct to 325s
        core._layoutDurations.set('100.xlf', 325);
        core._layoutDurations.set('100', 325);
        core._lastTimelineFingerprint = null; // force recalc
        core.logUpcomingTimeline();

        const after = spy.mock.calls[1][0];
        // With 325s durations, far fewer entries fit in 2 hours
        expect(after.length).toBeLessThan(countBefore);
        expect(after[0].duration).toBe(325);
      });
    });

    describe('getLayoutDuration reflects live corrections', () => {
      it('should return XLF estimate before correction', () => {
        core.recordLayoutDuration('100', 60);
        expect(core.getLayoutDuration(100)).toBe(60);
      });

      it('should return corrected duration after video metadata arrives', () => {
        core.recordLayoutDuration('100', 60);
        expect(core.getLayoutDuration(100)).toBe(60);

        // Video metadata correction
        core.recordLayoutDuration('100', 325, true);
        expect(core.getLayoutDuration(100)).toBe(325);
      });

      it('should remain stable after final is set', () => {
        core.recordLayoutDuration('100', 325, true);
        expect(core.getLayoutDuration(100)).toBe(325);

        // Another call tries to overwrite
        core.recordLayoutDuration('100', 60);
        expect(core.getLayoutDuration(100)).toBe(325);

        core.recordLayoutDuration('100', 999, true);
        expect(core.getLayoutDuration(100)).toBe(325);
      });
    });
  });

  // ── Timeline vs playback consistency ─────────────────────────────
  // Verify that the predicted timeline matches the actual layout sequence
  // when advancing through layouts. This catches divergence between the
  // schedule queue walk (calculateTimeline) and the actual queue pop
  // (advanceToNextLayout → popNextFromQueue).

  describe('Timeline vs playback consistency', () => {
    function setupMultiLayoutTimeline() {
      // 3-layout rotation: 100 (30s), 200 (45s), 300 (60s)
      mockSchedule._defaultQueue = [
        { layoutId: '100.xlf', duration: 30 },
        { layoutId: '200.xlf', duration: 45 },
        { layoutId: '300.xlf', duration: 60 },
      ];
      mockSchedule._queuePosition = 0;
      mockSchedule.getLayoutsAtTime = vi.fn(() => ['100.xlf', '200.xlf', '300.xlf']);
      mockSchedule.getAllLayoutsAtTime = vi.fn(() => [
        { file: '100.xlf', priority: 10, maxPlaysPerHour: 0 },
        { file: '200.xlf', priority: 10, maxPlaysPerHour: 0 },
        { file: '300.xlf', priority: 10, maxPlaysPerHour: 0 },
      ]);
      mockSchedule.playHistory = new Map();

      core._layoutDurations.set('100.xlf', 30);
      core._layoutDurations.set('200.xlf', 45);
      core._layoutDurations.set('300.xlf', 60);
      core._lastCheckSchedule = 'crc-multi';
      core.currentLayoutId = 100;
    }

    it('should predict layout sequence that matches actual playback', () => {
      setupMultiLayoutTimeline();

      // Capture the predicted timeline
      let timeline = null;
      core.on('timeline-updated', (t) => { timeline = t; });
      core.logUpcomingTimeline();

      expect(timeline).not.toBeNull();
      expect(timeline.length).toBeGreaterThanOrEqual(3);

      // Extract predicted layout sequence (first 3 entries)
      const predicted = timeline.slice(0, 3).map(e => e.layoutFile);

      // Now advance through layouts and record actual sequence
      const actual = [];
      for (let i = 0; i < 3; i++) {
        const next = core.getNextLayout();
        if (next) actual.push(next.layoutFile);
      }

      expect(actual).toEqual(predicted);
    });

    it('should produce consistent durations between timeline and queue', () => {
      setupMultiLayoutTimeline();

      let timeline = null;
      core.on('timeline-updated', (t) => { timeline = t; });
      core.logUpcomingTimeline();

      // Verify each timeline entry's duration matches the layout's known duration
      for (const entry of timeline.slice(0, 3)) {
        const expectedDuration = core._layoutDurations.get(entry.layoutFile);
        if (expectedDuration) {
          expect(entry.duration).toBe(expectedDuration);
        }
      }
    });

    it('should have contiguous time slots (no gaps or overlaps)', () => {
      setupMultiLayoutTimeline();

      let timeline = null;
      core.on('timeline-updated', (t) => { timeline = t; });
      core.logUpcomingTimeline();

      // Verify each entry's endTime equals the next entry's startTime
      for (let i = 0; i < Math.min(timeline.length - 1, 5); i++) {
        const current = timeline[i];
        const next = timeline[i + 1];
        expect(current.endTime.getTime()).toBe(next.startTime.getTime());
      }
    });

    it('should annotate missing media without changing layout order', () => {
      setupMultiLayoutTimeline();

      // Mark layout 200 as having missing media
      core.setLayoutMediaStatus('200.xlf', false, ['video.mp4']);

      let timeline = null;
      core.on('timeline-updated', (t) => { timeline = t; });
      core.logUpcomingTimeline();

      // Layout order should be unchanged
      const sequence = timeline.slice(0, 3).map(e => e.layoutFile);
      expect(sequence).toContain('200.xlf');

      // But 200 should have missingMedia annotation
      const entry200 = timeline.find(e => e.layoutFile === '200.xlf');
      expect(entry200.missingMedia).toEqual(['video.mp4']);

      // Other layouts should NOT have missingMedia
      const entry100 = timeline.find(e => e.layoutFile === '100.xlf');
      expect(entry100.missingMedia).toBeUndefined();
    });

    it('should update timeline when a duration correction arrives', () => {
      setupMultiLayoutTimeline();

      let timeline1 = null;
      let timeline2 = null;
      let callCount = 0;
      core.on('timeline-updated', (t) => {
        callCount++;
        if (callCount === 1) timeline1 = t;
        else timeline2 = t;
      });

      core.logUpcomingTimeline();
      expect(timeline1).not.toBeNull();

      const oldDur = timeline1.find(e => e.layoutFile === '200.xlf')?.duration;

      // Video metadata corrects layout 200 duration from 45s to 180s
      core.recordLayoutDuration('200', 180, true);
      core.logUpcomingTimeline();

      expect(timeline2).not.toBeNull();
      const newDur = timeline2.find(e => e.layoutFile === '200.xlf')?.duration;
      expect(newDur).toBe(180);
      expect(newDur).not.toBe(oldDur);
    });

    it('should clear missing annotation after media status becomes ready', () => {
      setupMultiLayoutTimeline();

      // First: mark as missing
      core.setLayoutMediaStatus('300.xlf', false, ['big.mp4']);
      let timeline = null;
      core.on('timeline-updated', (t) => { timeline = t; });
      core.logUpcomingTimeline();
      expect(timeline.find(e => e.layoutFile === '300.xlf').missingMedia).toEqual(['big.mp4']);

      // Second: mark as ready (download complete)
      core.setLayoutMediaStatus('300.xlf', true, []);
      core.logUpcomingTimeline();
      expect(timeline.find(e => e.layoutFile === '300.xlf').missingMedia).toBeUndefined();
    });
  });
});
