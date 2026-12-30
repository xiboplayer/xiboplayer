// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
//
// HTML packages (.htz) served by the local server.
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeCmsId } from '@xiboplayer/utils';
import { ContentStore } from './content-store.js';
import { createProxyApp } from './proxy.js';

const cmsUrl = 'https://cms.example.com';
const KEY = 'player/api/v2/media/file/12.htz';
let dataDir, store, server, port;

/** A zip archive with these files: { name: content | { content, stored, flags, method, size } } */
function zip(files, comment = '') {
  const parts = [], directory = [];
  let offset = 0;
  for (const [name, given] of Object.entries(files)) {
    const file = typeof given === 'string' ? { content: given } : given;
    const content = Buffer.from(file.content);
    const data = file.stored ? content : zlib.deflateRawSync(content);
    const header = Buffer.alloc(26); // the fields that both headers have
    header.writeUInt16LE(20, 0);
    header.writeUInt16LE(file.flags ?? 0x800, 2);
    header.writeUInt16LE(file.method ?? (file.stored ? 0 : 8), 4);
    header.writeUInt32LE(zlib.crc32(content), 10);
    header.writeUInt32LE(data.length, 14);
    header.writeUInt32LE(file.size ?? content.length, 18);
    header.writeUInt16LE(Buffer.byteLength(name), 22);
    const local = Buffer.concat([Buffer.from('PK\x03\x04'), header, Buffer.from(name), Buffer.from('xtra'), data]);
    local.writeUInt16LE(4, 28); // an extra field only here, as real archives have
    const place = Buffer.alloc(14);
    place.writeUInt32LE(offset, 10);
    directory.push(Buffer.from('PK\x01\x02'), Buffer.from([20, 0]), header, place, Buffer.from(name));
    parts.push(local);
    offset += local.length;
  }
  const list = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.write('PK\x05\x06', 'latin1');
  end.writeUInt16LE(Object.keys(files).length, 8);
  end.writeUInt16LE(Object.keys(files).length, 10);
  end.writeUInt32LE(list.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...parts, list, end, Buffer.from(comment)]);
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get({ host: 'localhost', port, path: `/html-package/${url}`, headers }, (res) => {
      const data = [];
      res.on('data', d => data.push(d));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(data).toString() }));
    }).on('error', reject);
  });
}
const save = (files, comment) => store.put(KEY, zip(files, comment), { contentType: 'application/zip' });

beforeEach(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'html-package-'));
  store = new ContentStore(path.join(dataDir, 'cache', computeCmsId(cmsUrl), 'media'));
  store.init();
  server = http.createServer(createProxyApp({ pwaPath: os.tmpdir(), dataDir, pwaConfig: { cmsUrl } }));
  await new Promise((resolve) => { server.listen(0, 'localhost', resolve); });
  port = server.address().port;
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

