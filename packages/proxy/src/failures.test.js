// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// Slow, broken and full: what the local server does when a transfer goes wrong.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { spawn } from 'child_process';
import fs from 'fs';
import { randomBytes } from 'crypto';
import http from 'http';
import os from 'os';
import path from 'path';
import { Writable } from 'stream';
import { fileURLToPath } from 'url';
import zlib from 'zlib';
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

describe('an API answer that breaks off', () => {
  it('fails that request and leaves the server running', async () => {
    answer = (req, res) => {
      if (req.url.endsWith('/ok')) return res.end('ok');
      res.writeHead(200, { 'Content-Length': 1000 });
      res.write('x');
      setTimeout(() => res.destroy(), 50);
    };
    // A process of its own: the failure used to end it
    const script = `import { createProxyApp } from ${JSON.stringify(path.join(path.dirname(fileURLToPath(import.meta.url)), 'proxy.js'))};
      const app = createProxyApp({ pwaPath: '.', pwaConfig: { cmsUrl: ${JSON.stringify(`http://localhost:${cms.address().port}`)} } });
      const s = app.listen(0, 'localhost', () => console.log('PORT=' + s.address().port));`;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script]);
    try {
      base = await new Promise((resolve, reject) => {
        let out = '';
        child.stdout.on('data', (d) => { out += d; const m = out.match(/PORT=(\d+)/); if (m) resolve(`http://localhost:${m[1]}`); });
        child.on('exit', () => reject(new Error('did not start')));
      });
      await expectFailure('/api/broken');
      expect((await get('/api/ok')).body).toBe('ok');
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill();
    }
  });
});

describe('a transfer that cannot be completed', () => {
  /** Without a length, only the way the connection ends tells that something is missing. */
  const breakOff = (_req, res) => {
    const packed = zlib.gzipSync(randomBytes(200_000));
    res.writeHead(200, { 'Content-Encoding': 'gzip' });
    for (let i = 0; i < 4; i++) setTimeout(() => res.write(packed.subarray(i * 30_000, (i + 1) * 30_000)), i * 20);
    setTimeout(() => res.destroy(), 120);
  };

  it('is not passed off as complete', async () => {
    answer = breakOff;
    await expectFailure();
    expect(store.has(KEY).exists).toBe(false);
  });

  it('is not passed off as complete to a second reader either', async () => {
    answer = breakOff;
    await Promise.all([expectFailure(), expectFailure()]);
  });

  it('is not passed off as complete without a store', async () => {
    answer = breakOff;
    server.close();
    server = http.createServer(createProxyApp({ pwaPath: dir, pwaConfig: { cmsUrl: `http://localhost:${cms.address().port}` } }));
    base = await listen(server);
    await expectFailure();
  });

  it('ends at once when the disk is full', async () => {
    answer = (_req, res) => res.end('x'.repeat(100_000));
    vi.spyOn(fs, 'createWriteStream').mockImplementation(() => new Writable({
      write(_piece, _encoding, done) { done(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' })); },
    }));
    await expectFailure();
    vi.restoreAllMocks();
    expect((await get()).body).toHaveLength(100_000);
    expect(store.has(KEY).exists).toBe(true);
  });

  it('is not stored when the last bytes cannot be written', async () => {
    answer = (_req, res) => res.end('x'.repeat(1000));
    vi.spyOn(fs, 'createWriteStream').mockImplementation((file) => new Writable({
      write(_piece, _encoding, done) {
        fs.writeFileSync(file, 'half');
        setTimeout(done, 20, Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
      },
    }));
    await expectFailure();
    expect(store.has(KEY).exists).toBe(false);
  });

  it('fails when the file cannot be put in place', async () => {
    answer = (_req, res) => res.end('x');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('I/O error'), { code: 'EIO' }); });
    await expectFailure();
  });
});

describe('requests for a part of a stored file', () => {
  const size = 5000;
  const part = async (range) => {
    const res = await realFetch(base + FILE, { headers: { Range: range }, signal: AbortSignal.timeout(3000) });
    return [res.status, res.headers.get('content-range'), (await res.arrayBuffer()).byteLength];
  };
  const layouts = {
    whole: () => store.put(KEY, Buffer.alloc(size, 1), {}),
    chunked: () => [0, 1, 2, 3, 4].forEach((i) => store.putChunk(KEY, i, Buffer.alloc(1000, i), { numChunks: 5, chunkSize: 1000, size })),
  };

  it.each(Object.keys(layouts))('are answered or refused properly (%s)', async (layout) => {
    layouts[layout]();
    expect(await part('bytes=0-99')).toEqual([206, 'bytes 0-99/5000', 100]);
    expect(await part('bytes=4990-')).toEqual([206, 'bytes 4990-4999/5000', 10]);
    expect(await part('bytes=4990-9999')).toEqual([206, 'bytes 4990-4999/5000', 10]);
    expect(await part('bytes=-10')).toEqual([206, 'bytes 4990-4999/5000', 10]);
    expect(await part('bytes=-9999')).toEqual([206, 'bytes 0-4999/5000', 5000]);
    for (const beyond of ['bytes=5000-', 'bytes=9999-10000', 'bytes=-0']) {
      expect((await part(beyond)).slice(0, 2), beyond).toEqual([416, 'bytes */5000']);
    }
    // Not understood: the whole file, as the standard asks
    for (const other of ['bytes=9-1', 'bytes=x-y', 'bytes=-', 'items=0-1', 'bytes=0-1,5-6']) {
      expect(await part(other), other).toEqual([200, null, 5000]);
    }
  });
});

