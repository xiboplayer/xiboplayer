// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createProxyApp } from './proxy.js';
import { loadConfigFile, writeConfigFile } from './config-file.js';

const CONFIG = { cmsUrl: 'https://cms.example.com', cmsKey: 'k', displayName: 'Lobby', kioskMode: true };
let dir, file, backup;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'config-file-'));
  file = path.join(dir, 'config.json');
  backup = `${file}.bak`;
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});
const read = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));

describe('writeConfigFile', () => {
  it('writes the file and an identical backup, readable by the owner only', () => {
    writeConfigFile(file, CONFIG);
    expect(read(file)).toEqual(CONFIG);
    expect(read(backup)).toEqual(CONFIG);
    for (const f of [file, backup]) expect(fs.statSync(f).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(dir).sort()).toEqual(['config.json', 'config.json.bak']);
  });

  it('creates the directory', () => {
    const nested = path.join(dir, 'a/b/config.json');
    writeConfigFile(nested, CONFIG);
    expect(read(nested)).toEqual(CONFIG);
  });

  it('never exposes a partly written file', () => {
    writeConfigFile(file, CONFIG);
    const before = fs.readFileSync(file, 'utf8');
    const realRename = fs.renameSync;
    const seen = [];
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      seen.push(fs.readFileSync(file, 'utf8'));
      realRename(from, to);
    });
    writeConfigFile(file, { ...CONFIG, displayName: 'Hall' });
    expect(seen[0]).toBe(before);
    expect(JSON.parse(seen[1]).displayName).toBe('Hall');
  });

  it('keeps the old file when the write fails', () => {
    writeConfigFile(file, CONFIG);
    vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw new Error('disk full'); });
    expect(() => writeConfigFile(file, { cmsUrl: 'x' })).toThrow('disk full');
    expect(read(file)).toEqual(CONFIG);
    expect(read(backup)).toEqual(CONFIG);
  });

  it('has saved the configuration when only the backup fails', () => {
    writeConfigFile(file, CONFIG);
    fs.rmSync(backup);
    fs.mkdirSync(path.join(backup, 'in-the-way'), { recursive: true });
    const changed = { ...CONFIG, displayName: 'Hall' };
    expect(() => writeConfigFile(file, changed)).not.toThrow();
    expect(read(file)).toEqual(changed);
  });

  it('does not touch the disk when nothing has changed', () => {
    writeConfigFile(file, CONFIG);
    const rename = vi.spyOn(fs, 'renameSync');
    writeConfigFile(file, { ...CONFIG });
    expect(rename).not.toHaveBeenCalled();
    fs.writeFileSync(backup, '{'); // but it repairs either file
    writeConfigFile(file, CONFIG);
    expect(read(backup)).toEqual(CONFIG);
    expect(rename).toHaveBeenCalledTimes(1);
  });

  it('writes through a symbolic link', () => {
    const real = path.join(dir, 'real.json');
    fs.writeFileSync(real, '{}');
    fs.symlinkSync(real, file);
    writeConfigFile(file, CONFIG);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(read(real)).toEqual(CONFIG);
  });
});

describe('loadConfigFile', () => {
  it('returns a good file and keeps a copy of it', () => {
    fs.writeFileSync(file, JSON.stringify(CONFIG));
    expect(loadConfigFile(file)).toEqual({ config: CONFIG, source: 'file' });
    expect(read(backup)).toEqual(CONFIG);
  });

  it('recovers from a file cut at any length', () => {
    writeConfigFile(file, CONFIG);
    const good = fs.readFileSync(file, 'utf8');
    for (let length = 0; length < good.length; length++) {
      fs.writeFileSync(file, good.slice(0, length));
      expect(loadConfigFile(file), `cut at ${length}`).toEqual({ config: CONFIG, source: 'backup' });
      expect(read(file)).toEqual(CONFIG);
    }
  });

  it.each(['\0\0\0\0', 'null', '[]', '"text"', '7'])('recovers from a file that holds %j', (content) => {
    writeConfigFile(file, CONFIG);
    fs.writeFileSync(file, content);
    expect(loadConfigFile(file).source).toBe('backup');
  });

  it('tells a damaged file from a missing one', () => {
    expect(loadConfigFile(file)).toEqual({ config: null, source: 'missing' });
    fs.writeFileSync(file, '{"cmsUrl":');
    expect(loadConfigFile(file)).toEqual({ config: null, source: 'damaged' });
    expect(fs.readFileSync(file, 'utf8')).toBe('{"cmsUrl":');
  });

  it('does not bring back the settings of a deleted file', () => {
    writeConfigFile(file, CONFIG);
    fs.rmSync(file);
    expect(loadConfigFile(file)).toEqual({ config: null, source: 'missing' });
  });

  it('a damaged file never replaces the good copy', () => {
    writeConfigFile(file, CONFIG);
    fs.writeFileSync(file, '{');
    loadConfigFile(file);
    expect(read(backup)).toEqual(CONFIG);
  });
});

