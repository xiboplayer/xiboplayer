// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// @vitest-environment node
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import http from 'http';
import os from 'os';
import { registerLogSink } from '@xiboplayer/utils';
import { createProxyApp } from './proxy.js';

const realFetch = global.__nativeFetch || globalThis.fetch;
let server, log;
registerLogSink((entry) => log.push(entry.args.map(String).join(' ')));

beforeAll(() => { global.fetch = realFetch; });
beforeEach(async () => {
  log = [];
  server = http.createServer(createProxyApp({ pwaPath: os.tmpdir(), allowShellCommands: true }));
  await new Promise((resolve) => { server.listen(0, 'localhost', resolve); });
});
afterEach(() => { server.closeAllConnections(); server.close(); });

const run = async (commandString) => (await realFetch(`http://localhost:${server.address().port}/shell-command`, {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commandString }),
})).json();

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
});
