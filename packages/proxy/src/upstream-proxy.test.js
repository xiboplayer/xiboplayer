// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// A network that reaches the CMS only through an HTTP proxy, with a login.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import https from 'https';
import os from 'os';
import path from 'path';
import { registerLogSink } from '@xiboplayer/utils';
import { createProxyApp } from './proxy.js';
import { createOutgoing } from './upstream-proxy.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
const CMS = 'http://cms.example.com';
const LOGIN = { username: 'player', password: 'p:a s€' };
const TOKEN = `Basic ${Buffer.from('player:p:a s€').toString('base64')}`;
let dir, configFile, upstream, upstreamUrl, local, localUrl, server, base, seen, answer, log;
registerLogSink((entry) => log.push(entry.args.map(String).join(' ')));

const listen = (s) => new Promise((resolve) => { s.listen(0, 'localhost', () => resolve(`http://localhost:${s.address().port}`)); });
const close = (s) => { s?.closeAllConnections(); s?.close(); };

beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  seen = []; log = [];
  answer = (_req, res) => res.end('through the proxy');
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-upstream-'));
  configFile = path.join(dir, 'config.json');
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head></html>');
  // The proxy of the customer: no name behind it exists for us
  upstream = http.createServer((req, res) => {
    seen.push({ method: req.method, url: req.url, login: req.headers['proxy-authorization'] });
    if (req.headers['proxy-authorization'] !== TOKEN) return res.writeHead(407, { 'Proxy-Authenticate': 'Basic' }).end();
    answer(req, res);
  });
  upstream.on('connect', (req, socket) => {
    seen.push({ method: 'CONNECT', url: req.url, login: req.headers['proxy-authorization'] });
    socket.end('HTTP/1.1 502 No\r\n\r\n');
  });
  upstreamUrl = await listen(upstream);
  local = http.createServer((_req, res) => res.end('direct'));
  localUrl = await listen(local);
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of [server, upstream, local]) close(s);
  server = undefined;
  fs.rmSync(dir, { recursive: true, force: true });
});

async function start(config = {}, httpProxy = { url: upstreamUrl, ...LOGIN }) {
  const player = { cmsUrl: CMS, cmsKey: 'k', cmsId: 't', ...config };
  fs.writeFileSync(configFile, JSON.stringify({ ...player, httpProxy }));
  server = http.createServer(createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig: player, configFilePath: configFile }));
  base = await listen(server);
}
const ask = async (url, options) => {
  const res = await realFetch(base + url, options);
  return { status: res.status, text: await res.text() };
};
const post = (url, body, type = 'application/json') => ask(url, { method: 'POST', headers: { 'Content-Type': type, Origin: base }, body });

describe('with an upstream proxy in config.json', () => {
  it('everything for the CMS goes through it, with the login', async () => {
    await start();
    expect((await post(`/xmds-proxy?cms=${CMS}`, '<x/>', 'text/xml')).text).toBe('through the proxy');
    expect((await ask('/player/api/v2/health')).text).toBe('through the proxy');
    expect((await ask('/player/api/v2/media/file/1.png')).text).toBe('through the proxy');
    answer = (_req, res) => res.end('<file>eA==</file>');
    const file = encodeURIComponent(JSON.stringify({ type: 'media', id: '2', size: 1, hardwareKey: 'h' }));
    expect((await ask('/player/api/v2/media/file/2.png', { headers: { 'X-Cms-Get-File': file } })).text).toBe('x');

    expect(seen.map((r) => r.url)).toEqual([
      `${CMS}/xmds.php`, `${CMS}/player/api/v2/health`, `${CMS}/player/api/v2/media/file/1.png`, `${CMS}/xmds.php?v=5&method=GetFile`,
    ]);
    for (const { login } of seen) expect(login).toBe(TOKEN);
  });

  it('streams go through it too, but still never to this machine', async () => {
    await start();
    answer = (req, res) => {
      if (req.url.endsWith('/moved')) return res.writeHead(302, { Location: `${localUrl}/x.ts` }).end();
      res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('segment');
    };
    expect(await ask(`/stream-proxy?url=${encodeURIComponent('http://tv.example.com/a.ts')}`)).toEqual({ status: 200, text: 'segment' });
    for (const url of ['http://tv.example.com/moved', 'http://127.0.0.1/a.ts', 'http://[::1]/a.ts']) {
      expect((await ask(`/stream-proxy?url=${encodeURIComponent(url)}`)).status, url).toBe(403);
    }
  });

  it('requests of data connectors go through it too', async () => {
    await start();
    const url = 'http://api.example.com/stock';
    answer = (req, res) => res.end(req.url === url ? '{"free":3}' : `const api = '${url}';`);
    await ask('/player/api/v2/dependencies/dataSet_5.js');
    const { text } = await post('/data-connector/request', JSON.stringify({ script: 'dataSet_5.js', url }));
    expect(JSON.parse(text)).toEqual({ status: 200, body: '{"free":3}' });
    expect(seen.at(-1)).toEqual({ method: 'GET', url, login: TOKEN });
  });

  it('an HTTPS address is reached through a tunnel', async () => {
    await start({ cmsUrl: 'https://cms.example.com' });
    expect((await ask('/player/api/v2/health')).status).toBe(502);
    expect(seen).toEqual([{ method: 'CONNECT', url: 'cms.example.com:443', login: TOKEN }]);
  });

  it('a CMS on this machine or the local network is reached directly', async () => {
    await start({ cmsUrl: localUrl });
    expect((await ask('/player/api/v2/health')).text).toBe('direct');
    expect(seen).toEqual([]);
  });

  it('the login reaches neither the page nor the log, and the page cannot change it', async () => {
    await start({}, { url: upstreamUrl, username: 'player', password: 'WRONG-SECRET' });
    await ask('/player/api/v2/media/file/1.png');
    expect((await ask('/player/')).text).not.toMatch(/httpProxy|SECRET/);
    expect((await post('/config', JSON.stringify({ cmsUrl: CMS, httpProxy: { url: 'http://other.example' } }))).status).toBe(200);
    expect(JSON.parse(fs.readFileSync(configFile, 'utf8')).httpProxy.password).toBe('WRONG-SECRET');
    expect(log.join('\n')).toContain(`Using the HTTP proxy ${upstreamUrl}`);
    expect(log.join('\n')).not.toContain('SECRET');
  });

  it('a mistake in the setting is reported and does not stop the player', async () => {
    for (const bad of [{ url: 'proxy:3128' }, { url: 'socks5://x' }, {}, 'x', { url: 'http://' }]) {
      log = [];
      close(server);
      await start({ cmsUrl: localUrl }, bad);
      expect((await ask('/player/api/v2/health')).text).toBe('direct');
      expect(log.join('\n'), JSON.stringify(bad)).toContain('httpProxy');
    }
  });
});

