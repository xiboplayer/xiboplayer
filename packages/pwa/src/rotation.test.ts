// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for the rotation: the screen goes on with the layouts that are ready
 * while others wait for their files or fail to load
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PLAYER_API } from '@xiboplayer/utils';
import { scheduleManager } from '@xiboplayer/schedule';
import { SyncManager } from '@xiboplayer/sync';

const fake = vi.hoisted(() => ({
  files: new Map<string, string>(), // what the content store holds
  schedule: {} as any,
  checkSchedule: 1,
  slow: 0, // seconds to read a file
  widget: null as (() => Promise<string>) | null, // what the CMS answers for the page of a widget
  sync: undefined as object | undefined, // the group of displays that show the same
  required: [] as any[], // the files that the CMS wants on the display
  downloads: new Map<string, { resolve: (file: object) => void; reject: (error: Error) => void }>(),
  first: [] as string[], // the downloads that go before all others
  asked: [] as string[], // what was looked for in the store
}));

vi.mock('@xiboplayer/cache', async (original) => ({
  ...await original<any>(),
  StoreClient: class {
    async has(type: string, id: string) {
      fake.asked.push(id.split('/').pop()!);
      return fake.files.has(`${type}/${id}`);
    }
    async get(type: string, id: string) {
      if (fake.slow) await new Promise((resolve) => setTimeout(resolve, fake.slow * 1000));
      const text = fake.files.get(`${type}/${id}`);
      if (text === 'unreadable') throw new Error('Store error');
      return text === undefined ? null : { text: async () => text };
    }
    async put() { return true; }
    async list() { return []; }
    async remove() { return {}; }
    async downloadState(key: string, { md5 }: { md5?: string }) {
      if (key === 'unreadable') throw new Error('Store error');
      return { complete: fake.files.has(key) && md5 !== 'new', chunks: new Set() };
    }
  },
  DownloadManager: class {
    prioritizeLayoutFiles() {}
    setMaxFiles() {}
    getTask(key: string) { return fake.downloads.get(key.split('/')[1]) ?? null; }
    getProgress() { return {}; }
    removeCompleted(key: string) { fake.downloads.delete(key.split('/')[1]); }
    enqueueOrderedTasks(names: any[], first = false) {
      if (first) fake.first.push(...names.filter(name => typeof name === 'string'));
    }
    createTaskBuilder() {
      const names: string[] = [];
      return {
        addFile(file: any) {
          names.push(String(file.id));
          const done = new Promise((resolve, reject) => fake.downloads.set(String(file.id), { resolve, reject }));
          return { state: 'pending', wait: () => done };
        },
        build: async () => names,
      };
    }
    clear() {}
  },
}));

vi.mock('@xiboplayer/xmds', async (original) => ({
  ...await original<any>(),
  ProtocolDetector: class {
    async detect() {
      const cms: any = {
        registerDisplay: async () => ({ code: 'READY', settings: {}, checkRf: JSON.stringify(fake.required), checkSchedule: String(fake.checkSchedule), syncConfig: structuredClone(fake.sync) }),
        requiredFiles: async () => ({ files: structuredClone(fake.required), purge: [] }),
        schedule: async () => structuredClone(fake.schedule),
        getResource: () => fake.widget!(),
      };
      return {
        protocol: 'rest',
        client: new Proxy(cms, { get: (target, name) => target[name] ?? (name === 'then' ? undefined : async () => null) }),
      };
    }
  },
}));

const store = PLAYER_API.slice(1);

/** The files of a layout arrive: its description, its picture or both */
function arrive(layoutId: number, what: 'layout' | 'picture' | 'both' = 'both', duration = 10) {
  if (what !== 'picture') {
    fake.files.set(`${store}/layouts/${layoutId}`, `<layout width="1920" height="1080" duration="${duration}">
      <region id="1" width="1920" height="1080" top="0" left="0"><media id="${layoutId}1" type="image"
        render="native" duration="${duration}" useDuration="1" fileId="${layoutId}9"><options/><raw/></media></region></layout>`);
  }
  if (what !== 'layout') fake.files.set(`${store}/media/file/${layoutId}9`, 'picture');
}

/** The description of a layout with one text arrives. Its page comes from the CMS and goes to the store */
function arriveWithText(layoutId: number) {
  fake.files.set(`${store}/layouts/${layoutId}`, `<layout width="1920" height="1080" duration="600">
    <region id="1" width="1920" height="1080" top="0" left="0"><media id="${layoutId}1" type="text"
      render="html" duration="600" useDuration="1"><options/><raw/></media></region></layout>`);
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (init?.method === 'PUT') fake.files.set(String(url).replace('/store/', ''), String(init.body));
    return new Response('');
  });
}

const event = (layoutId: number, extra = {}) => ({
  file: `${layoutId}.xlf`, id: layoutId, scheduleid: layoutId, priority: 0,
  fromdt: '2026-01-01 00:00:00', todt: '2036-01-01 00:00:00', ...extra,
});

