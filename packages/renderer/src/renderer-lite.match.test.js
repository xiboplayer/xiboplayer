// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * RendererLite — items that play only when the data matches (`xpMatch`).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

const ROOM = 'https://rooms.example/7';
const SECOND = 1000;

/** An item: id, the value that it needs, and other options */
const item = (id, match, { url = ROOM, part, seconds = 10 } = {}) => `
  <media id="${id}" type="image" duration="${seconds}" fileId="1" useDuration="1"><options>
    <uri>${id}.png</uri>
    ${match === null ? '' : `<xpDatasource>${url}</xpDatasource><xpJsonpath>$.status</xpJsonpath><xpMatch>${match}</xpMatch>`}
    ${part ? `<xpDayPart>${part}</xpDayPart>` : ''}
  </options></media>`;

const xlf = (regions, attrs = {}) => `<layout width="1920" height="1080" duration="86400" bgcolor="#000000">
  ${Object.entries(regions).map(([id, items]) => `
    <region id="${id}" width="100" height="100" top="0" left="0" ${attrs[id] || ''}>${items.join('')}</region>`).join('')}
</layout>`;

/** Like DatasourceClient: a known value arrives inside subscribe() */
class FakeClient {
  values = new Map();
  subscribers = new Set();

  subscribe(url, callback, { jsonpath }) {
    const subscriber = { url, callback, jsonpath };
    this.subscribers.add(subscriber);
    if (this.values.has(url)) callback(this.values.get(url), { stale: false, error: null });
    return () => this.subscribers.delete(subscriber);
  }

  send(url, value, meta = { stale: false, error: null }) {
    this.values.set(url, value);
    for (const s of [...this.subscribers]) if (s.url === url) s.callback(value, meta);
  }

  fail(url) {
    for (const s of [...this.subscribers]) {
      if (s.url === url) s.callback(this.values.get(url), { stale: true, error: new Error('offline') });
    }
  }
}

