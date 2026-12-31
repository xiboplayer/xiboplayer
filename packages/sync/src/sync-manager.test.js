// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * SyncManager unit tests
 *
 * Tests multi-display sync coordination via pluggable transports.
 * Uses a simple BroadcastChannel mock for the default transport path
 * and a mock transport for the transport-injection path.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SyncManager, BroadcastChannelTransport, WebSocketTransport } from './sync-manager.js';

// ── BroadcastChannel mock ──────────────────────────────────────────
// Simulates same-origin message passing between instances

const channels = new Map(); // channelName → Set<{onmessage}>

class MockBroadcastChannel {
  constructor(name) {
    this.name = name;
    this.onmessage = null;
    this._closed = false;

    if (!channels.has(name)) {
      channels.set(name, new Set());
    }
    channels.get(name).add(this);
  }

  postMessage(data) {
    if (this._closed) return;
    const peers = channels.get(this.name);
    if (!peers) return;

    // Deliver to all OTHER instances on the same channel (not self)
    for (const peer of peers) {
      if (peer !== this && peer.onmessage && !peer._closed) {
        // Clone data to simulate structured clone
        peer.onmessage({ data: JSON.parse(JSON.stringify(data)) });
      }
    }
  }

  close() {
    this._closed = true;
    const peers = channels.get(this.name);
    if (peers) {
      peers.delete(this);
      if (peers.size === 0) channels.delete(this.name);
    }
  }
}

// Install mock globally
globalThis.BroadcastChannel = MockBroadcastChannel;

// ── Mock Transport (for transport-injection tests) ──────────────────
class MockTransport {
  constructor() {
    this._callback = null;
    this._sent = [];
    this._connected = true;
  }
  send(msg) { this._sent.push(msg); }
  onMessage(callback) { this._callback = callback; }
  close() { this._connected = false; }
  get connected() { return this._connected; }

  /** Simulate receiving a message from remote */
  _receive(msg) {
    if (this._callback) this._callback(msg);
  }
}

// ── Helper to flush microtasks ──────────────────────────────────────
const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));