describe('Rotation', () => {
  let player: any;
  let shown: number[]; // the layouts in the order in which they started

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    // The player starts when the page is loaded: not in this test
    vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(1920);
    document.body.innerHTML = '<div id="player-container"></div>';
    fake.files.clear();
    fake.slow = 0;
    fake.required = [];
    fake.downloads.clear();
    fake.first = [];
    (scheduleManager as any)._queuePosition = 0; // the same for all players
    shown = [];
  });

  afterEach(() => {
    player?.cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Start the player with these layouts in the schedule, or with the schedule as it is */
  async function start(...layouts: Array<number | object>) {
    if (layouts.length > 0) schedule(...layouts);
    const { PwaPlayer } = await import('./main.js') as any;
    player = new PwaPlayer();
    const setup = player.setupRendererEventHandlers.bind(player);
    vi.spyOn(player, 'setupRendererEventHandlers').mockImplementation(() => {
      setup();
      player.renderer.on('layoutStart', (layoutId: number) => shown.push(layoutId));
    });
    let started = false;
    player.init().then(() => { started = true; });
    while (!started) await vi.advanceTimersByTimeAsync(1);
    await seconds(1);
  }

  function schedule(...layouts: Array<number | object>) {
    fake.schedule = {
      default: null, campaigns: [], overlays: [],
      layouts: layouts.map(layout => typeof layout === 'number' ? event(layout) : layout),
    };
    fake.checkSchedule++;
  }

  const seconds = (count: number) => vi.advanceTimersByTimeAsync(count * 1000);

  /** The layouts that started since the last call */
  const started = () => shown.splice(0);

  const css = { type: 'static', id: 'flipclock.css', path: `${PLAYER_API}/dependencies/flipclock.css` };
  const picture = { type: 'media', id: -300000001, saveAs: 'clock_bg.png', path: `${PLAYER_API}/dependencies/clock_bg.png` };

  /** The description and the page of a layout with a clock arrive */
  function arriveWithClock(layoutId: number) {
    arriveWithText(layoutId);
    const key = `${store}/layouts/${layoutId}`;
    fake.files.set(key, fake.files.get(key)!.replaceAll('"600"', '"10"'));
    fake.files.set(`${store}/widgets/${layoutId}/1/${layoutId}1`, `<html><head><link rel="stylesheet" href="${css.path}">
      <style>.clock { background: url('${picture.path}?v=1') }</style></head><body></body></html>`);
  }

  const download = (file: any) => fake.downloads.get(String(file.id))!;

  async function downloading(count: number) {
    while (fake.downloads.size < count) await vi.advanceTimersByTimeAsync(1);
  }

  async function downloaded(file: any) {
    fake.files.set(file.path.slice(1), 'file');
    download(file).resolve({ size: 4 });
    await seconds(0.5);
  }

  async function failed(file: any, message = 'Fetch failed: 503') {
    download(file).reject(new Error(message));
    await seconds(0.5);
  }

  it('goes on while the picture of another layout is not here', async () => {
    arrive(1); arrive(2, 'layout'); arrive(3);
    await start(1, 2, 3);
    await seconds(40);
    expect(started()).toEqual([1, 3, 1, 3, 1]);

    arrive(2, 'picture');
    player.notifyFileCached('29', 'media');
    await seconds(30);
    expect(started()).toEqual([2, 3, 1]);
  });

  it('goes on while the description of another layout is not here', async () => {
    arrive(1); arrive(3);
    await start(1, 2, 3);
    await seconds(30);
    expect(started()).toEqual([1, 3, 1, 3]);
  });

  it('plays the only layout that is ready again and again', async () => {
    arrive(1); arrive(2, 'layout');
    await start(1, 2);
    await seconds(30);
    expect(started()).toEqual([1, 1, 1, 1]);
  });

  it('ends the plays with the layout, and starts new ones when it plays again', async () => {
    arrive(1); arrive(2, 'layout');
    await start(1, 2);
    const { renderer } = player, seen: string[] = [];
    const begin = Date.now() - 1000;
    for (const type of ['layoutStart', 'widgetStart', 'widgetEnd', 'layoutEnd']) {
      renderer.on(type, () => seen.push(`${type} ${Math.round((Date.now() - begin) / 1000)}`));
    }
    await seconds(8);
    fake.slow = 2; // the next layout is looked for in the store, and is not ready
    await seconds(20);
    const again = Number(seen[2]?.split(' ')[1]);
    expect(again).toBeGreaterThan(10);
    expect(seen.slice(0, 6)).toEqual([
      'widgetEnd 10', 'layoutEnd 10', `layoutStart ${again}`, `widgetStart ${again}`, `widgetEnd ${again + 10}`, `layoutEnd ${again + 10}`,
    ]);
  });

  it('starts with a layout that is ready when the first one is not', async () => {
    arrive(2, 'layout'); arrive(3);
    await start(2, 3);
    expect(started()).toEqual([3]);
  });

  it('shows the only layout of the schedule as soon as it is here', async () => {
    await start(2);
    await seconds(30);
    expect(started()).toEqual([]);

    arrive(2, 'layout');
    player.notifyFileCached('2', 'layout');
    await seconds(1);
    arrive(2, 'picture');
    player.notifyFileCached('29', 'media');
    await seconds(1);
    expect(started()).toEqual([2]);
    await seconds(10);
    expect(started()).toEqual([2]);
  });

  it('shows a layout that is found a moment after the notice', async () => {
    await start(2);
    player.notifyFileCached('2', 'layout');
    player.notifyFileCached('2', 'layout');
    await seconds(0.2);
    arrive(2);
    await seconds(1);
    expect(started()).toEqual([2]);
  });

  it('starts a layout once when two of its files arrive together', async () => {
    await start(2);
    arrive(2);
    player.notifyFileCached('2', 'layout');
    player.notifyFileCached('2', 'layout');
    await seconds(5);
    expect(started()).toEqual([2]);
  });

  it('finds a layout that is ready without a notice', async () => {
    arrive(2, 'layout');
    await start(2);
    arrive(2, 'picture');
    await seconds(10);
    expect(started()).toEqual([2]);
  });

  it('does not cut the layout that plays when another one arrives', async () => {
    arrive(1); arrive(2, 'layout');
    await start(1, 2);
    await seconds(10);
    expect(started()).toEqual([1, 1]);

    arrive(2, 'picture');
    player.notifyFileCached('29', 'media');
    await seconds(5);
    expect(started()).toEqual([]);
    await seconds(5);
    expect(started()).toEqual([2]);
  });

  it('follows a new schedule while a layout is not here', async () => {
    arrive(1); arrive(2, 'layout'); arrive(3); arrive(4, 'layout');
    await start(1, 2);
    await seconds(10);
    expect(started()).toEqual([1, 1]);

    schedule(4, 3);
    await player.core.collect();
    await seconds(21);
    expect(started()).toEqual([3, 3, 3]);

    arrive(2, 'picture'); // not in the schedule any more
    player.notifyFileCached('29', 'media');
    await seconds(20);
    expect(started()).toEqual([3, 3]);
  });

  it('shows the default layout while no layout of the schedule is here', async () => {
    arrive(2, 'layout'); arrive(5);
    schedule(2);
    fake.schedule.default = '5.xlf';
    await start();
    await seconds(20);
    expect(started()).toEqual([5, 5, 5]);

    arrive(2, 'picture');
    player.notifyFileCached('29', 'media');
    await seconds(10);
    expect(started()).toEqual([2]);
  });

  it('goes on while the files of a pushed layout are not here', async () => {
    arrive(1); arrive(3);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(30);
    expect(started()).toEqual([1, 3, 1, 3]);

    arrive(7);
    player.notifyFileCached('7', 'layout');
    await seconds(1);
    expect(started()).toEqual([7]);
  });

  it('goes on while an overlay is not here', async () => {
    arrive(1); arrive(3);
    schedule(1, 3);
    fake.schedule.overlays = [event(8)];
    await start();
    await seconds(20);
    expect(started()).toEqual([1, 3, 1]);
  });

  it('goes on under a pushed overlay', async () => {
    arrive(1); arrive(3); arrive(8);
    await start(1, 3);
    player.core.overlayLayout('8', { duration: 600 });
    await seconds(20);
    expect(started()).toEqual([1, 3, 1]);
  });

  it('goes on when the layout that plays ends while another one is being prepared', async () => {
    arrive(1); arrive(2, 'layout'); arrive(3);
    await start(1, 2, 3);
    await seconds(8);
    expect(started()).toEqual([1]);

    fake.slow = 5;
    player.core.emit('check-pending-layout', 2);
    await seconds(3);
    fake.slow = 0;
    await seconds(5);
    expect(started()).toEqual([3]);
  });

  it('goes on while a layout with a share of the time is not here', async () => {
    arrive(1); arrive(2, 'layout'); arrive(3);
    await start(1, 3, event(2, { shareOfVoice: 1800 }));
    await seconds(60);
    const layouts = started();
    expect(layouts).toHaveLength(7);
    expect(layouts).not.toContain(2);
  });

  it.each([
    ['cannot be read', 'unreadable'],
    ['is broken', '<layout'],
  ])('goes on when the description of a layout %s', async (_, description) => {
    arrive(1); arrive(2); arrive(3);
    fake.files.set(`${store}/layouts/2`, description);
    await start(1, 2, 3);
    const reportFault = vi.spyOn(player, 'reportFault');
    await seconds(30);
    expect(started()).toEqual([1, 3, 1, 3]);
    expect(reportFault).toHaveBeenCalledWith('LAYOUT_LOAD_FAILED', expect.any(String), { layoutId: 2 });

    arrive(2); // repaired
    await seconds(30);
    expect(started()).toContain(2);
  });

  it('tries the only layout again after it failed to load', async () => {
    arrive(2);
    fake.files.set(`${store}/layouts/2`, 'unreadable');
    await start(2);
    await seconds(20);
    expect(started()).toEqual([]);

    arrive(2);
    await seconds(10);
    expect(started()).toEqual([2]);
  });

  it('goes on when a pushed layout fails to load', async () => {
    arrive(1); arrive(3);
    fake.files.set(`${store}/layouts/7`, 'unreadable');
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(20);
    expect(started()).toEqual([1, 3, 1]);
  });

  describe('files of the widgets', () => {
    beforeEach(() => {
      fake.required = [css, picture];
      fake.asked = [];
    });

    it('start before the layout, while the others go on', async () => {
      arrive(1); arriveWithClock(2); arrive(3);
      await start(1, 2, 3);
      await downloading(2);
      expect(fake.first).toEqual(['flipclock.css', '-300000001']);
      await seconds(25);
      expect(started()).toEqual([1, 3, 1]);

      await downloaded(css);
      await seconds(15);
      expect(started()).toEqual([3, 1]);

      await downloaded(picture);
      await seconds(20);
      expect(started()).toContain(2);
    });

    it('start the only layout as soon as the last one is here', async () => {
      arriveWithClock(2);
      await start(2);
      await downloading(2);
      await seconds(60);
      expect(started()).toEqual([]);
      await downloaded(css);
      expect(started()).toEqual([]);
      await downloaded(picture);
      expect(started()).toEqual([2]);
    });

    it('that the CMS lists for the layout count too', async () => {
      const font = { type: 'media', id: -100000001, saveAs: 'font.woff2', path: `${PLAYER_API}/dependencies/font.woff2` };
      fake.required = [font];
      arrive(1); arriveWithClock(2);
      await start(1, event(2, { dependants: ['font.woff2'] }));
      await downloading(1);
      await seconds(25);
      expect(started()).toEqual([1, 1, 1]);
      await downloaded(font);
      await seconds(10);
      expect(started()).toEqual([2]);
    });

    it('do not delay a layout when they are here', async () => {
      arriveWithClock(2);
      for (const { path } of [css, picture]) fake.files.set(path.slice(1), 'file');
      await start(2);
      expect(started()).toEqual([2]);
    });

    it('do not delay a layout when an older version is here', async () => {
      fake.required = [{ ...css, md5: 'new' }];
      arriveWithClock(2);
      fake.files.set(css.path.slice(1), 'file');
      await start(2);
      await downloading(1);
      expect(started()).toEqual([2]);
    });

    it('are not looked for when the CMS gave no list', async () => {
      fake.required = [];
      arriveWithClock(2);
      await start(2);
      expect(started()).toEqual([2]);
      expect(fake.asked).not.toContain('flipclock.css');
    });

    it('hold nothing when their download cannot be started', async () => {
      fake.required = [css, { type: 'media', id: 5, path: '/unreadable' }];
      arriveWithClock(2);
      await start(2);
      await seconds(20);
      expect(started()).toContain(2);
    });

    it('that do not exist hold nothing', async () => {
      arrive(1); arriveWithClock(2);
      await start(1, 2);
      await downloading(2);
      await downloaded(picture);
      await failed(css, 'Fetch failed: 404');
      await seconds(20);
      expect(started()).toEqual([1, 2, 1]);
    });

    it('that fail hold the layout for five minutes while others play', async () => {
      fake.required = [css];
      arrive(1); arriveWithClock(2);
      await start(1, 2);
      await downloading(1);
      await failed(css);
      await seconds(290);
      expect(started()).not.toContain(2);
      await seconds(30);
      expect(started()).toContain(2);
    });

    it('that fail do not leave the screen empty', async () => {
      fake.required = [css];
      arriveWithClock(2);
      await start(2);
      await downloading(1);
      await seconds(20);
      expect(started()).toEqual([]);
      await failed(css);
      await seconds(1);
      expect(started()).toEqual([2]);
    });

    it('that hang do not leave the screen empty', async () => {
      fake.required = [css];
      arriveWithClock(2);
      await start(2);
      await downloading(1);
      await seconds(290);
      expect(started()).toEqual([]);
      await seconds(15);
      expect(started()).toEqual([2]);
    });

    it('that take long hold the layout while others play', async () => {
      fake.required = [css];
      arrive(1); arriveWithClock(2);
      await start(1, 2);
      await downloading(1);
      await seconds(700);
      expect(new Set(started())).toEqual(new Set([1]));
      await downloaded(css);
      await seconds(30);
      expect(started()).toContain(2);
    });

    it('that fail let another layout that is ready go first', async () => {
      fake.required = [css];
      arrive(1); arriveWithClock(2);
      await start(1, 2);
      await downloading(1);
      await failed(css);
      await seconds(60);
      expect(new Set(started())).toEqual(new Set([1]));
    });

    it('do not stop a layout that plays', async () => {
      fake.required = [];
      arriveWithClock(2);
      await start(2);
      fake.required = [css, picture];
      await player.core.collect();
      await downloading(2);
      await seconds(25);
      expect(started()).toEqual([2, 2, 2]);
    });

    it('come before the new version of the layout that plays', async () => {
      arrive(2);
      await start(2);
      await downloading(2);
      arriveWithClock(2);
      const xlf = fake.files.get(`${store}/layouts/2`);
      await seconds(20);
      expect(started()).toEqual([2, 2, 2]);
      expect(player.renderer.isLayoutChanged(2, xlf)).toBe(true);

      await downloaded(css);
      await downloaded(picture);
      await seconds(10);
      expect(started()).toEqual([2]);
      expect(player.renderer.isLayoutChanged(2, xlf)).toBe(false);
    });

    it('come before an overlay', async () => {
      arrive(1); arriveWithClock(8);
      schedule(1);
      fake.schedule.overlays = [event(8)];
      await start();
      await downloading(2);
      await seconds(5);
      expect(player.renderer.getActiveOverlays()).toEqual([]);
      await downloaded(css);
      await downloaded(picture);
      expect(player.renderer.getActiveOverlays()).toEqual([8]);
    });
  });

  it('starts no other layout while the next one is being prepared', async () => {
    arrive(1); arrive(2); arrive(3, 'layout'); arrive(4);
    await start(1, 2, 4, 3);
    await seconds(8);
    expect(started()).toEqual([1]);

    fake.slow = 5;
    await seconds(2);
    fake.slow = 0;
    player.core.emit('check-pending-layout', 3);
    await seconds(1);
    schedule(1, 2, 4, 3);
    await player.core.collect();
    await seconds(5);
    expect(started()).toEqual([2]);
  });

  it('keeps a pushed layout on the screen when the schedule changes', async () => {
    arrive(1); arrive(3); arrive(7, 'both', 600);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 100 });
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    schedule(3, 1);
    await player.core.collect();
    await seconds(60);
    expect(started()).toEqual([]);
    expect(player.renderer.getCurrentLayoutId()).toBe(7);

    await seconds(45);
    expect(started().length).toBeGreaterThan(0);
  });

  it.each([
    ['command', () => player.core.changeLayout('7')],
    ['command with duration 0', () => player.core.changeLayout('7', { duration: 0 })],
    ['touch', () => player.renderer.emit('action-trigger', { actionType: 'navLayout', layoutCode: '7' })],
  ])('plays a layout pushed without a duration once and goes on with the next one: %s', async (_, push) => {
    arrive(1); arrive(3); arrive(4); arrive(7);
    await start(1, 3, 4);
    await seconds(12);
    expect(started()).toEqual([1, 3]);

    push();
    await seconds(9);
    expect(started()).toEqual([7]);
    expect(player.core.isLayoutOverridden()).toBe(true);
    await seconds(35);
    expect(started()).toEqual([4, 1, 3, 4]);
    expect(player.core.isLayoutOverridden()).toBe(false);
  });

  describe('a layout pushed with change mode `queue`', () => {
    const push = (layoutId: number, options = {}) => player.core.changeLayout(String(layoutId), options);
    const queue = (layoutId: number, options = {}) => push(layoutId, { changeMode: 'queue', ...options });

    beforeEach(async () => {
      for (const id of [1, 3, 7, 8, 9]) arrive(id);
      await start(1, 3);
      expect(started()).toEqual([1]);
    });

    it('starts at once while the schedule plays', async () => {
      queue(7);
      await seconds(1);
      expect(started()).toEqual([7]);
    });

    it('waits for the end of the pushed layout that plays, and of those before it', async () => {
      queue(7);
      queue(8);
      await seconds(5);
      queue(9);
      await seconds(4);
      expect(started()).toEqual([7]);
      await seconds(40);
      expect(started()).toEqual([8, 9, 3, 1]);
      expect(player.core.isLayoutOverridden()).toBe(false);
    });

    it('takes turns with a pushed layout that has a duration', async () => {
      push(7, { duration: 45 });
      queue(8);
      queue(9, { duration: 45 });
      await seconds(44);
      expect(started()).toEqual([7, 8, 9, 7, 9]);
      await seconds(20); // the time of 7 is over, 9 started 20 seconds later
      expect(started()).toEqual([9, 9]);
      await seconds(20);
      expect(started()).toEqual([1, 3]);
    });

    it('starts when the time of the pushed layout that plays is over', async () => {
      push(7, { duration: 5 });
      queue(8);
      await seconds(6);
      expect(started()).toEqual([7, 8]);
      await seconds(10);
      expect(started()).toEqual([3]);
    });

    it('is dropped by a layout pushed with `replace`', async () => {
      push(7);
      queue(8);
      await seconds(5);
      push(9, { changeMode: 'replace' });
      await seconds(18);
      expect(started()).toEqual([7, 9, 3]);
    });

    it('is dropped by a return to the schedule', async () => {
      push(7);
      queue(8);
      await seconds(5);
      player.core.revertToSchedule();
      await seconds(25);
      expect(started()).toEqual([7, 1, 3, 1]);
    });

    it('lets the others play while its files are not here', async () => {
      fake.files.delete(`${store}/media/file/89`);
      push(7);
      queue(8);
      queue(9);
      await seconds(35);
      expect(started()).toEqual([7, 9, 3, 1]);

      arrive(8);
      player.notifyFileCached('89', 'media');
      await seconds(2);
      expect(started()).toEqual([8]);
      await seconds(10);
      expect(started()).toEqual([3]);
    });

    it('keeps the order when the files of several are not here', async () => {
      fake.files.delete(`${store}/media/file/79`);
      fake.files.delete(`${store}/media/file/89`);
      push(7);
      queue(8);
      await seconds(12);
      expect(started()).toEqual([3]);
      expect(player.core.isLayoutOverridden()).toBe(true);

      arrive(7); arrive(8);
      player.notifyFileCached('89', 'media');
      player.notifyFileCached('79', 'media');
      await seconds(2);
      expect(started()).toEqual([7]);
      await seconds(10);
      expect(started()).toEqual([8]);
    });

    it('starts at once when the files of the one before it are not here', async () => {
      fake.files.delete(`${store}/media/file/79`);
      push(7);
      await seconds(3);
      queue(8);
      await seconds(1);
      expect(started()).toEqual([8]);

      arrive(7);
      player.notifyFileCached('79', 'media');
      await seconds(8);
      expect(started()).toEqual([]);
      await seconds(10);
      expect(started()).toEqual([7]);
    });

    it.each([[15], [undefined]])('is not lost when a pushed overlay ends (duration %s)', async (duration) => {
      arrive(9, 'both', 15);
      push(7);
      queue(8);
      player.core.overlayLayout('9', { duration });
      await seconds(38);
      expect(started()).toEqual([7, 3, 8, 1]);
    });
  });

  it('plays a layout pushed without a duration to its end after a new schedule', async () => {
    arrive(1); arrive(3); arrive(4); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7');
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    schedule(4);
    await player.core.collect();
    await seconds(4);
    expect(started()).toEqual([]);
    await seconds(3);
    expect(started()).toEqual([4]);
  });

  it('goes on when a layout pushed without a duration arrives late or never', async () => {
    arrive(1); arrive(3); arrive(4);
    await start(1, 3, 4);
    player.core.changeLayout('7');
    await seconds(42);
    expect(started()).toEqual([1, 3, 4, 1, 3]);

    arrive(7);
    player.notifyFileCached('7', 'layout');
    await seconds(32);
    expect(started()).toEqual([7, 4, 1, 3]);
  });

  it('goes on when a layout pushed without a duration does not start', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    vi.spyOn(player.renderer, 'showLayout').mockImplementationOnce(() => {});
    player.core.changeLayout('7');
    await seconds(30);
    expect(started()).toEqual([1, 3, 1, 3]);
  });

  it('goes back to the schedule at once while a layout pushed without a duration plays', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7');
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    player.core.revertToSchedule();
    await seconds(1);
    expect(started()).toEqual([1]);
  });

  it('does not cut the schedule when it is asked back after the end of a pushed layout', async () => {
    arrive(1); arrive(3); arrive(4); arrive(7);
    await start(1, 3, 4);
    player.core.changeLayout('7');
    await seconds(15);
    expect(started()).toEqual([1, 7, 3]);

    player.core.revertToSchedule();
    await seconds(4);
    expect(started()).toEqual([]);
    await seconds(3);
    expect(started()).toEqual([4]);
  });

  it('does not cut the schedule when the time of a pushed layout that never arrived is over', async () => {
    arrive(1); arrive(3); arrive(4);
    await start(1, 3, 4);
    player.core.changeLayout('7', { duration: 15 });
    await seconds(14);
    expect(started()).toEqual([1, 3]);
    await seconds(4);
    expect(started()).toEqual([]);
    expect(player.core.isLayoutOverridden()).toBe(false);
    await seconds(3);
    expect(started()).toEqual([4]);
  });

  it('plays a layout chosen in the timeline again and again until the schedule is asked back', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.skipToLayout(7);
    await seconds(45);
    expect(started()).toEqual([1, 7, 7, 7, 7, 7]);

    player.core.revertToSchedule();
    await seconds(1);
    expect(started()).toEqual([1]);
    await seconds(20);
    expect(started()).not.toContain(7);
  });

  it('plays a pushed layout again and again until its time is over', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 35 });
    await seconds(34);
    expect(started()).toEqual([1, 7, 7, 7, 7]);
    await seconds(2);
    expect(started()).toEqual([1]);
    await seconds(30);
    expect(started()).not.toContain(7);
  });

  it('plays a pushed layout again after a new schedule', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    schedule(3);
    await player.core.collect();
    await seconds(30);
    expect(started()).toEqual([7, 7, 7]);

    player.core.revertToSchedule();
    await seconds(1);
    expect(started()).toEqual([3]);
  });

  it('plays a pushed layout again when its files arrived late', async () => {
    arrive(1); arrive(3);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(15);
    expect(started()).toEqual([1, 3]);

    arrive(7);
    player.notifyFileCached('7', 'layout');
    await seconds(25);
    expect(started()).toEqual([7, 7, 7]);
  });

  it('keeps a pushed layout when a collection comes between two of its plays', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    fake.slow = 5;
    await seconds(6); // it ended, and the store is slow
    schedule(3, 1);
    await player.core.collect();
    fake.slow = 0;
    await seconds(20);
    const layouts = started();
    expect(layouts.length).toBeGreaterThan(0);
    expect(new Set(layouts)).toEqual(new Set([7]));
  });

  it('goes back to the schedule while a pushed layout is about to play again', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    fake.slow = 5;
    await seconds(6); // it ended, and the store is slow
    fake.slow = 0;
    player.core.revertToSchedule();
    await seconds(8);
    expect(started()).toEqual([1]);
    expect(player.renderer.getCurrentLayoutId()).toBe(1);
    await seconds(10);
    expect(started()).toHaveLength(1);
  });

  it('does not start a pushed layout again before its end', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    player.core.advanceToNextLayout(); // key of the remote control
    await seconds(1);
    expect(started()).toEqual([]);
  });

  it('goes on after a pushed layout that could not be started again', async () => {
    arrive(1); arrive(3); arrive(7);
    await start(1, 3);
    player.core.changeLayout('7', { duration: 600 });
    await seconds(5);
    expect(started()).toEqual([1, 7]);

    vi.spyOn(player.renderer, 'renderLayout').mockResolvedValueOnce(undefined);
    await seconds(10);
    expect(started()).toEqual([]);
    schedule(3);
    await player.core.collect();
    await seconds(12);
    expect(started()).toEqual([3, 7]);
  });

  it('shows the page of a widget that the CMS could not give at first', async () => {
    arriveWithText(5);
    let asked = 0;
    fake.widget = async () => { asked++; throw new Error('CMS not reachable'); };
    await start(5);
    await seconds(5);
    const frame = document.querySelector('iframe')!;
    expect(started()).toEqual([5]);
    expect(frame.srcdoc).toContain('unavailable');

    // It hangs: no second question, and the layout stays
    fake.widget = () => { asked++; return new Promise(() => {}); };
    const before = asked;
    await seconds(120);
    expect(asked).toBe(before + 1);
    expect(started()).toEqual([]);
  });

  it('shows the page of a widget as soon as the CMS gives it', async () => {
    arriveWithText(5);
    fake.widget = async () => { throw new Error('CMS not reachable'); };
    await start(5);
    await seconds(5);
    const frame = document.querySelector('iframe')!;
    expect(frame.srcdoc).toContain('unavailable');

    fake.widget = async () => '<html><head></head><body>News</body></html>';
    await seconds(65);
    expect(frame.isConnected).toBe(true);
    expect(frame.hasAttribute('srcdoc')).toBe(false);
    expect(frame.src).toContain(`${PLAYER_API}/widgets/5/1/51`);
    expect(started()).toEqual([5]);
  });

  describe('in a group of displays', () => {
    /** Two displays of a group, without the wait for a real channel */
    class Channel {
      static open = new Set<Channel>();
      onmessage: ((message: { data: any }) => void) | null = null;
      constructor() { Channel.open.add(this); }
      postMessage(data: any) {
        for (const channel of Channel.open) if (channel !== this) channel.onmessage?.({ data: structuredClone(data) });
      }
      close() { Channel.open.delete(this); }
    }

    let other: SyncManager; // the other display
    let otherShown: number[]; // when it gets the signal to show a layout
    let otherNeeds: number; // seconds until it is ready
    let startedAt: number[];

    const together = (layoutId: number) => event(layoutId, { syncEvent: true });

    beforeEach(() => {
      vi.stubGlobal('BroadcastChannel', Channel);
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(''));
      otherShown = [];
      otherNeeds = 0;
      startedAt = [];
    });

    afterEach(() => {
      other?.stop();
      Channel.open.clear();
      fake.sync = undefined;
      vi.unstubAllGlobals();
    });

    async function startAs(role: 'lead' | 'follower', ...layouts: Array<number | object>) {
      const group = { syncGroup: role === 'lead' ? 'lead' : '192.0.2.1', syncSwitchDelay: 750, syncVideoPauseDelay: 100 };
      fake.sync = { ...group, isLead: role === 'lead' };
      other = new SyncManager({
        displayId: 'other',
        syncConfig: { ...group, isLead: role !== 'lead' } as any,
        onLayoutChange: (layoutId: string) => { setTimeout(() => other.reportReady(layoutId), otherNeeds * 1000); },
        onLayoutShow: () => { otherShown.push(Date.now()); },
      });
      other.start();
      await start(...layouts);
      player.renderer.on('layoutStart', () => startedAt.push(Date.now()));
    }

    it('starts the only layout again when the other display is ready', async () => {
      arrive(1);
      otherNeeds = 3;
      await startAs('lead', together(1));
      await seconds(20);
      expect(otherShown).toHaveLength(1);
      expect(startedAt).toEqual(otherShown);
    });

    it('starts the only layout again at the signal of the lead', async () => {
      arrive(1);
      await startAs('follower', together(1));
      await seconds(10);
      expect(startedAt).toEqual([]);
      other.requestLayoutChange(1);
      await seconds(3);
      expect(otherShown).toHaveLength(1);
      expect(startedAt).toEqual(otherShown);
    });

    it('counts one play for each round', async () => {
      arrive(1);
      await startAs('lead', together(1));
      const plays = vi.spyOn(scheduleManager, 'recordPlay');
      await seconds(43);
      expect(startedAt).toHaveLength(4);
      expect(startedAt).toEqual(otherShown);
      expect(plays).toHaveBeenCalledTimes(4);
    });

    it('counts one play when the signal comes before the end', async () => {
      arrive(1);
      await startAs('follower', together(1));
      const plays = vi.spyOn(scheduleManager, 'recordPlay');
      const next = vi.spyOn(player.core, 'advanceToNextLayout');
      await seconds(5);
      other.requestLayoutChange(1);
      await seconds(3);
      expect(startedAt).toEqual(otherShown);
      expect(plays).toHaveBeenCalledTimes(1);
      expect(next).not.toHaveBeenCalled(); // the next round is on the screen

      await seconds(6); // the first round would end now
      expect(plays).toHaveBeenCalledTimes(1);
      await seconds(5);
      expect(plays).toHaveBeenCalledTimes(2);
      expect(startedAt).toHaveLength(1);
    });

    it('starts the only layout again although the other display is never ready', async () => {
      arrive(1);
      otherNeeds = 1000;
      await startAs('lead', together(1));
      await seconds(17);
      expect(startedAt).toEqual([]);
      await seconds(5);
      expect(startedAt).toHaveLength(1);
      expect(startedAt).toEqual(otherShown);
    });

    it('starts the only layout again although the lead went away before the signal', async () => {
      arrive(1);
      await startAs('follower', together(1));
      await seconds(8);
      other.requestLayoutChange(1).catch(() => {});
      other.stop();
      Channel.open.forEach(channel => { channel.onmessage = null; });
      await seconds(14);
      expect(startedAt).toEqual([]);
      await seconds(2);
      expect(startedAt).toHaveLength(1);
    });

    it('starts the only layout again at once without a connection to the others', async () => {
      arrive(1);
      await startAs('follower', together(1));
      player.syncManager.transport.close();
      await seconds(10);
      expect(started()).toEqual([1, 1]);
      await seconds(10);
      expect(started()).toEqual([1]);
    });

    it('waits for the signal although a collection comes between', async () => {
      arrive(1);
      otherNeeds = 5;
      await startAs('lead', together(1));
      await seconds(11);
      fake.checkSchedule++;
      await player.core.collect();
      await seconds(2);
      expect(startedAt).toEqual([]);
      await seconds(5);
      expect(startedAt).toHaveLength(1);
      expect(startedAt).toEqual(otherShown);
    });

    it('shows the new version of the only layout at the signal', async () => {
      arrive(1);
      otherNeeds = 3;
      await startAs('lead', together(1));
      await seconds(5);
      arrive(1, 'layout', 20);
      await seconds(6);
      expect(startedAt).toEqual([]);
      await seconds(3);
      expect(startedAt).toEqual(otherShown);
      expect(player.renderer.currentLayout.duration).toBe(20);
    });

    it.each(['lead', 'follower'] as const)('shows a layout together with the other display once the files of its widgets are here on the %s', async (role) => {
      fake.required = [css];
      arrive(1); arriveWithClock(2);
      await startAs(role, together(1), together(2));
      await downloading(1);
      await seconds(9);
      if (role === 'follower') other.requestLayoutChange(2);
      await seconds(5);
      expect(started()).not.toContain(2);

      await downloaded(css);
      await seconds(role === 'follower' ? 1 : 15);
      expect(started()).toContain(2);
      expect(startedAt).toEqual(otherShown);
    });

    it('shows the new version of the only layout only when the files of its widgets are here', async () => {
      fake.required = [css];
      arrive(2);
      await startAs('lead', together(2));
      await downloading(1);
      arriveWithClock(2);
      const xlf = fake.files.get(`${store}/layouts/2`);
      await seconds(12);
      expect(startedAt).toHaveLength(1);
      expect(player.renderer.isLayoutChanged(2, xlf)).toBe(true);

      await downloaded(css);
      await seconds(25); // its page needs a while
      expect(player.renderer.isLayoutChanged(2, xlf)).toBe(false);
      expect(startedAt).toHaveLength(2);
      expect(startedAt).toEqual(otherShown);
    });

    it('gives the signal when the lead itself is ready', async () => {
      arrive(1);
      await startAs('lead', together(1));
      fake.slow = 3;
      await seconds(20);
      expect(startedAt).toHaveLength(1);
      expect(startedAt).toEqual(otherShown);
    });

    it.each(['lead', 'follower'] as const)('shows a pushed layout on the %s', async (role) => {
      arrive(1); arrive(3); arrive(7);
      await startAs(role, together(1), together(3));
      started();
      player.core.changeLayout('7', { duration: 600 });
      await seconds(3);
      expect(started()).toEqual([7]);
    });

    it.each(['lead', 'follower'] as const)('shows a layout that is not for the group on the %s', async (role) => {
      arrive(1); arrive(3);
      await startAs(role, together(1), 3);
      await seconds(12);
      expect(started()).toEqual([1, 3]);
    });

    it('goes on to the next layout without a connection to the others', async () => {
      arrive(1); arrive(3);
      await startAs('follower', together(1), together(3));
      player.syncManager.transport.close();
      await seconds(12);
      expect(started()).toEqual([1, 3]);
    });

    it.each(['lead', 'follower'] as const)('starts nothing before the signal when a collection comes between on the %s', async (role) => {
      arrive(1); arrive(3);
      otherNeeds = 5;
      await startAs(role, together(1), together(3));
      await seconds(11);
      fake.checkSchedule++;
      await player.core.collect();
      await seconds(2);
      expect(startedAt).toEqual([]);
      if (role === 'follower') other.requestLayoutChange(3).catch(() => {});
      await seconds(5);
      expect(started()).toEqual([1, 3]);
    });

    it('follows a new schedule while it waits for the signal of the lead', async () => {
      arrive(1); arrive(3); arrive(5);
      await startAs('follower', together(1), together(3));
      await seconds(11);
      schedule(5);
      await player.core.collect();
      await seconds(1);
      expect(started()).toEqual([1, 5]);
    });

    it.each(['lead', 'follower'] as const)('goes back to the schedule at once on the %s', async (role) => {
      arrive(1); arrive(3); arrive(7, 'both', 60);
      await startAs(role, together(1), together(3));
      player.core.changeLayout('7', { duration: 600 });
      await seconds(3);
      started();
      await player.core.revertToSchedule();
      await seconds(3);
      expect(started()).toEqual([expect.toBeOneOf([1, 3])]);
    });
  });
});
