// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// Slow, broken and full: what the local server does when a transfer goes wrong.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { ContentStore } from './content-store.js';
import { createProxyApp } from './proxy.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
const FILE = '/player/api/v2/media/file/9.mp4';
const KEY = FILE.slice(1);
let dir, cms, answer, server, base, store;

const listen = (s) => new Promise((resolve) => { s.listen(0, 'localhost', () => resolve(`http://localhost:${s.address().port}`)); });

beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-fail-'));
  cms = http.createServer((req, res) => answer(req, res));
  const cmsUrl = await listen(cms);
  server = http.createServer(createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig: { cmsUrl, cmsId: 't' }, downloadIdleMs: 300 }));
  base = await listen(server);
  store = new ContentStore(path.join(dir, 'cache/t/media'));
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of [server, cms]) { s.closeAllConnections(); s.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});
const get = async (url = FILE) => {
  const res = await realFetch(base + url, { signal: AbortSignal.timeout(3000) });
  return { status: res.status, body: await res.text() };
};

/** The client must learn that the transfer failed: an error status or a broken connection, in time. */
async function expectFailure(...args) {
  const result = await get(...args).catch((error) => ({ status: 599, error }));
  expect(result.error?.name).not.toBe('TimeoutError'); // that would be this test giving up
  expect(result.status).toBeGreaterThanOrEqual(500);
}

describe('slow downloads', () => {
  it('finish however long they take, as long as data arrives', async () => {
    answer = async (_req, res) => {
      res.writeHead(200, { 'Content-Length': 10 });
      for (let i = 0; i < 10; i++) {
        res.write('x');
        await new Promise((resolve) => { setTimeout(resolve, 100); });
      }
      res.end();
    };
    expect((await get()).body).toBe('x'.repeat(10));
    expect(store.has(KEY).exists).toBe(true);
  });

  it('are given up when no more data arrives', async () => {
    answer = (_req, res) => { res.writeHead(200, { 'Content-Length': 10 }); res.write('x'); };
    await expectFailure();
    expect(store.has(KEY).exists).toBe(false);
  });
});
