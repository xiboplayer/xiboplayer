// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// Requests the local server makes for others: who may ask, and for what.
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import dns from 'dns';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createProxyApp } from './proxy.js';
import { getLanIp } from './discovery.js';
import { isForbiddenAddress } from './stream-fetch.js';

const KEY = 'cms-key-marker';
const TOKEN = 'token-marker';
const API = '/player/api/v2';
const FOREIGN = { Origin: 'https://other.example' };
const lanIp = getLanIp();
let dir, server, port, cms, cmsUrl, other, otherSeen, answer, exit;

const listen = (s, address) => new Promise((resolve) => { s.listen(0, address, () => resolve(s.address().port)); });
const close = (s) => { s.closeAllConnections(); s.close(); };

beforeAll(async () => {
  global.fetch = global.__nativeFetch || globalThis.fetch;
  cms = http.createServer((req, res) => { otherSeen.push({ at: 'cms', url: req.url, auth: req.headers.authorization }); res.end('from-cms'); });
  cmsUrl = `http://localhost:${await listen(cms, 'localhost')}`;
  // A server that is not the CMS, reachable over the network if there is one
  other = http.createServer((req, res) => {
    otherSeen.push({ at: 'other', url: req.url, auth: req.headers.authorization });
    answer(req, res);
  });
  await listen(other, '0.0.0.0');
});
afterAll(() => { close(cms); close(other); });