describe('SyncManager', () => {
  let lead;
  let follower1;
  let follower2;

  const makeSyncConfig = (isLead) => ({
    syncGroup: isLead ? 'lead' : '192.168.1.100',
    syncPublisherPort: 9590,
    syncSwitchDelay: 50, // Short delays for tests
    syncVideoPauseDelay: 10,
    isLead,
  });

  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    channels.clear();
  });

  afterEach(() => {
    lead?.stop();
    follower1?.stop();
    follower2?.stop();
    vi.useRealTimers();
    channels.clear();
  });

  describe('Initialization', () => {
    it('should create lead SyncManager', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });

      expect(lead.isLead).toBe(true);
      expect(lead.displayId).toBe('pwa-lead');
    });

    it('should create follower SyncManager', () => {
      follower1 = new SyncManager({
        displayId: 'pwa-follower1',
        syncConfig: makeSyncConfig(false),
      });

      expect(follower1.isLead).toBe(false);
    });

    it('should start and open BroadcastChannel transport', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      lead.start();

      expect(lead.transport).not.toBeNull();
      expect(lead.transport).not.toBeNull();
      expect(lead.getStatus().started).toBe(true);
    });

    it('should stop and close transport', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      lead.start();
      lead.stop();

      expect(lead.transport).toBeNull();
      expect(lead.transport).toBeNull();
      expect(lead.getStatus().started).toBe(false);
    });
  });

  describe('Transport injection', () => {
    it('should use injected transport instead of BroadcastChannel', () => {
      const transport = new MockTransport();
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        transport,
      });
      lead.start();

      expect(lead.transport).toBe(transport);
      // Should have sent initial heartbeat
      expect(transport._sent.length).toBe(1);
      expect(transport._sent[0].type).toBe('heartbeat');
    });

    it('should handle messages from injected transport', () => {
      const onLayoutChange = vi.fn();
      const transport = new MockTransport();

      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        transport,
        onLayoutChange,
      });
      follower1.start();

      // Simulate a layout-change message from lead
      transport._receive({
        type: 'layout-change',
        layoutId: '42',
        showAt: Date.now() + 1000,
        displayId: 'pwa-lead',
      });

      expect(onLayoutChange).toHaveBeenCalledWith('42', expect.any(Number), undefined);
    });

    it('should report websocket transport type in status when relayUrl set', () => {
      const transport = new MockTransport();
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), relayUrl: 'ws://localhost:8765/sync' },
        transport,
      });
      lead.start();

      expect(lead.getStatus().transport).toBe('websocket');
    });

    it('should report broadcast-channel transport type by default', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      lead.start();

      expect(lead.getStatus().transport).toBe('broadcast-channel');
    });
  });

  describe('Heartbeat', () => {
    it('should discover followers via heartbeat', async () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
      });

      lead.start();
      follower1.start();

      // Initial heartbeat is sent on start()
      await tick();

      expect(lead.followers.size).toBe(1);
      expect(lead.followers.has('pwa-f1')).toBe(true);
    });

    it('should discover multiple followers', async () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
      });
      follower2 = new SyncManager({
        displayId: 'pwa-f2',
        syncConfig: makeSyncConfig(false),
      });

      lead.start();
      follower1.start();
      follower2.start();

      await tick();

      expect(lead.followers.size).toBe(2);
    });
  });

  describe('Layout Change Protocol', () => {
    it('should send layout-change to followers', async () => {
      const onLayoutChange = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onLayoutChange,
      });

      lead.start();
      follower1.start();
      await tick();

      // Lead requests layout change (don't await — follower will report ready)
      const changePromise = lead.requestLayoutChange('100');

      await tick();

      // Follower should receive layout-change callback
      expect(onLayoutChange).toHaveBeenCalledWith('100', expect.any(Number), undefined);

      // Simulate follower reporting ready
      follower1.reportReady('100');
      await tick();

      // Advance timers for switchDelay
      vi.advanceTimersByTime(100);
      await changePromise;
    });

    it('should send the schedule event with the change and the show signal', async () => {
      const onLayoutChange = vi.fn();
      const followerOnShow = vi.fn();
      lead = new SyncManager({ displayId: 'pwa-lead', syncConfig: makeSyncConfig(true) });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onLayoutChange,
        onLayoutShow: followerOnShow,
      });
      lead.start();
      follower1.start();
      await tick();

      const changePromise = lead.requestLayoutChange('100', 7);
      await tick();
      expect(onLayoutChange).toHaveBeenCalledWith('100', expect.any(Number), 7);

      follower1.reportReady('100');
      await tick();
      vi.advanceTimersByTime(100);
      await changePromise;
      expect(followerOnShow).toHaveBeenCalledWith('100', 7);
    });

    it('should call onLayoutShow on both lead and follower', async () => {
      const leadOnShow = vi.fn();
      const followerOnShow = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onLayoutShow: leadOnShow,
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onLayoutShow: followerOnShow,
        onLayoutChange: () => {
          // Immediately report ready when layout change is requested
          setTimeout(() => follower1.reportReady('100'), 5);
        },
      });

      lead.start();
      follower1.start();
      await tick();

      const changePromise = lead.requestLayoutChange('100');

      // Wait for follower to process and report ready
      vi.advanceTimersByTime(10);
      await tick();

      // Wait for switchDelay
      vi.advanceTimersByTime(100);
      await changePromise;

      expect(leadOnShow).toHaveBeenCalledWith('100');
      expect(followerOnShow).toHaveBeenCalledWith('100', undefined);
    });

    it('should proceed after timeout if follower is unresponsive', async () => {
      const leadOnShow = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onLayoutShow: leadOnShow,
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        // Follower does NOT report ready (simulates unresponsive)
        onLayoutChange: () => {},
      });

      lead.start();
      follower1.start();
      await tick();

      const changePromise = lead.requestLayoutChange('200');

      // Advance past ready timeout (10s) + switch delay
      vi.advanceTimersByTime(11000);
      await tick();
      await changePromise;

      // Lead should show anyway after timeout
      expect(leadOnShow).toHaveBeenCalledWith('200');
    });

    it('should proceed immediately with no followers', async () => {
      const leadOnShow = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onLayoutShow: leadOnShow,
      });

      lead.start();
      await tick();

      const changePromise = lead.requestLayoutChange('300');

      // Just switch delay, no follower waiting
      vi.advanceTimersByTime(100);
      await changePromise;

      expect(leadOnShow).toHaveBeenCalledWith('300');
    });

    describe('while the lead itself is not ready', () => {
      const change = async (ownPreparation) => {
        const shown = vi.fn();
        lead = new SyncManager({
          displayId: 'pwa-lead', syncConfig: makeSyncConfig(true), onLayoutShow: shown, ownPreparation,
        });
        follower1 = new SyncManager({
          displayId: 'pwa-f1', syncConfig: makeSyncConfig(false),
          onLayoutChange: (layoutId) => follower1.reportReady(layoutId),
        });
        lead.start();
        follower1.start();
        await tick();
        lead.requestLayoutChange('100');
        return shown;
      };

      it('should show the layout when the lead is ready', async () => {
        const shown = await change(() => new Promise(resolve => setTimeout(resolve, 3000)));
        await vi.advanceTimersByTimeAsync(2000);
        expect(shown).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1100);
        expect(shown).toHaveBeenCalledTimes(1);
      });

      it('should go on after the timeout', async () => {
        const shown = await change(() => new Promise(() => {}));
        await vi.advanceTimersByTimeAsync(9000);
        expect(shown).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1100);
        expect(shown).toHaveBeenCalledTimes(1);
      });

      it('should go on when the lead cannot prepare it', async () => {
        const shown = await change(() => Promise.reject(new Error('broken')));
        await vi.advanceTimersByTimeAsync(200);
        expect(shown).toHaveBeenCalledTimes(1);
      });
    });
  });

  describe('Video Start', () => {
    it('should send video-start signal to followers', async () => {
      const onVideoStart = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onVideoStart,
      });

      lead.start();
      follower1.start();
      await tick();

      const videoPromise = lead.requestVideoStart('100', 'region-1');

      // Wait for videoPauseDelay
      vi.advanceTimersByTime(20);
      await videoPromise;

      expect(onVideoStart).toHaveBeenCalledWith('100', 'region-1');
    });
  });

  describe('Status', () => {
    it('should report accurate status', async () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
      });

      lead.start();
      follower1.start();
      await tick();

      const status = lead.getStatus();
      expect(status.started).toBe(true);
      expect(status.isLead).toBe(true);
      expect(status.followers).toBe(1);
      expect(status.followerDetails).toHaveLength(1);
      expect(status.followerDetails[0].displayId).toBe('pwa-f1');
    });
  });

  describe('setSyncGroup (layout-tag bridge)', () => {
    it('returns false and no-ops when the group name matches the current group', () => {
      const onSyncGroupChanged = vi.fn();
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
        onSyncGroupChanged,
      });

      const changed = lead.setSyncGroup('lobby');

      expect(changed).toBe(false);
      expect(onSyncGroupChanged).not.toHaveBeenCalled();
      expect(lead.syncConfig.syncGroup).toBe('lobby');
    });

    it('returns true, updates syncConfig, and fires callback when group changes', () => {
      const onSyncGroupChanged = vi.fn();
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
        onSyncGroupChanged,
      });

      const changed = lead.setSyncGroup('atrium');

      expect(changed).toBe(true);
      expect(lead.syncConfig.syncGroup).toBe('atrium');
      expect(onSyncGroupChanged).toHaveBeenCalledWith('atrium', 'lobby');
    });

    it('tears down + rebuilds transport when started (BroadcastChannel fallback)', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
      });
      lead.start();
      expect(lead.getStatus().started).toBe(true);
      const transportBefore = lead.transport;

      const changed = lead.setSyncGroup('atrium');

      expect(changed).toBe(true);
      expect(lead.getStatus().started).toBe(true);
      // A fresh transport was built
      expect(lead.transport).not.toBe(transportBefore);
      expect(lead.syncConfig.syncGroup).toBe('atrium');
    });

    it('leaves manager stopped when it was not started', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
      });
      // Do NOT call start()
      const changed = lead.setSyncGroup('atrium');

      expect(changed).toBe(true);
      expect(lead.getStatus().started).toBe(false);
      expect(lead.syncConfig.syncGroup).toBe('atrium');
    });

    it('clears pending layout-change state on group change', () => {
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
      });
      lead.start();
      lead._pendingLayoutId = '42';
      lead._readyResolve = () => {};

      lead.setSyncGroup('atrium');

      expect(lead._pendingLayoutId).toBeNull();
      expect(lead._readyResolve).toBeNull();
    });

    it('accepts null to leave any group', () => {
      const onSyncGroupChanged = vi.fn();
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
        onSyncGroupChanged,
      });

      const changed = lead.setSyncGroup(null);

      expect(changed).toBe(true);
      expect(lead.syncConfig.syncGroup).toBeNull();
      expect(onSyncGroupChanged).toHaveBeenCalledWith(null, 'lobby');
    });

    it('swallows callback errors (does not break transport rebuild)', () => {
      const onSyncGroupChanged = vi.fn(() => { throw new Error('boom'); });
      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: { ...makeSyncConfig(true), syncGroup: 'lobby' },
        onSyncGroupChanged,
      });
      lead.start();

      expect(() => lead.setSyncGroup('atrium')).not.toThrow();
      expect(lead.syncConfig.syncGroup).toBe('atrium');
      expect(lead.getStatus().started).toBe(true);
    });
  });

  describe('Edge Cases', () => {
    it('follower should not process requestLayoutChange', async () => {
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
      });
      follower1.start();

      // Should not throw, just warn and return
      await follower1.requestLayoutChange('100');
    });

    it('should ignore own messages', async () => {
      const onLayoutChange = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onLayoutChange,
      });

      lead.start();
      await tick();

      // Lead should not receive its own heartbeat as a follower
      expect(lead.followers.size).toBe(0);
    });
  });

  describe('Stats/Logs Delegation', () => {
    it('follower receives stats-ack after lead calls ack()', () => {
      const onStatsAck = vi.fn();
      const onStatsReport = vi.fn((_id, _xml, ack) => ack());

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onStatsReport,
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onStatsAck,
      });
      lead.start();
      follower1.start();

      follower1.reportStats('<stats>test</stats>');

      expect(onStatsReport).toHaveBeenCalledWith(
        'pwa-f1',
        '<stats>test</stats>',
        expect.any(Function),
      );
      expect(onStatsAck).toHaveBeenCalledWith('pwa-f1');
    });

    it('no ack when lead does not call ack() (CMS failure)', () => {
      const onStatsAck = vi.fn();
      const onStatsReport = vi.fn((_id, _xml, _ack) => { /* no ack */ });

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onStatsReport,
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onStatsAck,
      });
      lead.start();
      follower1.start();

      follower1.reportStats('<stats>test</stats>');

      expect(onStatsReport).toHaveBeenCalled();
      expect(onStatsAck).not.toHaveBeenCalled();
    });

    it('lead ignores stats-report from itself (self-message guard)', () => {
      const onStatsReport = vi.fn();

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onStatsReport,
      });
      lead.start();

      // Simulate: lead sends a stats-report with its own displayId
      // The _handleMessage guard should reject it (msg.displayId === this.displayId)
      lead._send({
        type: 'stats-report',
        displayId: 'pwa-lead',
        statsXml: '<stats>self</stats>',
      });

      expect(onStatsReport).not.toHaveBeenCalled();
    });

    it('logs delegation works same as stats', () => {
      const onLogsAck = vi.fn();
      const onLogsReport = vi.fn((_id, _xml, ack) => ack());

      lead = new SyncManager({
        displayId: 'pwa-lead',
        syncConfig: makeSyncConfig(true),
        onLogsReport,
      });
      follower1 = new SyncManager({
        displayId: 'pwa-f1',
        syncConfig: makeSyncConfig(false),
        onLogsAck,
      });
      lead.start();
      follower1.start();

      follower1.reportLogs('<logs>test-logs</logs>');

      expect(onLogsReport).toHaveBeenCalledWith(
        'pwa-f1',
        '<logs>test-logs</logs>',
        expect.any(Function),
      );
      expect(onLogsAck).toHaveBeenCalledWith('pwa-f1');
    });
  });

  // ── Local sync config fallback ────────────────────────────────

  describe('local sync config fallback pattern', () => {
    // Tests the pattern used in main.ts: when CMS returns syncConfig: null
    // but config.data.sync is set, the player emits 'sync-config' on
    // register-complete. This tests the EventEmitter contract, not the DOM.

    it('should initialize SyncManager from local config when CMS provides no syncConfig', () => {
      // Simulate the pattern from main.ts:
      // core.on('register-complete') → if no CMS sync → emit 'sync-config' from local
      const { EventEmitter } = require('@xiboplayer/utils');
      const core = new EventEmitter();

      const localSyncConfig = {
        syncGroup: 'lobby',
        syncPublisherPort: 9590,
        syncSwitchDelay: 500,
        syncVideoPauseDelay: 100,
        isLead: false,
      };

      const syncConfigReceived = vi.fn();
      core.on('sync-config', syncConfigReceived);

      // Simulate the fallback listener (mirrors main.ts logic)
      core.on('register-complete', (regResult) => {
        if (!regResult.syncConfig && localSyncConfig) {
          core.emit('sync-config', localSyncConfig);
        }
      });

      // CMS returns no syncConfig
      core.emit('register-complete', { syncConfig: null, settings: {} });

      expect(syncConfigReceived).toHaveBeenCalledWith(localSyncConfig);
    });

    it('should NOT use local config when CMS provides syncConfig', () => {
      const { EventEmitter } = require('@xiboplayer/utils');
      const core = new EventEmitter();

      const localSyncConfig = { syncGroup: 'local', isLead: false };
      const cmsSyncConfig = { syncGroup: 'cms-group', isLead: true };

      const syncConfigReceived = vi.fn();
      core.on('sync-config', syncConfigReceived);

      // Fallback listener
      core.on('register-complete', (regResult) => {
        if (!regResult.syncConfig && localSyncConfig) {
          core.emit('sync-config', localSyncConfig);
        }
      });

      // CMS provides syncConfig — fallback should NOT fire
      core.emit('register-complete', { syncConfig: cmsSyncConfig, settings: {} });

      // The fallback listener should NOT have emitted sync-config
      expect(syncConfigReceived).not.toHaveBeenCalled();
    });

    it('should NOT emit sync-config when neither CMS nor local provides config', () => {
      const { EventEmitter } = require('@xiboplayer/utils');
      const core = new EventEmitter();

      const syncConfigReceived = vi.fn();
      core.on('sync-config', syncConfigReceived);

      // Fallback with null local config
      const localSyncConfig = null;
      core.on('register-complete', (regResult) => {
        if (!regResult.syncConfig && localSyncConfig) {
          core.emit('sync-config', localSyncConfig);
        }
      });

      core.emit('register-complete', { syncConfig: null, settings: {} });

      expect(syncConfigReceived).not.toHaveBeenCalled();
    });

    it('should create SyncManager with local config values', () => {
      const localConfig = {
        syncGroup: 'lobby',
        syncPublisherPort: 9590,
        syncSwitchDelay: 750,
        syncVideoPauseDelay: 100,
        isLead: true,
        topology: { x: 0, y: 0, orientation: 0 },
        choreography: 'wave-right',
        staggerMs: 150,
        gridCols: 2,
        gridRows: 2,
      };

      const transport = {
        send: vi.fn(),
        onMessage: vi.fn(),
        close: vi.fn(),
        connected: true,
      };

      const manager = new SyncManager({
        displayId: 'test-local',
        syncConfig: localConfig,
        transport,
      });

      expect(manager.displayId).toBe('test-local');
      expect(manager.isLead).toBe(true);
      expect(manager.syncConfig.topology).toEqual({ x: 0, y: 0, orientation: 0 });
      expect(manager.syncConfig.choreography).toBe('wave-right');
      manager.stop();
    });
  });
});
