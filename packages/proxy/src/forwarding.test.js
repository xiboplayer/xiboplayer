// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import os from 'os';
import zlib from 'zlib';
import { createProxyApp } from './proxy.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
let cms, cmsUrl, answer, server, base;

const listen = (s) => new Promise((resolve) => { s.listen(0, 'localhost', () => resolve(`http://localhost:${s.address().port}`)); });

beforeEach(async () => {
  global.fetch = realFetch;
  cms = http.createServer((req, res) => answer(req, res));
  cmsUrl = await listen(cms);
  server = http.createServer(createProxyApp({ pwaPath: os.tmpdir(), pwaConfig: { cmsUrl } }));
  base = await listen(server);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of [server, cms]) { s.closeAllConnections(); s.close(); }
});

describe('SOAP proxy', () => {
  it('answers 504 when the CMS does not', async () => {
    answer = () => {};
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout.call(AbortSignal, 50));
    const res = await realFetch(`${base}/xmds-proxy?cms=${encodeURIComponent(cmsUrl)}&v=5`, {
      method: 'POST', headers: { 'Content-Type': 'text/xml' }, body: '<x/>',
    });
    expect(res.status).toBe(504);
    expect((await res.json()).error).toBe('Gateway Timeout');
  });
});

describe('API proxy', () => {
  it.each(['gzip', 'br'])('passes on an answer the CMS compressed with %s', async (encoding) => {
    const body = JSON.stringify({ status: 'ok', pad: 'x'.repeat(500) });
    const packed = encoding === 'gzip' ? zlib.gzipSync(body) : zlib.brotliCompressSync(body);
    answer = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Encoding': encoding, 'Content-Length': packed.length, 'X-Other': '1' });
      res.end(packed);
    };
    const res = await realFetch(`${base}/player/api/v2/health`);
    expect(res.headers.get('content-encoding')).toBeNull();
    expect(res.headers.get('x-other')).toBe('1');
    expect(await res.text()).toBe(body);
  });

  it('keeps the length of an answer that was not compressed', async () => {
    answer = (_req, res) => res.writeHead(200, { 'Content-Length': 2 }).end('ok');
    const res = await realFetch(`${base}/player/api/v2/health`);
    expect(res.headers.get('content-length')).toBe('2');
    expect(await res.text()).toBe('ok');
  });
});
