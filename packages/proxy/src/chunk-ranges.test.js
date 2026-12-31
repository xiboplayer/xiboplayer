// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// A file stored in chunks answers a Range request with the same bytes from the
// local server and from the service worker of a player without one.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import 'fake-indexeddb/auto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProxyApp } from './proxy.js';
import { ContentStore } from './content-store.js';
import { ContentStoreBrowser } from '../../sw/src/content-store-browser.js';
import { RequestHandlerBrowser } from '../../sw/src/request-handler-browser.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
const CHUNK = 10;
const urlPath = (size) => `/player/api/v2/media/file/${size}.mp4`;
const bytes = (size) => Buffer.from(Array.from({ length: size }, (_, i) => i));

// name, size of the file, Range header, first and last byte of the answer
const PARTS = [
  ['inside one chunk', 25, 'bytes=12-17', 12, 17],
  ['across two chunks', 25, 'bytes=8-12', 8, 12],
  ['across all chunks', 25, 'bytes=5-22', 5, 22],
  ['exactly one chunk', 25, 'bytes=10-19', 10, 19],
  ['up to the first byte of a chunk', 25, 'bytes=5-10', 5, 10],
  ['from the last byte of a chunk', 25, 'bytes=9-12', 9, 12],
  ['the first byte', 25, 'bytes=0-0', 0, 0],
  ['the last byte', 25, 'bytes=24-24', 24, 24],
  ['the short last chunk', 25, 'bytes=20-24', 20, 24],
  ['the last one of whole chunks', 20, 'bytes=10-19', 10, 19],
  ['a part of a file smaller than a chunk', 7, 'bytes=2-4', 2, 4],
  ['all of a file smaller than a chunk', 7, 'bytes=0-6', 0, 6],
  ['all bytes', 25, 'bytes=0-24', 0, 24],
  ['open end from the first byte', 25, 'bytes=0-', 0, 24],
  ['open end from the middle', 25, 'bytes=13-', 13, 24],
  ['open end in the last chunk', 25, 'bytes=21-', 21, 24],
  ['end beyond the end of the file', 25, 'bytes=22-99', 22, 24],
];
const BEYOND = [
  ['in the last chunk', 25, 'bytes=25-'],
  ['in the last chunk, with an end', 25, 'bytes=26-28'],
  ['in a chunk that does not exist', 25, 'bytes=30-'],
  ['after a last chunk that is full', 20, 'bytes=20-'],
];

const storeChunks = async (store, key, size, { missing, ...meta } = {}) => {
  const numChunks = Math.ceil(size / CHUNK);
  for (let i = 0; i < numChunks; i++) {
    if (i === missing) continue;
    await store.putChunk(key, i, bytes(size).subarray(i * CHUNK, (i + 1) * CHUNK), {
      size, chunkSize: CHUNK, numChunks, contentType: 'video/mp4', ...meta,
    });
  }
};

let dir, server, network;

async function fromServer(size, range, stored) {
  await storeChunks(new ContentStore(path.join(dir, 'cache', 't', 'media')), urlPath(size).slice(1), size, stored);
  return realFetch(`http://localhost:${server.address().port}${urlPath(size)}`, { headers: range ? { Range: range } : {} });
}

async function fromServiceWorker(size, range, stored) {
  const files = new Map();
  globalThis.caches = {
    open: async () => ({
      match: async (key) => files.get(key)?.clone(),
      put: async (key, response) => { files.set(key, response); },
      delete: async (key) => files.delete(key),
    }),
  };
  const store = new ContentStoreBrowser();
  await store.init();
  await storeChunks(store, urlPath(size), size, stored);
  const request = new Request(`https://cms.example${urlPath(size)}`, { headers: range ? { Range: range } : {} });
  return new RequestHandlerBrowser(store).handleRequest({ request, waitUntil() {} });
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chunk-ranges-'));
  const app = createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig: { cmsId: 't' } });
  await new Promise((resolve) => { server = app.listen(0, 'localhost', resolve); });
  network = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 502 }));
});
afterAll(() => {
  network.mockRestore();
  delete globalThis.caches;
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const expectPart = async (res, size, start, end) => {
  expect(res.status).toBe(206);
  expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${size}`);
  expect(res.headers.get('content-length')).toBe(String(end - start + 1));
  expect(res.headers.get('content-type')).toBe('video/mp4');
  expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes(size).subarray(start, end + 1));
};
const expectWhole = async (res, size) => {
  expect(res.status).toBe(200);
  expect(res.headers.get('content-range')).toBe(null);
  expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes(size));
};

describe.each([
  ['local server', fromServer],
  ['service worker', fromServiceWorker],
])('a range of a file in chunks, from the %s', (_name, get) => {
  it.each(PARTS)('%s', async (_case, size, range, start, end) => {
    await expectPart(await get(size, range), size, start, end);
  });

  it.each(BEYOND)('start beyond the end, %s', async (_case, size, range) => {
    const res = await get(size, range);
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe(`bytes */${size}`);
    expect((await res.arrayBuffer()).byteLength).toBe(0);
  });

  it('ends before a chunk that is missing', async () => {
    await expectPart(await get(26, 'bytes=5-22', { missing: 1 }), 26, 5, 9);
  });

  it('an end before the start is no range', async () => {
    await expectWhole(await get(25, 'bytes=12-5'), 25);
  });

  it.each([25, 7])('no range, %i bytes', async (size) => {
    await expectWhole(await get(size), size);
  });
});

it('the service worker answers a range of a file whose size was not stored', async () => {
  await expectPart(await fromServiceWorker(27, 'bytes=8-12', { size: undefined }), 27, 8, 12);
});
