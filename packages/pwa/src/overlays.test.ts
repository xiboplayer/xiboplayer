// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { OverlayManager } from './overlays.js';

/** A promise resolved by hand */
function gate() {
  let open!: () => void;
  const promise = new Promise<void>(resolve => { open = resolve; });
  return { promise, open };
}

describe('OverlayManager', () => {
  let shown: Map<number, number>; // layout → priority
  let renderer: any;
  let load: any;
  let manager: OverlayManager;

  beforeEach(() => {
    shown = new Map();
    renderer = {
      getActiveOverlays: () => [...shown.keys()],
      renderOverlay: vi.fn(async (_xlf: string, id: number, priority: number) => { shown.set(id, priority); }),
      stopOverlay: vi.fn((id: number) => { shown.delete(id); }),
    };
    load = vi.fn(async (id: number) => `<layout id="${id}"/>`);
    manager = new OverlayManager(renderer, load, vi.fn());
  });

  it('shows a pushed overlay until it is cleared', async () => {
    await manager.push(5);
    expect([...shown.keys()]).toEqual([5]);
    expect(manager.wants(5)).toBe(true);
    manager.clearPushed();
    expect([...shown.keys()]).toEqual([]);
    expect(manager.wants(5)).toBe(false);
  });

  it('starts an overlay again when it is pushed again', async () => {
    await manager.push(5);
    await manager.push(5);
    expect(renderer.stopOverlay).toHaveBeenCalledTimes(1);
    expect(renderer.renderOverlay).toHaveBeenCalledTimes(2);
    expect([...shown.keys()]).toEqual([5]);
  });

  it.each(['load', 'render'])('does not leave an overlay that is cleared during its %s', async (step) => {
    const { promise, open } = gate();
    if (step === 'load') load.mockImplementationOnce(async () => { await promise; return '<layout/>'; });
    else renderer.renderOverlay.mockImplementationOnce(async (_x: string, id: number) => { await promise; shown.set(id, 0); });

    const pushing = manager.push(5);
    await Promise.resolve();
    manager.clearPushed();
    open();
    await pushing;
    expect([...shown.keys()]).toEqual([]);
  });

  it('shows only the last of two overlays pushed in a row', async () => {
    const { promise, open } = gate();
    renderer.renderOverlay.mockImplementationOnce(async (_x: string, id: number) => { await promise; shown.set(id, 0); });

    const first = manager.push(5);
    await vi.waitFor(() => expect(renderer.renderOverlay).toHaveBeenCalled());
    const second = manager.push(6);
    open();
    await Promise.all([first, second]);
    expect([...shown.keys()]).toEqual([6]);
  });

  it('renders once an overlay that is pushed again while it renders', async () => {
    const { promise, open } = gate();
    renderer.renderOverlay.mockImplementationOnce(async (_x: string, id: number) => { await promise; shown.set(id, 0); });

    const first = manager.push(5);
    await vi.waitFor(() => expect(renderer.renderOverlay).toHaveBeenCalled());
    const second = manager.push(5);
    open();
    await Promise.all([first, second]);
    expect(renderer.renderOverlay).toHaveBeenCalledTimes(1);
    expect([...shown.keys()]).toEqual([5]);
  });

  it('shows an overlay once its files are here', async () => {
    load.mockResolvedValueOnce(null);
    await manager.push(5);
    expect(shown.size).toBe(0);
    await manager.update();
    expect([...shown.keys()]).toEqual([5]);
  });

  it('shows the scheduled overlays, and a pushed one above them', async () => {
    await manager.setScheduled([{ layoutId: 1, priority: 2 }, { layoutId: 2, priority: 0 }]);
    expect([...shown]).toEqual([[1, 2], [2, 0]]);

    await manager.push(5);
    expect(shown.get(5)).toBeGreaterThan(2);
    await manager.setScheduled([{ layoutId: 2, priority: 0 }]);
    expect([...shown.keys()]).toEqual([2, 5]);

    manager.clearPushed();
    expect([...shown.keys()]).toEqual([2]);
    await manager.setScheduled([]);
    expect(shown.size).toBe(0);
  });

  it('goes on with a scheduled overlay that was also pushed', async () => {
    await manager.setScheduled([{ layoutId: 1, priority: 0 }]);
    await manager.push(1);
    manager.clearPushed();
    await manager.update();
    expect([...shown.keys()]).toEqual([1]);
  });

  it('does not miss a change that comes as it finishes', async () => {
    const pushing = manager.push(5);
    for (let id = 6; id < 40; id++) {
      await Promise.resolve();
      manager.push(id);
    }
    await pushing;
    await vi.waitFor(() => expect([...shown.keys()]).toEqual([39]));
  });

  it('reports an overlay that fails, and shows the next one', async () => {
    const failed = vi.fn();
    manager = new OverlayManager(renderer, load, failed);
    load.mockRejectedValueOnce(new Error('broken'));
    await manager.push(5);
    expect(failed).toHaveBeenCalledWith(5, expect.any(Error));
    await manager.push(6);
    expect([...shown.keys()]).toEqual([6]);
  });
});