describe('HTML packages', () => {
  it('serves the files of a package with their type', async () => {
    save({ 'index.html': '<p>hello</p>', 'js/app.js': 'run()', 'img/été 1.svg': { content: '<svg/>', stored: true } }, 'made by hand');
    const page = await get('12.htz/index.html');
    expect(page).toMatchObject({ status: 200, text: '<p>hello</p>' });
    expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect((await get('12.htz/js/app.js?v=2')).headers['content-type']).toMatch('javascript');
    expect((await get(`12.htz/img/${encodeURIComponent('été 1.svg')}`)).text).toBe('<svg/>');
  });

  it('answers 404 for what is not there', async () => {
    save({ 'index.html': 'x' });
    expect((await get('12.htz/other.html')).status).toBe(404);
    expect((await get('13.htz/index.html')).status).toBe(404);
    expect((await get('12.htz/constructor')).status).toBe(404);
  });

  it('opens index.html of a folder', async () => {
    save({ 'index.html': 'top', 'help/index.html': 'help' });
    expect((await get('12.htz/')).text).toBe('top');
    expect((await get('12.htz/help/')).text).toBe('help');
    expect((await get('12.htz/help//')).text).toBe('help');
  });

  it('takes a package that was made from its folder', async () => {
    save({ 'site/index.html': 'page', 'site/css/a.css': 'a{}', '__MACOSX/site/._index.html': 'junk', 'site/.DS_Store': 'junk' });
    expect((await get('12.htz/index.html')).text).toBe('page');
    expect((await get('12.htz/css/a.css')).text).toBe('a{}');
  });

  it('keeps the folder if it is not the only one', async () => {
    save({ 'a/index.html': 'a', 'b/index.html': 'b' });
    expect((await get('12.htz/b/index.html')).text).toBe('b');
  });

  it('reads names with backslashes', async () => {
    save({ 'index.html': 'x', 'js\\app.js': 'run()' });
    expect((await get('12.htz/js/app.js')).text).toBe('run()');
  });

  it('never leaves the package', async () => {
    save({ 'index.html': 'x', '../../config.json': 'evil', 'a/../../b': 'evil' });
    const before = fs.readdirSync(dataDir, { recursive: true }).length;
    for (const url of ['12.htz/..%2F..%2Fconfig.json', '12.htz/a%2F..%2F..%2Fb', '12.htz/%2E%2E/12.htz', '..%2F12.htz/index.html', '..%2F..%2Flayouts/index.html']) {
      expect((await get(url)).status, url).toBe(404);
    }
    expect(fs.readdirSync(dataDir, { recursive: true })).toHaveLength(before);
  });

  it.each([['compressed', false], ['stored', true]])('sends a part of a %s file', async (_name, stored) => {
    const content = Array.from({ length: 60000 }, (_, i) => String.fromCharCode(97 + (i * 7) % 26)).join('');
    save({ 'index.html': 'x', 'v.mp4': { content, stored } });
    const part = await get('12.htz/v.mp4', { Range: 'bytes=40000-40009' });
    expect(part).toMatchObject({ status: 206, text: content.slice(40000, 40010) });
    expect(part.headers['content-range']).toBe('bytes 40000-40009/60000');
    expect((await get('12.htz/v.mp4', { Range: 'bytes=59990-' })).text).toBe(content.slice(59990));
    expect((await get('12.htz/v.mp4', { Range: 'bytes=60000-' })).status).toBe(416);
    expect((await get('12.htz/v.mp4')).text).toBe(content);
  });

  it('reads a package stored in chunks, once it is complete', async () => {
    const content = 'abcdefghij'.repeat(50);
    const archive = zip({ 'index.html': 'page', 'v.mp4': { content, stored: true } });
    const chunkSize = 100, numChunks = Math.ceil(archive.length / chunkSize);
    const chunk = i => store.putChunk(KEY, i, archive.subarray(i * chunkSize, (i + 1) * chunkSize), { size: archive.length, chunkSize, numChunks });
    for (let i = 1; i < numChunks; i++) chunk(i);
    expect((await get('12.htz/v.mp4')).status).toBe(404);
    chunk(0);
    expect((await get('12.htz/v.mp4')).text).toBe(content);
    expect((await get('12.htz/v.mp4', { Range: 'bytes=95-315' })).text).toBe(content.slice(95, 316));
  });

  it('serves the new files when a package is replaced', async () => {
    save({ 'index.html': 'old' });
    const old = await get('12.htz/index.html');
    expect((await get('12.htz/index.html', { 'If-None-Match': old.headers.etag })).status).toBe(304);
    save({ 'index.html': 'new and longer' });
    const now = await get('12.htz/index.html', { 'If-None-Match': old.headers.etag });
    expect(now).toMatchObject({ status: 200, text: 'new and longer' });
  });

  it.each([
    ['is not an archive', () => Buffer.from('<html>Not found</html>')],
    ['is cut', () => zip({ 'index.html': 'x' }).subarray(0, 60)],
    ['is empty', () => Buffer.alloc(0)],
    ['has a wrong list', () => { const z = zip({ 'index.html': 'x' }); z.writeUInt32LE(5, z.length - 6); return z; }],
  ])('answers 422 if the file %s', async (_name, make) => {
    store.put(KEY, make(), {});
    expect((await get('12.htz/index.html')).status).toBe(422);
  });

  it('refuses encrypted files and unknown compression', async () => {
    save({ 'index.html': 'x', 'a.txt': { content: 'a', flags: 1 }, 'b.txt': { content: 'b', method: 14 } });
    expect((await get('12.htz/a.txt')).status).toBe(422);
    expect((await get('12.htz/b.txt')).status).toBe(422);
    expect((await get('12.htz/index.html')).text).toBe('x');
  });

  it('sends no more than the announced size, and breaks off if there is less', async () => {
    save({ 'long.txt': { content: 'a'.repeat(5000), size: 10 }, 'short.txt': { content: 'ab', size: 5000 } });
    expect((await get('12.htz/long.txt')).text).toBe('aaaaaaaaaa');
    await expect(get('12.htz/short.txt')).rejects.toThrow();
    expect((await get('12.htz/long.txt')).status).toBe(200);
  });

  it('answers without errors in the log', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    save({ 'index.html': 'x'.repeat(100000), 'empty.txt': '' });
    expect((await get('12.htz/index.html')).text).toHaveLength(100000);
    expect((await get('12.htz/index.html', { Range: 'bytes=0-9' })).text).toHaveLength(10);
    expect(await get('12.htz/empty.txt')).toMatchObject({ status: 200, text: '' });
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
