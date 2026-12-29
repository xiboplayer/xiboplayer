// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// Who may read or change the player's configuration through the local server.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { WebSocket } from 'ws';
import { registerLogSink } from '@xiboplayer/utils';
import { createProxyApp } from './proxy.js';
import { attachSyncRelay } from './sync-relay.js';
import { getLanIp } from './discovery.js';
import { isLocalPlayerRequest } from './local-access.js';

const KEY = 'cms-key-marker';
const lanIp = getLanIp();
let dir, configFile, server, port;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-access-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head><script>1</script></head></html>');
  configFile = path.join(dir, 'config.json');
  const config = { cmsUrl: 'https://cms.example.com', cmsKey: KEY, displayName: 'Lobby' };
  fs.writeFileSync(configFile, JSON.stringify({ ...config, browser: 'chromium', allowShellCommands: false }));
  const app = createProxyApp({ pwaPath: dir, pwaConfig: config, configFilePath: configFile });
  await new Promise((resolve) => { server = app.listen(0, '0.0.0.0', resolve); });
  port = server.address().port;
});

afterEach(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

/** http.request, because fetch() does not let a test choose Host. */
function send(method, url, { headers = {}, body, address = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: address, port, method, path: url,
      headers: { Host: `localhost:${port}`, ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}
const onDisk = () => JSON.parse(fs.readFileSync(configFile, 'utf8'));
const own = () => ({ Origin: `http://localhost:${port}` });

describe('the player page', () => {
  it('receives the configuration', async () => {
    const res = await send('GET', '/player/');
    expect(res.status).toBe(200);
    expect(res.text).toContain(KEY);
  });

  it('is not cached and carries no cross-origin permission', async () => {
    const res = await send('GET', '/player/');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('saves the setup form', async () => {
    const res = await send('POST', '/config', {
      headers: own(),
      body: { cmsUrl: 'https://new.example.com', cmsKey: 'new-key', displayName: 'Hall' },
    });
    expect(res.status).toBe(200);
    expect(onDisk()).toMatchObject({ cmsUrl: 'https://new.example.com', cmsKey: 'new-key', displayName: 'Hall' });
  });

  it('saves the sync settings', async () => {
    const res = await send('POST', '/config', { headers: own(), body: { sync: { syncGroupId: 7, isLead: true } } });
    expect(res.status).toBe(200);
    expect(onDisk().sync).toEqual({ syncGroupId: 7, isLead: true });
  });

  it('cannot change launcher settings', async () => {
    const res = await send('POST', '/config', {
      headers: own(),
      body: {
        cmsUrl: 'https://cms.example.com', allowShellCommands: true, browser: 'x', extraBrowserFlags: '--x',
        listenAddress: '0.0.0.0', relaxSslCerts: true, serverPort: 1, autoLaunch: true,
      },
    });
    expect(res.status).toBe(200);
    const saved = onDisk();
    expect(saved.allowShellCommands).toBe(false);
    expect(saved.browser).toBe('chromium');
    for (const key of ['extraBrowserFlags', 'listenAddress', 'relaxSslCerts', 'serverPort', 'autoLaunch']) {
      expect(saved).not.toHaveProperty(key);
    }
  });
});

describe('the page heartbeat', () => {
  it('answers 204 and leaves no trace in the log', async () => {
    const lines = [];
    registerLogSink((entry) => lines.push(entry));
    const res = await send('POST', '/heartbeat', { headers: own() });
    expect(res.status).toBe(204);
    expect(res.text).toBe('');
    expect(lines).toEqual([]);
  });
});

describe('any other caller', () => {
  const foreign = [
    ['another site', { Origin: 'https://other.example' }],
    ['a page without an origin of its own', { Origin: 'null' }],
    ['another port on this machine', { Origin: 'http://localhost:1' }],
    ['another host name', { Host: 'other.example' }],
  ];

  it.each(foreign)('%s does not get the configuration', async (_who, headers) => {
    for (const url of ['/player/', '/player/index.html', '/player/some/route']) {
      const res = await send('GET', url, { headers });
      expect(res.text).not.toContain(KEY);
    }
  });

  it.each(foreign)('%s cannot use the control routes', async (_who, headers) => {
    const before = fs.readFileSync(configFile, 'utf8');
    const body = { cmsUrl: 'https://other.example' };
    for (const url of ['/config', '/quit', '/heartbeat', '/shell-command', '/auth-token', '/system/advertise-sync',
      '/store/delete', '/store/mark-complete', '/store/unmark-complete']) {
      const res = await send('POST', url, { headers, body });
      expect(res.status, url).toBe(403);
      expect(res.headers['access-control-allow-origin'], url).toBeUndefined();
    }
    expect((await send('PUT', '/store/media/1', { headers, body })).status).toBe(403);
    expect(fs.readFileSync(configFile, 'utf8')).toBe(before);
  });

  it('gets no permission from a preflight request', async () => {
    const res = await send('OPTIONS', '/config', {
      headers: { Origin: 'https://other.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.skipIf(!lanIp)('on the network is refused too', async () => {
    const Host = `${lanIp}:${port}`;
    const page = await send('GET', '/player/', { address: lanIp, headers: { Host } });
    expect(page.status).toBe(200);
    expect(page.text).not.toContain(KEY);
    const res = await send('POST', '/config', { address: lanIp, headers: { Host }, body: { cmsUrl: 'https://other.example' } });
    expect(res.status).toBe(403);
  });
});

describe('isLocalPlayerRequest', () => {
  const check = (remoteAddress, host, origin) =>
    isLocalPlayerRequest({ socket: { remoteAddress }, headers: { host, origin } });

  it.each([
    ['127.0.0.1', 'localhost:8765', undefined],
    ['::1', '[::1]:8765', 'http://[::1]:8765'],
    ['::ffff:127.0.0.1', '127.0.0.1:8765', 'http://127.0.0.1:8765'],
  ])('accepts %s %s %s', (...args) => expect(check(...args)).toBe(true));

  it.each([
    ['192.168.1.20', 'localhost:8765', undefined],
    ['::ffff:192.168.1.20', 'localhost:8765', undefined],
    [undefined, 'localhost:8765', undefined],
    ['127.0.0.1', undefined, undefined],
    ['127.0.0.1', '127.0.0.1.other.example:8765', undefined],
    ['127.0.0.1', 'localhost:8765', 'https://localhost:8765'],
  ])('refuses %s %s %s', (...args) => expect(check(...args)).toBe(false));
});

describe('sync followers', () => {
  it('still reach the relay of a lead over the network', async () => {
    const wss = attachSyncRelay(server, { secret: KEY });
    const address = lanIp || '127.0.0.1';
    const ws = new WebSocket(`ws://${address}:${port}/sync`, { headers: { Origin: 'http://localhost:8765' } });
    const update = await new Promise((resolve, reject) => {
      ws.on('open', () => ws.send(JSON.stringify({ type: 'join', syncGroup: '7', displayId: 'follower', token: KEY })));
      ws.on('message', (data) => resolve(JSON.parse(data)));
      ws.on('error', reject);
      ws.on('close', (code) => reject(new Error(`closed ${code}`)));
    });
    expect(update).toMatchObject({ type: 'group-update', totalDisplays: 1 });
    ws.removeAllListeners('close');
    ws.close();
    wss.close();
  });
});

describe('configuration embedded in the player page', () => {
  it('survives values that are special in HTML and in replace()', async () => {
    const displayName = '</script><b>$& $\' \u2028 <!--';
    await send('POST', '/config', { headers: own(), body: { cmsUrl: 'https://cms.example.com', displayName } });
    const { text } = await send('GET', '/player/');
    const script = text.slice(text.indexOf('<script>') + 8, text.indexOf('</script>'));
    const json = script.match(/var injected = ([^\n]*);\n/)[1];
    expect(JSON.parse(json).displayName).toBe(displayName);
    expect(text).toContain('</script><script>1</script></head></html>');
  });
});

describe('the log', () => {
  it('names the settings but never shows their values', async () => {
    const lines = [];
    const secrets = { cmsKey: 'SECRET-1', apiClientSecret: 'SECRET-2', sync: { cmsKey: 'SECRET-3' } };
    const app = createProxyApp({
      pwaPath: dir,
      pwaConfig: { cmsUrl: 'http://localhost:1', ...secrets },
      configFilePath: configFile,
      onLog: (entry) => lines.push(JSON.stringify(entry)),
    });
    server.closeAllConnections();
    server.close();
    await new Promise((resolve) => { server = app.listen(port, '0.0.0.0', resolve); });

    await send('POST', '/config', { headers: own(), body: { cmsUrl: 'http://localhost:1', ...secrets } });
    await send('GET', '/api/display?serverKey=SECRET-4&hardwareKey=SECRET-5');

    const log = lines.join('\n');
    expect(log).toContain('apiClientSecret');
    expect(log).toContain('/api/display');
    expect(log).not.toContain('SECRET');
  });
});