describe('RendererLite — data condition', () => {
  let container;
  let renderer;
  let client;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-10T08:00:00Z'));
    container = document.createElement('div');
    document.body.appendChild(container);
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
    renderer.setTimeZone('UTC');
    client = new FakeClient();
    renderer.setDatasourceClient(client);
  });

  afterEach(() => {
    renderer.cleanup();
    container.remove();
    vi.useRealTimers();
  });

  const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
  const play = (regions, attrs, id = 1) => renderer.renderLayout(xlf(regions, attrs), id);
  const onScreen = (regionId, regions = renderer.regions) => [...regions.get(regionId).widgetElements]
    .filter(([, el]) => el.style.visibility === 'visible' && el.style.opacity !== '0')
    .map(([id]) => id);

  const door = { door: [item('red', 'busy'), item('green', 'free')] };

  it('plays only the item that matches', async () => {
    client.send(ROOM, 'free');
    await play(door);
    for (let i = 0; i < 25; i++) {
      expect(onScreen('door')).toEqual(['green']);
      await wait(SECOND);
    }
  });

  it('never shows the wrong item when the value is known before the start', async () => {
    const started = vi.fn();
    renderer.on('widgetStart', ({ widgetId }) => started(widgetId));
    client.send(ROOM, 'free');
    await play(door);
    await wait(30 * SECOND);
    expect(new Set(started.mock.calls.flat())).toEqual(new Set(['green']));
  });

  it('changes at once with the data', async () => {
    client.send(ROOM, 'free');
    await play(door);
    await wait(3 * SECOND);
    client.send(ROOM, 'busy');
    await wait(0);
    expect(onScreen('door')).toEqual(['red']);
  });

  it('does not start the item again when the same value arrives', async () => {
    client.send(ROOM, 'free');
    await play(door);
    const started = vi.fn();
    renderer.on('widgetStart', started);
    client.send(ROOM, 'free');
    await wait(SECOND);
    expect(started).not.toHaveBeenCalled();
  });

  it('compares numbers and true or false as text, without spaces around', async () => {
    await play({ a: [item('three', ' 3 '), item('yes', 'true')] });
    client.send(ROOM, 3);
    await wait(0);
    expect(onScreen('a')).toEqual(['three']);
    client.send(ROOM, true);
    await wait(0);
    expect(onScreen('a')).toEqual(['yes']);
  });

  it('is empty when the data says something for which there is no item', async () => {
    await play(door);
    client.send(ROOM, 'cleaning');
    await wait(0);
    expect(onScreen('door')).toEqual([]);
    client.send(ROOM, 'busy');
    await wait(0);
    expect(onScreen('door')).toEqual(['red']);
  });

  describe('without data', () => {
    it('plays the items without a condition', async () => {
      await play({ door: [item('red', 'busy'), item('logo', null), item('green', 'free')] });
      await wait(35 * SECOND);
      expect(onScreen('door')).toEqual(['logo']);
    });

    it('shows one item and does not alternate, when all have a condition', async () => {
      await play(door);
      for (let i = 0; i < 25; i++) {
        expect(onScreen('door')).toEqual(['red']);
        await wait(SECOND);
      }
      client.send(ROOM, 'free');
      await wait(0);
      expect(onScreen('door')).toEqual(['green']);
    });

    it('goes on with the last value when the source fails', async () => {
      client.send(ROOM, 'free');
      await play(door);
      client.fail(ROOM);
      await wait(15 * SECOND);
      expect(onScreen('door')).toEqual(['green']);
    });

    it('keeps the item when the value disappears from the data', async () => {
      client.send(ROOM, 'free');
      await play(door);
      client.send(ROOM, undefined);
      await wait(15 * SECOND);
      expect(onScreen('door')).toEqual(['green']);
      client.send(ROOM, null);
      await wait(15 * SECOND);
      expect(onScreen('door')).toEqual(['green']);
    });

    it('does not ask an address that nobody filled in, and says so once', async () => {
      const warn = vi.spyOn(renderer.log, 'warn');
      await play({ door: [item('red', 'busy', { url: '{{room.url}}' }), item('green', 'free', { url: '{{room.url}}' })] });
      await wait(25 * SECOND);
      expect(onScreen('door')).toEqual(['red']);
      expect(client.subscribers.size).toBe(0);
      expect(warn.mock.calls.flat().filter((text) => text.includes('{{room.url}}'))).toHaveLength(1);
    });

    it('plays when no client is given', async () => {
      renderer.setDatasourceClient(null);
      await play(door);
      expect(onScreen('door')).toEqual(['red']);
    });

    it('takes a client that comes after the start', async () => {
      renderer.setDatasourceClient(null);
      await play(door);
      client.send(ROOM, 'free');
      renderer.setDatasourceClient(client);
      await wait(0);
      expect(onScreen('door')).toEqual(['green']);
    });
  });

  it('needs the day part and the data', async () => {
    client.send(ROOM, 'busy');
    await play({ door: [
      item('morning-red', 'busy', { part: '07:00-12:00' }),
      item('evening-red', 'busy', { part: '12:00-23:00' }),
      item('morning-green', 'free', { part: '07:00-12:00' }),
    ] });
    expect(onScreen('door')).toEqual(['morning-red']);
    client.send(ROOM, 'free');
    await wait(0);
    expect(onScreen('door')).toEqual(['morning-green']);
    client.send(ROOM, 'busy');
    await wait(4 * 3600 * SECOND);
    expect(onScreen('door')).toEqual(['evening-red']);
  });

  it('works in a canvas region', async () => {
    client.send(ROOM, 'busy');
    await play({ door: [item('frame', null), item('red', 'busy'), item('green', 'free')] }, { door: 'type="canvas"' });
    expect(onScreen('door')).toEqual(['frame', 'red']);
    client.send(ROOM, 'free');
    await wait(0);
    expect(onScreen('door')).toEqual(['frame', 'green']);
  });

  it('works in an overlay', async () => {
    client.send(ROOM, 'busy');
    await play({ main: [item('logo', null)] });
    await renderer.renderOverlay(xlf(door), 7, 1);
    await wait(0);
    const shown = () => onScreen('door', renderer.activeOverlays.get(7).regions);
    expect(shown()).toEqual(['red']);
    client.send(ROOM, 'free');
    await wait(0);
    expect(shown()).toEqual(['green']);
    renderer.stopOverlay(7);
    expect(client.subscribers.size).toBe(0);
  });

  describe('subscriptions', () => {
    it('asks once for the same value', async () => {
      await play({ ...door, wall: [item('w1', 'busy'), item('w2', 'free')] });
      expect(client.subscribers.size).toBe(1);
    });

    it('ends them with the layout', async () => {
      await play(door);
      renderer.stopCurrentLayout();
      expect(client.subscribers.size).toBe(0);
    });

    it('ends them when a layout that was loaded before takes over', async () => {
      await play(door);
      const next = xlf({ main: [item('logo', null)] });
      await renderer.preloadLayout(next, 2);
      await renderer.renderLayout(next, 2);
      expect(client.subscribers.size).toBe(0);
    });

    it('does not begin them for a layout that is only being prepared', async () => {
      await play({ main: [item('logo', null)] });
      await renderer.preloadLayout(xlf(door), 2);
      expect(client.subscribers.size).toBe(0);
    });

    it('waits while the player is paused', async () => {
      client.send(ROOM, 'busy');
      await play(door);
      renderer.pause();
      client.send(ROOM, 'free');
      await wait(0);
      expect(onScreen('door')).toEqual(['red']);
      renderer.resume();
      expect(onScreen('door')).toEqual(['green']);
    });
  });
});
