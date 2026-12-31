// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { registerLogSink } from '@xiboplayer/utils';
import { advertiseSyncService, discoverSyncLead } from './discovery.js';
import { startServer } from './proxy.js';

// No multicast traffic from a test
vi.mock('./discovery.js', () => ({
  getLanIp: vi.fn(), getLanIps: () => [], discoverSyncLead: vi.fn(), advertiseSyncService: vi.fn(() => ({ stop: vi.fn() })),
}));

const TLS = 'NODE_TLS_REJECT_UNAUTHORIZED';
let savedTls, log, server;
registerLogSink((entry) => log.push(entry));

beforeEach(() => {
  savedTls = process.env[TLS];
  delete process.env[TLS];
  log = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  if (savedTls === undefined) delete process.env[TLS]; else process.env[TLS] = savedTls;
});
const start = async (options) => {
  const result = await startServer({
    port: 0, pwaPath: os.tmpdir(), isLead: true, syncGroupId: 7, ...options,
  });
  server = result.server;
};
const realFetch = global.__nativeFetch || globalThis.fetch;
const call = (method, url, body) => realFetch(`http://localhost:${server.address().port}${url}`, {
  method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body),
});
const messages = (level) => log.filter((e) => !level || e.level === level).map((e) => e.args.join(' '));

describe('startServer', () => {
  it('starts the sync services once it is listening', async () => {
    await start();
    expect(messages()).toContain('READY');
    expect(server.listenerCount('upgrade')).toBe(1);
    expect(advertiseSyncService).toHaveBeenCalledTimes(1);
  });

  it('fails and starts nothing when the port is taken', async () => {
    const other = http.createServer((_req, res) => res.end('other'));
    await new Promise((resolve) => { other.listen(0, 'localhost', resolve); });
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      await expect(start({ port: other.address().port })).rejects.toMatchObject({ code: 'EADDRINUSE' });
      expect(messages()).not.toContain('READY');
      expect(setIntervalSpy).not.toHaveBeenCalled();
      expect(advertiseSyncService).not.toHaveBeenCalled();
    } finally {
      other.close();
    }
  });

  it('says once that certificates are not checked', async () => {
    await start({ relaxSslCerts: true });
    expect(process.env[TLS]).toBe('0');
    expect(messages('warning').filter((m) => m.includes('certificates'))).toHaveLength(1);
  });

  it.each([[undefined], [false]])('checks certificates when relaxSslCerts is %s', async (relaxSslCerts) => {
    await start({ relaxSslCerts });
    expect(process.env[TLS]).toBeUndefined();
    expect(messages('warning').filter((m) => m.includes('certificates'))).toEqual([]);
  });

  it.each([
    [{ relaxSslCerts: true }, '0'],
    [{ relaxSslCerts: false }, undefined],
    [{}, undefined],
  ])('follows config.json %j when the shell passes nothing', async (config, expected) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-tls-'));
    const configFilePath = path.join(dir, 'config.json');
    fs.writeFileSync(configFilePath, JSON.stringify(config));
    await start({ pwaPath: dir, configFilePath });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(process.env[TLS]).toBe(expected);
  });
});

describe('the lead of a sync group', () => {
  const one = 'https://one.example.com';
  const two = 'https://two.example.com';

  it('is announced and searched for with the CMS of this player', async () => {
    await start({ pwaConfig: { cmsUrl: one } });
    expect(advertiseSyncService).toHaveBeenLastCalledWith(expect.objectContaining({ syncGroupId: '7', cmsUrl: one }));

    await call('GET', '/system/discover-lead?syncGroupId=7');
    expect(discoverSyncLead).toHaveBeenLastCalledWith(expect.objectContaining({ syncGroupId: '7', cmsUrl: one }));

    await call('POST', '/config', { cmsUrl: two });
    await call('GET', '/system/discover-lead?syncGroupId=7');
    expect(discoverSyncLead).toHaveBeenLastCalledWith(expect.objectContaining({ syncGroupId: '7', cmsUrl: two }));
    await call('POST', '/system/advertise-sync', { syncGroupId: 7, port: 9590, displayId: 'pwa-1' });
    expect(advertiseSyncService).toHaveBeenLastCalledWith({ port: 9590, syncGroupId: '7', displayId: 'pwa-1', cmsUrl: two });
  });
});
