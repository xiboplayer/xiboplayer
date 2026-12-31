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
    const isSeen = (id, region) => {
      const { visibility, opacity } = elementOf(id, region).style;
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
      const { pages } = pdfPages();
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

    // The pages in the order in which people see them
    const pdfPages = () => {
      const pages = [];
      let ready;
      const page = { drawn: () => {}, cancel: vi.fn() };
      vi.spyOn(Object.getPrototypeOf(document.createElement('canvas')), 'getContext').mockReturnValue({ clearRect() {}, drawImage: () => pages.push(ready) });
      window.pdfjsLib = { getDocument: () => ({ destroy: async () => {}, promise: Promise.resolve({
        numPages: 3,
        getPage: async (number) => ({
          getViewport: () => ({ width: 100, height: 100 }),
          render: () => {
            const drawing = page.slow ? new Promise((resolve) => { page.drawn = resolve; }) : Promise.resolve();
            return { promise: drawing.then(() => { ready = number; }), cancel: page.cancel };
          },
          cleanup() {},
        }),
      }) }) };
      return { pages, page };
    };

    it.each([
      ['the only widget of a region', [[media('m1', 'image', 60)]], ['+m1', '-m1', 'end']],
      ['a widget in the middle of its turn', [[media('m1', 'image', 10), media('m2', 'image', 60)]], ['+m1', '-m1', '+m2', '-m2', 'end']],
      ['the widgets of all regions', [[media('m1', 'image', 60)], [media('m2', 'image', 60)]], ['+m1', '+m2', '-m1', '-m2', 'end']],
    ])('ends the play of %s', async (_, regions, seen) => {
      await play(layoutOf(regions, 25));
      await vi.advanceTimersByTimeAsync(25000);
      expect(events).toEqual(seen);
      await vi.advanceTimersByTimeAsync(90000);
      expect(events).toEqual(seen);
      expect(isSeen(seen.at(-2).slice(1), `r${regions.length}`)).toBe(true);
    });

    it('starts no widget when a longer duration is known only after its end', async () => {
      html = { m5: '' };
      await play(layoutOf([[media('m1', 'image', 10), media('m2', 'image', 10)], [media('m5', 'text', 20)]]));
      await vi.advanceTimersByTimeAsync(15000);
      renderer._handleWidgetExtendDuration({ widgetId: 'm2', duration: 30 });
      await vi.advanceTimersByTimeAsync(10000);
      expect(events.at(-1)).toBe('end');
      renderer._parseDurationComments('<!-- DURATION=60 -->', renderer.regions.get('r2').widgets[0]);
      await vi.advanceTimersByTimeAsync(90000);
      expect(events.filter((event) => event.startsWith('+'))).toEqual(['+m1', '+m5', '+m2']);
      expect(events.at(-1)).toBe('end');
      expect(isSeen('m2')).toBe(true);
    });

    it('ends the plays of all the widgets of a canvas', async () => {
      const canvas = layoutOf([[media('m1', 'image', 10), media('m2', 'image', 60)]], 25).replace('<region ', '<region type="canvas" ');
      await play(canvas);
      await vi.advanceTimersByTimeAsync(90000);
      expect(events).toEqual(['+m1', '+m2', '-m1', '-m2', 'end']);
      expect([isSeen('m1'), isSeen('m2')]).toEqual([true, true]);
    });

    it('has no second play of its widgets when the next layout is shown', async () => {
      await play(layoutOf([[media('m1', 'image', 60)]], 25));
      await vi.advanceTimersByTimeAsync(40000);
      events.length = 0;
      await renderer.renderLayout(layoutOf([[media('m9', 'image', 60)]], 25), 2);
      expect(events).toEqual(['+m9']);
    });

    it('stays on the page of a PDF at which it ended', async () => {
      const { pages } = pdfPages();
      await play(layoutOf([[media('m1', 'pdf', 30)]], 15));
      pages.length = 0;
      await vi.advanceTimersByTimeAsync(90000);
      expect(pages).toEqual([2]);
    });

    it('still shows the first page of a PDF that is being drawn', async () => {
      const { pages, page } = pdfPages();
      const xlf = layoutOf([[media('m1', 'pdf', 30)]], 15);
      await play(xlf);
      await vi.advanceTimersByTimeAsync(20000);
      pages.length = 0;
      page.slow = true;
      await renderer.renderLayout(xlf, 1);
      await picturesLoadedAfter(0);
      await vi.advanceTimersByTimeAsync(20000);
      expect(pages).toEqual([]);
      expect(page.cancel).not.toHaveBeenCalled();
      page.drawn();
      await vi.advanceTimersByTimeAsync(90000);
      expect(pages).toEqual([1]);
    });

    it('starts a PDF again from its first page when it is played again', async () => {
      const { pages } = pdfPages();
      const xlf = layoutOf([[media('m1', 'pdf', 30)]], 15);
      await play(xlf);
      await vi.advanceTimersByTimeAsync(20000);
      pages.length = events.length = 0;
      await renderer.renderLayout(xlf, 1);
      await picturesLoadedAfter(0);
      await vi.advanceTimersByTimeAsync(90000);
      expect(pages).toEqual([1, 2]);
      expect(events).toEqual(['+m1', '-m1', 'end']);
    });

    it('holds a video at its picture, without sound, until it is played again', async () => {
      const xlf = layoutOf([[media('m1', 'video', 60, '<loop>1</loop>')]], 25);
      await play(xlf);
      const video = elementOf('m1');
      for (const type of ['loadedmetadata', 'loadeddata', 'canplay', 'playing']) video.dispatchEvent(new Event(type));
      await vi.advanceTimersByTimeAsync(24000);
      expect(paused).not.toContain(video);
      video.currentTime = 24;
      video.play = vi.fn(async () => {});

      await vi.advanceTimersByTimeAsync(20000);
      expect(events).toEqual(['+m1', '-m1', 'end']);
      expect(paused).toContain(video);
      expect(video.play).not.toHaveBeenCalled();
      expect(video.currentTime).toBe(24);
      expect(video.getAttribute('src')).toBeTruthy();
      expect(isSeen('m1')).toBe(true);

      await renderer.renderLayout(xlf, 1);
      expect(video.play).toHaveBeenCalled();
      expect(video.currentTime).toBe(0);
    });

    it('stops a sound that is played again and again', async () => {
      await play(layoutOf([[media('m1', 'audio', 60, '<loop>1</loop>')]], 25));
      const audio = elementOf('m1').querySelector('audio');
      audio.dispatchEvent(new Event('playing'));
      await vi.advanceTimersByTimeAsync(24000);
      expect(paused).not.toContain(audio);
      await vi.advanceTimersByTimeAsync(20000);
      expect(paused).toContain(audio);
    });

    it.each(['widgetExpire', 'widgetExtendDuration', 'widgetSetDuration'])('starts no widget when a page asks for %s', async (what) => {
      await play(layoutOf([[media('m1', 'image', 60), media('m2', 'image', 60)]], 25));
      await vi.advanceTimersByTimeAsync(30000);
      renderer.emit(what, { widgetId: 'm1', duration: 5 });
      await vi.advanceTimersByTimeAsync(30000);
      expect(events).toEqual(['+m1', '-m1', 'end']);
      expect(isSeen('m1')).toBe(true);
    });

    it('starts nothing when the pause of the player ends', async () => {
      await play(layoutOf([[media('m1', 'video', 60)], [media('m2', 'image', 60)]], 25));
      elementOf('m1').dispatchEvent(new Event('playing'));
      renderer.pause();
      await vi.advanceTimersByTimeAsync(40000);
      const video = elementOf('m1');
      video.play = vi.fn(async () => {});
      renderer.resume();
      await vi.advanceTimersByTimeAsync(30000);
      expect(video.play).not.toHaveBeenCalled();
      expect(events).toEqual(['+m1', '+m2', '-m1', '-m2', 'end']);
    });

    it('ends once although the duration of a widget is known only later', async () => {
      await play(layoutOf([[media('m1', 'text', 20)]]));
      await vi.advanceTimersByTimeAsync(30000);
      renderer._parseDurationComments('<!-- DURATION=60 -->', renderer.regions.get('r1').widgets[0]);
      await vi.advanceTimersByTimeAsync(90000);
      expect(events.filter((event) => event === 'end')).toHaveLength(1);
    });

    it('does not hold a drawer, nor a widget that somebody asks for', async () => {
      const drawer = `<drawer id="d1" width="400" height="300" top="0" left="0">${media('m7', 'image', 10)}${media('m8', 'image', 10)}</drawer></layout>`;
      await play(layoutOf([[media('m1', 'image', 60), media('m2', 'image', 60)]], 25).replace('</layout>', drawer));
      await vi.advanceTimersByTimeAsync(20000);
      renderer.navigateToWidget('m7');
      await vi.advanceTimersByTimeAsync(30000);
      expect(events).toEqual(['+m1', '+m7', '-m1', 'end', '-m7', '+m8', '-m8']);

      renderer.navigateToWidget('m2');
      await vi.advanceTimersByTimeAsync(0);
      expect(events.at(-1)).toBe('+m2');
      expect(isSeen('m2')).toBe(true);
    });
  });

  describe('Page of a widget', () => {
    /** A page that is loaded and has a video in it: how often it is started again, and how */
    const loadedPage = (element, { autoplay = true, duration = 8, currentSrc = 'https://test.com/a.mp4' } = {}) => {
      const page = document.implementation.createHTMLDocument();
      Object.defineProperty(element, 'contentDocument', { value: page });
      const started = { animations: 0, video: 0 };
      const video = page.body.appendChild(page.createElement('video'));
      for (const [name, value] of Object.entries({ autoplay, duration, currentSrc })) Object.defineProperty(video, name, { value });
      video.currentTime = 5;
      video.play = async () => { if (video.currentTime === 0) started.video = 1; };
      page.body.getBoundingClientRect = () => { if (page.head.textContent.includes('animation: none !important')) started.animations++; };
      return { page, started };
    };
    const TWO_REGIONS = [[media('m1', 'text', 60)], [media('m2', 'text', 10), media('m3', 'text', 10)]];

    beforeEach(() => {
      renderer.options.getWidgetHtml = async () => '<p>News</p>';
    });

    it('starts again when a layout loaded in advance is shown', async () => {
      await renderer.renderLayout(layoutOf([[media('m9', 'text', 60)]], 60), 1);
      await renderer.preloadLayout(layoutOf(TWO_REGIONS, 60), 2);
      const { regions } = renderer.layoutPool.get(2);
      const first = loadedPage(regions.get('r1').widgetElements.get('m1'));
      const later = loadedPage(regions.get('r2').widgetElements.get('m3'));
      expect(first.started).toEqual({ animations: 0, video: 0 });

      await renderer.renderLayout(layoutOf(TWO_REGIONS, 60), 2);
      await vi.advanceTimersByTimeAsync(0);
      expect(first.started).toEqual({ animations: 1, video: 1 });
      expect(first.page.head.textContent).toBe('');
      expect(later.started).toEqual({ animations: 0, video: 0 });

      await vi.advanceTimersByTimeAsync(10000);
      expect(later.started).toEqual({ animations: 1, video: 1 });
    });

    it('starts again at a replay only if it was hidden, and is not loaded again', async () => {
      await renderer.renderLayout(layoutOf(TWO_REGIONS, 60), 1);
      await vi.advanceTimersByTimeAsync(10000);
      const alone = loadedPage(elementOf('m1'));
      const hidden = loadedPage(elementOf('m2', 'r2'));
      const { src } = elementOf('m2', 'r2');

      await renderer.renderLayout(layoutOf(TWO_REGIONS, 60), 1);
      await vi.advanceTimersByTimeAsync(0);
      expect(hidden.started).toEqual({ animations: 1, video: 1 });
      expect(alone.started).toEqual({ animations: 0, video: 0 });
      expect(elementOf('m2', 'r2').src).toBe(src);
    });

    it.each([
      ['a live stream', { duration: Infinity }],
      ['a stream that a script feeds', { currentSrc: 'blob:https://test.com/1' }],
      ['a video that waits for a script', { autoplay: false }],
    ])('leaves %s alone', async (_, video) => {
      await renderer.renderLayout(layoutOf(TWO_REGIONS, 60), 1);
      const { started } = loadedPage(elementOf('m3', 'r2'), video);

      await vi.advanceTimersByTimeAsync(10000);
      expect(started).toEqual({ animations: 1, video: 0 });
    });

    it('of another site is shown as it is', async () => {
      await renderer.renderLayout(layoutOf(TWO_REGIONS, 60), 1);
      Object.defineProperty(elementOf('m3', 'r2'), 'contentDocument', { value: null });

      await vi.advanceTimersByTimeAsync(10000);
      expect(elementOf('m3', 'r2').style.visibility).toBe('visible');
    });
  });
});
