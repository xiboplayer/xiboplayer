// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { registerLogSink } from '@xiboplayer/utils';
import { createProxyApp } from './proxy.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
let cms, commands, start, server, log;
const listen = (s) => new Promise((resolve) => { s.listen(0, 'localhost', () => resolve(s.address().port)); });
registerLogSink((entry) => log.push(entry.args.map(String).join(' ')));

beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  log = []; commands = [];
  cms = http.createServer((_req, res) => res.end(JSON.stringify({
    display: { commands: Object.fromEntries(commands.map((commandString, i) => [`C${i}`, { commandString }])) },
  })));
  const cmsUrl = `http://localhost:${await listen(cms)}`;
  start = async (options) => {
    server = http.createServer(createProxyApp({ pwaPath: os.tmpdir(), pwaConfig: { cmsUrl }, ...options }));
    await listen(server);
  };
  await start({ allowShellCommands: true });
});
afterEach(() => { for (const s of [server, cms]) { s.closeAllConnections(); s.close(); } });

const post = (url, body) => realFetch(`http://localhost:${server.address().port}${url}`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
});
/** The CMS gives this display these commands, all others are forgotten */
const register = async (...list) => { commands = list; expect((await post('/player/api/v2/displays', {})).status).toBe(200); };
const ask = (commandString) => post('/shell-command', { commandString });
const run = async (commandString) => { await register(commandString); return (await ask(commandString)).json(); };

describe('POST /shell-command', () => {
  it.each([
    ['echo one', 'one'],
    ['shell|echo one', 'one'],
    ['SHELL|echo one', 'one'],
    ['printf "a\\nb\\n" | grep b', 'b'],
    ['shell|printf "a\\nb\\n" | grep b | tr b c', 'c'],
  ])('runs %j whole', async (command, stdout) => {
    expect(await run(command)).toMatchObject({ success: true, stdout });
  });

  it.each(['', 'shell|', 'shell|  ', 'http|https://example.com', 'rs232|/dev/ttyS0|x', 'intent|a|b', 'tpv_led|on'])(
    'does not run %j', async (command) => {
      expect(await run(command)).toMatchObject({ success: false });
    });

  it('keeps the command line, its output and its errors out of the log', async () => {
    expect((await run('echo SECRET-1 && echo SECRET-2 >&2')).stdout).toBe('SECRET-1');
    expect((await run('ls /nowhere/SECRET-3')).reason).toContain('SECRET-3'); // the CMS still learns why
    await run('PASSWORD=SECRET-4 true');
    expect(log.join('\n')).toContain('echo');
    expect(log.join('\n')).toContain('ls');
    expect(log.join('\n')).not.toContain('SECRET');
  });

  describe('only runs what the CMS has sent', () => {
    let mark, touch;
    beforeEach(() => {
      mark = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'commands-')), 'ran');
      touch = `touch ${mark}`;
    });
    afterEach(() => fs.rmSync(path.dirname(mark), { recursive: true }));

    it('refuses a command before the CMS has answered', async () => {
      const answer = await ask(touch);
      expect(answer.status).toBe(403);
      expect(await answer.json()).toEqual({ success: false, reason: 'Not a command from the CMS' });
      expect(fs.existsSync(mark)).toBe(false);
    });

    it.each([
      ['another command', () => touch],
      ['more than the command', () => `echo one; ${touch}`],
      ['the command and another line', () => `echo one\n${touch}`],
      ['a list', () => [touch]],
      ['an object', () => ({ commandString: touch })],
      ['nothing', () => undefined],
    ])('refuses %s', async (_name, command) => {
      await register('echo one', 'echo two');
      expect((await ask(command())).status).toBe(403);
      expect(fs.existsSync(mark)).toBe(false);
    });

    it('forgets a command that the CMS has taken away', async () => {
      await register(touch, 'echo two');
      await register('echo two');
      expect((await ask(touch)).status).toBe(403);
      expect((await ask('echo two')).status).toBe(200);
      expect(fs.existsSync(mark)).toBe(false);
    });

    it('takes every line end for the same', async () => {
      await register('echo one\r\necho two\r\n');
      expect(await (await ask('echo one\necho two')).json()).toMatchObject({ success: true, stdout: 'one\ntwo' });
    });

    it('runs none when shell commands are off', async () => {
      server.closeAllConnections(); server.close();
      await start({ allowShellCommands: false });
      await register(touch);
      expect(await (await ask(touch)).json()).toEqual({ success: false, reason: 'Shell commands disabled' });
      expect(fs.existsSync(mark)).toBe(false);
    });
  });
});
