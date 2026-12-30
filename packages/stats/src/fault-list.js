// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Active player faults, as the CMS expects them in ReportFaults (XMDS v6+, REST).
 *
 * Each report replaces the previous one: a new code raises an alert, a missing
 * code ends it. So the whole list is sent on each change, also when it is empty.
 *
 * @module @xiboplayer/stats/faults
 */

import { createLogger } from '@xiboplayer/utils';
import { formatDateTime } from './format-helpers.js';

const log = createLogger('Faults');

// The CMS stores numbers. 1000-5999 are the codes of other Xibo players;
// 9000 and up are ours.
const FAULT_CODES = {
  LAYOUT_LOAD_FAILED: 5000,
  layoutError: 5000,
  overlayError: 5000,
  widgetError: 5001,
  overlayWidgetError: 5001,
  COLLECTION_FAILED: 9001,
  COMMAND_FAILED: 9002,
};
const OTHER_FAULT = 9000;

// A fault that does not happen again for this long is over
const FAULT_TTL_MS = 60 * 60 * 1000;
// Expiry dates are rounded up to this, so a repeated fault is not sent each time
const EXPIRY_STEP_MS = FAULT_TTL_MS / 2;

/**
 * @param {string|number} code - Name of a fault, or a number given by a widget
 * @returns {number}
 */
export function faultCode(code) {
  return FAULT_CODES[code] ?? (parseInt(code, 10) || OTHER_FAULT);
}

export class FaultList {
  constructor() {
    this._faults = new Map();
    this._sent = null; // what the CMS has; unknown at first, it may keep faults of an earlier run
  }

  _key(code, { layoutId, regionId, widgetId } = {}) {
    return [code, layoutId, regionId, widgetId].join('|');
  }

  /**
   * @param {string|number} code
   * @param {string} reason
   * @param {{ layoutId?: number, regionId?: string, widgetId?: string }} [details]
   */
  add(code, reason, details = {}) {
    const key = this._key(code, details);
    const fault = this._faults.get(key) || { code: faultCode(code), reason, details, since: Date.now() };
    fault.lastSeen = Date.now();
    this._faults.set(key, fault);
  }

  /** The fault is over */
  clear(code, details) {
    this._faults.delete(this._key(code, details));
  }

  /**
   * Send the active faults if they changed since the last time.
   * @param {(json: string) => Promise<boolean>} reportFaults
   */
  async submit(reportFaults) {
    const now = Date.now();
    for (const [key, fault] of this._faults) {
      if (now - fault.lastSeen > FAULT_TTL_MS) this._faults.delete(key);
    }

    const json = JSON.stringify([...this._faults.values()].map(({ code, reason, details, since, lastSeen }) => ({
      code,
      reason,
      date: formatDateTime(since),
      expires: formatDateTime(Math.ceil((lastSeen + FAULT_TTL_MS) / EXPIRY_STEP_MS) * EXPIRY_STEP_MS),
      ...details,
    })));
    if (json === this._sent) return;

    try {
      if (await reportFaults(json)) this._sent = json;
    } catch (error) {
      log.debug('ReportFaults failed, will try again:', error?.message || error);
    }
  }
}
