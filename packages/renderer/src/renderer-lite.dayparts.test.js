// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * RendererLite — items with a day part (`xpDayPart`), on a fake clock.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

const DAY = '2026-06-10';
const SECOND = 1000;
const MINUTE = 60 * SECOND;

/**
 * @param {Object<string, Array<[string, string|null, number?]>>} regions
 *   region id → its items: id, day part, seconds
 */
function xlf(regions, { bgcolor = '#112233', duration = 86400, regionAttrs = {} } = {}) {
  const body = Object.entries(regions).map(([id, items]) => `
    <region id="${id}" width="100" height="100" top="0" left="0" ${regionAttrs[id] || ''}>
      ${items.map(([item, part, seconds = 10]) => `
        <media id="${item}" type="image" duration="${seconds}" fileId="1" useDuration="1">
          <options><uri>${item}.png</uri>${part === null ? '' : `<xpDayPart>${part}</xpDayPart>`}</options>
        </media>`).join('')}
    </region>`).join('');
  return `<layout width="1920" height="1080" duration="${duration}" bgcolor="${bgcolor}">${body}</layout>`;
}

describe('RendererLite — day parts', () => {
  let container;
  let renderer;

  beforeAll(() => {
    const proto = window.HTMLMediaElement.prototype;
    proto.play = vi.fn(() => Promise.resolve());
    proto.pause = vi.fn();
    proto.load = vi.fn();
  });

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
    vi.useRealTimers();
  });

  const clock = (time, day = DAY) => vi.setSystemTime(new Date(`${day}T${time}Z`));
  const wait = (ms) => vi.advanceTimersByTimeAsync(ms);
  const play = (regions, options) => renderer.renderLayout(xlf(regions, options), 1);

  /** Ids of the items on screen in a region */
  function onScreen(regionId, regions = renderer.regions) {
    return [...regions.get(regionId).widgetElements]
      .filter(([, el]) => el.style.visibility === 'visible' && el.style.opacity !== '0')
      .map(([id]) => id);
  }

  /** What a region shows, second by second, without repetitions */
  async function sequence(regionId, seconds) {
    const seen = [];
    for (let i = 0; i < seconds; i++) {
      const now = onScreen(regionId).join('+');
      if (seen.at(-1) !== now) seen.push(now);
      await wait(SECOND);
    }
    return seen;
  }

  describe('a shell command', () => {
    const command = (id, options) => `
      <media id="${id}" type="shellcommand" duration="10" useDuration="1"><options>${options}</options></media>`;
    const other = '<media id="logo" type="image" duration="10" fileId="1"><options><uri>logo.png</uri></options></media>';

    /** Which commands had their turn within a minute */
    async function commands(items, bgcolor) {
      const started = new Set();
      renderer.on('widgetStart', ({ widgetId, type }) => type === 'shellcommand' && started.add(widgetId));
      await renderer.renderLayout(`
        <layout width="1920" height="1080" duration="86400" bgcolor="${bgcolor}">
          <region id="commands" width="100" height="100" top="0" left="0">${items}</region>
          <region id="other" width="100" height="100" top="0" left="0">${other}</region>
        </layout>`, 1);
      await wait(MINUTE);
      return [...started];
    }

    beforeEach(() => clock('12:00:00'));

    it('has its turn during its part', async () => {
      expect(await commands(command('off', '<xpDayPart>11:00-13:00</xpDayPart>'), '#000000')).toEqual(['off']);
    });

    it('never has it outside its part, also when the region must not be empty', async () => {
      expect(await commands(command('off', '<xpDayPart>22:00-01:00</xpDayPart>'), '#000000')).toEqual([]);
    });

    it('never has it between two parts', async () => {
      const items = command('on', '<xpDayPart>06:00-07:00</xpDayPart>') + command('off', '<xpDayPart>22:00-01:00</xpDayPart>');
      expect(await commands(items, '#112233')).toEqual([]);
    });

    it('leaves the turn to the item that ended last', async () => {
      const items = command('off', '<xpDayPart>09:00-11:00</xpDayPart>') + other.replace('"logo"', '"coffee"')
        .replace('</options>', '<xpDayPart>07:00-08:00</xpDayPart></options>');
      expect(await commands(items, '#112233')).toEqual([]);
      expect(onScreen('commands')).toEqual(['coffee']);
    });

    describe('left alone by the hours of the other items', () => {
      const night = other.replace('"logo"', '"night"').replace('</options>', '<xpDayPart>22:00-23:00</xpDayPart></options>');
      const run = [];

      async function play(item) {
        run.length = 0;
        renderer.on('widgetCommand', ({ commandCode }) => run.push(commandCode));
        await renderer.renderLayout(`
          <layout width="1920" height="1080" duration="86400" bgcolor="#112233">
            <region id="commands" width="100" height="100" top="0" left="0">${item}${night}</region>
            <region id="other" width="100" height="100" top="0" left="0">${other}</region>
          </layout>`, 1);
        await wait(MINUTE);
      }

      it.each([0, 10])('runs once, with a duration of %d s', async (seconds) => {
        await play(command('on', '<commandCode>screen-on</commandCode>').replace('duration="10"', `duration="${seconds}"`));
        expect(run).toEqual(['screen-on']);
      });

      it('takes turns with the other item when its hours begin', async () => {
        clock('21:59:30');
        await play(command('on', '<commandCode>screen-on</commandCode>'));
        const seen = [onScreen('commands')];
        await wait(10_000);
        seen.push(onScreen('commands'));
        expect(seen).toContainEqual(['night']);
        expect(run.length).toBeGreaterThan(1);
      });

      it('does not start another item without duration more than once a second', async () => {
        let starts = 0;
        renderer.on('widgetStart', ({ widgetId }) => { if (widgetId === 'brief') starts += 1; });
        await play(other.replace('"logo"', '"brief"').replace('duration="10"', 'duration="0"'));
        expect(starts).toBeGreaterThan(0);
        expect(starts).toBeLessThanOrEqual(61);
      });
    });

    it('does not count as something on screen', async () => {
      await renderer.renderLayout(`
        <layout width="1920" height="1080" duration="86400" bgcolor="#112233">
          <region id="commands" width="100" height="100" top="0" left="0">${command('on', '')}</region>
          <region id="other" width="100" height="100" top="0" left="0">
            ${other.replace('</options>', '<xpDayPart>07:00-08:00</xpDayPart></options>')}
          </region>
        </layout>`, 1);
      expect(onScreen('other')).toEqual(['logo']);
    });

    it('never has it as long as its data is unknown', async () => {
      const items = command('off', '<xpMatch>closed</xpMatch><xpDatasource>https://example.com/a</xpDatasource><xpJsonpath>$.state</xpJsonpath>');
      expect(await commands(items, '#000000')).toEqual([]);
    });
  });

  describe('a region with several parts', () => {
    const menu = { menu: [['coffee', 'breakfast'], ['toast', 'breakfast'], ['paella', 'lunch'], ['wine', null]] };

    it('plays only the items of the part, and those without one', async () => {
      clock('08:00:00');
      await play(menu);
      expect(await sequence('menu', 40)).toEqual(['coffee', 'toast', 'wine', 'coffee']);
    });

    it('starts with the first item that fits', async () => {
      clock('14:00:00');
      await play(menu);
      expect(await sequence('menu', 30)).toEqual(['paella', 'wine', 'paella']);
    });

    it('does not report the items that it skips as played', async () => {
      const started = vi.fn();
      renderer.on('widgetStart', ({ widgetId }) => started(widgetId));
      clock('14:00:00');
      await play(menu);
      await wait(MINUTE);
      expect(new Set(started.mock.calls.flat())).toEqual(new Set(['paella', 'wine']));
    });

    it('takes the hours from the design', async () => {
      clock('11:30:00');
      await play({ menu: [['coffee', 'breakfast 07:00-12:00'], ['paella', 'lunch 12:00-15:00']] });
      expect(onScreen('menu')).toEqual(['coffee']);
    });

    it('goes over midnight', async () => {
      clock('00:30:00');
      await play({ menu: [['dinner', '20:00-22:00'], ['cocktail', '22:00-01:00']] });
      expect(onScreen('menu')).toEqual(['cocktail']);
    });
  });

  describe('when the part changes', () => {
    it('takes the item off in the middle of its time and starts the next one', async () => {
      clock('10:59:50');
      await play({ menu: [['coffee', '07:00-11:00', 600], ['paella', '11:00-16:00', 600], ['stew', '11:00-16:00', 600]] });
      expect(onScreen('menu')).toEqual(['coffee']);
      await wait(9 * SECOND);
      expect(onScreen('menu')).toEqual(['coffee']);
      await wait(SECOND);
      expect(onScreen('menu')).toEqual(['paella']);
      // With all its own time
      await wait(599 * SECOND);
      expect(onScreen('menu')).toEqual(['paella']);
      await wait(SECOND);
      expect(onScreen('menu')).toEqual(['stew']);
    });

    it('leaves alone an item that still fits', async () => {
      const ended = vi.fn();
      renderer.on('widgetEnd', ended);
      clock('10:59:30');
      await play({ menu: [['logo', null, 90], ['coffee', '07:00-11:00', 90], ['paella', '11:00-16:00', 90]] });
      await wait(89 * SECOND);
      expect(ended).not.toHaveBeenCalled();
      await wait(SECOND);
      expect(onScreen('menu')).toEqual(['paella']);
    });

    it('works in a region with only one item', async () => {
      clock('06:59:00');
      await play({ header: [['logo', null]], offer: [['coffee', '07:00-11:00']] });
      expect(onScreen('offer')).toEqual([]);
      await wait(MINUTE);
      expect(onScreen('offer')).toEqual(['coffee']);
      await wait(4 * 60 * MINUTE);
      expect(onScreen('offer')).toEqual([]);
    });

    it('reports the end of the item that it takes off', async () => {
      const ended = vi.fn();
      renderer.on('widgetEnd', ({ widgetId }) => ended(widgetId));
      clock('10:59:00');
      await play({ menu: [['coffee', '07:00-11:00', 600], ['paella', '11:00-16:00', 600]] });
      await wait(MINUTE);
      expect(ended.mock.calls).toEqual([['coffee']]);
    });

    it('does nothing while the player is paused, and is right when it resumes', async () => {
      clock('10:59:00');
      await play({ menu: [['coffee', '07:00-11:00', 600], ['paella', '11:00-16:00', 600]] });
      renderer.pause();
      await wait(2 * MINUTE);
      expect(onScreen('menu')).toEqual(['coffee']);
      renderer.resume();
      await wait(0);
      expect(onScreen('menu')).toEqual(['paella']);
    });
  });

  describe('when no item fits', () => {
    const menu = [['coffee', '07:00-11:00'], ['paella', '13:00-16:00'], ['steak', '19:00-22:00']];

    it.each([['12:00:00', 'coffee'], ['17:00:00', 'paella'], ['23:00:00', 'steak'], ['05:00:00', 'steak']])(
      'at %s keeps the part that ended last (%s)', async (time, item) => {
        clock(time);
        await play({ header: [['logo', null]], menu });
        expect(await sequence('menu', 30)).toEqual([item]);
      },
    );

    it('leaves a region with a single part empty, over the background of the layout', async () => {
      clock('21:00:00');
      await play({ hero: [['happy', '17:00-20:00'], ['dinner', '20:00-01:00']], cta: [['ends', '17:00-20:00']] });
      expect(onScreen('hero')).toEqual(['dinner']);
      expect(onScreen('cta')).toEqual([]);
    });

    it('does not leave it empty over a black background', async () => {
      clock('21:00:00');
      await play({ hero: [['happy', '17:00-20:00'], ['dinner', '20:00-01:00']], cta: [['ends', '17:00-20:00']] }, { bgcolor: '#000000' });
      expect(onScreen('cta')).toEqual(['ends']);
    });

    it('does not leave the whole screen empty: the part that ended last stays', async () => {
      clock('18:00:00');
      await play({ a: [['coffee', '07:00-11:00']], b: [['paella', '13:00-16:00']] });
      expect(onScreen('a')).toEqual([]);
      expect(onScreen('b')).toEqual(['paella']);
    });

    it('starts the time of the layout although a region is empty', async () => {
      const ended = vi.fn();
      renderer.on('layoutEnd', ended);
      clock('21:00:00');
      await play({ header: [['logo', null]], cta: [['ends', '17:00-20:00']] }, { duration: 30 });
      container.querySelectorAll('img').forEach((img) => {
        if (img.style.visibility === 'visible') img.dispatchEvent(new Event('load'));
      });
      await wait(31 * SECOND);
      expect(ended).toHaveBeenCalledTimes(1);
    });
  });

  it('plays an item with hours that cannot be read all day, and says so once', async () => {
    const warn = vi.spyOn(renderer.log, 'warn');
    clock('03:00:00');
    await play({ menu: [['offer', '{{day_part}}'], ['paella', '13:00-16:00']] });
    await wait(5 * MINUTE);
    expect(onScreen('menu')).toEqual(['offer']);
    expect(warn.mock.calls.filter(([text]) => text.includes('{{day_part}}'))).toHaveLength(1);
  });

  describe('time zone', () => {
    const menu = { menu: [['coffee', '07:00-11:00'], ['paella', '13:00-16:00']] };

    it('is the one of the display, not of the computer', async () => {
      clock('23:00:00');
      renderer.setTimeZone('Asia/Tokyo'); // 08:00 there
      await play(menu);
      expect(onScreen('menu')).toEqual(['coffee']);
    });

    it('can change while a layout plays', async () => {
      clock('08:00:00');
      await play(menu);
      expect(onScreen('menu')).toEqual(['coffee']);
      renderer.setTimeZone('Asia/Dubai'); // 12:00 there: the breakfast has just ended
      await wait(0);
      expect(onScreen('menu')).toEqual(['coffee']);
      renderer.setTimeZone('Asia/Dhaka'); // 14:00 there
      await wait(0);
      expect(onScreen('menu')).toEqual(['paella']);
    });

    it('is the one of the computer when the name does not exist', async () => {
      const warn = vi.spyOn(renderer.log, 'warn');
      renderer.setTimeZone('Mars/Olympus');
      expect(warn).toHaveBeenCalled();
      clock('08:00:00');
      await expect(play(menu)).resolves.toBeUndefined();
      expect(onScreen('menu')).toHaveLength(1);
    });

    it('keeps the hours when the summer time starts and ends', async () => {
      renderer.setTimeZone('Europe/Madrid');
      clock('00:59:30', '2026-03-29'); // 01:59:30, the clock jumps to 03:00
      await play({ menu: [['night', '23:00-02:30', 600], ['late', '02:30-06:00', 600]] });
      expect(onScreen('menu')).toEqual(['night']);
      await wait(30 * SECOND);
      expect(onScreen('menu')).toEqual(['late']);
    });
  });

  describe('touch', () => {
    const menu = { menu: [['coffee', '07:00-11:00'], ['paella', '13:00-16:00'], ['toast', '07:00-11:00']] };

    it('steps over the items that do not fit', async () => {
      clock('08:00:00');
      await play(menu);
      renderer.nextWidget('menu');
      await wait(0);
      expect(onScreen('menu')).toEqual(['toast']);
      renderer.previousWidget('menu');
      await wait(0);
      expect(onScreen('menu')).toEqual(['coffee']);
    });

    it('shows an item chosen by touch for its time, then goes on with those that fit', async () => {
      clock('08:00:55');
      await play(menu);
      renderer.navigateToWidget('paella');
      await wait(9 * SECOND); // over a change of minute
      expect(onScreen('menu')).toEqual(['paella']);
      await wait(SECOND);
      expect(onScreen('menu')).toEqual(['toast']);
    });
  });

  it('shows in a canvas region the items that fit', async () => {
    clock('10:59:00');
    await play(
      { header: [['logo', null]], stage: [['frame', null], ['coffee', '07:00-11:00'], ['paella', '11:00-16:00']] },
      { regionAttrs: { stage: 'type="canvas"' } },
    );
    expect(onScreen('stage')).toEqual(['frame', 'coffee']);
    await wait(MINUTE);
    expect(onScreen('stage')).toEqual(['frame', 'paella']);
  });

  it('works in an overlay, which can be empty', async () => {
    clock('16:59:00');
    await play({ header: [['logo', null]] });
    await renderer.renderOverlay(xlf({ corner: [['happy', '17:00-20:00']] }, { bgcolor: '#000000' }), 7, 1);
    const shown = () => onScreen('corner', renderer.activeOverlays.get(7).regions);
    await wait(0);
    expect(shown()).toEqual([]);
    await wait(MINUTE);
    expect(shown()).toEqual(['happy']);
    await wait(3 * 60 * MINUTE);
    expect(shown()).toEqual([]);
  });

  it('also works in a layout that was loaded before', async () => {
    clock('08:00:00');
    await play({ header: [['logo', null]] });
    const next = xlf({ menu: [['paella', '13:00-16:00'], ['coffee', '07:00-11:00']] });
    expect(await renderer.preloadLayout(next, 2)).toBe(true);
    await renderer.renderLayout(next, 2);
    await wait(0);
    expect(onScreen('menu')).toEqual(['coffee']);
  });

  it('is right in each new play of the same layout', async () => {
    clock('10:59:59');
    const menu = [['coffee', '07:00-11:00', 600], ['paella', '11:00-16:00', 600]];
    await play({ menu });
    clock('11:00:00'); // before the next look at the clock
    await play({ menu });
    expect(onScreen('menu')).toEqual(['paella']);
  });

  it('is right in each new play of a canvas region', async () => {
    clock('10:59:59');
    const stage = [['frame', null], ['coffee', '07:00-11:00'], ['paella', '11:00-16:00']];
    const canvas = { regionAttrs: { stage: 'type="canvas"' } };
    await play({ stage }, canvas);
    clock('11:00:00');
    await play({ stage }, canvas);
    expect(onScreen('stage')).toEqual(['frame', 'paella']);
  });

  it('warns once about an unknown time zone, which comes again with every collection', () => {
    const warn = vi.spyOn(renderer.log, 'warn');
    renderer.setTimeZone('Mars/Base');
    renderer.setTimeZone('Mars/Base');
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves no timer behind', async () => {
    clock('08:00:00');
    await play({ menu: [['coffee', '07:00-11:00'], ['paella', '13:00-16:00']] });
    renderer.cleanup();
    await wait(MINUTE);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not look at the clock for a design without day parts', async () => {
    clock('08:00:00');
    const watch = vi.spyOn(renderer._conditions, 'watch');
    await play({ menu: [['a', null], ['b', null]] });
    await wait(MINUTE);
    expect(watch).not.toHaveBeenCalled();
  });
});
