// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { registerLogSink } from '@xiboplayer/utils';
import { advertiseSyncService } from './discovery.js';
import { startServer } from './proxy.js';

// No multicast traffic from a test
vi.mock('./discovery.js', () => ({ getLanIp: vi.fn(), discoverSyncLead: vi.fn(), advertiseSyncService: vi.fn() }));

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
    expect(messages('warning')).toEqual([]);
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