describe('the local server with a damaged config.json', () => {
  async function withServer(options, fn) {
    fs.writeFileSync(path.join(dir, 'index.html'), '<html><head></head></html>');
    const app = createProxyApp({ pwaPath: dir, configFilePath: file, ...options });
    const server = await new Promise((resolve) => { const s = app.listen(0, 'localhost', () => resolve(s)); });
    const { port } = server.address();
    const send = (method, url, body) => new Promise((resolve, reject) => {
      const req = http.request({ host: 'localhost', port, method, path: url, headers: { 'Content-Type': 'application/json' } }, (res) => {
        let text = '';
        res.on('data', (d) => { text += d; });
        res.on('end', () => resolve({ status: res.statusCode, text }));
      });
      req.on('error', reject);
      req.end(body && JSON.stringify(body));
    });
    try { return await fn(send); } finally { server.closeAllConnections(); server.close(); }
  }

  it('starts with the last good configuration', async () => {
    writeConfigFile(file, CONFIG);
    fs.writeFileSync(file, '{"cmsUrl":"https://cm');
    // What a shell passes when it could not read the file: its own defaults
    const pwaConfig = { cmsUrl: '', cmsKey: '', displayName: '', logLevel: '' };
    const page = await withServer({ pwaConfig }, (send) => send('GET', '/player/'));
    expect(page.text).toContain('"cmsUrl":"https://cms.example.com"');
    expect(page.text).toContain('"cmsKey":"k"');
    expect(page.text).toContain('"cmsId":"cms.example.com-');
    expect(page.text).not.toContain('kioskMode');
    expect(read(file)).toEqual(CONFIG);
  });

  it('keeps the connection when sync settings are saved', async () => {
    writeConfigFile(file, CONFIG);
    await withServer({ pwaConfig: { cmsUrl: CONFIG.cmsUrl } }, async (send) => {
      fs.writeFileSync(file, '');
      expect((await send('POST', '/config', { sync: { syncGroupId: 1 } })).status).toBe(200);
    });
    expect(read(file)).toMatchObject({ ...CONFIG, sync: { syncGroupId: 1 } });
  });

  it('does not write a file that looks like an unconfigured player', async () => {
    fs.writeFileSync(file, '{"cmsUrl":"https://cm');
    await withServer({}, (send) => send('POST', '/config', { sync: { syncGroupId: 1 } }));
    expect(fs.readFileSync(file, 'utf8')).toBe('{"cmsUrl":"https://cm');
  });
});

describe('the package exports', () => {
  it('give the helper to a CommonJS program, such as the main process of Electron', () => {
    writeConfigFile(file, CONFIG);
    const program = `
      const { loadConfigFile, writeConfigFile } = require('@xiboplayer/proxy/config-file');
      const { config, source } = loadConfigFile(process.argv[1]);
      writeConfigFile(process.argv[1], { ...config, displayName: source });
      import('@xiboplayer/proxy').then((all) => process.exit(all.loadConfigFile === loadConfigFile ? 0 : 1));`;
    const { status, stderr } = spawnSync(process.execPath, ['--input-type=commonjs', '-e', program, file], {
      cwd: path.dirname(fileURLToPath(import.meta.url)), encoding: 'utf8',
    });
    expect(status, stderr).toBe(0);
    expect(read(file)).toEqual({ ...CONFIG, displayName: 'file' });
  });
});
