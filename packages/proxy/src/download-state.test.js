// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// The player's StoreClient against the real local server and a stub CMS:
// what is still to be downloaded.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createProxyApp } from './proxy.js';
import { StoreClient } from '../../cache/src/store-client.js';

const API = '/player/api/v2';
const realFetch = global.__nativeFetch || globalThis.fetch;
const CHUNK = 1024;
const SIZE = 4 * CHUNK;

let cms, cmsUrl, version, cmsDown;
let dir, server, base;
const store = new StoreClient();

beforeAll(async () => {
  cms = http.createServer((req, res) => {
    if (cmsDown) return res.writeHead(503).end();
    const all = Buffer.alloc(SIZE, version);
    const range = req.headers.range?.match(/bytes=(\d+)-(\d+)/);
    if (!range) return res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': SIZE }).end(all);
    const part = all.subarray(+range[1], +range[2] + 1);
    res.writeHead(206, { 'Content-Length': part.length, 'Content-Range': `bytes ${range[1]}-${range[2]}/${SIZE}` }).end(part);
  });
  await new Promise((resolve) => { cms.listen(0, 'localhost', resolve); });
  cmsUrl = `http://localhost:${cms.address().port}`;
});
afterAll(() => { cms.closeAllConnections(); cms.close(); });

beforeEach(async () => {
  version = 1; cmsDown = false;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-state-'));
  const app = createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig: { cmsUrl, cmsId: 't' } });
  await new Promise((resolve) => { server = app.listen(0, 'localhost', resolve); });
  base = `http://localhost:${server.address().port}`;
  global.fetch = (url, options) => realFetch(new URL(url, base), options); // the page uses relative addresses
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const KEY = `${API.slice(1)}/media/file/9.mp4`;
async function get(headers = {}, key = KEY) {
  const res = await fetch(`/${key}`, { headers });
  return { status: res.status, stale: res.headers.get('x-stale-cache'), body: Buffer.from(await res.arrayBuffer()) };
}
const getChunk = (index, md5, size = CHUNK) => get({
  Range: `bytes=${index * size}-${(index + 1) * size - 1}`,
  'X-Store-Chunk-Index': String(index), 'X-Store-Num-Chunks': String(SIZE / size),
  'X-Store-Chunk-Size': String(size), 'X-Store-MD5': md5,
});

describe('interrupted downloads', () => {
  it('a new file has to be downloaded', async () => {
    expect(await store.downloadState(KEY, { md5: 'aaa', chunkSize: CHUNK })).toEqual({ complete: false, chunks: new Set() });
  });

  it('a half-downloaded file is resumed, not taken as complete', async () => {
    await getChunk(0, 'aaa');
    await getChunk(2, 'aaa');
    expect(await store.downloadState(KEY, { md5: 'aaa', chunkSize: CHUNK })).toEqual({ complete: false, chunks: new Set([0, 2]) });

    await getChunk(1, 'aaa');
    await getChunk(3, 'aaa');
    expect(await store.downloadState(KEY, { md5: 'aaa', chunkSize: CHUNK })).toMatchObject({ complete: true });
    expect((await get()).body).toEqual(Buffer.alloc(SIZE, 1));
  });

  it('does not continue with chunks of another size', async () => {
    await getChunk(0, 'aaa', 2 * CHUNK);
    expect(await store.downloadState(KEY, { md5: 'aaa', chunkSize: CHUNK })).toEqual({ complete: false, chunks: new Set() });
    for (let i = 0; i < 4; i++) await getChunk(i, 'aaa');
    expect((await get()).body).toEqual(Buffer.alloc(SIZE, 1));
  });
});
