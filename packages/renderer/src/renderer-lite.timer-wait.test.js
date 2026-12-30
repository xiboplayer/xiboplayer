// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// The layout timer starts when the first widgets are ready. Until then the
// layout plays, and nobody may take it for a stalled one.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

/** An image that never loads here: the renderer waits ten seconds for it */
const layout = (file = 1) => `<layout duration="5"><region id="r1">
  <media id="m${file}" type="image" duration="5" fileId="${file}"><options><uri>${file}.png</uri></options></media>
</region></layout>`;

describe('waiting for the first widgets', () => {
  let container, renderer, ends;
  const pass = (ms) => vi.advanceTimersByTimeAsync(ms);
  beforeEach(() => {
    vi.useFakeTimers();
    container = document.body.appendChild(document.createElement('div'));
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
    ends = [];
    renderer.on('layoutEnd', (id) => ends.push(id));
  });
  afterEach(() => { renderer.cleanup(); container.remove(); vi.useRealTimers(); });

  it('counts as an active timer from the start to the end of the layout', async () => {
    expect(renderer.hasActiveLayoutTimer()).toBe(false);
    await renderer.renderLayout(layout(), 1);
    for (let second = 0; second < 15; second++) {
      expect(renderer.hasActiveLayoutTimer(), `second ${second}`).toBe(true);
      expect(ends).toEqual([]);
      await pass(1000);
    }
    expect(ends).toEqual([1]);
  });

  it('is over when the layout is stopped', async () => {
    await renderer.renderLayout(layout(), 1);
    renderer.stopCurrentLayout();
    expect(renderer.hasActiveLayoutTimer()).toBe(false);
    await pass(30000);
    expect(renderer.hasActiveLayoutTimer()).toBe(false);
    expect(ends).toEqual([1]);
  });

  it('is started again with the layout, which ends only once', async () => {
    await renderer.renderLayout(layout(), 1);
    await pass(6000);
    await renderer.renderLayout(layout(), 1);
    await pass(14000); // the first wait alone would have ended it after nine
    expect(ends).toEqual([]);
    expect(renderer.hasActiveLayoutTimer()).toBe(true);
    await pass(1000);
    expect(ends).toEqual([1]);
    await pass(30000);
    expect(ends).toEqual([1]);
  });

  it('belongs to the new layout after a change', async () => {
    await renderer.renderLayout(layout(1), 1);
    await pass(6000);
    await renderer.preloadLayout(layout(2), 2);
    await renderer.showLayout(2);
    await pass(0);
    expect(renderer.getCurrentLayoutId()).toBe(2);
    expect(renderer.hasActiveLayoutTimer()).toBe(true);
    ends.length = 0;
    await pass(14900);
    expect(ends).toEqual([]);
    await pass(200);
    expect(ends).toEqual([2]);
  });
});
