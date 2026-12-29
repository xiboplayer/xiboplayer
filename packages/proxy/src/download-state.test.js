// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// The player's StoreClient against the real local server and a stub CMS:
// what is still to be downloaded, and which version is on disk.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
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

let cms, cmsUrl, version, cmsDown, cmsHits;
let dir, server, base;
const store = new StoreClient();

beforeAll(async () => {
  cms = http.createServer((req, res) => {
    cmsHits++;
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
  version = 1; cmsDown = false; cmsHits = 0;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-state-'));
  const app = createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig: { cmsUrl, cmsId: 't' } });
  await new Promise((resolve) => { server = app.listen(0, 'localhost', resolve); });
  base = `http://localhost:${server.address().port}`;
  global.fetch = (url, options) => realFetch(new URL(url, base), options); // the page uses relative addresses
});
afterEach(() => {
  vi.restoreAllMocks();
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const KEY = `${API.slice(1)}/media/file/9.mp4`;
async function get(headers = {}, key = KEY) {
  const res = await fetch(`/${key}`, { headers });
  return { status: res.status, stale: res.headers.get('x-stale-cache'), body: Buffer.from(await res.arrayBuffer()) };
}
const expectState = async (key, wanted, state) => {
  expect(await store.downloadState(key, wanted)).toMatchObject(state);
};
const getChunk = (index, md5, size = CHUNK) => get({
  Range: `bytes=${index * size}-${(index + 1) * size - 1}`,
  'X-Store-Chunk-Index': String(index), 'X-Store-Num-Chunks': String(SIZE / size),
  'X-Store-Chunk-Size': String(size), 'X-Store-MD5': md5,
});

it('a file is in the store by the time the player has all of it', async () => {
  // A slow disk
  const create = fs.createWriteStream;
  vi.spyOn(fs, 'createWriteStream').mockImplementation((...args) => {
    const stream = create(...args);
    const end = stream.end.bind(stream);
    stream.end = (done) => { setTimeout(() => end(done), 50); };
    return stream;
  });
  await get({ 'X-Store-MD5': 'aaa' });
  await expectState(KEY, { md5: 'aaa' }, { complete: true });
});

describe('interrupted downloads', () => {
  it('a new file has to be downloaded', async () => {
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: false, chunks: new Set() });
  });

  it('a half-downloaded file is resumed, not taken as complete', async () => {
    await getChunk(0, 'aaa');
    await getChunk(2, 'aaa');
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: false, chunks: new Set([0, 2]) });

    await getChunk(1, 'aaa');
    await getChunk(3, 'aaa');
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: true });
    expect((await get()).body).toEqual(Buffer.alloc(SIZE, 1));
  });

  it('does not continue with chunks of another size', async () => {
    await getChunk(0, 'aaa', 2 * CHUNK);
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: false, chunks: new Set() });
    for (let i = 0; i < 4; i++) await getChunk(i, 'aaa');
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: true });
    expect((await get()).body).toEqual(Buffer.alloc(SIZE, 1));
  });
});

describe('changed files', () => {
  it.each(['media/file/9.mp4', 'layouts/42', 'dependencies/bundle.min.js'])('%s is downloaded again', async (name) => {
    const key = `${API.slice(1)}/${name}`;
    await get({ 'X-Store-MD5': 'aaa' }, key);
    await expectState(key, { md5: 'aaa' }, { complete: true });

    version = 2;
    await expectState(key, { md5: 'bbb' }, { complete: false });
    expect((await get({ 'X-Store-MD5': 'bbb' }, key)).body).toEqual(Buffer.alloc(SIZE, 2));
    await expectState(key, { md5: 'BBB' }, { complete: true });
    expect((await get({}, key)).body).toEqual(Buffer.alloc(SIZE, 2));
  });

  it('a large file never mixes chunks of two versions', async () => {
    for (let i = 0; i < 4; i++) await getChunk(i, 'aaa');
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: true });
    version = 2;
    await expectState(KEY, { md5: 'bbb', chunkSize: CHUNK }, { complete: false, chunks: new Set() });
    await Promise.all([getChunk(0, 'bbb'), getChunk(1, 'bbb')]);
    await expectState(KEY, { md5: 'bbb', chunkSize: CHUNK }, { complete: false, chunks: new Set([0, 1]) });
    await Promise.all([getChunk(2, 'bbb'), getChunk(3, 'bbb')]);
    await expectState(KEY, { md5: 'bbb', chunkSize: CHUNK }, { complete: true });
    expect((await get()).body).toEqual(Buffer.alloc(SIZE, 2));
  });

  it('keeps the old version while the CMS cannot deliver the new one', async () => {
    for (let i = 0; i < 4; i++) await getChunk(i, 'aaa');
    await expectState(KEY, { md5: 'aaa', chunkSize: CHUNK }, { complete: true });
    cmsDown = true;
    expect((await getChunk(0, 'bbb')).stale).not.toBeNull();
    expect((await get()).body).toEqual(Buffer.alloc(SIZE, 1));
  });

  it('replaces a copy in the media folder used for a dependency', async () => {
    const copy = `${API.slice(1)}/media/file/fonts.css`;
    await get({ 'X-Store-MD5': 'aaa' }, copy);
    await expectState(copy, { md5: 'aaa' }, { complete: true });
    version = 2;
    const key = `${API.slice(1)}/dependencies/fonts.css`;
    expect((await get({ 'X-Store-MD5': 'bbb' }, key)).body).toEqual(Buffer.alloc(SIZE, 2));
  });

  it('does not download twice what a widget has already fetched', async () => {
    await get();
    const real = createHash('md5').update(Buffer.alloc(SIZE, 1)).digest('hex');
    await expectState(KEY, { md5: real }, { complete: true });
    await expectState(KEY, { md5: 'bbb' }, { complete: false });
  });

  it('a layout stored again by the player keeps its version', async () => {
    const key = `${API.slice(1)}/layouts/42`;
    const { body } = await get({ 'X-Store-MD5': 'aaa' }, key);
    await expectState(key, { md5: 'aaa' }, { complete: true });
    await store.put(`${API.slice(1)}/layouts`, '42', body, 'text/xml');
    await expectState(key, { md5: 'aaa' }, { complete: true });
    await store.put(`${API.slice(1)}/layouts`, '42', 'edited', 'text/xml');
    await expectState(key, { md5: 'aaa' }, { complete: false });
  });

  it('a file without an md5 is current once it is complete', async () => {
    await get();
    await expectState(KEY, {}, { complete: true });
    expect(cmsHits).toBe(1);
  });
});

describe('files the CMS wants deleted', () => {
  it('are found by the name they were stored under', async () => {
    const other = `${API.slice(1)}/media/file/42.png`;
    await get();
    await get({}, other);
    expect(await store.remove([{ id: '9', storedAs: '9.mp4' }])).toEqual({ deleted: 1, total: 1 });
    await expectState(KEY, {}, { complete: false });
    await expectState(other, {}, { complete: true });
  });

  it('must be plain file names', async () => {
    await get();
    for (const storedAs of ['../file', '..', '.', '/', 'a/../9.mp4', '../../../../../../cache']) {
      expect(await store.remove([{ id: '9', storedAs }]), storedAs).toEqual({ deleted: 0, total: 1 });
    }
    await expectState(KEY, {}, { complete: true });
  });
});
