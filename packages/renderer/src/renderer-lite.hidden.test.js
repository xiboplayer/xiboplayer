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
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, {});
  });

  afterEach(() => {
    renderer.cleanup();
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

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
});
