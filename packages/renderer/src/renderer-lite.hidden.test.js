// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/** What the widgets do while nobody sees them */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

const layoutOf = (regions, duration = 0) => `<layout width="1920" height="1080"${duration ? ` duration="${duration}"` : ''}>
  ${regions.map((media, i) => `<region id="r${i + 1}" width="1920" height="1080" top="0" left="0">${media.join('')}</region>`).join('')}
</layout>`;
const media = (id, type, duration, options = '') =>
  `<media id="${id}" type="${type}" duration="${duration}" fileId="${id.slice(1)}"><options><uri>${id}.${type === 'video' ? 'mp4' : type}</uri>${options}</options></media>`;
const FADE_OUT = '<transOut>fadeOut</transOut><transOutDuration>500</transOutDuration>';

describe('Widgets that nobody sees', () => {
  let container;
  let renderer;
  let html;
  let paused;

  beforeEach(() => {
    vi.useFakeTimers();
    paused = [];
    const proto = window.HTMLMediaElement.prototype;
    proto.play = vi.fn(async () => {});
    proto.load = vi.fn();
    proto.pause = function () { paused.push(this); };
    Object.defineProperty(proto, 'currentTime', { writable: true, configurable: true, value: 0 });
    container = document.createElement('div');
    document.body.appendChild(container);
    html = {};
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, {
      getWidgetHtml: async ({ id }) => ({ url: `/widgets/${id}`, fallback: html[id] ?? '' }),
    });
  });

  afterEach(() => {
    renderer.cleanup();
    container.remove();
    delete window.pdfjsLib;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** The pictures of the layout are there after this time: only then its own time starts to count */
  const picturesLoadedAfter = async (ms) => {
    await vi.advanceTimersByTimeAsync(ms);
    container.querySelectorAll('img').forEach((img) => img.dispatchEvent(new Event('load')));
    await vi.advanceTimersByTimeAsync(0);
  };
  const elementOf = (id, region = 'r1') => renderer.regions.get(region).widgetElements.get(id);

  describe('Video', () => {
    it('is paused when its turn is over, and plays from its own file at the next turn', async () => {
      await renderer.renderLayout(layoutOf([[media('m1', 'video', 10, '<loop>1</loop>'), media('m2', 'image', 10)]], 60), 1);
      const video = elementOf('m1');
      const { src } = video;
      expect(paused).not.toContain(video);

      await vi.advanceTimersByTimeAsync(10000);
      expect(paused).toContain(video);

      video.play = vi.fn(async () => {});
      video.load = vi.fn();
      await vi.advanceTimersByTimeAsync(10000);
      expect(video.play).toHaveBeenCalled();
      expect(video.load).not.toHaveBeenCalled();
      expect(video.src).toBe(src);
    });
  });

  describe('Duration in the page of a widget', () => {
    const PLAYING = layoutOf([[media('m1', 'image', 10)]], 60);

    beforeEach(async () => {
      html = { m5: '<!-- DURATION=45 -->' };
      await renderer.renderLayout(PLAYING, 1);
      await picturesLoadedAfter(0);
    });

    it('of a layout that is loaded in advance changes that layout, not the one that plays', async () => {
      const onUpdate = vi.fn();
      const onEnd = vi.fn();
      renderer.on('layoutDurationUpdated', onUpdate);
      renderer.on('layoutEnd', onEnd);
      await renderer.preloadLayout(layoutOf([[media('m5', 'text', 5)]]), 2);
      expect(onUpdate).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(59000);
      expect(onEnd).not.toHaveBeenCalled();

      await renderer.renderLayout('', 2);
      expect(renderer.currentLayoutId).toBe(2);
      expect(renderer.currentLayout.duration).toBe(45);
    });

    it('of a new version of the layout that plays leaves the time of the old version', async () => {
      const old = renderer.currentLayout;
      await renderer.renderLayout(layoutOf([[media('m5', 'text', 5)]]), 1);
      expect(renderer.currentLayout).not.toBe(old);
      expect(old.duration).toBe(60);
      expect(renderer.currentLayout.duration).toBe(45);
    });

    it('of an overlay leaves the time of the layout under it', async () => {
      await renderer.renderOverlay(layoutOf([[media('m5', 'text', 5)]]), 9);
      expect(renderer.currentLayout.duration).toBe(60);
    });

    it('that comes late still counts for the layout that plays', async () => {
      await renderer.renderLayout(layoutOf([[media('m5', 'text', 5)]]), 3);
      expect(renderer.currentLayout.duration).toBe(45);
    });
  });

  describe('Layout whose time is over while the next one is not ready', () => {
    let events;

    const play = async (xlf, late = 500) => {
      events = [];
      renderer.on('widgetStart', ({ widgetId }) => events.push(`+${widgetId}`));
      renderer.on('widgetEnd', ({ widgetId }) => events.push(`-${widgetId}`));
      renderer.on('layoutEnd', () => events.push('end'));
      await renderer.renderLayout(xlf, 1);
      await picturesLoadedAfter(late);
    };
    const isSeen = (id) => {
      const { visibility, opacity } = elementOf(id).style;
      return visibility === 'visible' && opacity === '1';
    };

    it('keeps its last picture and starts no other widget', async () => {
      await play(layoutOf([[media('m1', 'image', 10), media('m2', 'image', 10)]]));
      await vi.advanceTimersByTimeAsync(40000);
      expect(events).toEqual(['+m1', '-m1', '+m2', '-m2', 'end']);
      expect(isSeen('m2')).toBe(true);
      expect(isSeen('m1')).toBe(false);
    });

    it('starts again from the first widget when it is played again', async () => {
      await play(layoutOf([[media('m1', 'image', 10), media('m2', 'image', 10)]]));
      await vi.advanceTimersByTimeAsync(40000);
      events.length = 0;
      await renderer.renderLayout(layoutOf([[media('m1', 'image', 10), media('m2', 'image', 10)]]), 1);
      await picturesLoadedAfter(500);
      expect(isSeen('m1')).toBe(true);
      await vi.advanceTimersByTimeAsync(40000);
      expect(events).toEqual(['+m1', '-m1', '+m2', '-m2', 'end']);
    });

    it('goes round while its time is not over', async () => {
      await play(layoutOf([[media('m1', 'image', 10), media('m2', 'image', 10)]], 60));
      await vi.advanceTimersByTimeAsync(70000);
      expect(events).toEqual([...Array(3).fill(['+m1', '-m1', '+m2', '-m2']).flat(), 'end']);
    });

    it('goes on when it gets more time in its last moment', async () => {
      html = { m5: '' };
      await play(layoutOf([[media('m1', 'image', 10), media('m2', 'image', 10)], [media('m5', 'text', 20)]]));
      await vi.advanceTimersByTimeAsync(19600);
      expect(events.at(-1)).toBe('-m2');
      const widget = renderer.regions.get('r2').widgets[0];
      renderer._parseDurationComments('<!-- DURATION=60 -->', widget);
      await vi.advanceTimersByTimeAsync(5000);
      expect(events.slice(-2)).toEqual(['-m2', '+m1']);
    });

    it('does not fade its last picture out', async () => {
      const animate = vi.spyOn(Element.prototype, 'animate').mockReturnValue({});
      await play(layoutOf([[media('m1', 'image', 10, FADE_OUT), media('m2', 'image', 10, FADE_OUT)]]));
      await vi.advanceTimersByTimeAsync(40000);
      expect(animate.mock.contexts).toEqual([elementOf('m1')]);
    });

    it.each([
      ['stays on the last page of a PDF', 30, [2, 3]],
      ['shows a PDF again while its time is not over', 60, [2, 3, 1, 2, 3]],
    ])('%s', async (_, duration, seen) => {
      const pages = [];
      vi.spyOn(Object.getPrototypeOf(document.createElement('canvas')), 'getContext').mockReturnValue({ clearRect() {} });
      window.pdfjsLib = { getDocument: () => ({ destroy: async () => {}, promise: Promise.resolve({
        numPages: 3,
        getPage: async (number) => ({
          getViewport: () => ({ width: 100, height: 100 }),
          render: () => { pages.push(number); return { promise: Promise.resolve(), cancel() {} }; },
          cleanup() {},
        }),
      }) }) };
      await play(layoutOf([[media('m1', 'pdf', 30)]], duration));
      pages.length = 0;
      await vi.advanceTimersByTimeAsync(90000);
      expect(pages).toEqual(seen);
    });

    it('does not hold the widgets of an overlay', async () => {
      await play(layoutOf([[media('m1', 'image', 10)]], 12));
      await vi.advanceTimersByTimeAsync(3700);
      const started = [];
      renderer.on('overlayWidgetStart', ({ widgetId }) => started.push(widgetId));
      await renderer.renderOverlay(layoutOf([[media('m7', 'image', 4), media('m8', 'image', 4)]]), 9);
      await vi.advanceTimersByTimeAsync(8100); // the time of the layout is over, its timer has not run
      expect(started).toEqual(['m7', 'm8', 'm7']);
    });
  });
});
