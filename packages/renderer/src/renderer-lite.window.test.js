// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * RendererLite — items with a time window (`xpBegin`, `xpEnd`), on a fake clock.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;

const option = (name, value) => (value === undefined ? '' : `<${name}>${value}</${name}>`);

/** An item: id, its window, and other options */
const item = (id, { begin, end, part, match, seconds = 10, type = 'image' } = {}) => `
  <media id="${id}" type="${type}" duration="${seconds}" fileId="1" useDuration="1"><options>
    <uri>${id}.png</uri>${type === 'shellcommand' ? option('commandCode', id) : ''}
    ${option('xpBegin', begin)}${option('xpEnd', end)}${option('xpDayPart', part)}
    ${match ? `<xpDatasource>https://rooms.example/7</xpDatasource><xpMatch>${match}</xpMatch>` : ''}
  </options></media>`;

/** @param {Object<string, string[]>} regions - region id → its items */
function xlf(regions, { bgcolor = '#112233', duration = 86400, regionAttrs = {} } = {}) {
  const body = Object.entries(regions).map(([id, items]) => `
    <region id="${id}" width="100" height="100" top="0" left="0" ${regionAttrs[id] || ''}>${items.join('')}</region>`);
  return `<layout width="1920" height="1080" duration="${duration}" bgcolor="${bgcolor}">${body.join('')}</layout>`;
}

describe('RendererLite — time windows', () => {
  let container;
  let renderer;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement('div');
    document.body.appendChild(container);
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
    renderer.setTimeZone('UTC');
  });

  afterEach(() => {
    renderer.cleanup();
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const clock = (moment) => vi.setSystemTime(new Date(moment));
  const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
  const play = (regions, options, id = 1) => renderer.renderLayout(xlf(regions, options), id);
  const onScreen = (regionId, regions = renderer.regions) => [...regions.get(regionId).widgetElements]
    .filter(([, el]) => el.style.visibility === 'visible' && el.style.opacity !== '0')
    .map(([id]) => id);

  /** Ids of all the items that a region shows within a time */
  async function shownWithin(regionId, seconds) {
    const seen = new Set(onScreen(regionId));
    for (let i = 0; i < seconds; i++) {
      await wait(SECOND);
      for (const id of onScreen(regionId)) seen.add(id);
    }
    return [...seen].sort();
  }

  const logo = [item('logo')];
  const fair = { begin: '2027-01-12T09:00:00Z', end: '2027-01-14T18:00:00Z' };

  describe('an item among others', () => {
    it.each([
      ['2027-01-12T08:58:00Z', ['stand']],
      ['2027-01-12T09:00:00Z', ['fair', 'stand']],
      ['2027-01-14T17:59:00Z', ['fair', 'stand']],
      ['2027-01-14T18:00:00Z', ['stand']],
      ['2028-01-12T09:00:00Z', ['stand']],
    ])('has its turn only inside its window: from %s on %j', async (now, expected) => {
      clock(now);
      await play({ main: [item('fair', fair), item('stand')] });
      expect(await shownWithin('main', 30)).toEqual(expected);
    });

    it('may have only a begin, or only an end', async () => {
      clock('2027-01-13T12:00:00Z');
      await play({ main: [
        item('begun', { begin: '2027-01-12' }), item('to-come', { begin: '2027-01-14' }),
        item('over', { end: '2027-01-12' }), item('still', { end: '2027-01-14' }),
      ] });
      expect(await shownWithin('main', 60)).toEqual(['begun', 'still']);
    });

    it('is never shown when its window ends before it begins, or at once', async () => {
      clock('2027-01-13T12:00:00Z');
      await play({ main: [
        item('stand'), item('turned', { begin: '2027-01-14', end: '2027-01-12' }),
        item('nothing', { begin: '2027-01-13T12:00:10Z', end: '2027-01-13T12:00:10Z' }),
      ] });
      expect(await shownWithin('main', 60)).toEqual(['stand']);
    });

    it('can have its window in the attributes of the medium', async () => {
      clock('2027-01-11T12:00:00Z');
      const media = item('fair').replace('<media ', '<media xpBegin="2027-01-12" ');
      await play({ main: [item('stand'), media] });
      expect(await shownWithin('main', 30)).toEqual(['stand']);
    });
  });

  describe('while the layout is on screen', () => {
    it('comes at the second at which the window opens, and goes when it closes', async () => {
      clock('2027-01-12T11:59:00Z');
      await play({ main: [item('offer', { begin: '2027-01-12T12:00:20Z', end: '2027-01-12T12:01:50Z', seconds: 600 })] });
      expect(onScreen('main')).toEqual([]);
      await wait(80 * SECOND - 1);
      expect(onScreen('main')).toEqual([]);
      await wait(1);
      expect(onScreen('main')).toEqual(['offer']);
      await wait(90 * SECOND - 1);
      expect(onScreen('main')).toEqual(['offer']);
      await wait(1);
      expect(onScreen('main')).toEqual([]);
    });

    it('leaves its place at once to the next item, and its play ends', async () => {
      const ended = vi.fn();
      renderer.on('widgetEnd', ({ widgetId }) => ended(widgetId));
      clock('2027-01-14T17:59:55Z');
      await play({ main: [item('fair', { ...fair, seconds: 600 }), item('stand', { seconds: 600 })] });
      expect(onScreen('main')).toEqual(['fair']);
      await wait(5 * SECOND);
      expect(onScreen('main')).toEqual(['stand']);
      expect(ended.mock.calls).toEqual([['fair']]);
    });

    it('waits for its turn when another item is on screen', async () => {
      clock('2027-01-12T08:59:55Z');
      await play({ main: [item('stand', { seconds: 20 }), item('fair', { ...fair, seconds: 20 })] });
      await wait(10 * SECOND);
      expect(onScreen('main')).toEqual(['stand']);
      await wait(10 * SECOND);
      expect(onScreen('main')).toEqual(['fair']);
    });

    it('keeps to the nearest edge of all the regions', async () => {
      clock('2027-01-12T12:00:00Z');
      await play({
        far: [item('later', { begin: '2027-01-12T12:00:50Z' })],
        near: [item('soon', { begin: '2027-01-12T12:00:10Z' })],
      });
      await wait(10 * SECOND);
      expect([onScreen('far'), onScreen('near')]).toEqual([[], ['soon']]);
      await wait(40 * SECOND);
      expect([onScreen('far'), onScreen('near')]).toEqual([['later'], ['soon']]);
    });

    it('follows a clock that is corrected, within a minute', async () => {
      clock('2027-01-12T08:00:00Z');
      await play({ main: [item('fair', fair)] });
      clock('2027-01-12T09:30:00Z');
      await wait(MINUTE);
      expect(onScreen('main')).toEqual(['fair']);
      clock('2027-01-12T08:00:00Z');
      await wait(MINUTE);
      expect(onScreen('main')).toEqual([]);
    });

    it('is right after a pause in which the window closed', async () => {
      clock('2027-01-14T17:59:55Z');
      await play({ main: [item('fair', { ...fair, seconds: 600 }), item('stand', { seconds: 600 })] });
      renderer.pause();
      await wait(10 * SECOND);
      renderer.resume();
      await wait(MINUTE);
      expect(onScreen('main')).toEqual(['stand']);
    });
  });

  describe('a window that is far away', () => {
    it('does not open early nor keep the player busy', async () => {
      clock('2027-01-12T00:00:00Z');
      const look = vi.spyOn(renderer, '_recheckRegions');
      const timer = vi.spyOn(globalThis, 'setTimeout');
      await play({ main: [item('spring', { begin: '2027-03-20', seconds: 86400 })] });
      await wait(10 * MINUTE);
      expect(onScreen('main')).toEqual([]);
      expect(look.mock.calls.length).toBeLessThanOrEqual(10);
      for (const [, delay] of timer.mock.calls) expect(delay ?? 0).toBeLessThan(2 ** 31);
    });

    it('opens when its day comes, 40 days later', async () => {
      clock('2027-01-12T00:00:00Z');
      await play({ main: [item('later', { begin: '2027-02-21', seconds: 3600 })] });
      for (let day = 0; day < 40; day++) {
        expect(onScreen('main')).toEqual([]);
        await wait(MINUTE);
        vi.setSystemTime(Date.now() + DAY - MINUTE);
      }
      await wait(MINUTE);
      expect(onScreen('main')).toEqual(['later']);
    });
  });

  describe('when nothing is inside its window', () => {
    it.each(['#112233', '#000000'])('leaves the region empty, over a background of %s too', async (bgcolor) => {
      clock('2027-01-11T12:00:00Z');
      await play({ header: logo, main: [item('fair', fair)] }, { bgcolor });
      expect(await shownWithin('main', 30)).toEqual([]);
      expect(onScreen('header')).toEqual(['logo']);
    });

    it.each(['#112233', '#000000'])('plays the layout for its time, empty, over %s', async (bgcolor) => {
      const ended = vi.fn();
      renderer.on('layoutEnd', ended);
      clock('2027-01-11T12:00:00Z');
      await play({ a: [item('fair', fair)], b: [item('old', { end: '2027-01-01' })] }, { duration: 30, bgcolor });
      expect([onScreen('a'), onScreen('b')]).toEqual([[], []]);
      await wait(29 * SECOND);
      expect(ended).not.toHaveBeenCalled();
      await wait(2 * SECOND);
      expect(ended).toHaveBeenCalledTimes(1);
    });
  });

  describe('a date', () => {
    it('without a zone is the time of the display', async () => {
      renderer.setTimeZone('Asia/Tokyo');
      clock('2027-01-11T23:59:50Z');
      await play({ main: [item('fair', { begin: '2027-01-12T09:00:00', end: '2027-01-12 09:00:30' })] });
      expect(onScreen('main')).toEqual([]);
      await wait(10 * SECOND);
      expect(onScreen('main')).toEqual(['fair']);
      await wait(30 * SECOND);
      expect(onScreen('main')).toEqual([]);
    });

    it('with a zone is the same moment everywhere', async () => {
      renderer.setTimeZone('Asia/Tokyo');
      clock('2027-01-12T07:59:50Z');
      await play({ main: [item('fair', { begin: '2027-01-12T09:00:00+01:00' })] });
      expect(onScreen('main')).toEqual([]);
      await wait(10 * SECOND);
      expect(onScreen('main')).toEqual(['fair']);
    });

    it('follows a change of the zone of the display', async () => {
      clock('2027-01-12T00:30:00Z');
      await play({ main: [item('fair', { begin: '2027-01-12T09:00' })] });
      expect(onScreen('main')).toEqual([]);
      renderer.setTimeZone('Asia/Tokyo'); // 09:30 there
      await wait(0);
      expect(onScreen('main')).toEqual(['fair']);
    });

    it.each(['', '  '])('that is empty (%j) is no limit, and the clock is left alone', async (empty) => {
      const watch = vi.spyOn(renderer._conditions, 'watch');
      clock('2027-01-11T12:00:00Z');
      await play({ main: [item('a', { begin: empty, end: empty }), item('b')] });
      expect(await shownWithin('main', 30)).toEqual(['a', 'b']);
      expect(watch).not.toHaveBeenCalled();
    });

    it('that cannot be read is no limit, and is reported once', async () => {
      const warn = vi.spyOn(renderer.log, 'warn');
      clock('2027-01-11T12:00:00Z');
      const main = [item('a', { begin: 'next monday' }), item('b', { end: '2026-02-30' }), item('c', { begin: 'next monday', end: '2027-01-01' })];
      await play({ main });
      expect(await shownWithin('main', 60)).toEqual(['a', 'b']);
      renderer.setTimeZone('Asia/Tokyo');
      await play({ main });
      for (const text of ['next monday', '2026-02-30']) {
        expect(warn.mock.calls.filter(([message]) => message.includes(text))).toHaveLength(1);
      }
    });
  });

  describe('together with the other conditions', () => {
    it('needs the part of the day as well', async () => {
      const lunch = { part: '12:00-15:00', begin: '2027-01-12', end: '2027-01-14' };
      const main = [item('lunch', lunch), item('stand')];
      const seen = [];
      for (const now of ['2027-01-11T13:00:00Z', '2027-01-12T11:00:00Z', '2027-01-12T13:00:00Z', '2027-01-14T13:00:00Z']) {
        clock(now);
        await play({ main });
        seen.push((await shownWithin('main', 30)).includes('lunch'));
      }
      expect(seen).toEqual([false, false, true, false]);
    });

    it('does not stay as the part of the day that ended last', async () => {
      clock('2027-01-20T17:00:00Z');
      await play({ main: [item('fair-lunch', { ...fair, part: '12:00-16:00' }), item('breakfast', { part: '07:00-11:00' })] });
      expect(onScreen('main')).toEqual(['breakfast']);
    });

    it('needs the data as well, which is known when the window opens', async () => {
      const send = [];
      renderer.setDatasourceClient({ subscribe: (_url, callback) => { send.push(callback); return () => {}; } });
      clock('2027-01-12T08:59:00Z');
      await play({ main: [item('stand', { seconds: 5 }), item('open', { ...fair, match: 'open', seconds: 5 }), item('shut', { ...fair, match: 'shut', seconds: 5 })] });
      for (const callback of send) callback('open');
      expect(await shownWithin('main', 30)).toEqual(['stand']);
      await wait(MINUTE);
      expect(await shownWithin('main', 30)).toEqual(['open', 'stand']);
    });
  });

  it('holds for the items of a canvas region', async () => {
    clock('2027-01-12T08:59:30Z');
    await play({ stage: [item('frame'), item('fair', fair)] }, { regionAttrs: { stage: 'type="canvas"' } });
    expect(onScreen('stage')).toEqual(['frame']);
    await wait(30 * SECOND);
    expect(onScreen('stage')).toEqual(['frame', 'fair']);
  });

  it('holds in an overlay', async () => {
    clock('2027-01-12T08:59:30Z');
    await play({ header: logo });
    await renderer.renderOverlay(xlf({ corner: [item('fair', fair)] }), 7, 1);
    const shown = () => onScreen('corner', renderer.activeOverlays.get(7).regions);
    await wait(0);
    expect(shown()).toEqual([]);
    await wait(30 * SECOND);
    expect(shown()).toEqual(['fair']);
  });

  it('holds for a shell command', async () => {
    const run = [];
    renderer.on('widgetCommand', ({ commandCode }) => run.push(commandCode));
    clock('2027-01-12T08:59:30Z');
    await play({ main: [item('screen-on', { ...fair, type: 'shellcommand' })], header: logo });
    await wait(29 * SECOND);
    expect(run).toEqual([]);
    await wait(2 * SECOND);
    expect(run).toEqual(['screen-on']);
  });

  it('holds in a layout that was loaded before', async () => {
    clock('2027-01-12T08:59:30Z');
    await play({ header: logo });
    const next = xlf({ main: [item('fair', { ...fair, seconds: 600 })] });
    expect(await renderer.preloadLayout(next, 2)).toBe(true);
    await renderer.renderLayout(next, 2);
    await wait(0);
    expect(onScreen('main')).toEqual([]);
    await wait(30 * SECOND);
    expect(onScreen('main')).toEqual(['fair']);
  });

  describe('the timer', () => {
    const watching = () => renderer._conditions._timer !== null;

    beforeEach(async () => {
      clock('2027-01-12T08:59:30Z');
      await play({ main: [item('fair', fair)] });
      expect(watching()).toBe(true);
    });

    it('goes with the layout', async () => {
      renderer.stopCurrentLayout();
      expect(watching()).toBe(false);
      await wait(15 * SECOND); // The wait for the picture ends too
      expect(vi.getTimerCount()).toBe(0);
    });

    it('goes when a layout without windows takes over', async () => {
      await play({ header: logo }, {}, 2);
      expect(watching()).toBe(false);
    });

    it('goes when a layout that was loaded before takes over', async () => {
      const next = xlf({ header: logo });
      await renderer.preloadLayout(next, 2);
      await renderer.renderLayout(next, 2);
      expect(watching()).toBe(false);
    });

    it('stays when only an overlay goes', async () => {
      await renderer.renderOverlay(xlf({ corner: [item('ad', fair)] }), 7, 1);
      renderer.stopOverlay(7);
      expect(watching()).toBe(true);
      await wait(30 * SECOND);
      expect(onScreen('main')).toEqual(['fair']);
    });
  });
});
