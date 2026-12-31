// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { WidgetFiles, isModuleFile } from './widget-files.js';

const css = { type: 'static', id: 'flipclock.css', path: '/dependencies/flipclock.css' };
const font = { type: 'media', id: -100000001, saveAs: 'Open Sans.woff2', path: '/dependencies/Open%20Sans.woff2' };

describe('WidgetFiles', () => {
  let stored: Set<string | number>;
  let onFailed: ReturnType<typeof vi.fn>;
  let widgetFiles: WidgetFiles;

  beforeEach(() => {
    vi.useFakeTimers();
    stored = new Set();
    onFailed = vi.fn();
    widgetFiles = new WidgetFiles({ isStored: async file => stored.has(file.id), onFailed });
    widgetFiles.expect([css, font]);
  });

  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['a link', '<link href="/player/api/v2/dependencies/flipclock.css?v=2">'],
    ['a style', '<style>@import url(flipclock.css);</style>'],
    ['a script', String.raw`<script>load("\/dependencies\/flipclock.css")</script>`],
  ])('finds a file in %s of a page', async (_, page) => {
    expect(await widgetFiles.missing([], [page], true)).toEqual(['flipclock.css']);
  });

  it('finds a file with an encoded name', async () => {
    expect(await widgetFiles.missing([], ['url(/dependencies/Open%20Sans.woff2)', '100%.'], true)).toEqual(['Open Sans.woff2']);
  });

  it('takes no name for a part of another one', async () => {
    expect(await widgetFiles.missing([], ['<link href="my-flipclock.css"><link href="flipclock.css.map">'], true)).toEqual([]);
  });

  it('needs nothing for a layout without pages', async () => {
    expect(await widgetFiles.missing(['flipclock.css'], [], true)).toEqual([]);
  });

  it('leaves out data and files without an address', async () => {
    widgetFiles.expect([{ type: 'dataset', id: '5.json', path: '/data/5' }, { ...css, path: 'null' }]);
    expect(await widgetFiles.missing(['5.json', 'flipclock.css'], [''], true)).toEqual([]);
  });

  it('does not miss a file that arrives while it looks for it', async () => {
    const missing = widgetFiles.missing(['flipclock.css'], [''], true);
    widgetFiles.arrived(css);
    expect(await missing).toEqual([]);
  });

  it('waits again for a file that arrived after a failure and has to come again', async () => {
    widgetFiles.failed(css, new Error('Fetch failed: 404'));
    expect(await widgetFiles.missing(['flipclock.css'], [''], true)).toEqual([]);
    widgetFiles.arrived(css);
    widgetFiles.expect([css]);
    expect(await widgetFiles.missing(['flipclock.css'], [''], true)).toEqual(['flipclock.css']);
  });

  it('counts the five minutes from the first failure', async () => {
    for (let minute = 0; minute < 4; minute++) {
      widgetFiles.failed(css, new Error('Fetch failed: 503'));
      widgetFiles.expect([css]);
      await vi.advanceTimersByTimeAsync(60_000);
    }
    expect(await widgetFiles.missing(['flipclock.css'], [''], true)).toEqual(['flipclock.css']);
    expect(await widgetFiles.missing(['flipclock.css'], [''], false)).toEqual([]);
    onFailed.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onFailed).toHaveBeenCalledExactlyOnceWith('flipclock.css');
    expect(await widgetFiles.missing(['flipclock.css'], [''], true)).toEqual([]);
  });

  it('asks again every five minutes while a file neither arrives nor fails', async () => {
    const missing = (patient: boolean) => widgetFiles.missing(['flipclock.css'], [''], patient);
    expect(await missing(false)).toEqual(['flipclock.css']);
    await vi.advanceTimersByTimeAsync(299_000);
    expect(await missing(false)).toEqual(['flipclock.css']);
    expect(onFailed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onFailed).toHaveBeenCalledExactlyOnceWith('flipclock.css');
    expect(await missing(false)).toEqual([]);

    expect(await missing(true)).toEqual(['flipclock.css']);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(onFailed).toHaveBeenCalledTimes(2);

    expect(await missing(true)).toEqual(['flipclock.css']);
    widgetFiles.arrived(css);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(onFailed).toHaveBeenCalledTimes(2);
    widgetFiles.expect([css]);
    expect(await missing(false)).toEqual(['flipclock.css']);
  });

  it('knows the files of the widget modules', () => {
    const ids = [12, -5, -100000001, -200000001, -300000001, -400000001];
    expect(ids.filter(id => isModuleFile({ type: 'media', id }))).toEqual([-5, -100000001, -300000001, -400000001]);
    expect(isModuleFile({ type: 'dataset', id: -5 })).toBe(false);
  });
});
