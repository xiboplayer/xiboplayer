// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for what the screen says when there is nothing to play: the player waits
 * to be authorized in the CMS, or gets no content from it
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';
import { PLAYER_API, config } from '@xiboplayer/utils';
import { scheduleManager } from '@xiboplayer/schedule';

type Answer = 'waiting' | 'added' | 'approved' | 'unreachable' | 'wrong key' | 'removed' | 'no files';

const cms = vi.hoisted(() => ({
  answer: 'waiting' as string,
  rest: true, // false: only SOAP
  registrations: 0,
  layouts: [] as any[],
  files: new Map<string, string>(), // what the content store of the player holds
}));

vi.mock('@xiboplayer/cache', async (original) => ({
  ...await original<any>(),
  StoreClient: class {
    async has(type: string, id: string) { return cms.files.has(`${type}/${id}`); }
    async get(type: string, id: string) {
      const text = cms.files.get(`${type}/${id}`);
      return text === undefined ? null : { text: async () => text };
    }
    async put() { return true; }
    async list() { return []; }
    async remove() { return {}; }
    async downloadState() { return null; }
  },
  DownloadManager: class {
    prioritizeLayoutFiles() {}
    setMaxFiles() {}
    getTask() { return null; }
    getProgress() { return {}; }
    removeCompleted() {}
    enqueueOrderedTasks() {}
    createTaskBuilder() { return { addFile() {}, build: async () => [] }; }
    clear() {}
  },
}));

const json = (body: any, status = 200, statusText = '') => new Response(JSON.stringify(body),
  { status, statusText, headers: { 'Content-Type': 'application/json' } });
const refused = (message: string) => json({ error: 403, message }, 403, 'Forbidden');

const code = () => ({ waiting: 'WAITING', added: 'ADDED' } as any)[cms.answer] ?? 'READY';

/** What the REST API of the CMS answers */
function rest(path: string) {
  if (path === '/health') return json({ version: 2, status: 'ok' });
  if (path === '/auth') {
    if (cms.answer === 'wrong key') return refused('Invalid server key');
    return json({ token: 'token', displayId: 5, expiresIn: 3600 });
  }
  if (path === '/displays') {
    cms.registrations++;
    return json({ display: { code: code(), message: '', collectInterval: 300, displayName: 'Name in the CMS', checkRf: `${cms.registrations}`, checkSchedule: `${cms.registrations}` } });
  }
  if (path.startsWith('/displays/5/')) {
    if (code() !== 'READY') return refused('Display is waiting to be authorised in the CMS');
    if (cms.answer === 'removed') return refused('Display not found');
    if (path.endsWith('/media')) {
      if (cms.answer === 'no files') return json({ message: 'Disk full' }, 507, 'Insufficient Storage');
      return json({ media: [], layouts: [], widgets: [] });
    }
    if (path.endsWith('/schedule')) return json({ default: null, campaigns: [], overlays: [], layouts: cms.layouts });
  }
  return json({});
}

const envelope = (body: string, status = 200) => new Response(`<?xml version="1.0"?>
  <SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/"><SOAP-ENV:Body>${body}</SOAP-ENV:Body></SOAP-ENV:Envelope>`, { status });
const fault = (message: string) => envelope(`<SOAP-ENV:Fault><faultcode>Sender</faultcode><faultstring>${message}</faultstring></SOAP-ENV:Fault>`, 500);

/** What the SOAP service of the CMS answers */
function soap(method: string) {
  const answer = (xml: string) => envelope(`<ns1:${method}Response xmlns:ns1="urn:xmds"><return>${xml.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</return></ns1:${method}Response>`);
  if (cms.answer === 'wrong key') return fault('The Server key you entered does not match with the server key at this address');
  if (method === 'RegisterDisplay') {
    cms.registrations++;
    return answer(`<display date="" code="${code()}" message=""><collectInterval>300</collectInterval><displayName>Name in the CMS</displayName></display>`);
  }
  if (code() !== 'READY') return fault('This Display is not authorised.');
  if (cms.answer === 'removed') return fault('This Display is not authorised.');
  if (method === 'RequiredFiles') return answer('<files/>');
  if (method === 'Schedule') {
    return answer(`<schedule>${cms.layouts.map(l => `<layout file="${l.id}" fromdt="${l.fromdt}" todt="${l.todt}" scheduleid="1" priority="0"/>`).join('')}</schedule>`);
  }
  return answer('true');
}

