// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * SyncManager - Multi-display synchronization
 *
 * Coordinates layout transitions across multiple browser tabs/windows
 * (same machine via BroadcastChannel) or across devices on a LAN
 * (via WebSocket relay on the lead's proxy server).
 *
 * Protocol:
 *   Lead                              Follower(s)
 *   ────                              ──────────
 *   layout-change(layoutId, showAt)  →  receives, loads layout
 *                                    ←  layout-ready(layoutId, displayId)
 *   (waits for all followers ready)
 *   layout-show(layoutId)            →  shows layout simultaneously
 *
 * Heartbeat:
 *   All nodes broadcast heartbeat every 5s.
 *   Lead tracks active followers. If a follower goes silent for 15s,
 *   it's considered offline and excluded from ready-wait.
 *
 * Transport:
 *   Pluggable — BroadcastChannelTransport (same-machine) or
 *   WebSocketTransport (cross-device via relay). Selected automatically
 *   based on syncConfig.relayUrl.
 *
 * @module @xiboplayer/sync
 */

/**
 * @typedef {Object} SyncConfig
 * @property {string} syncGroup - "lead" or leader's LAN IP
 * @property {number} syncPublisherPort - TCP port (used for WebSocket relay URL)
 * @property {number} syncSwitchDelay - Delay in ms before showing new content
 * @property {number} syncVideoPauseDelay - Delay in ms before unpausing video
 * @property {boolean} isLead - Whether this display is the leader
 * @property {string} [relayUrl] - WebSocket relay URL for cross-device sync
 */

import { createLogger } from '@xiboplayer/utils';
import { BroadcastChannelTransport } from './bc-transport.js';
import { WebSocketTransport } from './ws-transport.js';

const HEARTBEAT_INTERVAL = 5000;   // Send heartbeat every 5s
const FOLLOWER_TIMEOUT = 15000;    // Consider follower offline after 15s silence
const READY_TIMEOUT = 10000;       // Max wait for followers to be ready

export class SyncManager {
  /**
   * @param {Object} options
   * @param {string} options.displayId - This display's unique hardware key
   * @param {SyncConfig} options.syncConfig - Sync configuration from RegisterDisplay
   * @param {Object} [options.transport] - Optional pre-built transport (for testing)
   * @param {Function} [options.onLayoutChange] - Called when lead requests layout change
   * @param {Function} [options.onLayoutShow] - Called when lead gives show signal
   * @param {Function} [options.onVideoStart] - Called when lead gives video start signal
   * @param {Function} [options.onStatsReport] - (Lead) Called when follower sends stats
   * @param {Function} [options.onLogsReport] - (Lead) Called when follower sends logs
   * @param {Function} [options.onStatsAck] - (Follower) Called when lead confirms stats submission
   * @param {Function} [options.onLogsAck] - (Follower) Called when lead confirms logs submission
   * @param {Function} [options.onSyncGroupChanged] - Called when the active sync group changes (bridge from layout tags)
   * @param {Function} [options.ownPreparation] - (Lead) Returns a promise: its own layout is ready
   */
  constructor(options) {
    this.displayId = options.displayId;
    this.syncConfig = options.syncConfig;
    this.isLead = options.syncConfig.isLead;
    this.switchDelay = options.syncConfig.syncSwitchDelay || 750;
    this.videoPauseDelay = options.syncConfig.syncVideoPauseDelay || 100;

    // Callbacks
    this.onLayoutChange = options.onLayoutChange || (() => {});
    this.onLayoutShow = options.onLayoutShow || (() => {});
    this.onVideoStart = options.onVideoStart || (() => {});
    this.onStatsReport = options.onStatsReport || null;
    this.onLogsReport = options.onLogsReport || null;
    this.onStatsAck = options.onStatsAck || null;
    this.onLogsAck = options.onLogsAck || null;
    this.onGroupUpdate = options.onGroupUpdate || null;
    this.onSyncGroupChanged = options.onSyncGroupChanged || null;
    this.ownPreparation = options.ownPreparation || null;

    // State
    this.transport = options.transport || null;
    this.followers = new Map();      // displayId → { lastSeen, ready }
    this._heartbeatTimer = null;
    this._cleanupTimer = null;
    this._readyResolve = null;       // Resolve function for current ready-wait
    this._pendingLayoutId = null;    // Layout we're waiting for readiness on
    this._started = false;

    // Logger with role prefix for clarity in multi-tab console
    this._log = createLogger(this.isLead ? 'Sync:LEAD' : 'Sync:FOLLOW');
  }

  /**
   * Start the sync manager — selects transport, begins heartbeats.
   */
  start() {
    if (this._started) return;
    this._started = true;

    // Select transport if none injected
    if (!this.transport) {
      if (this.syncConfig.relayUrl) {
        this.transport = new WebSocketTransport(this.syncConfig.relayUrl, {
          syncGroup: this.syncConfig.syncGroup,
          displayId: this.displayId,
          topology: this.syncConfig.topology,
          token: this.syncConfig.syncToken,
        });
      } else if (typeof BroadcastChannel !== 'undefined') {
        this.transport = new BroadcastChannelTransport();
      } else {
        this._log.warn('No transport available — sync disabled');
        return;
      }
    }

    this.transport.onMessage((msg) => this._handleMessage(msg));

    // Start heartbeat
    this._heartbeatTimer = setInterval(() => this._sendHeartbeat(), HEARTBEAT_INTERVAL);
    this._sendHeartbeat(); // Send initial heartbeat immediately

    // Lead: periodically clean up stale followers
    if (this.isLead) {
      this._cleanupTimer = setInterval(() => this._cleanupStaleFollowers(), HEARTBEAT_INTERVAL);
    }

    this._log.info('Started. DisplayId:', this.displayId,
      this.syncConfig.relayUrl ? `(relay: ${this.syncConfig.relayUrl})` : '(BroadcastChannel)');
  }

  /**
   * Stop the sync manager
   */
  stop() {
    if (!this._started) return;
    this._started = false;

    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    if (this._cleanupTimer) {
      clearInterval(this._cleanupTimer);
      this._cleanupTimer = null;
    }
    if (this.transport) {
      this.transport.close();
      this.transport = null;
    }

    this.followers.clear();
    this._log.info('Stopped');
  }

  /**
   * Change the active sync group at runtime.
   *
   * Design A bridge (see roadmap #236): the PWA calls this when it
   * observes `<tag>xp-sync-group:NAME</tag>` on the incoming layout.
   * Tears down the current transport, clears pending ready state,
   * updates `syncConfig.syncGroup`, and — if the manager was already
   * started — rebuilds the transport so the new group is joined.
   *
   * No-op when `groupName` matches the current group (avoids churn on
   * redundant layout tags).
   *
   * @param {string|null} groupName - Target sync group, or null to leave any group
   * @returns {boolean} true if the group actually changed, false otherwise
   * @fires SyncManager#syncgroup-changed via onSyncGroupChanged callback
   */
  setSyncGroup(groupName) {
    const normalized = groupName == null ? null : String(groupName);
    const current = this.syncConfig.syncGroup == null ? null : String(this.syncConfig.syncGroup);

    if (normalized === current) {
      this._log.debug(`setSyncGroup no-op (already ${current ?? '<none>'})`);
      return false;
    }

    this._log.info(`setSyncGroup: ${current ?? '<none>'} → ${normalized ?? '<none>'}`);

    const wasStarted = this._started;

    // Tear down transport + pending state so no cross-group messages leak.
    if (wasStarted) {
      this.stop();
    } else if (this.transport) {
      // Manager wasn't started (e.g. injected transport, never start()-ed)
      // but we still want a clean slate.
      try { this.transport.close(); } catch (_) { /* best-effort */ }
      this.transport = null;
    }

    // Update config. If the caller passed a fully-formed relay URL, we
    // intentionally do NOT touch it — start() will rebuild from the
    // updated syncGroup if the caller wants that (PWA does this in
    // main.ts via the SYNC_CONFIG event path). Here we just update the
    // group so a subsequent start() picks up the new value.
    this.syncConfig = { ...this.syncConfig, syncGroup: normalized };

    // Clear pending ready state (any in-flight layout-change is stale
    // now that the cohort has changed).
    this._pendingLayoutId = null;
    if (this._readyResolve) {
      // Drop the outstanding wait — the new group has no followers yet.
      this._readyResolve = null;
    }

    // Rebuild transport if we were running before.
    if (wasStarted) {
      this.start();
    }

    if (this.onSyncGroupChanged) {
      try {
        this.onSyncGroupChanged(normalized, current);
      } catch (e) {
        this._log.error('onSyncGroupChanged callback threw:', e);
      }
    }

    return true;
  }

  // ── Lead API ──────────────────────────────────────────────────────

  /**
   * [Lead only] Request all displays to change to a layout.
   * Waits for followers to report ready, then sends show signal.
   *
   * @param {string|number} layoutId - Layout to change to
   * @param {string|number} [scheduleId] - Schedule event it plays for: each display may have its own layout in it
   * @returns {Promise<void>} Resolves when show signal is sent
   */
  async requestLayoutChange(layoutId, scheduleId) {
    if (!this.isLead) {
      this._log.warn('requestLayoutChange called on follower — ignoring');
      return;
    }

    layoutId = String(layoutId);
    this._pendingLayoutId = layoutId;

    // Mark active followers as not-ready for this layout (skip stale ones)
    for (const [, follower] of this.followers) {
      if (Date.now() - follower.lastSeen > FOLLOWER_TIMEOUT) continue;
      follower.ready = false;
      follower.readyLayoutId = null;
    }

    const showAt = Date.now() + this.switchDelay;

    this._log.info(`Requesting layout change: ${layoutId} (show at ${new Date(showAt).toISOString()}, ${this.followers.size} followers)`);

    // Broadcast layout-change to all followers
    this._send({
      type: 'layout-change',
      layoutId,
      scheduleId,
      showAt,
      displayId: this.displayId,
    });

    // Wait for all active followers to report ready, and for this display (or timeout)
    const ownPreparation = this.ownPreparation && this._waitForOwnPreparation();
    if (this.followers.size > 0) {
      await this._waitForFollowersReady(layoutId);
    }
    if (ownPreparation) await ownPreparation;

    // Apply switch delay (remaining time from showAt)
    const remaining = showAt - Date.now();
    if (remaining > 0) {
      await new Promise(resolve => setTimeout(resolve, remaining));
    }

    // Send show signal
    this._log.info(`Sending layout-show: ${layoutId}`);
    this._send({
      type: 'layout-show',
      layoutId,
      scheduleId,
      displayId: this.displayId,
    });

    // Also trigger on self (lead shows too)
    this.onLayoutShow(layoutId);

    this._pendingLayoutId = null;
  }

  /**
   * [Lead only] Signal followers to start video playback.
   *
   * @param {string|number} layoutId - Layout containing the video
   * @param {string} regionId - Region with the video widget
   */
  async requestVideoStart(layoutId, regionId) {
    if (!this.isLead) return;

    // Wait videoPauseDelay before unpausing
    await new Promise(resolve => setTimeout(resolve, this.videoPauseDelay));

    this._send({
      type: 'video-start',
      layoutId: String(layoutId),
      regionId,
      displayId: this.displayId,
    });

    // Also trigger on self
    this.onVideoStart(String(layoutId), regionId);
  }

  // ── Follower API ──────────────────────────────────────────────────

  /**
   * [Follower only] Report that layout is loaded and ready to show.
   * Called by platform layer after layout content is prepared.
   *
   * @param {string|number} layoutId - Layout that is ready
   */
  reportReady(layoutId) {
    layoutId = String(layoutId);

    this._log.info(`Reporting ready for layout ${layoutId}`);

    this._send({
      type: 'layout-ready',
      layoutId,
      displayId: this.displayId,
    });
  }

  /**
   * [Follower only] Delegate stats submission to the lead.
   * Lead will submit on our behalf and send a stats-ack when done.
   *
   * @param {string} statsXml - Formatted stats XML to submit
   */
  reportStats(statsXml) {
    if (this.isLead) return;

    this._log.info('Delegating stats to lead');
    this._send({
      type: 'stats-report',
      displayId: this.displayId,
      statsXml,
    });
  }

  /**
   * [Follower only] Delegate logs submission to the lead.
   * Lead will submit on our behalf and send a logs-ack when done.
   *
   * @param {string} logsXml - Formatted logs XML to submit
   */
  reportLogs(logsXml) {
    if (this.isLead) return;

    this._log.info('Delegating logs to lead');
    this._send({
      type: 'logs-report',
      displayId: this.displayId,
      logsXml,
    });
  }

  // ── Message handling ──────────────────────────────────────────────

  /** @private */
  _handleMessage(msg) {
    // Relay-originated messages (no displayId)
    if (msg.type === 'group-update') {
      this._log.info(`Group update: ${msg.totalDisplays} displays`);
      if (this.onGroupUpdate) {
        this.onGroupUpdate(msg.totalDisplays, msg.topology || {});
      }
      return;
    }

    // Ignore our own messages
    if (msg.displayId === this.displayId) return;

    switch (msg.type) {
      case 'heartbeat':
        this._handleHeartbeat(msg);
        break;

      case 'layout-change':
        // Follower: lead is requesting a layout change
        if (!this.isLead) {
          this._log.info(`Layout change requested: ${msg.layoutId}`);
          this.onLayoutChange(msg.layoutId, msg.showAt, msg.scheduleId);
        }
        break;

      case 'layout-ready':
        // Lead: follower reports ready
        if (this.isLead) {
          this._handleFollowerReady(msg);
        }
        break;

      case 'layout-show':
        // Follower: lead says show now
        if (!this.isLead) {
          this._log.info(`Layout show signal: ${msg.layoutId}`);
          this.onLayoutShow(msg.layoutId, msg.scheduleId);
        }
        break;

      case 'video-start':
        // Follower: lead says start video
        if (!this.isLead) {
          this._log.info(`Video start signal: ${msg.layoutId} region ${msg.regionId}`);
          this.onVideoStart(msg.layoutId, msg.regionId);
        }
        break;

      case 'stats-report':
        // Lead: follower is delegating stats submission
        if (this.isLead && this.onStatsReport) {
          const statsAck = () => this._send({ type: 'stats-ack', displayId: this.displayId, targetDisplayId: msg.displayId });
          this.onStatsReport(msg.displayId, msg.statsXml, statsAck);
        }
        break;

      case 'logs-report':
        // Lead: follower is delegating logs submission
        if (this.isLead && this.onLogsReport) {
          const logsAck = () => this._send({ type: 'logs-ack', displayId: this.displayId, targetDisplayId: msg.displayId });
          this.onLogsReport(msg.displayId, msg.logsXml, logsAck);
        }
        break;

      case 'stats-ack':
        // Follower: lead confirmed stats were submitted for us
        if (!this.isLead && msg.targetDisplayId === this.displayId && this.onStatsAck) {
          this._log.info('Stats acknowledged by lead');
          this.onStatsAck(msg.targetDisplayId);
        }
        break;

      case 'logs-ack':
        // Follower: lead confirmed logs were submitted for us
        if (!this.isLead && msg.targetDisplayId === this.displayId && this.onLogsAck) {
          this._log.info('Logs acknowledged by lead');
          this.onLogsAck(msg.targetDisplayId);
        }
        break;

      default:
        this._log.warn('Unknown message type:', msg.type);
    }
  }

  /** @private */
  _handleHeartbeat(msg) {
    const existing = this.followers.get(msg.displayId);
    if (existing) {
      existing.lastSeen = Date.now();
    } else {
      // New follower discovered
      this.followers.set(msg.displayId, {
        lastSeen: Date.now(),
        ready: false,
        readyLayoutId: null,
        role: msg.role || 'unknown',
      });
      this._log.info(`Follower joined: ${msg.displayId} (${this.followers.size} total)`);
    }
  }

  /** @private */
  _handleFollowerReady(msg) {
    const follower = this.followers.get(msg.displayId);
    if (!follower) {
      // Late joiner — register them
      this.followers.set(msg.displayId, {
        lastSeen: Date.now(),
        ready: true,
        readyLayoutId: msg.layoutId,
      });
    } else {
      follower.ready = true;
      follower.readyLayoutId = msg.layoutId;
      follower.lastSeen = Date.now();
    }

    this._log.info(`Follower ${msg.displayId} ready for layout ${msg.layoutId}`);

    // Check if all followers are now ready
    if (this._pendingLayoutId === msg.layoutId && this._readyResolve) {
      if (this._allFollowersReady(msg.layoutId)) {
        this._log.info('All followers ready');
        this._readyResolve();
        this._readyResolve = null;
      }
    }
  }

  /** @private */
  _allFollowersReady(layoutId) {
    for (const [, follower] of this.followers) {
      // Skip stale followers
      if (Date.now() - follower.lastSeen > FOLLOWER_TIMEOUT) continue;
      if (!follower.ready || follower.readyLayoutId !== layoutId) {
        return false;
      }
    }
    return true;
  }

  /** @private */
  _waitForFollowersReady(layoutId) {
    return new Promise((resolve) => {
      // Already all ready?
      if (this._allFollowersReady(layoutId)) {
        resolve();
        return;
      }

      this._readyResolve = resolve;

      // Timeout: don't wait forever for unresponsive followers
      setTimeout(() => {
        if (this._readyResolve === resolve) {
          const notReady = [];
          for (const [id, f] of this.followers) {
            if (!f.ready || f.readyLayoutId !== layoutId) {
              notReady.push(id);
            }
          }
          this._log.warn(`Ready timeout — proceeding without: ${notReady.join(', ')}`);
          this._readyResolve = null;
          resolve();
        }
      }, READY_TIMEOUT);
    });
  }

  /** @private */
  async _waitForOwnPreparation() {
    let timer;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, READY_TIMEOUT); });
    await Promise.race([this.ownPreparation(), timeout]).catch(() => {}); // the others go on
    clearTimeout(timer);
  }

  // ── Heartbeat & cleanup ───────────────────────────────────────────

  /** @private */
  _sendHeartbeat() {
    this._send({
      type: 'heartbeat',
      displayId: this.displayId,
      role: this.isLead ? 'lead' : 'follower',
      timestamp: Date.now(),
    });
  }

  /** @private */
  _cleanupStaleFollowers() {
    const now = Date.now();
    for (const [id, follower] of this.followers) {
      if (now - follower.lastSeen > FOLLOWER_TIMEOUT) {
        this._log.info(`Removing stale follower: ${id} (last seen ${Math.round((now - follower.lastSeen) / 1000)}s ago)`);
        this.followers.delete(id);
      }
    }
  }

  /** @private */
  _send(msg) {
    if (!this.transport) return;
    try {
      this.transport.send(msg);
    } catch (e) {
      this._log.error('Failed to send:', e);
    }
  }

  // ── Status ────────────────────────────────────────────────────────

  /**
   * Get current sync status
   * @returns {Object}
   */
  getStatus() {
    return {
      started: this._started,
      isLead: this.isLead,
      displayId: this.displayId,
      followers: this.followers.size,
      pendingLayoutId: this._pendingLayoutId,
      transport: this.syncConfig.relayUrl ? 'websocket' : 'broadcast-channel',
      followerDetails: Array.from(this.followers.entries()).map(([id, f]) => ({
        displayId: id,
        lastSeen: f.lastSeen,
        ready: f.ready,
        readyLayoutId: f.readyLayoutId,
        stale: Date.now() - f.lastSeen > FOLLOWER_TIMEOUT,
      })),
    };
  }
}

export { BroadcastChannelTransport } from './bc-transport.js';
export { WebSocketTransport } from './ws-transport.js';
export { computeStagger } from './choreography.js';
