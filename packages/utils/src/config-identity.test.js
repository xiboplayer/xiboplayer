// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { Config, config } from './config.js';

describe('hardware key backup', () => {
  it('brings the display identity back when localStorage is lost', async () => {
    // The shared instance made this key at import and backs it up on its own
    const { hardwareKey } = config.data;
    await vi.waitFor(async () => expect(await stored()).toBe(hardwareKey));

    localStorage.clear();
    const restarted = new Config();
    await vi.waitFor(() => expect(restarted.data.hardwareKey).toBe(hardwareKey));
    expect(JSON.parse(localStorage.getItem('xibo_global')).hardwareKey).toBe(hardwareKey);
    expect(await stored()).toBe(hardwareKey);
  });
});

function stored() {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('xibo-hw-backup', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('keys');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const get = open.result.transaction('keys').objectStore('keys').get('hardwareKey');
      get.onsuccess = () => { open.result.close(); resolve(get.result); };
    };
  });
}
