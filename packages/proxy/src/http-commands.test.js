// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// HTTP commands of the CMS, sent to devices by the local server.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { registerLogSink } from '@xiboplayer/utils';
import { createProxyApp } from './proxy.js';
import { getLanIp } from './discovery.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
const lanIp = getLanIp();
let cms, cmsUrl, layouts, dataDir, commands, device, deviceUrl, seen, answer, server, port, log;
registerLogSink((entry) => log.push(entry.args.map(String).join(' ')));

const listen = (s, address = 'localhost') => new Promise((resolve) => { s.listen(0, address, () => resolve(s.address().port)); });
const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  log = []; seen = []; commands = []; layouts = {};
  answer = (_req, res) => res.end('done');
  // As the CMS answers: XML inside XML for SOAP, commands keyed by code for REST
  cms = http.createServer((req, res) => {
    if (req.url.startsWith('/player/api/v2/displays')) {
      return res.end(JSON.stringify({ display: { commands: Object.fromEntries(commands.map((c, i) => [`C${i}`, { commandString: c, validationString: [] }])) } }));
    }
    const layout = req.url.match(/^\/player\/api\/v2\/layouts\/(\d+)$/) || req.url.match(/^\/xmds\.php\?.*itemId=(\d+)/);
    if (layout) return res.end(layouts[layout[1]]);
    const xml = `<display code="READY"><commands>${commands.map((c, i) => `<C${i}><commandString>${escapeXml(c)}</commandString></C${i}>`).join('')}</commands></display>`;
    res.end(`<Envelope><Body><RegisterDisplayResponse><ActivationMessage>${escapeXml(xml)}</ActivationMessage></RegisterDisplayResponse></Body></Envelope>`);
  });
  cmsUrl = `http://localhost:${await listen(cms)}`;
  device = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); answer(req, res); });
  });
  deviceUrl = `http://localhost:${await listen(device)}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'http-commands-'));
  server = http.createServer(createProxyApp({ pwaPath: os.tmpdir(), dataDir, allowShellCommands: true, pwaConfig: { cmsUrl } }));
  port = await listen(server, '0.0.0.0');
});
afterEach(() => {
  vi.restoreAllMocks();
  for (const s of [server, device, cms]) { s.closeAllConnections(); s.close(); }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function post(url, body, { method = 'POST', headers = {}, address = 'localhost' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, method, path: url, headers: { Host: `${address}:${port}`, 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(typeof body === 'string' ? body : JSON.stringify(body));
  });
}
const registerSoap = (list, base = cmsUrl) => { commands = list; return post(`/xmds-proxy?cms=${encodeURIComponent(base)}`, '<x/>', { headers: { 'Content-Type': 'text/xml' } }); };
const registerRest = (list) => { commands = list; return post('/player/api/v2/displays', {}); };
const run = (commandString, options) => post('/http-command', { commandString }, options);

const full = () => `http|${deviceUrl}/relay?on=1&x=<2>|application/json|${JSON.stringify({ method: 'put', headers: JSON.stringify({ 'X-Key': 'SECRET-1' }), body: '{"text":"a|b & \\"c\\""}' })}`;

describe('POST /http-command', () => {
  it.each([['SOAP', registerSoap], ['REST', registerRest]])('sends a command received over %s as the CMS wrote it', async (_name, register) => {
    answer = (_req, res) => res.writeHead(202).end('accepted');
    expect((await register([full(), 'shell|reboot'])).status).toBe(200);
    expect((await run(full())).json()).toEqual({ status: 202, body: 'accepted', truncated: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'PUT', url: '/relay?on=1&x=%3C2%3E', body: '{"text":"a|b & \\"c\\""}' });
    expect(seen[0].headers).toMatchObject({ 'x-key': 'SECRET-1', 'content-type': 'application/json' });
  });

  it('posts when the command has no options', async () => {
    await registerSoap([`http|${deviceUrl}/x`]);
    expect((await run(`http|${deviceUrl}/x`)).json().status).toBe(200);
    expect(seen[0]).toMatchObject({ method: 'POST', body: '' });
  });

  it('passes on the status of a device that refuses', async () => {
    answer = (_req, res) => res.writeHead(500).end();
    await registerSoap([full()]);
    expect((await run(full())).json()).toEqual({ status: 500, body: '', truncated: false });
  });

  it('limits the size and the time of an answer', async () => {
    await registerSoap([full()]);
    answer = (_req, res) => { const more = () => { while (res.write('x'.repeat(65536))); res.once('drain', more); }; more(); };
    const endless = (await run(full())).json();
    expect([endless.body.length, endless.truncated]).toEqual([65536, true]);

    answer = () => {};
    const timeout = AbortSignal.timeout;
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => timeout.call(AbortSignal, 50));
    expect((await run(full())).status).toBe(504);
  });

  it('says when a device cannot be reached or a command cannot be read', async () => {
    const dead = 'http|http://localhost:1/x';
    const broken = [`http|${deviceUrl}/|application/json|{"method":`, 'http|ftp://localhost/x', 'http|file:///etc/passwd', 'http|',
      `http|${deviceUrl}/|application/json|{"headers":{"X":"SECRET\\n-2"}}`];
    await registerSoap([dead, ...broken]);
    expect((await run(dead)).status).toBe(502);
    for (const command of broken) {
      const res = await run(command);
      expect([res.status, res.text.includes('SECRET')], command).toEqual([400, false]);
    }
    expect(seen).toEqual([]);
  });

  it('keeps addresses, keys and answers out of the log', async () => {
    answer = (_req, res) => res.end('SECRET-3');
    const command = full().replace('/relay?on=1', '/SECRET-4?key=SECRET-5');
    await registerSoap([command]);
    expect((await run(command)).status).toBe(200);
    expect(log.join('\n')).toContain(`PUT ${deviceUrl}`);
    expect(log.join('\n')).not.toContain('SECRET');
  });
});

describe('nobody can send anything else', () => {
  it('only the player page may ask', async () => {
    await registerSoap([full()]);
    const others = [{ Origin: 'https://other.example' }, { Origin: 'null' }, { Host: 'other.example' }, { 'Sec-Fetch-Site': 'cross-site' }];
    for (const headers of others) expect((await run(full(), { headers })).status).toBe(403);
    if (lanIp) expect((await run(full(), { address: lanIp })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('only commands of the CMS are sent, unchanged', async () => {
    expect((await run(full())).status).toBe(403); // before registration
    await registerSoap([full()]);
    for (const other of [`http|${deviceUrl}/`, full().replace('relay', 'other'), full().replace('put', 'delete'), `${full()} `.replace('SECRET-1', 'x'), '', undefined, { a: 1 }, ['http|x']]) {
      expect((await run(other)).status, JSON.stringify(other)).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it('a command the CMS has withdrawn is not sent any more', async () => {
    await registerSoap([full()]);
    await registerSoap([]);
    expect((await run(full())).status).toBe(403);
  });

  it('commands are not taken from another server, nor from other answers', async () => {
    await registerSoap([full()], deviceUrl); // refused: not the CMS
    await post('/player/api/v2/other', { commandString: full() });
    expect((await run(full())).status).toBe(403);

    // The server does not know its CMS yet: any address could be given
    server.close();
    server = http.createServer(createProxyApp({ pwaPath: os.tmpdir() }));
    port = await listen(server, '0.0.0.0');
    await registerSoap([full()]);
    expect((await run(full())).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('the server itself is never the target, not even after a redirect', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {});
    const hosts = ['localhost', '127.0.0.1', ...(lanIp ? [lanIp] : [])];
    const own = hosts.map((host) => `http|http://${host}:${port}/quit||{"headers":{"X-Xiboplayer-Forwarded":"","Origin":"http://localhost:${port}"}}`);
    const viaDevice = `http|${deviceUrl}/redirect`;
    answer = (_req, res) => res.writeHead(307, { Location: `http://localhost:${port}/quit` }).end();
    await registerSoap([...own, viaDevice]);
    for (const command of [...own, viaDevice]) expect((await run(command)).json().status, command).toBe(403);
    await new Promise((resolve) => { setTimeout(resolve, 150); });
    expect(exit).not.toHaveBeenCalled();
  });
});

