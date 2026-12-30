// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Config, computeCmsId } from '@xiboplayer/utils/config';
import { CmsTransfer } from './cms-transfer.js';

const OLD = 'https://old.example';
const NEW = 'https://new.example';
const HARDWARE_KEY = 'pwa-0123456789abcdef0123456789';

describe('CmsTransfer', () => {
  let config: any, register: any, flush: any, saveShellConfig: any, restart: any, saved: any[], configAnswer: () => Response;

  /** What the player knows after a restart */
  const stored = () => {
    const { cmsUrl, cmsKey, hardwareKey, displayName, xmrChannel } = new Config().data;
    return { cmsUrl, cmsKey, hardwareKey, displayName, xmrChannel };
  };
  const oldIdentity = { cmsUrl: OLD, cmsKey: 'old-key', hardwareKey: HARDWARE_KEY, displayName: 'Lobby', xmrChannel: 'channel-1' };
  const newIdentity = { ...oldIdentity, cmsUrl: NEW, cmsKey: 'new-key' };
  const move = { newCmsAddress: NEW, newCmsKey: 'new-key' };
  const create = (options = {}) => new CmsTransfer({ config, register, flush, saveShellConfig, restart, localServer: true, ...options });
  const expectOldCms = () => {
    expect(stored()).toEqual(oldIdentity);
    expect(config.cmsUrl).toBe(OLD);
    expect(config.cmsKey).toBe('old-key');
    expect(restart).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    config = new Config();
    config.data = { ...oldIdentity, apiClientId: 'id', apiClientSecret: 'secret' };
    config.save();
    register = vi.fn(async () => ({ code: 'READY', settings: {} }));
    flush = vi.fn(async () => {});
    saveShellConfig = vi.fn(async () => {});
    restart = vi.fn();
    saved = [];
    configAnswer = () => Response.json({ ok: true });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
      saved.push([url, init.method, JSON.parse(init.body)]);
      return configAnswer();
    }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  it('moves to the new CMS as the same display', async () => {
    await expect(create().check(move)).resolves.toBe(true);

    const connection = register.mock.calls[0][0];
    expect({ url: connection.cmsUrl, key: connection.cmsKey, hardwareKey: connection.hardwareKey, name: connection.displayName, channel: connection.xmrChannel })
      .toEqual({ url: NEW, key: 'new-key', hardwareKey: HARDWARE_KEY, name: 'Lobby', channel: 'channel-1' });
    expect(stored()).toEqual(newIdentity);
    // The API client belongs to the old CMS
    const update = { cmsUrl: NEW, cmsKey: 'new-key', displayName: 'Lobby', apiClientId: '', apiClientSecret: '' };
    expect(saved).toEqual([['/config', 'POST', update]]);
    expect(saveShellConfig).toHaveBeenCalledWith(update);
    expect(new Config().data).toMatchObject({ apiClientId: '', apiClientSecret: '' });
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('keeps the profile of the old CMS', async () => {
    await create().check(move);
    expect(JSON.parse(localStorage.getItem(`xibo_cms:${computeCmsId(OLD)}`)!)).toMatchObject({ cmsUrl: OLD, cmsKey: 'old-key' });
  });

  it('sends the last statistics to the old CMS, after the new one has accepted', async () => {
    const order: string[] = [];
    register.mockImplementation(async () => { order.push('register'); return { code: 'READY' }; });
    flush.mockImplementation(async () => { order.push(`flush to ${config.cmsUrl}`); throw new Error('offline'); });
    restart.mockImplementation(() => { order.push('restart'); });
    await create().check(move);
    expect(order).toEqual(['register', `flush to ${OLD}`, 'restart']);
  });

  it('does not wait for the old CMS for ever', async () => {
    vi.useFakeTimers();
    flush.mockImplementation(() => new Promise(() => {}));
    const moved = create().check(move);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(moved).resolves.toBe(true);
    expect(restart).toHaveBeenCalled();
  });

  it.each([
    ['nothing', {}],
    ['no settings', null],
    ['empty values', { newCmsAddress: '', newCmsKey: '' }],
    ['empty values over REST', { newCmsAddress: '[]', newCmsKey: '[]' }],
    ['no key', { newCmsAddress: NEW, newCmsKey: ' ' }],
    ['no web address', { newCmsAddress: 'file:///etc/passwd', newCmsKey: 'k' }],
    ['no address at all', { newCmsAddress: 'new.example', newCmsKey: 'k' }],
    ['the CMS it is in', { newCmsAddress: `${OLD}/`, newCmsKey: 'old-key' }],
  ])('stays when the CMS sends %s', async (_name, settings) => {
    await expect(create().check(settings)).resolves.toBe(false);
    expect(register).not.toHaveBeenCalled();
    expectOldCms();
  });

  it.each([
    ['a Windows profile', { NewCmsAddress: NEW, NewCmsKey: 'new-key' }],
    ['spaces and a slash', { newCmsAddress: ` ${NEW}/ `, newCmsKey: ' new-key ' }],
    ['the address of xmds.php', { newCmsAddress: `${NEW}/xmds.php`, newCmsKey: 'new-key' }],
  ])('reads %s', async (_name, settings) => {
    await expect(create().check(settings)).resolves.toBe(true);
    expect(stored()).toEqual(newIdentity);
  });

  it('takes a new key for the same CMS', async () => {
    await create().check({ newCmsAddress: OLD, newCmsKey: 'new-key' });
    expect(stored()).toEqual({ ...oldIdentity, cmsKey: 'new-key' });
  });

  it.each([
    ['waits for approval', async () => ({ code: 'WAITING', message: 'Awaiting approval' })],
    ['has just added the display', async () => ({ code: 'ADDED' })],
    ['cannot be reached', async () => { throw new Error('offline'); }],
  ])('stays while the new CMS %s, and asks again at the next collection', async (_name, answer) => {
    register.mockImplementationOnce(answer);
    const transfer = create();
    await expect(transfer.check(move)).resolves.toBe(false);
    expectOldCms();
    expect([saved, flush.mock.calls, saveShellConfig.mock.calls]).toEqual([[], [], []]);

    await expect(transfer.check(move)).resolves.toBe(true);
    expect(stored()).toEqual(newIdentity);
  });

  it.each([
    ['answers with an error', () => Response.json({ error: 'disk full' }, { status: 500 })],
    ['does not answer', () => { throw new TypeError('fetch failed'); }],
  ])('stays when the local server %s', async (_name, answer) => {
    configAnswer = answer;
    await expect(create().check(move)).resolves.toBe(false);
    expectOldCms();
    expect(saveShellConfig).not.toHaveBeenCalled();
  });

  it('moves without a local server', async () => {
    await expect(create({ localServer: false, saveShellConfig: undefined }).check(move)).resolves.toBe(true);
    expect(saved).toEqual([]);
    expect(stored()).toEqual(newIdentity);
  });

  it('stays when the browser cannot store the new configuration', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    try {
      await expect(create({ localServer: false }).check(move)).resolves.toBe(false);
    } finally {
      setItem.mockRestore();
    }
    expectOldCms();
  });

  it('moves when only the shell fails: the local server has the new configuration', async () => {
    saveShellConfig.mockRejectedValue(new Error('no'));
    await expect(create().check(move)).resolves.toBe(true);
    expect(restart).toHaveBeenCalled();
  });

  it('asks the new CMS once at a time', async () => {
    let answer: any;
    register.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
    const transfer = create();
    const first = transfer.check(move);
    await expect(transfer.check(move)).resolves.toBe(false);
    answer({ code: 'READY' });
    await expect(first).resolves.toBe(true);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it('stays when the new CMS would send it back', async () => {
    register.mockResolvedValue({ code: 'READY', settings: { newCmsAddress: `${OLD}/`, newCmsKey: 'old-key' } });
    await expect(create().check(move)).resolves.toBe(false);
    expectOldCms();
  });

  it('does not restart again and again when the old address comes back at each start', async () => {
    await create().check(move);
    // For example an address given on the command line
    config.data = { ...oldIdentity };
    config.save();
    restart.mockClear();
    await expect(create().check(move)).resolves.toBe(false);
    expectOldCms();
  });
});
