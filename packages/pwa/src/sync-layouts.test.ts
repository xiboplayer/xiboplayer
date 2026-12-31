// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for a synchronised event in which each display has its own layout:
 * a lead with its own schedule and a player that follows it
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PLAYER_API, config } from '@xiboplayer/utils';
import { PlayerCore } from '@xiboplayer/core';
import { ScheduleManager, scheduleManager } from '@xiboplayer/schedule';
import { SyncManager } from '@xiboplayer/sync';

const fake = vi.hoisted(() => ({
  files: new Map<string, string>(), // what the content store holds
  schedule: {} as any,
  syncConfig: {} as any,
  slow: 0, // seconds to read a file
}));

vi.mock('@xiboplayer/cache', async (original) => ({
  ...await original<any>(),
  StoreClient: class {
    async has(type: string, id: string) { return fake.files.has(`${type}/${id}`); }
    async get(type: string, id: string) {
      if (fake.slow) await new Promise((resolve) => setTimeout(resolve, fake.slow * 1000));
      const text = fake.files.get(`${type}/${id}`);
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

vi.mock('@xiboplayer/xmds', async (original) => ({
  ...await original<any>(),
  ProtocolDetector: class {
    async detect() {
      const cms: any = {
        registerDisplay: async () => ({
          code: 'READY', settings: {}, checkRf: 'rf', checkSchedule: '1', syncConfig: structuredClone(fake.syncConfig),
        }),
        requiredFiles: async () => ({ files: [], purge: [] }),
        schedule: async () => structuredClone(fake.schedule),
      };
      return {
        protocol: 'rest',
        client: new Proxy(cms, { get: (target, name) => target[name] ?? (name === 'then' ? undefined : async () => null) }),
      };
    }
  },
}));

/** Every message goes to the others at once */
class Channel {
  static open = new Set<Channel>();
  static sent: any[] = [];
  onmessage: ((event: { data: any }) => void) | null = null;
  constructor() { Channel.open.add(this); }
  postMessage(data: any) {
    Channel.sent.push(data);
    for (const other of Channel.open) if (other !== this) other.onmessage?.({ data: structuredClone(data) });
  }
  close() { Channel.open.delete(this); }
}

const store = PLAYER_API.slice(1);

/** The files of a layout arrive: its description, its picture or both */
function arrive(layoutId: number, what: 'layout' | 'picture' | 'both' = 'both') {
  if (what !== 'picture') {
    fake.files.set(`${store}/layouts/${layoutId}`, `<layout width="1920" height="1080" duration="600">
      <region id="1" width="1920" height="1080" top="0" left="0"><media id="${layoutId}1" type="image"
        render="native" duration="600" useDuration="1" fileId="${layoutId}9"><options/><raw/></media></region></layout>`);
  }
  if (what !== 'layout') fake.files.set(`${store}/media/file/${layoutId}9`, 'picture');
}

const event = (scheduleid: number, layoutId: number, extra = {}) => ({
  file: String(layoutId), id: layoutId, scheduleid, priority: 0, duration: 600, syncEvent: true,
  fromdt: '2026-01-01 00:00:00', todt: '2036-01-01 00:00:00', ...extra,
});

const schedule = (...layouts: object[]) => ({ default: null, campaigns: [], overlays: [], layouts });

describe('A synchronised event with a layout for each display', () => {
  let player: any;
  let lead: any;
  let leadSync: any;
  let leadShown: number[];

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    // The player starts when the page is loaded: not in this test
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1920);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(''));
    vi.stubGlobal('BroadcastChannel', Channel);
    document.body.innerHTML = '<div id="player-container"></div>';
    fake.files.clear();
    fake.slow = 0;
    fake.syncConfig = { isLead: false, syncGroup: 'wall', syncSwitchDelay: 100 };
    (scheduleManager as any)._queuePosition = 0; // the same for all players
    Channel.sent = [];
    leadShown = [];
  });

  afterEach(() => {
    player?.cleanup();
    leadSync?.stop();
    delete (config as any).data.sync;
    lead?.cleanup();
    Channel.open.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);

  /** Start both displays, each with its own schedule. The follower starts with its first layout. */
  async function start(ofLead: object, ofFollower: object) {
    const leadSchedule = new ScheduleManager();
    leadSchedule.setSchedule(ofLead as any);
    leadSchedule.getCurrentLayouts(); // as a collection does: from here on it knows the synchronised events
    lead = new PlayerCore({ config: {}, xmds: {}, cache: {}, schedule: leadSchedule, renderer: {}, xmrWrapper: class {} } as any);
    lead.syncConfig = { isLead: true, syncGroup: 'wall', syncSwitchDelay: 100 };
    leadSync = new SyncManager({
      displayId: 'lead',
      syncConfig: lead.syncConfig,
      onLayoutShow: (layoutId: string) => {
        leadShown.push(Number(layoutId));
        lead.setCurrentLayout(Number(layoutId));
      },
    });
    leadSync.start();
    lead.setSyncManager(leadSync);

    fake.schedule = ofFollower;
    const { PwaPlayer } = await import('./main.js') as any;
    player = new PwaPlayer();
    let started = false;
    player.init().then(() => { started = true; });
    while (!started) await vi.advanceTimersByTimeAsync(1);
    await seconds(1);
  }

  /** The lead goes on to its next layout */
  async function next() {
    lead.advanceToNextLayout();
    await seconds(1);
  }

  const onScreen = () => player.renderer.getCurrentLayoutId();
  const ready = () => Channel.sent.filter(message => message.type === 'layout-ready').map(message => message.layoutId);

  it('shows on each display its own layout', async () => {
    [30, 31, 40, 41].forEach(id => arrive(id));
    await start(schedule(event(7, 40), event(8, 30)), schedule(event(7, 41), event(8, 31)));

    await next();
    expect([leadShown.at(-1), onScreen()]).toEqual([40, 41]);
    await next();
    expect([leadShown.at(-1), onScreen()]).toEqual([30, 31]);
    await next();
    expect([leadShown.at(-1), onScreen()]).toEqual([40, 41]);
  });

  it('shows the layouts of two events for which the lead has the same one', async () => {
    [30, 31, 32].forEach(id => arrive(id));
    await start(schedule(event(7, 30), event(8, 30)), schedule(event(7, 31), event(8, 32)));

    const shown = [];
    for (let i = 0; i < 4; i++) {
      await next();
      shown.push(onScreen());
    }
    expect(shown).toEqual([31, 32, 31, 32]);
  });

  it('shows the layout of the map in its local config before that of its schedule', async () => {
    [31, 41, 50].forEach(id => arrive(id));
    (config as any).data.sync = { layoutMap: { 30: 50 } };
    await start(schedule(event(8, 30)), schedule(event(7, 41), event(8, 31)));

    await next();
    expect(onScreen()).toBe(50);
  });

  it('shows the layout of the lead if the message or its schedule does not have the event', async () => {
    [30, 31, 41].forEach(id => arrive(id));
    await start(schedule(event(9, 30)), schedule(event(7, 41), event(8, 31)));

    await next();
    expect(onScreen()).toBe(30);

    leadSync.requestLayoutChange(31); // as a lead that does not send the event
    await seconds(1);
    expect(onScreen()).toBe(31);
  });

  it('is ready each time the lead shows the same layout again', async () => {
    arrive(30); arrive(31);
    await start(schedule(event(8, 30)), schedule(event(8, 31)));

    for (let i = 0; i < 3; i++) await next();
    expect(ready()).toEqual(['30', '30', '30']);
    expect(leadShown).toEqual([30, 30, 30]);
    expect(onScreen()).toBe(31);
  });

  it('shows its own default layout without the lead', async () => {
    arrive(1); arrive(2);
    await start({ ...schedule(), default: '1' }, { ...schedule(), default: '2' });

    await next();
    expect(Channel.sent.filter(message => message.type !== 'heartbeat')).toEqual([]);
    expect(onScreen()).toBe(2);
  });

  it('is ready only when the files of its own layout are here', async () => {
    arrive(30); arrive(31, 'layout'); arrive(41);
    await start(schedule(event(8, 30)), schedule(event(7, 41), event(8, 31)));

    await next();
    expect(ready()).toEqual([]);
    expect(leadShown).toEqual([]);

    arrive(31, 'picture');
    player.notifyFileCached('319', 'media');
    await seconds(1);
    expect(ready()).toEqual(['30']);
    expect([leadShown.at(-1), onScreen()]).toEqual([30, 31]);
  });

  it('is ready when its own layout was already being prepared', async () => {
    arrive(30); arrive(31);
    fake.slow = 3;
    await start(schedule(event(8, 30)), schedule(event(8, 31)));

    await next();
    expect(ready()).toEqual([]);
    await seconds(5);
    expect(ready()).toEqual(['30']);
    expect([leadShown.at(-1), onScreen()]).toEqual([30, 31]);
  });

  it('does not say later that it is ready for a layout that the lead shows already', async () => {
    arrive(30); arrive(31, 'layout'); arrive(41);
    await start(schedule(event(8, 30)), schedule(event(7, 41), event(8, 31)));

    await next();
    await seconds(10);
    expect(leadShown).toEqual([30]);
    expect(onScreen()).toBe(41);

    arrive(31, 'picture');
    player.notifyFileCached('319', 'media');
    await seconds(1);
    expect(ready()).toEqual([]);
  });
});
