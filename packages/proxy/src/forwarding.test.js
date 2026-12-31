// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { writeConfigFile } from './config-file.js';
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

describe('a CMS address that ends in a slash', () => {
  let asked, dir;
  beforeEach(() => {
    asked = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-slash-'));
    answer = (req, res) => { asked.push(req.url); res.writeHead(200).end('{}'); };
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const restart = async (options) => {
    server.close();
    server = http.createServer(createProxyApp({ pwaPath: dir, ...options }));
    base = await listen(server);
  };
  const save = (settings) => realFetch(`${base}/config`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(settings),
  });

  it.each(['/', '//'])('in the settings at the start: %s', async (end) => {
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head><body></body></html>');
    await restart({ pwaConfig: { cmsUrl: cmsUrl + end, cmsId: 'cms-1' } });
    await realFetch(`${base}/player/api/v2/health`);
    expect(asked).toEqual(['/player/api/v2/health']);
    const page = await (await realFetch(`${base}/player/`)).text();
    expect(page).toContain(`"cmsUrl":"${cmsUrl}"`);
  });

  it('keeps the path of a CMS in a folder', async () => {
    await restart({ pwaConfig: { cmsUrl: `${cmsUrl}/xibo/` } });
    await realFetch(`${base}/player/api/v2/health`);
    expect(asked).toEqual(['/xibo/player/api/v2/health']);
  });

  it('in the backup of a damaged config.json', async () => {
    const configFilePath = path.join(dir, 'config.json');
    writeConfigFile(configFilePath, { cmsUrl: `${cmsUrl}/` });
    writeConfigFile(configFilePath, { cmsUrl: `${cmsUrl}/`, displayName: 'one' });
    fs.writeFileSync(configFilePath, '{');
    await restart({ configFilePath });
    await realFetch(`${base}/player/api/v2/health`);
    expect(asked).toEqual(['/player/api/v2/health']);
  });

  it('in the settings that are saved', async () => {
    const configFilePath = path.join(dir, 'config.json');
    await restart({ configFilePath });
    expect((await save({ cmsUrl: `${cmsUrl}/`, cmsKey: 'k' })).status).toBe(200);
    await realFetch(`${base}/player/api/v2/health`);
    expect(asked).toEqual(['/player/api/v2/health']);
    expect(JSON.parse(fs.readFileSync(configFilePath, 'utf8')).cmsUrl).toBe(cmsUrl);
  });

  it('does not take an address of slashes only for a CMS', async () => {
    await restart({});
    expect((await save({ cmsUrl: '/' })).status).toBe(400);
  });
});
