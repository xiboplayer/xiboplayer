// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// The CMS sends its players to another CMS: the local server lets the player
// register there while it is still configured for the old one.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { createProxyApp } from './proxy.js';
import { readNewCmsAddress } from './cms-transfer.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const soap = (display) => `<Envelope><Body><ns1:RegisterDisplayResponse><ActivationMessage>${escapeXml(display)}</ActivationMessage></ns1:RegisterDisplayResponse></Body></Envelope>`;

describe('readNewCmsAddress', () => {
  it.each([
    ['SOAP', soap('<display code="READY"><newCmsAddress>https://new.example/a?b=1&amp;c=2</newCmsAddress><newCmsKey>k</newCmsKey></display>'), 'https://new.example/a?b=1&c=2'],
    ['SOAP, Windows profile', soap('<display code="READY"><NewCmsAddress type="string">https://new.example</NewCmsAddress></display>'), 'https://new.example'],
    ['REST', JSON.stringify({ display: { newCmsAddress: 'https://new.example' } }), 'https://new.example'],
    ['REST, Windows profile', JSON.stringify({ display: { NewCmsAddress: 'https://new.example' } }), 'https://new.example'],
  ])('reads the address from the registration answer over %s', (_name, answer, address) => {
    expect(readNewCmsAddress(answer)).toBe(address);
  });

  it.each([
    ['an empty element', soap('<display code="READY"><newCmsAddress/><newCmsKey></newCmsKey></display>')],
    ['no element', soap('<display code="WAITING"/>')],
    ['an empty element over REST', JSON.stringify({ display: { newCmsAddress: [] } })],
    ['no address over REST', JSON.stringify({ display: {} })],
  ])('is empty for %s', (_name, answer) => {
    expect(readNewCmsAddress(answer)).toBe('');
  });

  it.each([
    ['another SOAP answer', '<Envelope><Body><ScheduleResponse>&lt;newCmsAddress&gt;https://x.example&lt;/newCmsAddress&gt;</ScheduleResponse></Body></Envelope>'],
    ['an error page', '<html>502</html>'],
    ['broken JSON', '{"display":'],
    ['a JSON error', '{"error":"no"}'],
  ])('says nothing about %s', (_name, answer) => {
    expect(readNewCmsAddress(answer)).toBeNull();
  });
});

describe('/xmds-proxy during a CMS transfer', () => {
  let servers, seen, oldCms, newCms, otherCms, base;

  const listen = (handler) => new Promise((resolve) => {
    const server = http.createServer(handler);
    servers.push(server);
    server.listen(0, 'localhost', () => resolve(`http://localhost:${server.address().port}`));
  });
  /** A CMS that announces the address in `cms.next` */
  const startCms = async (name) => {
    const cms = { next: '' };
    cms.url = await listen((req, res) => {
      seen.push(name);
      if (cms.down) return res.writeHead(502).end('<html>502</html>');
      if (req.url.startsWith('/player/api/v2/displays')) return res.end(JSON.stringify({ display: { newCmsAddress: cms.next || [] } }));
      res.end(soap(`<display code="READY"><newCmsAddress>${escapeXml(cms.next)}</newCmsAddress></display>`));
    });
    return cms;
  };
  const post = (path, body) => realFetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': typeof body === 'string' ? 'text/xml' : 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const registerAt = async (url) => (await post(`/xmds-proxy?cms=${encodeURIComponent(url)}&v=5`, '<x/>')).status;

  beforeAll(() => { global.fetch = realFetch; });
  beforeEach(async () => {
    servers = []; seen = [];
    [oldCms, newCms, otherCms] = [await startCms('old'), await startCms('new'), await startCms('other')];
    base = await listen(createProxyApp({ pwaPath: os.tmpdir(), pwaConfig: { cmsUrl: oldCms.url, cmsKey: 'k' } }));
  });
  afterEach(() => { for (const s of servers) { s.closeAllConnections(); s.close(); } });

  it('allows the new CMS only after the configured CMS has named it', async () => {
    expect(await registerAt(newCms.url)).toBe(403);
    oldCms.next = `${newCms.url}/sub/`;
    expect(await registerAt(oldCms.url)).toBe(200);
    expect(await registerAt(newCms.url)).toBe(200);
    expect(await registerAt(otherCms.url)).toBe(403);
    expect(seen).toEqual(['old', 'new']);
  });

  it('allows it when the CMS named it over REST', async () => {
    oldCms.next = newCms.url;
    expect((await post('/player/api/v2/displays', {})).status).toBe(200);
    expect(await registerAt(newCms.url)).toBe(200);
  });

  it('keeps the old CMS allowed, and the new one while the old does not answer', async () => {
    oldCms.next = newCms.url;
    await registerAt(oldCms.url);
    oldCms.down = true;
    expect(await registerAt(oldCms.url)).toBe(502);
    expect(await registerAt(newCms.url)).toBe(200);
  });

  it('refuses the new CMS again when the transfer is cancelled', async () => {
    oldCms.next = newCms.url;
    await registerAt(oldCms.url);
    oldCms.next = '';
    await registerAt(oldCms.url);
    expect(await registerAt(newCms.url)).toBe(403);
  });

  it('does not follow what the new CMS announces before the player has moved', async () => {
    oldCms.next = newCms.url;
    newCms.next = otherCms.url;
    await registerAt(oldCms.url);
    await registerAt(newCms.url);
    expect(await registerAt(otherCms.url)).toBe(403);
    expect(await registerAt(newCms.url)).toBe(200);
  });

  it('allows only the new CMS once the player has moved', async () => {
    oldCms.next = newCms.url;
    await registerAt(oldCms.url);
    expect((await post('/config', { cmsUrl: newCms.url, cmsKey: 'k2' })).status).toBe(200);
    expect(await registerAt(newCms.url)).toBe(200);
    expect(await registerAt(oldCms.url)).toBe(403);
  });

  it('stays with the old CMS when the configuration cannot be saved, and moves once it can', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cms-transfer-'));
    try {
      const configFilePath = path.join(dir, 'config', 'config.json');
      fs.writeFileSync(path.join(dir, 'config'), ''); // a file where the folder should be
      const app = createProxyApp({
        pwaPath: os.tmpdir(), pwaConfig: { cmsUrl: oldCms.url, cmsKey: 'k' }, configFilePath, dataDir: path.join(dir, 'data'),
      });
      base = await listen(app);
      const stores = () => fs.readdirSync(path.join(dir, 'data'), { recursive: true }).sort();
      const before = stores();
      oldCms.next = newCms.url;
      await registerAt(oldCms.url);

      const refused = await post('/config', { cmsUrl: newCms.url, cmsKey: 'k2' });
      expect(refused.status).toBe(500);
      expect(await refused.json()).toEqual({ error: 'config.json could not be written' });
      expect(stores()).toEqual(before);
      expect(await registerAt(oldCms.url)).toBe(200);
      expect(await registerAt(newCms.url)).toBe(200);

      fs.rmSync(path.join(dir, 'config'));
      expect((await post('/config', { cmsUrl: newCms.url, cmsKey: 'k2' })).status).toBe(200);
      expect(JSON.parse(fs.readFileSync(configFilePath, 'utf8'))).toMatchObject({ cmsUrl: newCms.url, cmsKey: 'k2' });
      expect(await registerAt(oldCms.url)).toBe(403);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
