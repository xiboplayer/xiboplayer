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
});
