// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * DataConnectorManager - Real-time data for widgets
 *
 * A data connector is a script written in the CMS for a data set. While its
 * event is scheduled, the player runs the script, which gets data from
 * anywhere and hands it over under a key, normally the id of the data set.
 * Widgets read it from the /realtime route of interactive control, and are
 * told when it changes.
 *
 * This class decides which connectors run and keeps their data. The platform
 * layer runs the scripts (see setRunner).
 *
 * Usage:
 *   const manager = new DataConnectorManager();
 *   manager.setRunner((connector, host) => startScript(connector, host)); // returns { stop() }
 *   manager.setConnectors(schedule.getDataConnectors());
 *   manager.on('data-changed', (dataKey) => { ... });
 *   manager.getData('42');
 */

import { EventEmitter, createLogger } from '@xiboplayer/utils';

const log = createLogger('DataConnector');

const MAX_DATA_LENGTH = 5 * 1024 * 1024; // characters, for one key
const MAX_KEYS = 100; // for one connector
const NOTIFY_MS = 1000; // widgets are told about a key at most this often
const CRITERIA_MS = 1000; // criteria are passed on at most this often

export class DataConnectorManager extends EventEmitter {
  constructor() {
    super();
    this.connectors = new Map(); // data set → { config, run }
    this.data = new Map(); // key → { value, dataSetId }
    this._run = null;
    this._notifyTimers = new Map(); // key → { timer, again }
    this._criteria = new Map(); // metric → { metric, value, ttl }
    this._criteriaTimer = null;
  }

  /**
   * @param {(connector: Object, host: Object) => { stop: () => void }} run - Runs the
   *   script of a connector. The host has setData(key, data), notify(key) and
   *   setCriteria(metric, value, ttl). setData throws if the data is refused.
   */
  setRunner(run) {
    this._run = run;
    for (const entry of this.connectors.values()) this._start(entry);
  }

  /**
   * Run these connectors, and stop the others.
   * @param {Array<{dataSetId: string, js: string, dataParams: string}>} connectors
   */
  setConnectors(connectors) {
    const wanted = new Map((connectors || [])
      .filter(c => c.dataSetId && c.js)
      .map(c => [String(c.dataSetId), c]));

    for (const [dataSetId, entry] of this.connectors) {
      if (wanted.has(dataSetId)) continue;
      log.info(`Data connector ${dataSetId} ended`);
      this._stop(entry);
      this.connectors.delete(dataSetId);
      this._dropData(dataSetId);
    }

    for (const [dataSetId, config] of wanted) {
      const entry = this.connectors.get(dataSetId);
      if (entry?.config.js === config.js && entry.config.dataParams === config.dataParams) continue;
      if (entry) this._stop(entry);
      const next = { config, run: null };
      this.connectors.set(dataSetId, next);
      this._start(next);
    }
  }

  /** The script of a connector was downloaded, for the first time or again */
  scriptChanged(js) {
    for (const entry of this.connectors.values()) {
      if (entry.config.js === js) this._restart(entry);
    }
  }

  /** Start all the scripts again. Their data stays until they replace it. */
  refreshAll() {
    for (const entry of this.connectors.values()) this._restart(entry);
  }

  /**
   * @param {string} dataKey
   * @returns {string|null} The data as text, or null if there is none
   */
  getData(dataKey) {
    return this.data.get(String(dataKey))?.value ?? null;
  }

  /** @returns {string[]} Keys that have data */
  getAvailableKeys() {
    return [...this.data.keys()];
  }

  cleanup() {
    for (const entry of this.connectors.values()) this._stop(entry);
    this.connectors.clear();
    this.data.clear();
    for (const { timer } of this._notifyTimers.values()) clearTimeout(timer);
    this._notifyTimers.clear();
    clearTimeout(this._criteriaTimer);
    this._criteriaTimer = null;
    this._criteria.clear();
    this.removeAllListeners();
  }

  _start(entry) {
    if (!this._run || entry.run) return;
    const { dataSetId, js } = entry.config;
    log.info(`Data connector ${dataSetId} started (${js})`);
    let active = true;
    const check = () => { if (!active) throw new Error('The data connector was stopped'); };
    const { stop } = this._run(entry.config, {
      setData: (key, data) => { check(); this._setData(String(dataSetId), key, data); },
      notify: (key) => { if (active) this._notify(String(key)); },
      setCriteria: (metric, value, ttl) => { if (active) this._setCriteria(metric, value, ttl); },
    });
    entry.run = { stop: () => { active = false; stop(); } };
  }

  _stop(entry) {
    entry.run?.stop();
    entry.run = null;
  }

  _restart(entry) {
    this._stop(entry);
    this._start(entry);
  }

  _setData(dataSetId, dataKey, data) {
    const key = String(dataKey ?? '');
    if (!key) throw new Error('Data needs a key');
    const value = typeof data === 'string' ? data : JSON.stringify(data ?? null);
    if (value.length > MAX_DATA_LENGTH) throw new Error('Data too large');
    if (this.data.get(key)?.dataSetId !== dataSetId) {
      const keys = [...this.data.values()].filter(d => d.dataSetId === dataSetId).length;
      if (keys >= MAX_KEYS) throw new Error('Too many keys');
    }
    this.data.set(key, { value, dataSetId });
  }

  _dropData(dataSetId) {
    for (const [key, data] of this.data) {
      if (data.dataSetId !== dataSetId) continue;
      this.data.delete(key);
      this._notify(key);
    }
  }

  /** Tell the widgets now, or a moment later if they were told just before */
  _notify(key) {
    const waiting = this._notifyTimers.get(key);
    if (waiting) {
      waiting.again = true;
      return;
    }
    const entry = { again: false };
    entry.timer = setTimeout(() => {
      this._notifyTimers.delete(key);
      if (entry.again) this._notify(key);
    }, NOTIFY_MS);
    this._notifyTimers.set(key, entry);
    this.emit('data-changed', key);
  }

  _setCriteria(metric, value, ttl) {
    if (!metric) return;
    this._criteria.set(metric, { metric, value, ttl });
    this._criteriaTimer ??= setTimeout(() => {
      this._criteriaTimer = null;
      const updates = [...this._criteria.values()];
      this._criteria.clear();
      this.emit('criteria', updates);
    }, CRITERIA_MS);
  }
}