/** A layout with one picture is in the schedule. Its files are in the store of the player, or not */
function scheduleLayout(id: number, stored = true) {
  cms.layouts = [{ file: `${id}`, id, scheduleid: 1, priority: 0, fromdt: '2026-01-01 00:00:00', todt: '2036-01-01 00:00:00' }];
  if (!stored) return;
  const store = PLAYER_API.slice(1);
  cms.files.set(`${store}/layouts/${id}`, `<layout width="1920" height="1080" duration="10">
    <region id="1" width="1920" height="1080" top="0" left="0"><media id="1" type="image"
      render="native" duration="10" useDuration="1" fileId="9"><options/><raw/></media></region></layout>`);
  cms.files.set(`${store}/media/file/9`, 'picture');
}

describe.each([['REST', true], ['SOAP', false]])('The screen without content (%s)', (_name, isRest) => {
  let player: any;

  beforeAll(async () => { // what takes real time
    await config.ensureXmrKeyPair();
    // The player starts when the page is loaded: not in this test
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    await import('./main.js');
    await Promise.all([import('@xiboplayer/xmr'), import('@xiboplayer/stats'), import('@xiboplayer/xmds'), import('@xiboplayer/settings'), import('@xiboplayer/sync'), import('@xiboplayer/sw')]);
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1920);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (cms.answer === 'unreachable') return json({ error: 'getaddrinfo ENOTFOUND cms.example.com' }, 502, 'Bad Gateway');
      const method = /[?&]method=(\w+)/.exec(url)?.[1];
      if (method) return soap(method);
      const path = url.split(PLAYER_API)[1];
      return cms.rest && path ? rest(path.split('?')[0]) : json({}, 404, 'Not Found');
    });
    (globalThis as any).indexedDB = new IDBFactory();
    scheduleManager.setSchedule({ default: null, layouts: [], campaigns: [], overlays: [] } as any);
    (scheduleManager as any)._queuePosition = 0;
    cms.files.clear();
    cms.layouts = [];
    cms.registrations = 0;
    cms.rest = isRest;
    config.cmsUrl = 'https://cms.example.com';
    config.cmsKey = 'the key';
    config.displayName = 'Stand 4 <left>';
  });

  afterEach(() => {
    player?.cleanup();
    vi.useRealTimers();
    delete (config as any).data.controls;
    vi.restoreAllMocks();
  });

  /** Start the player with an empty page, as after a restart, against a CMS that answers this */
  async function start(answer: Answer) {
    player?.cleanup();
    document.body.innerHTML = '<div id="player-container"></div>';
    cms.answer = answer;
    const { PwaPlayer } = await import('./main.js') as any;
    player = new PwaPlayer();
    let started = false;
    const done = () => { started = true; };
    player.init().then(done, done); // the player only writes a failure to the log
    for (let i = 0; !started && i < 2000; i++) {
      await vi.advanceTimersByTimeAsync(50);
      await new Promise(resolve => setImmediate(resolve)); // real time
    }
    expect(started).toBe(true);
    await seconds(2);
  }

  /** In small steps: the database of the player needs real time between them */
  async function seconds(count: number) {
    for (let i = 0; i < count * 4; i++) await vi.advanceTimersByTimeAsync(250);
  }

  /** The texts that are visible above the content, from the lowest to the highest */
  function screen() {
    return Array.from(document.body.children)
      .filter((el): el is HTMLElement => el instanceof HTMLElement && el.id !== 'player-container' && el.style.display !== 'none')
      .map(el => el.cloneNode(true) as HTMLElement)
      .map(copy => {
        copy.querySelectorAll<HTMLElement>('*').forEach(part => { if (part.style.display === 'none' || part.tagName === 'STYLE') part.remove(); });
        return copy;
      })
      .map(el => (el.textContent ?? '').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  const plays = () => player.renderer.currentLayoutId;

  const WAITING = 'xiboplayer Open source digital signage Waiting for Authorization'
    + ' Display Stand 4 <left> has been registered. Authorize it in your CMS: playback then starts by itself, in about a minute. https://cms.example.com';
  const BOX = expect.stringContaining('Reconfigure Display');

  it.each<Answer>(['added', 'waiting'])('says that it waits to be authorized (%s)', async (answer) => {
    scheduleLayout(1);
    await start(answer);
    expect(screen()).toEqual([WAITING]);

    await seconds(600);
    expect(cms.registrations).toBeGreaterThan(5);
    expect(screen()).toEqual([WAITING]);
  });

  it('plays by itself when it is authorized', async () => {
    scheduleLayout(1);
    await start('waiting');
    cms.answer = 'approved';
    await seconds(65);
    expect(screen()).toEqual([]);
    expect(plays()).toBe(1);
  });

  it('takes the message away when it is authorized and nothing is scheduled', async () => {
    await start('waiting');
    cms.answer = 'approved';
    await seconds(65);
    expect(screen()).toEqual([]);
  });

  it('says why it gets no content when the CMS cannot be reached', async () => {
    await start('unreachable');
    expect(screen()).toEqual([expect.stringMatching(/Cannot get content from the CMS https:\/\/cms\.example\.com The player tries again by itself\. .*502 Bad Gateway/)]);

    scheduleLayout(1);
    cms.answer = 'approved';
    await seconds(90);
    expect(screen()).toEqual([]);
    expect(plays()).toBe(1);
  });

  it('says that the CMS refuses the key, and the setup screen opens over it', async () => {
    (config as any).data.controls = { keyboard: { setupKey: true } };
    await start('wrong key');
    expect(screen()).toEqual([expect.stringMatching(/Cannot get content from the CMS .*(Invalid server key|The Server key you entered does not match)/)]);

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's' }));
    expect(screen()).toContainEqual(BOX);
    const level = (id: string) => Number(document.getElementById(id)!.style.zIndex);
    expect(level('setup-overlay-backdrop')).toBeGreaterThan(level('player-notice'));
  });

  it('opens the setup screen when the CMS does not know the display, and closes it when it only waits', async () => {
    await start('removed');
    expect(screen()).toContainEqual(BOX);
    cms.answer = 'waiting';
    await seconds(90);
    expect(screen()).toEqual([WAITING]);
  });

  it('leaves the setup screen open while somebody changes the settings', async () => {
    await start('removed');
    (document.getElementById('gate-key') as HTMLInputElement).value = 'the key';
    document.getElementById('gate-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    const box = document.getElementById('setup-overlay-backdrop')!;
    expect(box.querySelector('iframe')!.style.display).toBe('block');

    cms.answer = 'waiting';
    await seconds(90);
    expect(box.style.display).toBe('flex');
    cms.answer = 'approved';
    await seconds(90);
    expect(box.style.display).toBe('none');
  });

  it('follows the CMS from one reason to the other', async () => {
    await start('unreachable');
    cms.answer = 'waiting';
    await seconds(90);
    expect(screen()).toEqual([WAITING]);
    cms.answer = 'unreachable';
    await seconds(90);
    expect(screen()).toEqual([expect.stringContaining('Cannot get content from the CMS')]);
  });

  describe('of a display that was authorized before', () => {
    beforeEach(async () => {
      scheduleLayout(1);
      await start('approved');
      expect(plays()).toBe(1);
      expect(screen()).toEqual([]);
    });

    it.each<Answer>(['waiting', 'unreachable'])('keeps playing (%s)', async (answer) => {
      cms.answer = answer;
      for (let i = 0; i < 40; i++) {
        await seconds(30);
        expect(plays()).toBe(1);
        expect(screen()).toEqual([]);
      }
    });

    it.each<Answer>(['waiting', 'unreachable'])('plays after a restart and never shows a message (%s)', async (answer) => {
      const seen: string[] = [];
      const observer = new MutationObserver(() => seen.push(...screen()));
      observer.observe(document.body, { childList: true, attributes: true, subtree: true });
      await start(answer);
      expect(plays()).toBe(1);
      for (let i = 0; i < 10; i++) await seconds(30);
      observer.disconnect();
      expect(plays()).toBe(1);
      expect(seen).toEqual([]);
    });

    it('says that it waits when none of its content is here', async () => {
      cms.files.clear();
      await start('waiting');
      await seconds(60);
      expect(screen()).toEqual([WAITING]);

      scheduleLayout(1);
      cms.answer = 'approved';
      player.notifyFileCached('1', 'layout');
      await seconds(60);
      expect(screen()).toEqual([]);
    });

    it('says why nothing plays when its content never arrived, until it does', async () => {
      cms.files.clear();
      await start('unreachable');
      await seconds(60);
      expect(screen()).toEqual([expect.stringContaining('Cannot get content from the CMS')]);

      scheduleLayout(1); // the rest of its files arrives, and the CMS still does not answer
      player.notifyFileCached('1', 'layout');
      await seconds(120);
      expect(plays()).toBe(1);
      expect(screen()).toEqual([]);
    });

    it('stays black without a CMS when nothing is scheduled now', async () => {
      cms.layouts = [];
      await start('approved');
      await start('unreachable');
      await seconds(300);
      expect(screen()).toEqual([]);
    });
  });
});