async function start(pwaConfig) {
  if (server) close(server);
  const app = createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig });
  server = http.createServer(app);
  port = await listen(server, '0.0.0.0');
}
beforeEach(async () => {
  otherSeen = [];
  answer = (_req, res) => res.end('from-other');
  exit = vi.spyOn(process, 'exit').mockImplementation(() => {});
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-out-'));
  fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head></html>');
  await start({ cmsUrl, cmsKey: KEY, cmsId: 't' });
  await send('POST', '/auth-token', { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: TOKEN }) });
});
afterEach(() => {
  close(server);
  server = undefined;
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function send(method, url, { headers = {}, body, address = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const host = address === '127.0.0.1' ? 'localhost' : address;
    const req = http.request({ host: address, port, method, path: url, headers: { Host: `${host}:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
const viaStream = (url, options) => send('GET', `/stream-proxy?url=${encodeURIComponent(url)}`, options);
const viaXmds = (method, cmsParam, options) => send(method, `/xmds-proxy?cms=${encodeURIComponent(cmsParam)}`, options);
const settle = () => new Promise((resolve) => { setTimeout(resolve, 150); }); // /quit acts after 100 ms

describe('another site', () => {
  it('cannot make the server read its own player page', async () => {
    for (const host of ['localhost', '127.0.0.1', '[::ffff:127.0.0.1]', ...(lanIp ? [lanIp] : [])]) {
      const self = `http://${host}:${port}`;
      expect((await viaStream(`${self}/player/`, { headers: FOREIGN })).text, host).not.toContain(KEY);
      expect((await viaXmds('GET', `${self}/player/?`, { headers: FOREIGN })).text, host).not.toContain(KEY);
    }
  });

  it('cannot reach control routes or the store through the server', async () => {
    const self = `http://localhost:${port}`;
    await viaXmds('POST', `${self}/quit?`, { headers: FOREIGN });
    await viaXmds('PUT', `${self}/store/media/planted?`, { headers: { ...FOREIGN, 'Content-Type': 'text/xml' }, body: '<x/>' });
    await settle();
    expect(exit).not.toHaveBeenCalled();
    expect((await send('GET', '/store/media/planted')).status).toBe(204);
  });

  it('cannot use images, frames or links, which carry no Origin', async () => {
    for (const site of ['cross-site', 'same-site']) {
      const headers = { 'Sec-Fetch-Site': site, 'Sec-Fetch-Mode': 'navigate' };
      for (const url of [`/stream-proxy?url=${cmsUrl}`, `/xmds-proxy?cms=${cmsUrl}`, `${API}/media/file/1.png`, '/api/x', '/store/list', '/system/lan-ip']) {
        expect((await send('GET', url, { headers })).status, url).toBe(403);
      }
      // A packaged app shows the player in a frame
      expect((await send('GET', '/player/', { headers })).status).toBe(200);
      expect((await send('GET', '/player/', { headers: { ...headers, 'Sec-Fetch-Mode': 'no-cors' } })).status).toBe(403);
    }
    expect(otherSeen).toEqual([]);
  });
});

describe('another machine on the network', () => {
  it.skipIf(!lanIp)('gets nothing over HTTP', async () => {
    for (const url of ['/', '/player/', '/store/list', '/system/hardware', '/api/x', `${API}/media/file/1.png`, `/xmds-proxy?cms=${cmsUrl}`, `/stream-proxy?url=${cmsUrl}`]) {
      expect((await send('GET', url, { address: lanIp })).status, url).toBe(403);
    }
    expect(otherSeen).toEqual([]);
  });

  it.skipIf(!lanIp)('neither receives the token nor replaces a stored file', async () => {
    const file = `${API}/media/file/7.png`;
    expect((await send('GET', file, { headers: { 'X-Store-MD5': createHash('md5').update('from-cms').digest('hex') } })).text).toBe('from-cms');
    otherSeen = [];
    await send('GET', file, {
      address: lanIp,
      headers: { 'X-Cms-Download-Url': `http://${lanIp}:${other.address().port}/x`, 'X-Store-MD5': 'bbb' },
    });
    expect(otherSeen).toEqual([]);
    expect((await send('GET', file)).text).toBe('from-cms');
  });
});

describe('the player page', () => {
  it('reaches its CMS', async () => {
    expect((await viaXmds('POST', cmsUrl, { headers: { 'Content-Type': 'text/xml' }, body: '<x/>' })).text).toBe('from-cms');
    expect((await viaXmds('POST', `${cmsUrl}/sub`, { headers: { 'Content-Type': 'text/xml' }, body: '<x/>' })).text).toBe('from-cms');
  });

  it('cannot use the CMS proxy for another server', async () => {
    const foreign = `http://localhost:${other.address().port}`;
    for (const cmsParam of [foreign, `${cmsUrl}@localhost:${other.address().port}`, 'file:///etc', 'data:text/html,x', 'x']) {
      expect((await viaXmds('GET', cmsParam)).status, cmsParam).toBeGreaterThanOrEqual(400);
    }
    expect(otherSeen).toEqual([]);
  });

  it('can reach the CMS it knows while the server has none, but never the server itself', async () => {
    await start(undefined);
    expect((await viaXmds('POST', cmsUrl)).text).toBe('from-cms');
    const hosts = ['localhost', ...(lanIp ? [lanIp] : [])];
    for (const host of hosts) expect((await viaXmds('POST', `http://${host}:${port}/quit?`)).status).toBe(403);
    await settle();
    expect(exit).not.toHaveBeenCalled();
  });

  it('downloads from the address the CMS gives, with the token for the CMS only', async () => {
    const get = (n, url) => send('GET', `${API}/media/file/${n}.png`, { headers: { 'X-Cms-Download-Url': url } });
    expect((await get(1, `http://localhost:${other.address().port}/cdn`)).text).toBe('from-other');
    expect((await get(2, `${cmsUrl}/xmds.php?file=2`)).text).toBe('from-cms');
    expect(otherSeen.map((r) => r.auth)).toEqual([undefined, `Bearer ${TOKEN}`]);
  });
});

describe('streams', () => {
  it('never come from this machine or a link-local address', async () => {
    const lookup = vi.spyOn(dns, 'lookup').mockImplementation((_name, options, done) => {
      const found = [{ address: '127.0.0.1', family: 4 }];
      if (options.all) done(null, found); else done(null, found[0].address, 4);
    });
    const p = other.address().port;
    for (const host of ['127.0.0.1', '127.1', '2130706433', '0.0.0.0', '[::1]', '[::ffff:7f00:1]', 'localhost', 'stream.example', '169.254.1.1', '[fe80::1]']) {
      const res = await viaStream(`http://${host}:${p}/a.m3u8`);
      expect(res.status, host).toBe(403);
    }
    expect(lookup).toHaveBeenCalled();
    expect(otherSeen).toEqual([]);
  });

  it('never come from another address of this machine', async () => {
    const own = [{ address: '10.1.2.3' }, { address: 'fd00::5' }, { address: 'fe80::7' }];
    vi.spyOn(os, 'networkInterfaces').mockReturnValue({ eth0: own });
    for (const address of ['10.1.2.3', '::ffff:10.1.2.3', 'fd00::5', 'fd00:0:0::5']) expect(isForbiddenAddress(address), address).toBe(true);
    for (const address of ['10.1.2.4', '192.168.1.5', 'fd00::6', '203.0.113.9']) expect(isForbiddenAddress(address), address).toBe(false);
    vi.restoreAllMocks();
    if (!lanIp) return;
    expect((await viaStream(`http://${lanIp}:${other.address().port}/a.m3u8`)).status).toBe(403);
    expect(otherSeen).toEqual([]);
  });

  describe.skipIf(!lanIp)('from the local network', () => {
    // The only address a test can reach is one of this machine: pretend it is not
    beforeEach(() => { vi.spyOn(os, 'networkInterfaces').mockReturnValue({}); });

    const at = (name) => `http://${lanIp}:${other.address().port}/live/${name}`;

    it('are passed on, with playlists rewritten', async () => {
      answer = (req, res) => {
        if (req.url.endsWith('.m3u8')) return res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end('#EXTM3U\n#EXTINF:4,\nseg1.ts\nhttps://cdn.example/seg2.ts\n');
        res.writeHead(200, { 'Content-Type': 'video/mp2t' }).end('segment');
      };
      const list = await viaStream(at('a.m3u8'));
      expect(list.status).toBe(200);
      expect(list.text).toBe(`#EXTM3U\n#EXTINF:4,\n/stream-proxy?url=${encodeURIComponent(at('seg1.ts'))}\n/stream-proxy?url=${encodeURIComponent('https://cdn.example/seg2.ts')}\n`);
      const segment = await viaStream(at('seg1.ts'));
      expect([segment.status, segment.headers['content-type'], segment.text]).toEqual([200, 'video/mp2t', 'segment']);
    });

    it('have the keys, headers and other tracks of a playlist rewritten too', async () => {
      const list = (rewrite) => ['#EXTM3U',
        `#EXT-X-KEY:METHOD=AES-128,URI="${rewrite('key.bin?a=1&b=2')}",IV=0x1`,
        `#EXT-X-MAP:URI="${rewrite('../init.mp4')}",BYTERANGE="100@0"`,
        `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="URI=x",URI="${rewrite('https://cdn.example/audio.m3u8')}"`,
        '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://key-1",KEYFORMAT="com.apple"',
        '#EXT-X-KEY:METHOD=AES-128,URI="data:text/plain;base64,AAAA"',
        '#EXT-X-MEDIA:TYPE=CLOSED-CAPTIONS,GROUP-ID="cc",NAME="x",URI=""',
        '# a comment with URI="page"', '#EXTINF:4,URI="title"', rewrite('seg 1.ts'), ''].join('\n');
      answer = (_req, res) => res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(list((uri) => uri));
      expect((await viaStream(at('a.m3u8'))).text)
        .toBe(list((uri) => `/stream-proxy?url=${encodeURIComponent(new URL(uri, at('a.m3u8')).href)}`));
    });

    it('can be asked for a part of a segment', async () => {
      answer = (req, res) => res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 2-3/10' }).end(req.headers.range);
      const res = await viaStream(at('all.mp4'), { headers: { Range: 'bytes=2-3' } });
      expect([res.status, res.headers['content-range'], res.text]).toEqual([206, 'bytes 2-3/10', 'bytes=2-3']);
    });

    it('may be redirected, but not to this machine', async () => {
      answer = (req, res) => {
        if (req.url === '/live/self') return res.writeHead(302, { Location: `http://localhost:${port}/player/` }).end();
        if (req.url === '/live/a.m3u8') return res.writeHead(302, { Location: '/moved/b.m3u8' }).end();
        if (req.url === '/live/loop') return res.writeHead(302, { Location: '/live/loop' }).end();
        res.writeHead(200, { 'Content-Type': 'application/x-mpegURL' }).end('seg.ts');
      };
      expect((await viaStream(at('self'))).status).toBe(403);
      expect((await viaStream(at('loop'))).status).toBe(502);
      expect((await viaStream(at('a.m3u8'))).text).toBe(`/stream-proxy?url=${encodeURIComponent(at('seg.ts').replace('/live/', '/moved/'))}`);
    });

    it.each(['text/html', 'text/html; charset=utf-8', 'image/svg+xml', 'application/javascript', 'application/xhtml+xml', 'text/xml'])(
      'are never %s on the address of the player', async (type) => {
        answer = (_req, res) => res.writeHead(200, { 'Content-Type': type }).end('<script>1</script>');
        const page = await viaStream(at('page'));
        expect([page.status, page.text.includes('<script>')]).toEqual([415, false]);
        const named = await viaStream(at('page.ts')); // some servers label segments wrongly
        expect([named.status, named.headers['content-type'], named.headers['x-content-type-options']]).toEqual([200, 'video/mp2t', 'nosniff']);
      });

    it('may come without a type, as encryption keys do', async () => {
      const res = await viaStream(at('key'));
      expect([res.status, res.headers['content-type'], res.text]).toEqual([200, 'application/octet-stream', 'from-other']);
    });
  });
});
