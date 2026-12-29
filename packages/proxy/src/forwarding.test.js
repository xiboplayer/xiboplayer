// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'http';
import os from 'os';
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
