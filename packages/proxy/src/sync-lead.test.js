// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <pau@xiboplayer.org>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { advertiseSyncService, discoverSyncLead, getLanIp } from './discovery.js';
import { startServer } from './proxy.js';

// No multicast traffic from a test
vi.mock('./discovery.js', async (original) => ({
  ...await original(), discoverSyncLead: vi.fn(), advertiseSyncService: vi.fn(),
}));

const realFetch = global.__nativeFetch || globalThis.fetch;
const KEY = 'theCmsKey';
const CMS = 'https://cms.example.com';
let dir, server, port, announced;
const clients = [];

const freePort = () => new Promise((resolve) => {
  const probe = net.createServer().listen(0, '0.0.0.0', () => {
    const free = probe.address().port;
    probe.close(() => resolve(free));
  });
});

/** The server as the Chromium player starts it: its role comes from config.json */
async function start(config = {}, options = {}) {
  const configFilePath = path.join(dir, 'config.json');
  const pwaConfig = { cmsUrl: CMS, cmsKey: KEY, hardwareKey: 'pwa-1', ...config };
  fs.writeFileSync(configFilePath, JSON.stringify(pwaConfig));
  const { sync } = pwaConfig;
  ({ server } = await startServer({
    port: 0, pwaPath: dir, pwaConfig, configFilePath, syncSecret: pwaConfig.cmsKey,
    isLead: sync?.isLead, syncGroupId: sync?.syncGroupId, displayId: pwaConfig.hardwareKey, ...options,
  }));
  port = server.address().port;
}
/** A request of the player page */
const page = (method, url, body, headers = { 'Sec-Fetch-Site': 'same-origin' }) => realFetch(`http://localhost:${port}${url}`, {
  method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body),
});
const setSync = (sync) => page('POST', '/config', { sync: { syncGroupId: 7, ...sync } });

