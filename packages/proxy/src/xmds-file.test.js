// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
//
// Downloads from a CMS that sends files over SOAP only (SENDFILE_MODE off),
// from its file list to the store, against a stub CMS.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { registerLogSink } from '@xiboplayer/utils';
import { createProxyApp } from './proxy.js';
import { DownloadTask } from '../../cache/src/download-manager.js';

const MB = 1024 * 1024;
const realFetch = global.__nativeFetch || globalThis.fetch;
const md5Of = (content) => createHash('md5').update(content).digest('hex');
let dir, cms, server, base, files, calls, disturb, log;
registerLogSink((entry) => log.push(entry.args.map(String).join(' ')));

/** Answers like the CMS: parameters by name, spelled as in its WSDL. */
function soap(req, res) {
  let xml = '';
  req.on('data', (d) => { xml += d; });
  req.on('end', () => {
    const query = new URL(req.url, 'http://x').searchParams;
    const param = (name) => xml.match(new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`))?.[1].replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const method = xml.match(/<tns:(\w+)>/)[1];
    const dependency = method === 'GetDependency';
    const call = {
      method, v: query.get('v'), type: param('fileType'), id: param(dependency ? 'id' : 'fileId'),
      offset: Number(param('chunkOffset')), size: Number(param(dependency ? 'chunkSize' : 'chuckSize')),
    };
    calls.push(call);
    if (disturb?.(call, res)) return;
    const fault = (text) => res.writeHead(500).end(`<SOAP-ENV:Envelope><SOAP-ENV:Body><SOAP-ENV:Fault><faultcode>Receiver</faultcode><faultstring>${text}</faultstring></SOAP-ENV:Fault></SOAP-ENV:Body></SOAP-ENV:Envelope>`);
    if (param('serverKey') !== 'k<&>' || param('hardwareKey') !== 'hw-1') return fault('This Display is not authorised.');
    const content = files[`${call.type}/${call.id}`];
    if (!content) return fault('File not found');
    // A layout is always sent whole
    const piece = call.type === 'layout' ? content : content.subarray(call.offset, call.offset + call.size);
    if (piece.length === 0) return fault('Empty file');
    res.writeHead(200, { 'Content-Type': 'text/xml' }).end(`<SOAP-ENV:Envelope><SOAP-ENV:Body><ns1:${method}Response><file xsi:type="xsd:base64Binary">${piece.toString('base64')}</file></ns1:${method}Response></SOAP-ENV:Body></SOAP-ENV:Envelope>`);
  });
}

const listen = (s) => new Promise((resolve) => { s.listen(0, 'localhost', () => resolve(`http://localhost:${s.address().port}`)); });
beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  calls = []; files = {}; log = []; disturb = null;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proxy-getfile-'));
  cms = http.createServer(soap);
  server = http.createServer(createProxyApp({ pwaPath: dir, dataDir: dir, pwaConfig: { cmsUrl: await listen(cms), cmsKey: 'k<&>', cmsId: 't' }, downloadIdleMs: 300 }));
  base = await listen(server);
  global.fetch = (url, options) => realFetch(new URL(url, base), options);
});
afterEach(() => {
  vi.restoreAllMocks();
  global.fetch = realFetch;
  for (const s of [server, cms]) { s.closeAllConnections(); s.close(); }
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The entry of the file list, as XmdsClient passes it to the download manager. */
const entry = (type, id, name, content, extra) => {
  files[`${extra?.fileType || type}/${id}`] = content;
  return {
    type, id, size: content.length, md5: md5Of(content),
    path: `/player/api/v2/${type === 'layout' ? `layouts/${id}` : `${type === 'dependency' ? 'dependencies' : 'media/file'}/${name}`}`,
    cmsGetFile: encodeURIComponent(JSON.stringify({ type, id, size: content.length, hardwareKey: 'hw-1', ...extra })),
  };
};
const noise = (size) => Buffer.alloc(size, md5Of(String(size)));
const stored = async (file) => {
  const res = await realFetch(base + file.path);
  return { status: res.status, type: res.headers.get('content-type'), body: Buffer.from(await res.arrayBuffer()) };
};

describe('files over SOAP', () => {
  it('are fetched in pieces and stored', async () => {
    const file = entry('media', '42', '42.mp4', noise(2 * MB + 10));
    const blob = await new DownloadTask(file).start();
    expect(blob.size).toBe(file.size);
    expect(calls.map(({ offset, size }) => [offset, size])).toEqual([[0, MB], [MB, MB], [2 * MB, 10]]);
    expect(calls[0]).toMatchObject({ method: 'GetFile', type: 'media', id: '42' });

    calls = [];
    const { status, type, body } = await stored(file);
    expect({ status, type, same: body.equals(files['media/42']) }).toEqual({ status: 200, type: 'video/mp4', same: true });
    expect(calls).toEqual([]);
  });

  it('are never written outside the store', async () => {
    const res = await realFetch(`${base}/store/x/%2e%2e%2f%2e%2e%2f%2e%2e%2fout`, { method: 'PUT', body: 'x' });
    expect(res.status).toBe(400);
  });

  it('work for layouts, which come whole, and for dependencies', async () => {
    const layout = entry('layout', '7', null, Buffer.from('<layout/>'.repeat(200_000)));
    await new DownloadTask(layout).start();
    expect(calls).toHaveLength(1);
    expect((await stored(layout)).body.equals(files['layout/7'])).toBe(true);

    const oldStyle = entry('media', '-300000001', 'fonts.css', Buffer.from('a{}'));
    await new DownloadTask(oldStyle).start();
    expect((await stored(oldStyle)).type).toContain('text/css');

    const font = entry('dependency', 'f-1', 'Aileron.otf', noise(5), { fileType: 'font' });
    await new DownloadTask(font).start();
    expect(calls.at(-1)).toMatchObject({ method: 'GetDependency', v: '7', type: 'font', id: 'f-1' });
    expect((await stored(font)).body).toEqual(files['font/f-1']);
  });

  it('can be a chunk of a large file', async () => {
    const file = entry('media', '9', '9.mp4', noise(5 * MB));
    const headers = { Range: `bytes=${2 * MB}-${4 * MB - 1}`, 'X-Store-Chunk-Index': '1', 'X-Store-Num-Chunks': '3', 'X-Store-Chunk-Size': String(2 * MB), 'X-Cms-Get-File': file.cmsGetFile };
    const res = await realFetch(base + file.path, { headers });
    expect([res.status, res.headers.get('content-range')]).toEqual([206, `bytes ${2 * MB}-${4 * MB - 1}/${5 * MB}`]);
    expect(Buffer.from(await res.arrayBuffer()).equals(files['media/9'].subarray(2 * MB, 4 * MB))).toBe(true);
    expect(calls.map((c) => c.offset)).toEqual([2 * MB, 3 * MB]);
  });

  it('go on after a short failure, and wait for a slow piece', async () => {
    const file = entry('media', '42', '42.mp4', noise(2 * MB));
    let failures = 2;
    disturb = ({ offset }, res) => {
      if (offset === MB && failures-- > 0) { res.destroy(); return true; }
      return false;
    };
    expect((await new DownloadTask(file).start()).size).toBe(2 * MB);

    // Slower than the time allowed without data, but always moving
    const slow = entry('media', '43', '43.mp4', noise(100));
    disturb = (_call, res) => {
      const xml = `<E><B><ns1:GetFileResponse><file>${files['media/43'].toString('base64')}</file></ns1:GetFileResponse></B></E>`;
      let i = 0;
      const timer = setInterval(() => {
        res.write(xml.slice(i, i + 20));
        i += 20;
        if (i >= xml.length) { clearInterval(timer); res.end(); }
      }, 50);
      return true;
    };
    expect((await new DownloadTask(slow).start()).size).toBe(100);
  });

  it('fail with the reason of the CMS, once, and without keys in the log', async () => {
    const file = entry('media', '42', '42.mp4', noise(10));
    files = {};
    const res = await realFetch(base + file.path, { headers: { 'X-Cms-Get-File': file.cmsGetFile } });
    expect(res.status).toBe(502);
    expect(await res.text()).toContain('File not found');
    expect(calls).toHaveLength(1);
    expect(log.join('\n')).toContain('GetFile media/42');
    expect(log.join('\n')).not.toMatch(/k<&>|k&lt;|hw-1/);
  });

  it('are refused when the description is not valid', async () => {
    for (const bad of ['x', '%7B', '%E0', encodeURIComponent('{"type":"resource","id":"1"}'), encodeURIComponent('{"type":"media","id":"1 or 2"}'), encodeURIComponent('null')]) {
      expect((await realFetch(`${base}/player/api/v2/media/file/1.png`, { headers: { 'X-Cms-Get-File': bad } })).status, bad).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});