describe('commands written in a layout', () => {
  /** PHP's urlencode() */
  const urlencode = (text) => encodeURIComponent(text).replace(/%20/g, '+');
  const layoutWith = (command, option = 'linuxCommand') =>
    `<layout><region><media type="shellcommand"><options><commandType>createCommand</commandType><${option}>${urlencode(command)}</${option}></options></media></region></layout>`;
  const LAYOUT = '/player/api/v2/layouts/7';
  const download = (headers) => post(LAYOUT, undefined, { method: 'GET', headers });
  const store = (text) => post(`/store${LAYOUT}`, text, { method: 'PUT', headers: { 'Content-Type': 'text/xml' } });
  const runFrom = (layoutId, commandString = full()) => post('/http-command', { commandString, layoutId });

  it.each(['globalCommand', 'linuxCommand', 'windowsCommand', 'chromeosCommand'])('are sent if the CMS wrote the layout (%s)', async (option) => {
    layouts[7] = layoutWith(full(), option);
    await download();
    expect((await runFrom(7)).status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'PUT', url: '/relay?on=1&x=%3C2%3E' });
  });

  it('are still sent after the player stores the same layout again', async () => {
    layouts[7] = layoutWith(full());
    await download();
    await store(layouts[7]);
    expect((await runFrom(7)).status).toBe(200);
  });

  it('are refused if a page wrote or changed the layout', async () => {
    await store(layoutWith(full()));
    expect((await runFrom(7)).status).toBe(403);

    layouts[8] = layoutWith('http|http://relay.local/on');
    await post('/player/api/v2/layouts/8', undefined, { method: 'GET' });
    await post('/store/player/api/v2/layouts/8', layoutWith(full()), { method: 'PUT', headers: { 'Content-Type': 'text/xml' } });
    expect((await runFrom(8)).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('are refused if the file came from the CMS under another name', async () => {
    layouts[6] = layoutWith(full());
    await download({ 'X-Cms-Download-Url': `${cmsUrl}/xmds.php?type=M&itemId=6` });
    expect((await runFrom(7)).status).toBe(403);
  });

  it('are refused if the layout does not have them, or is not named', async () => {
    layouts[7] = `${layoutWith(full())}<text>${full()}</text>`;
    await download();
    expect((await runFrom(7, `http|${deviceUrl}/other`)).status).toBe(403);
    for (const id of [undefined, null, 8, '', '../layouts/7', '7/', [7, 7], { id: 7 }]) {
      expect((await runFrom(id)).status, JSON.stringify(id)).toBe(403);
    }
    expect(seen).toEqual([]);
  });

  it('are run if they are shell commands that the CMS wrote', async () => {
    const shell = (layoutId, commandString) => post('/shell-command', { commandString, layoutId });
    layouts[7] = layoutWith('shell|echo "a|b" && echo <c>');
    await download();
    expect((await shell(7, 'shell|echo "a|b" && echo d')).status).toBe(403);
    expect((await shell(undefined, 'shell|echo "a|b" && echo d')).status).toBe(403);

    layouts[7] = layoutWith('shell|echo "a|b"');
    await store('<layout/>'); // the stored copy is no longer the CMS's
    await store(layouts[7]);
    expect((await shell(7, 'shell|echo "a|b"')).status).toBe(403);

    layouts[9] = layoutWith('shell|echo "a|b"');
    await post('/player/api/v2/layouts/9', undefined, { method: 'GET' });
    expect((await shell(9, 'shell|echo "a|b"')).json()).toMatchObject({ success: true, stdout: 'a|b' });
    expect((await shell(8, 'shell|echo "a|b"')).status).toBe(403);
    expect((await shell(undefined, 'shell|echo "a|b"')).status).toBe(403);
  });

  it('must be HTTP commands that can be decoded', async () => {
    layouts[7] = '<globalCommand>shell%7Ctouch+x</globalCommand><linuxCommand>http%7C%zz</linuxCommand>';
    await download();
    expect((await runFrom(7, 'shell|touch x')).status).toBe(403);
    expect((await runFrom(7, 'http|%zz')).status).toBe(403);
  });
});
