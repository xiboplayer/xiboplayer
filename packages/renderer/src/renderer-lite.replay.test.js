// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
// The next round of the playing layout, for displays that start it together:
// it is made ready hidden and starts when showLayout() is called.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RendererLite } from './renderer-lite.js';

const layout = (file = 1) => `<layout duration="5"><region id="r1" width="1920" height="1080">
  <media id="m${file}" type="video" duration="5" useDuration="1" fileId="${file}"><options><uri>${file}.mp4</uri></options></media>
</region></layout>`;

describe('next round of the playing layout', () => {
  let container, renderer, events, playing;
  const pass = (ms) => vi.advanceTimersByTimeAsync(ms);
  const videos = () => [...container.querySelectorAll('video')];
  const wrapper = (video) => video.closest('.renderer-lite-preload-wrapper');
  const load = () => videos().forEach((video) => {
    for (const type of ['loadedmetadata', 'loadeddata', 'canplay', 'playing']) video.dispatchEvent(new Event(type));
  });

  beforeEach(async () => {
    vi.useFakeTimers();
    playing = new Set();
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async function () { playing.add(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(function () { playing.delete(this); });
    vi.spyOn(HTMLMediaElement.prototype, 'load').mockImplementation(() => {});
    container = document.body.appendChild(document.createElement('div'));
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
    await renderer.preloadLayout(layout(), 1);
    renderer.showLayout(1);
    await pass(0);
    load();
    await pass(0);
    events = [];
    renderer.on('layoutEnd', (id, how) => events.push(how ? ['end', id, how] : ['end', id]));
    renderer.on('layoutStart', (id) => events.push(['start', id]));
  });
  afterEach(() => {
    renderer.cleanup();
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  async function prepare(xlf) {
    const ready = renderer.prepareReplay(1, xlf);
    await pass(0);
    load();
    await ready;
  }

  it('is hidden and stands still until it is shown', async () => {
    const [first] = videos();
    await pass(5000);
    events.length = 0;
    await prepare();
    await pass(8000);

    const [, second] = videos();
    expect(videos()).toEqual([first, second]);
    expect(wrapper(first).style.visibility).toBe('visible');
    expect(wrapper(second).style.visibility).toBe('hidden');
    expect(playing.has(second)).toBe(false);
    expect(events).toEqual([]);
  });

  it('leaves the picture of the last round still, with its plays ended', async () => {
    for (const type of ['widgetStart', 'widgetEnd']) renderer.on(type, ({ widgetId }) => events.push([type, widgetId]));
    const [first] = videos();
    expect(playing.has(first)).toBe(true);
    await pass(5000);
    await prepare();
    await pass(8000);
    expect(playing.has(first)).toBe(false);
    expect(first.style.visibility).toBe('visible');
    expect(events).toEqual([['widgetEnd', 'm1'], ['end', 1]]);

    events.length = 0;
    renderer.showLayout(1);
    await pass(0);
    load();
    await pass(5000);
    expect(events).toEqual([['start', 1], ['widgetStart', 'm1'], ['widgetEnd', 'm1'], ['end', 1]]);
  });

  it('starts with new elements when it is shown, for the whole duration', async () => {
    await pass(5000);
    await prepare();
    await pass(3000);
    const [first, second] = videos();
    expect(events).toEqual([['end', 1]]);

    renderer.showLayout(1);
    await pass(0);
    expect(events).toEqual([['end', 1], ['start', 1]]);
    expect(first.isConnected).toBe(false);
    expect(playing.has(second)).toBe(true);
    expect(wrapper(second).style.visibility).toBe('visible');
    expect(renderer.isReplayWaiting()).toBe(false);

    load();
    await pass(4900);
    expect(events).toHaveLength(2);
    await pass(200);
    expect(events.slice(2)).toEqual([['end', 1]]);
  });

  it('ends the round that still plays once, and says that the layout goes on', async () => {
    await prepare();
    renderer.showLayout(1);
    await pass(0);
    load();
    expect(events).toEqual([['end', 1, { restarted: true }], ['start', 1]]);
    await pass(5100);
    expect(events.slice(2)).toEqual([['end', 1]]);
  });

  it('starts as soon as it is ready when it is shown before', async () => {
    const ready = renderer.prepareReplay(1);
    renderer.showLayout(1);
    await pass(1000);
    expect(events).toEqual([]);
    load();
    await ready;
    await pass(0);
    expect(events.map(([what]) => what)).toEqual(['end', 'start']);
  });

  it('does not wait longer than five seconds for its media', async () => {
    let ready = false;
    renderer.prepareReplay(1).then(() => { ready = true; });
    await pass(4900);
    expect(ready).toBe(false);
    await pass(200);
    expect(ready).toBe(true);
  });

  it('shows the new version of the layout', async () => {
    await prepare(layout(2));
    renderer.showLayout(1);
    await pass(0);
    expect(renderer.regions.get('r1').widgets.map((widget) => widget.fileId)).toEqual(['2']);
    expect(renderer.isLayoutChanged(1, layout(2))).toBe(false);
  });

  it('is prepared only once', async () => {
    await Promise.all([prepare(), prepare()]);
    expect(videos()).toHaveLength(2);
  });

  it('plays the same elements again when it cannot be built', async () => {
    const [first] = videos();
    await pass(5000);
    vi.spyOn(renderer, '_buildHiddenLayout').mockResolvedValue(null);
    await prepare();
    renderer.showLayout(1);
    await pass(0);
    expect(events).toEqual([['end', 1], ['start', 1]]);
    expect(videos()).toEqual([first]);
  });

  it.each([
    ['the layout is stopped', () => renderer.stopCurrentLayout()],
    ['another layout takes its place', async () => {
      await renderer.preloadLayout(layout(3), 3);
      renderer.showLayout(3);
    }],
    ['the layout starts again without it', () => renderer.renderLayout('', 1)],
  ])('is removed when %s', async (_, leave) => {
    await prepare();
    const [, second] = videos();
    await leave();
    await pass(100);
    expect(second.isConnected).toBe(false);
    expect(renderer.isReplayWaiting()).toBe(false);
  });

  it('is removed when the layout is stopped while it is being built', async () => {
    const ready = renderer.prepareReplay(1);
    await pass(0);
    const [, second] = videos();
    renderer.stopCurrentLayout();
    second.dispatchEvent(new Event('loadeddata'));
    await ready;
    expect(second.isConnected).toBe(false);
    expect(renderer.isReplayWaiting()).toBe(false);
  });

  it('is not prepared for a layout that is not on the screen', async () => {
    await renderer.prepareReplay(2);
    expect(renderer.isReplayWaiting()).toBe(false);
    expect(videos()).toHaveLength(1);
  });
});
