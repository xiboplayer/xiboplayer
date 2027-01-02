// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * RendererLite — stepItem(): one item forward or back by hand, on a fake clock.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

const SECOND = 1000;

const item = (id, { type = 'image', seconds = 10, part, useDuration = 1, attrs = '', sound } = {}) => `
  <media id="${id}" type="${type}" duration="${seconds}" fileId="1" useDuration="${useDuration}" ${attrs}>
    <options><uri>${id}.${type === 'video' ? 'mp4' : 'png'}</uri>${part ? `<xpDayPart>${part}</xpDayPart>` : ''}</options>${sound ? `<audio><uri>${sound}</uri></audio>` : ''}
  </media>`;
const region = (id, items, tag = 'region', attrs = '') =>
  `<${tag} id="${id}" width="100" height="100" top="0" left="0" ${attrs}>${items.join('')}</${tag}>`;
const ABC = region('main', [item('a'), item('b'), item('c')]);

describe('RendererLite — stepItem', () => {
  let container;
  let renderer;
  let ended;
  let started;
  let playing;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-10T10:00:00Z'));
    playing = new Set();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function () { playing.add(this); return Promise.resolve(); });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function () { playing.delete(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    container = document.createElement('div');
    document.body.appendChild(container);
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
    renderer.setTimeZone('UTC');
    vi.spyOn(renderer, 'waitForWidgetReady').mockResolvedValue();
    ended = 0;
    started = [];
    renderer.on('layoutEnd', () => { ended++; });
    renderer.on('widgetStart', ({ widgetId }) => started.push(widgetId));
  });

  afterEach(() => {
    renderer.cleanup();
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const wait = (seconds) => vi.advanceTimersByTimeAsync(seconds * SECOND);
  async function play(regions, duration = 30) {
    await renderer.renderLayout(`<layout width="1920" height="1080" duration="${duration}" bgcolor="#112233">${regions}</layout>`, 1);
    await wait(0);
  }
  async function step(direction, wrap) {
    const moved = renderer.stepItem(direction, wrap);
    await wait(0);
    return moved;
  }
  const shown = (id = 'main') => [...renderer.regions.get(id).widgetElements]
    .filter(([, el]) => el.style.visibility === 'visible' && el.style.opacity !== '0').map(([key]) => key).join('+');
  /** Seconds until the layout ends, from now */
  async function secondsLeft(limit = 200) {
    for (let i = 0; i <= limit * 2; i++) {
      if (ended) return i / 2;
      await wait(0.5);
    }
    return Infinity;
  }
  async function learnLength(id, seconds) {
    const video = renderer.regions.get('main').widgetElements.get(id);
    const media = video.tagName === 'VIDEO' ? video : video.querySelector('video');
    Object.defineProperty(media, 'duration', { value: seconds, configurable: true });
    media.dispatchEvent(new Event('loadedmetadata'));
    await wait(0);
  }

  describe('where it goes', () => {
    it('goes forward and back, and not past the ends', async () => {
      await play(ABC);
      expect(await step(-1)).toBe(false);
      expect(shown()).toBe('a');
      expect(await step(1)).toBe(true);
      expect(shown()).toBe('b');
      expect(await step(1)).toBe(true);
      expect(await step(1)).toBe(false);
      expect(shown()).toBe('c');
      expect(await step(-1)).toBe(true);
      expect(shown()).toBe('b');
      expect(started).toEqual(['a', 'b', 'c', 'b']);
      expect(ended).toBe(0);
    });

    it('goes past an end to the other one when asked', async () => {
      await play(ABC);
      expect(await step(-1, true)).toBe(true);
      expect(shown()).toBe('c');
      expect(await secondsLeft()).toBe(10);
    });

    it('jumps over the items that must not play now', async () => {
      await play(region('main', [item('a'), item('x', { part: '20:00-22:00' }), item('c'), item('y', { part: '20:00-22:00' })]), 40);
      expect(await step(1)).toBe(true);
      expect(shown()).toBe('c');
      expect(await step(1)).toBe(false);
      expect(await step(-1)).toBe(true);
      expect(shown()).toBe('a');
      expect(await step(-1, true)).toBe(true);
      expect(shown()).toBe('c');
    });

    it('does nothing when only one item may play', async () => {
      await play(region('main', [item('a'), item('x', { part: '20:00-22:00' })]), 20);
      expect(await step(1)).toBe(false);
      expect(await step(-1, true)).toBe(false);
      expect(shown()).toBe('a');
    });

    it('moves the only region with a list; not when there are two', async () => {
      await play(region('logo', [item('l', { seconds: 30 })]) + ABC);
      expect(await step(1)).toBe(true);
      expect(shown()).toBe('b');
      expect(shown('logo')).toBe('l');

      await renderer.renderLayout(`<layout width="1920" height="1080" duration="30">${ABC}${region('two', [item('p'), item('q')])}</layout>`, 2);
      expect(await step(1)).toBe(false);
      expect(shown()).toBe('a');
      expect(shown('two')).toBe('p');
    });

    it('does not count a drawer or a canvas', async () => {
      await play(ABC + region('drawer', [item('p'), item('q')], 'drawer')
        + region('canvas', [item('m'), item('n')], 'region', 'type="canvas"'));
      expect(await step(1)).toBe(true);
      expect(shown()).toBe('b');
    });

    it('returns false when nothing plays', async () => {
      expect(renderer.stepItem(1)).toBe(false);
      await play(ABC);
      await wait(31);
      expect(ended).toBe(1);
      expect(await step(-1)).toBe(false);
    });

    it('returns false while the layout is still being built', async () => {
      const create = renderer.createWidgetElement.bind(renderer);
      vi.spyOn(renderer, 'createWidgetElement').mockImplementation(async (widget, ...rest) => {
        if (widget.id === 'c') await new Promise((resolve) => { setTimeout(resolve, 5 * SECOND); });
        return create(widget, ...rest);
      });
      for (const id of [1, 2]) { // The second one comes after a layout that played
        started = [];
        const built = renderer.renderLayout(`<layout width="1920" height="1080" duration="30">${ABC}</layout>`, id);
        await wait(1);
        expect(await step(1)).toBe(false);
        await wait(4);
        await built;
        await wait(29);
        expect(started).toEqual(['a', 'b', 'c']);
      }
    });
  });

  describe('the time of the layout', () => {
    it('ends after the last item when stepping forward, without the first one again', async () => {
      await play(ABC);
      await wait(2);
      await step(1);
      await step(1);
      expect(await secondsLeft()).toBe(10);
      expect(started).toEqual(['a', 'b', 'c']);
    });

    it('plays the item and all that follow when stepping back', async () => {
      await play(ABC);
      await wait(28);
      await step(-1);
      expect(shown()).toBe('b');
      expect(await secondsLeft()).toBe(20);
      expect(started).toEqual(['a', 'b', 'c', 'b', 'c']);
    });

    it('leaves the items that must not play out of the time', async () => {
      await play(region('main', [item('a'), item('b'), item('x', { part: '20:00-22:00' })]));
      await step(1);
      expect(await secondsLeft()).toBe(10);
    });

    it('goes on for another region that plays longer', async () => {
      await play(region('main', [item('a'), item('b')]) + region('long', [item('l', { seconds: 60 })]), 60);
      await wait(5);
      await step(1);
      expect(await secondsLeft()).toBe(55);
    });

    it('gives the item its whole time near the end of a longer region', async () => {
      await play(region('main', [item('a'), item('b')]) + region('long', [item('l', { seconds: 60 })]), 60);
      await wait(57);
      expect(shown()).toBe('b');
      await step(-1);
      expect(await secondsLeft()).toBe(10);
      expect(started.filter((id) => id === 'a')).toHaveLength(4);
      expect(started.at(-1)).toBe('a');
    });

    it('starts the time at once when the step comes before the first item is ready', async () => {
      renderer.waitForWidgetReady.mockReturnValue(new Promise(() => {}));
      await play(ABC);
      expect(renderer.layoutTimer).toBeNull();
      await step(1);
      expect(await secondsLeft()).toBe(20);
    });

    it('still waits for another region that plays longer and is not ready', async () => {
      let ready;
      const waited = [];
      renderer.waitForWidgetReady.mockImplementation((_, { id }) => {
        waited.push(id);
        return id === 'long' ? new Promise((resolve) => { ready = resolve; }) : Promise.resolve();
      });
      await play(region('main', [item('a'), item('b')]) + region('other', [item('long', { type: 'video', seconds: 60 })]), 60);
      await step(1);
      expect(waited).toContain('b');
      await wait(4);
      expect(renderer.layoutTimer).toBeNull();
      ready();
      await wait(0);
      expect(await secondsLeft()).toBe(60);
    });

    it('ends after the last item that plays when the list has an expired one', async () => {
      await play(region('main', [item('a'), item('b'), item('x', { attrs: 'toDt="2026-01-01 00:00:00"' })]), 0);
      await step(1);
      expect(await secondsLeft()).toBe(10);
      expect(started).toEqual(['a', 'b']);
    });

    it('ends after the last item when a sub-playlist plays one of its items', async () => {
      const sub = 'parentWidgetId="9" cyclePlayback="1"';
      await play(region('main', [item('a'), item('b'), item('s1', { attrs: sub }), item('s2', { attrs: sub })]), 0);
      await step(1);
      await step(1);
      expect(await secondsLeft()).toBe(10);
      expect(started).toEqual(['a', 'b', 's1']);
    });

    it('goes on for a region that plays longer than the list without its expired item', async () => {
      await play(region('main', [item('a'), item('b'), item('x', { attrs: 'toDt="2026-01-01 00:00:00"' })])
        + region('other', [item('o', { seconds: 25 })]), 0);
      await step(1);
      expect(await secondsLeft()).toBeGreaterThanOrEqual(25);
    });

    it('asks for the next layout at three quarters of the time', async () => {
      const asked = vi.fn();
      renderer.on('request-next-layout-preload', asked);
      await play(ABC);
      await step(1);
      await step(1);
      await wait(2);
      expect(asked).not.toHaveBeenCalled();
      await wait(1);
      expect(asked).toHaveBeenCalledTimes(1);
    });

    it('starts the next round with its full time', async () => {
      await play(ABC);
      await step(1);
      await step(1);
      await play(ABC);
      expect(shown()).toBe('a');
      expect(await secondsLeft()).toBe(30);
    });

    it('keeps the next round that waits', async () => {
      await play(ABC);
      const ready = renderer.prepareReplay(1);
      await wait(5);
      await ready;
      await step(1);
      expect(renderer.isReplayWaiting()).toBe(true);
      renderer.showLayout(1);
      await wait(0);
      expect(shown()).toBe('a');
      ended = 0;
      expect(await secondsLeft()).toBe(30);
    });
  });

  describe('a video whose length is learned late', () => {
    const list = region('main', [item('a'), item('b'), item('v', { type: 'video', seconds: 5, useDuration: 0 })]);

    it('ends the layout with the video when the length comes after the step', async () => {
      await play(list, 25);
      await step(1);
      await wait(2);
      await learnLength('v', 40);
      expect(await secondsLeft()).toBe(48);
      expect(started).toEqual(['a', 'b', 'v']);
    });

    it('plays it to its end when the length was known before', async () => {
      await play(list, 25);
      await learnLength('v', 40);
      await step(1);
      await step(1);
      expect(await secondsLeft()).toBe(40);
      expect(started).toEqual(['a', 'b', 'v']);
    });

    it('gives it its time when the length comes while it is shown', async () => {
      await play(list, 25);
      await step(1);
      await step(1);
      await wait(1);
      await learnLength('v', 40);
      expect(await secondsLeft()).toBe(39);
      expect(started).toEqual(['a', 'b', 'v']);
    });
  });

  it('gives a video its time when its length comes late and another region plays longer', async () => {
    await play(region('main', [item('a'), item('v', { type: 'video', seconds: 10, useDuration: 0 })])
      + region('long', [item('l', { seconds: 60 })]), 60);
    await wait(55);
    await step(-1);
    await step(1);
    await wait(1);
    await learnLength('v', 30);
    expect(await secondsLeft()).toBe(29);
    expect(started.at(-1)).toBe('v');
  });

  describe('while paused', () => {
    it('does not start the sound of the item, until the pause ends', async () => {
      await play(region('main', [item('a'), item('b', { sound: 's.mp3' }), item('c')]));
      renderer.pause();
      await step(1);
      expect(shown()).toBe('b');
      expect(playing.size).toBe(0);
      expect(container.querySelector('audio')).toBeNull();
      renderer.resume();
      await wait(0);
      expect(playing.size).toBe(1);
    });

    it('shows the item, stays paused and plays it in full after the pause', async () => {
      await play(ABC);
      renderer.pause();
      expect(await step(1)).toBe(true);
      expect(renderer.isPaused()).toBe(true);
      expect(shown()).toBe('b');
      await wait(12);
      expect(shown()).toBe('b');
      renderer.resume();
      await wait(9);
      expect(shown()).toBe('b');
      expect(await secondsLeft()).toBe(11);
    });

    it('does not start the video, until the pause ends', async () => {
      await play(region('main', [item('a'), item('v', { type: 'video' })]), 20);
      renderer.pause();
      await step(1);
      const video = container.querySelector('video');
      video.dispatchEvent(new Event('seeked'));
      expect(shown()).toBe('v');
      expect(playing.has(video)).toBe(false);
      renderer.resume();
      expect(playing.has(video)).toBe(true);
    });

    it('is no longer paused when a layout starts', async () => {
      await play(ABC);
      renderer.pause();
      await play(ABC);
      expect(renderer.isPaused()).toBe(false);
      await wait(10);
      expect(shown()).toBe('b');
    });
  });
});