describe('an unexpected error', () => {
  it('fails one request, not the server', async () => {
    answer = (_req, res) => res.end('x');
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    vi.spyOn(ContentStore.prototype, 'createTempWrite').mockImplementation(() => { throw new Error('unexpected'); });
    vi.spyOn(ContentStore.prototype, 'getMetadata').mockImplementation(() => { throw new Error('unexpected'); });
    await expectFailure();
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('a file with chunks missing', () => {
  const ask = async (range) => {
    const res = await realFetch(base + FILE, { headers: range ? { Range: range } : {}, signal: AbortSignal.timeout(3000) });
    return [res.status, res.headers.get('content-range'), [...new Uint8Array(await res.arrayBuffer())]];
  };
  beforeEach(() => {
    for (const i of [0, 1, 4]) store.putChunk(KEY, i, Buffer.alloc(2, i), { numChunks: 5, chunkSize: 2, size: 10 });
  });

  it('is served as far as it goes, and says how far', async () => {
    expect(await ask('bytes=0-')).toEqual([206, 'bytes 0-3/10', [0, 0, 1, 1]]);
    expect(await ask('bytes=3-9')).toEqual([206, 'bytes 3-3/10', [1]]);
    expect(await ask('bytes=8-')).toEqual([206, 'bytes 8-9/10', [4, 4]]);
  });

  it('is not served from a missing chunk on, nor as a whole', async () => {
    expect((await ask('bytes=4-5'))[0]).toBe(404);
    expect((await ask())[0]).toBe(404);
    for (const i of [2, 3]) store.putChunk(KEY, i, Buffer.alloc(2, i));
    expect(await ask()).toEqual([200, null, [0, 0, 1, 1, 2, 2, 3, 3, 4, 4]]);
  });

  it('ends the connection when a chunk disappears meanwhile', async () => {
    for (const i of [2, 3]) store.putChunk(KEY, i, Buffer.alloc(2, i));
    const open = ContentStore.prototype.getChunkReadStream;
    vi.spyOn(ContentStore.prototype, 'getChunkReadStream').mockImplementation(function (key, i, range) {
      return i === 3 ? null : open.call(this, key, i, range);
    });
    await expectFailure();
  });
});

describe('answers of the CMS with a part of a file', () => {
  const content = Buffer.from(Array.from({ length: 10 }, (_, i) => i));
  const send = (res, start, end, status = 206) => {
    const headers = status === 206 ? { 'Content-Range': `bytes ${start}-${end}/${content.length}` } : {};
    res.writeHead(status, headers).end(content.subarray(start, end + 1));
  };
  const honest = (req, res) => {
    const [, first, last] = req.headers.range?.match(/bytes=(\d+)-(\d*)/) || [];
    if (first === undefined) return send(res, 0, 9, 200);
    send(res, Number(first), last ? Math.min(Number(last), 9) : 9);
  };
  const ask = async (headers = {}) => {
    const res = await realFetch(base + FILE, { headers, signal: AbortSignal.timeout(3000) });
    return [res.status, ...new Uint8Array(await res.arrayBuffer())];
  };
  const chunk = (index) => ask({ Range: `bytes=${index * 4}-${Math.min(index * 4 + 3, 9)}`, 'X-Store-Chunk-Index': String(index), 'X-Store-Num-Chunks': '3', 'X-Store-Chunk-Size': '4' });

  it.each(['bytes=6-', 'bytes=0-4', 'bytes=2-3'])('are passed on for %s, but not stored as the file', async (range) => {
    answer = honest;
    expect((await ask({ Range: range }))[0]).toBe(206);
    expect(store.has(KEY).exists).toBe(false);
    expect(await ask()).toEqual([200, ...content]);
  });

  it('are stored when the part is the whole file', async () => {
    answer = honest;
    expect(await ask({ Range: 'bytes=0-' })).toEqual([206, ...content]);
    expect(store.has(KEY)).toMatchObject({ exists: true, metadata: { size: 10 } });
  });

  it('are stored as the chunk that was asked for', async () => {
    answer = honest;
    for (const i of [2, 0, 1]) expect((await chunk(i))[0]).toBe(206);
    expect(await ask()).toEqual([200, ...content]);
  });

  it('are refused when they are another chunk', async () => {
    for (const [start, end] of [[0, 3], [4, 6], [4, 9]]) {
      answer = (_req, res) => send(res, start, end);
      expect((await chunk(1))[0], `${start}-${end}`).toBe(502);
      expect(store.hasChunk(KEY, 1)).toBe(false);
    }
  });

  it('a CMS that sends the whole file instead of a chunk is understood', async () => {
    answer = (_req, res) => send(res, 0, 9, 200);
    await chunk(1);
    expect(store.has(KEY)).toMatchObject({ exists: true, chunked: false });
    expect(await chunk(2)).toEqual([206, 8, 9]); // from the store
    expect(await ask()).toEqual([200, ...content]);
  });
});
