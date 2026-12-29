// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { Config } from './config.js';

describe('hardware key backup', () => {
  beforeEach(() => localStorage.clear());

  it('brings the display identity back when localStorage is lost', async () => {
    const original = new Config();
    const { hardwareKey } = original.data;
    await vi.waitFor(async () => expect(await stored()).toBe(hardwareKey));

    localStorage.clear();
    const restarted = new Config();
    await vi.waitFor(() => expect(restarted.data.hardwareKey).toBe(hardwareKey));
    expect(JSON.parse(localStorage.getItem('xibo_global')).hardwareKey).toBe(hardwareKey);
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