describe('createOutgoing', () => {
  it('knows what to reach directly', () => {
    const { usesProxy } = createOutgoing({ url: 'http://proxy.example:3128', bypass: ['intranet.example.com', '*.lan.example.com'] });
    const direct = ['localhost', '127.0.0.1', '[::1]', '10.1.2.3', '172.20.0.1', '192.168.1.5', '169.254.1.1', '[fd00::1]', '[::ffff:10.0.0.1]',
      'cms', 'cms.local', 'intranet.example.com', 'INTRANET.example.com', 'a.lan.example.com', 'a.b.lan.example.com'];
    const proxied = ['cms.example.com', '8.8.8.8', '172.32.0.1', '[2001:db8::1]', 'lan.example.com.other', 'xintranet.example.com', 'notlan.example.com'];
    for (const host of direct) expect(usesProxy(new URL(`https://${host}/`)), host).toBe(false);
    for (const host of proxied) expect(usesProxy(new URL(`https://${host}/`)), host).toBe(true);
  });

  it('without a proxy, uses fetch as it is', async () => {
    const outgoing = createOutgoing(undefined);
    expect(outgoing.usesProxy(new URL('https://cms.example.com'))).toBe(false);
    expect(await (await outgoing.fetch(localUrl)).text()).toBe('direct');
  });
});

describe('a request that fails', () => {
  let cms;
  afterEach(() => { close(cms); cms = undefined; });

  /** A CMS with a certificate that this computer does not know. */
  async function selfSigned() {
    const [key, cert] = ['key.pem', 'cert.pem'].map((name) => path.join(dir, name));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    cms = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (_req, res) => res.end('ok'));
    return (await listen(cms)).replace('http:', 'https:');
  }

  it('says that the certificate is the problem and where to read about it, in the answer and in the log', async () => {
    const cmsUrl = await selfSigned();
    await start({ cmsUrl }, undefined);
    const { status, text } = await ask('/player/api/v2/health');
    expect(status).toBe(502);
    for (const place of [text, log.join('\n')]) {
      expect(place).toContain(`The certificate of ${new URL(cmsUrl).host} is not accepted (DEPTH_ZERO_SELF_SIGNED_CERT)`);
      expect(place).toContain('CONFIG.md');
    }
  });

  it('keeps the original reason of other errors', async () => {
    const { fetch } = createOutgoing(undefined);
    close(local);
    await expect(fetch(localUrl)).rejects.toMatchObject({
      name: 'TypeError', message: 'fetch failed (ECONNREFUSED)', cause: { code: 'ECONNREFUSED' },
    });
  });

  it('leaves a request that was given up as it is', async () => {
    const { fetch } = createOutgoing(undefined);
    await expect(fetch(localUrl, { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: 'AbortError' });
    const silent = http.createServer(() => {});
    const url = await listen(silent);
    await expect(fetch(url, { signal: AbortSignal.timeout(50) })).rejects.toMatchObject({ name: 'TimeoutError' });
    close(silent);
  });
});