/** Joins the group through a relay; resolves with the socket once the relay has taken it in */
const join = (host, relayPort, token = KEY) => new Promise((resolve, reject) => {
  const ws = new WebSocket(`ws://${host}:${relayPort}/sync`);
  clients.push(ws);
  ws.received = [];
  ws.on('open', () => ws.send(JSON.stringify({ type: 'join', syncGroup: '7', displayId: host, token })));
  ws.on('message', (data) => { ws.received.push(JSON.parse(data)); resolve(ws); });
  ws.on('close', (code) => reject(new Error(`closed ${code}`)));
  ws.on('error', reject);
});
/** The group's announcements that were made and not taken back */
const onAir = () => announced.filter((ad) => ad.stop.mock.calls.length === 0).map((ad) => ad.what);

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-lead-'));
  announced = [];
  vi.mocked(advertiseSyncService).mockReset().mockImplementation((what) => {
    const ad = { what, stop: vi.fn() };
    announced.push(ad);
    return ad;
  });
  vi.mocked(discoverSyncLead).mockReset().mockResolvedValue(null);
});
afterEach(async () => {
  for (const ws of clients.splice(0)) ws.terminate();
  server.closeAllConnections();
  await new Promise((resolve) => { server.close(resolve); });
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('a screen that becomes the lead while it runs', () => {
  it.each([['a port of its own', false], ['the port of the player', true]])('takes in the other screens on %s', async (_, same) => {
    await start();
    const relayPort = same ? port : await freePort();
    await expect(join(getLanIp(), relayPort)).rejects.toThrow('ECONNREFUSED');

    await setSync({ isLead: true, syncPublisherPort: relayPort });
    const lead = await vi.waitFor(() => join('localhost', relayPort));
    const follower = await vi.waitFor(() => join(getLanIp(), relayPort));
    lead.send(JSON.stringify({ type: 'layout-change', layoutId: 5 }));
    await vi.waitFor(() => expect(follower.received).toContainEqual({ type: 'layout-change', layoutId: 5 }));
  });

  it('is announced once', async () => {
    await start();
    const relayPort = await freePort();
    expect(onAir()).toEqual([]);
    await setSync({ isLead: true, syncPublisherPort: relayPort });
    await vi.waitFor(() => expect(onAir()).toHaveLength(1));
    await page('POST', '/system/advertise-sync', { syncGroupId: 7, port: relayPort, displayId: 'pwa-1' });
    await setSync({ isLead: true, syncPublisherPort: relayPort, syncSwitchDelay: 750 });
    await vi.waitFor(() => join(getLanIp(), relayPort));
    expect(announced.map((ad) => ad.what)).toEqual([{ port: relayPort, syncGroupId: '7', displayId: 'pwa-1', cmsUrl: CMS }]);
    expect(onAir()).toHaveLength(1);
  });

  it('takes in nobody without the CMS key', async () => {
    // Not configured when it started: the key comes later
    await start({ cmsUrl: undefined, cmsKey: undefined });
    const relayPort = await freePort();
    await page('POST', '/config', { cmsUrl: CMS, cmsKey: KEY });
    await setSync({ isLead: true, syncPublisherPort: relayPort });
    await vi.waitFor(() => join(getLanIp(), relayPort));
    await expect(join(getLanIp(), relayPort, 'other')).rejects.toThrow('closed 4001');
    await expect(join(getLanIp(), relayPort, null)).rejects.toThrow('closed 4001');
  });

  it('opens nothing but the relay', async () => {
    await start();
    await setSync({ isLead: true, syncPublisherPort: port });
    await vi.waitFor(() => join(getLanIp(), port));
    for (const url of ['/player/', '/config', '/sync']) {
      expect((await realFetch(`http://${getLanIp()}:${port}${url}`)).status).toBe(404);
    }
  });

  it('stays closed to the network when there is no CMS key', async () => {
    await start({ cmsKey: undefined });
    const relayPort = await freePort();
    await setSync({ isLead: true, syncPublisherPort: relayPort });
    await vi.waitFor(() => expect(onAir()).toHaveLength(1));
    await expect(join(getLanIp(), relayPort)).rejects.toThrow('ECONNREFUSED');
  });
});

describe('a screen that is the lead from the start', () => {
  it('takes in the other screens on the port of the group', async () => {
    const relayPort = await freePort();
    await start({ sync: { isLead: true, syncGroupId: 7, syncPublisherPort: relayPort } });
    await join(getLanIp(), relayPort);
    expect(onAir()).toEqual([{ port: relayPort, syncGroupId: '7', displayId: 'pwa-1', cmsUrl: CMS }]);
  });

  it('uses its own server when that is on the network already', async () => {
    await start({ sync: { isLead: true, syncGroupId: 7 } }, { listenAddress: '0.0.0.0' });
    await setSync({ isLead: true, syncPublisherPort: port });
    await join(getLanIp(), port);
    expect(onAir()).toHaveLength(1);
  });

  it('is no lead any more when the CMS says so', async () => {
    const relayPort = await freePort();
    await start({ sync: { isLead: true, syncGroupId: 7, syncPublisherPort: relayPort } });
    const follower = await join(getLanIp(), relayPort);
    const left = new Promise((resolve) => { follower.on('close', resolve); });
    await setSync({ isLead: false, syncPublisherPort: relayPort });
    await left;
    await expect(join(getLanIp(), relayPort)).rejects.toThrow('ECONNREFUSED');
    expect(onAir()).toEqual([]);
  });

  it('does not find itself when it looks for the new lead', async () => {
    await start({ sync: { isLead: true, syncGroupId: 7 } });
    let during;
    vi.mocked(discoverSyncLead).mockImplementation(async () => { during = onAir(); return null; });
    await page('GET', '/system/discover-lead?syncGroupId=7', undefined, {});
    expect(during).toHaveLength(1); // a look from the command line changes nothing
    await page('GET', '/system/discover-lead?syncGroupId=7');
    expect(during).toEqual([]);
  });

  it('moves with the group to another number and port', async () => {
    const [before, after] = [await freePort(), await freePort()];
    await start({ sync: { isLead: true, syncGroupId: 7, syncPublisherPort: before } });
    await setSync({ isLead: true, syncGroupId: 8, syncPublisherPort: after });
    await vi.waitFor(() => join(getLanIp(), after));
    await expect(join(getLanIp(), before)).rejects.toThrow('ECONNREFUSED');
    expect(onAir()).toMatchObject([{ port: after, syncGroupId: '8' }]);
  });

  it('keeps playing when the port is taken', async () => {
    const other = net.createServer();
    await new Promise((resolve) => { other.listen(0, '0.0.0.0', resolve); });
    try {
      await start({ sync: { isLead: true, syncGroupId: 7, syncPublisherPort: other.address().port } });
      expect((await page('GET', '/system/lan-ip')).status).toBe(200);
    } finally {
      other.close();
    }
  });
});
