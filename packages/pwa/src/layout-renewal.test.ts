// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LayoutRenewal } from './layout-renewal.js';

describe('LayoutRenewal', () => {
  let playing: { id: number | null; xlf: string };
  let stored: Map<number, string>;
  let missing: Set<string>;
  let immediately: boolean;
  let render: any;
  let renewal: LayoutRenewal;

  beforeEach(() => {
    playing = { id: 176, xlf: 'old' };
    stored = new Map([[176, 'old']]);
    missing = new Set();
    immediately = true;
    render = vi.fn(async (xlf: string, id: number) => { playing = { id, xlf }; });
    renewal = new LayoutRenewal({
      currentLayoutId: () => playing.id,
      readXlf: async (id) => stored.get(id) ?? null,
      isChanged: (id, xlf) => playing.id === id && playing.xlf !== xlf,
      isReady: async (xlf) => !missing.has(xlf),
      render,
      immediately: () => immediately,
    });
  });

  describe('when the layout is played again', () => {
    it('shows the version that the CMS sent meanwhile', async () => {
      stored.set(176, 'new');
      expect(await renewal.renew(176)).toBe(true);
      expect(playing).toEqual({ id: 176, xlf: 'new' });
    });

    it.each([
      ['has not changed', () => {}],
      ['is not stored', () => stored.clear()],
      ['has files that are still to be downloaded', () => { stored.set(176, 'new'); missing.add('new'); }],
    ])('goes on with the same one when it %s', async (_, given) => {
      given();
      expect(await renewal.renew(176)).toBe(false);
      expect(render).not.toHaveBeenCalled();
    });

    it('goes on with the same one when the new one fails', async () => {
      stored.set(176, 'new');
      render.mockRejectedValueOnce(new Error('broken'));
      expect(await renewal.renew(176)).toBe(false);
      expect(await renewal.renew(176)).toBe(true);
    });

    it('does not load the new version twice', async () => {
      stored.set(176, 'new');
      expect(await Promise.all([renewal.check(), renewal.renew(176)])).toEqual([true, true]);
      expect(render).toHaveBeenCalledTimes(1);
    });
  });

  it('finds the new version without showing it', async () => {
    expect(await renewal.find(176)).toBeNull();
    stored.set(176, 'new');
    expect(await renewal.find(176)).toBe('new');
    missing.add('new');
    expect(await renewal.find(176)).toBeNull();
    expect(render).not.toHaveBeenCalled();
  });

  describe('while the layout is playing', () => {
    it('shows the new version at once when the CMS asks for it', async () => {
      stored.set(176, 'new');
      expect(await renewal.check()).toBe(true);
      expect(playing.xlf).toBe('new');
    });

    it('waits for the end of the layout otherwise', async () => {
      immediately = false;
      stored.set(176, 'new');
      expect(await renewal.check()).toBe(false);
      expect(playing.xlf).toBe('old');
    });

    it('shows it as soon as its last file is here', async () => {
      stored.set(176, 'new');
      missing.add('new');
      await renewal.check();
      expect(playing.xlf).toBe('old');

      missing.clear();
      await renewal.check();
      expect(playing.xlf).toBe('new');
    });

    it('does nothing when no layout is playing', async () => {
      playing = { id: null, xlf: '' };
      expect(await renewal.check()).toBe(false);
    });
  });
});
