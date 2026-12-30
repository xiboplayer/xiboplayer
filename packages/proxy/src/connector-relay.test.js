// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// Requests of data connector scripts, made by the local server.
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { registerLogSink } from '@xiboplayer/utils';
import { scriptOrigins } from './connector-relay.js';
import { createProxyApp } from './proxy.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
const DEPENDENCIES = '/player/api/v2/dependencies';
let cms, cmsUrl, scripts, api, apiUrl, other, otherUrl, seen, answer, server, port, dataDir, log;
registerLogSink((entry) => log?.push(entry.args.map(String).join(' ')));

const listen = (s) => new Promise((resolve) => { s.listen(0, 'localhost', () => resolve(s.address().port)); });
const recorder = (name) => http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => { seen.push({ name, method: req.method, url: req.url, headers: req.headers, body }); answer(req, res); });
});

function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: 'localhost', port, method, path: url, headers: { Host: `localhost:${port}`, ...headers } }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
const relay = (body, headers) =>
  request('POST', '/data-connector/request', JSON.stringify(body), { 'Content-Type': 'application/json', ...headers });

beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  log = []; seen = []; scripts = {};
  answer = (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.end('{"free":3}'); };
  cms = http.createServer((req, res) => {
    const script = scripts[req.url.split('/').pop()];
    res.statusCode = script === undefined ? 404 : 200;
    res.end(script);
  });
  api = recorder('api');
  other = recorder('other');
  apiUrl = `http://localhost:${await listen(api)}`;
  otherUrl = `http://localhost:${await listen(other)}`;
  cmsUrl = `http://localhost:${await listen(cms)}`;
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'connector-relay-'));
  server = http.createServer(createProxyApp({
    pwaPath: os.tmpdir(), dataDir, pwaConfig: { cmsUrl },
  }));
  port = await listen(server);
});
afterEach(() => {
  for (const s of [server, api, other, cms]) { s.closeAllConnections(); s.close(); }
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** The player downloads the script, as it does with every required file */
async function download(name, script) {
  scripts[name] = script;
  await request('GET', `${DEPENDENCIES}/${name}`);
}

describe('scriptOrigins', () => {
  it('finds the servers that a script names', () => {
    expect([...scriptOrigins(`
      // see https://docs.example.com/page.
      xiboDC.makeRequest('https://API.example.com/v1?x=' + id);
      const url = \`http://10.0.0.5:8080/\${room}\`; const other = "https://" + host;
      fetch(\`https://\${host}/x\`);`)]).toEqual([
      'https://docs.example.com', 'https://api.example.com', 'http://10.0.0.5:8080',
    ]);
  });
});

describe('POST /data-connector/request', () => {
  it('asks a server that the script names, and returns the answer', async () => {
    await download('dataSet_3.js', `xiboDC.makeRequest('${apiUrl}/rooms')`);
    const res = await relay({
      script: 'dataSet_3.js', url: `${apiUrl}/rooms?floor=2`, method: 'POST', headers: { 'X-Key': 'k' }, body: '{"a":1}',
    });
    expect(res.json()).toEqual({ status: 200, body: '{"free":3}' });
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/rooms?floor=2', body: '{"a":1}' });
    expect(seen[0].headers['x-key']).toBe('k');
  });

  it('passes on the errors of that server', async () => {
    await download('dataSet_3.js', `'${apiUrl}'`);
    answer = (_req, res) => { res.statusCode = 404; res.end('no such room'); };
    expect((await relay({ script: 'dataSet_3.js', url: `${apiUrl}/x` })).json()).toEqual({ status: 404, body: 'no such room' });
  });

  it('refuses a server that the script does not name', async () => {
    await download('dataSet_3.js', `'${apiUrl}'`);
    expect((await relay({ script: 'dataSet_3.js', url: `${otherUrl}/x` })).status).toBe(403);
    expect((await relay({ script: 'dataSet_4.js', url: `${apiUrl}/x` })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('refuses names that are not of a data connector script', async () => {
    await download('bundle.min.js', `'${apiUrl}'`);
    for (const script of ['bundle.min.js', '../dataSet_3.js', '', undefined, 3]) {
      expect((await relay({ script, url: `${apiUrl}/x` })).status).toBe(403);
    }
    expect((await relay({ script: 'dataSet_3.js', url: 'file:///etc/passwd' })).status).toBe(403);
    expect((await relay({ script: 'dataSet_3.js', url: 'nonsense' })).status).toBe(403);
  });

  it('does not trust a script that a page has put in the store', async () => {
    await request('PUT', `/store/player${DEPENDENCIES.slice(7)}/dataSet_5.js`, `'${otherUrl}'`, { 'Content-Type': 'text/plain' });
    expect((await relay({ script: 'dataSet_5.js', url: `${otherUrl}/x` })).status).toBe(403);
  });

  it('does not trust a script that comes from another server than the CMS', async () => {
    answer = (_req, res) => res.end(`'${otherUrl}'`);
    await request('GET', `${DEPENDENCIES}/dataSet_6.js`, undefined, { 'X-Cms-Download-Url': `${otherUrl}/evil.js` });
    seen = [];
    expect((await relay({ script: 'dataSet_6.js', url: `${otherUrl}/x` })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it('does not trust another file of the CMS stored under the name of a script', async () => {
    scripts['xmds.php?type=M&itemId=6'] = `'${otherUrl}'`;
    const headers = { 'X-Cms-Download-Url': `${cmsUrl}/xmds.php?type=M&itemId=6` };
    expect((await request('GET', `${DEPENDENCIES}/dataSet_6.js`, undefined, headers)).text).toContain(otherUrl);
    expect((await relay({ script: 'dataSet_6.js', url: `${otherUrl}/x` })).status).toBe(403);
  });

  it('still trusts a script that the player stores again without changes', async () => {
    const script = `'${apiUrl}'`;
    await download('dataSet_3.js', script);
    const store = (text) => request('PUT', '/store/player/api/v2/dependencies/dataSet_3.js', text, { 'Content-Type': 'text/plain' });
    await store(script);
    expect((await relay({ script: 'dataSet_3.js', url: `${apiUrl}/x` })).status).toBe(200);
    await store(`${script} '${otherUrl}'`);
    expect((await relay({ script: 'dataSet_3.js', url: `${apiUrl}/x` })).status).toBe(403);
  });

  it('never asks the local server itself', async () => {
    await download('dataSet_3.js', `'http://localhost:${port}'`);
    expect((await relay({ script: 'dataSet_3.js', url: `http://localhost:${port}/config` })).json().status).toBe(403);
  });

  it('says so when the server cannot be reached, without its address in the log', async () => {
    await download('dataSet_3.js', `'http://localhost:1'`);
    log = [];
    const res = await relay({ script: 'dataSet_3.js', url: 'http://localhost:1/rooms?key=secret' });
    expect(res.status).toBe(502);
    expect(log.join('\n')).not.toContain('secret');
  });

  it('refuses an answer that is too large', async () => {
    await download('dataSet_3.js', `'${apiUrl}'`);
    answer = (_req, res) => res.end('x'.repeat(6 * 1024 * 1024));
    expect((await relay({ script: 'dataSet_3.js', url: `${apiUrl}/x` })).status).toBe(502);
  });

  it('refuses requests that cannot be made', async () => {
    await download('dataSet_3.js', `'${apiUrl}'`);
    expect((await relay({ script: 'dataSet_3.js', url: apiUrl, headers: { 'bad name': 'x' } })).status).toBe(400);
    expect((await relay({ script: 'dataSet_3.js', url: apiUrl, method: 'BAD METHOD' })).status).toBe(400);
  });
});
