// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Which key and which media button goes forward or back in the running player.
 */
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

describe('The keys of the player', () => {
  let PwaPlayer: any;
  let renderer: any;
  let core: any;
  let buttons: Record<string, () => void>;
  let listeners: AbortController;

  beforeAll(async () => {
    // The player starts when the page is loaded: not in this test
    const state = vi.spyOn(document, 'readyState', 'get').mockReturnValue('loading');
    ({ PwaPlayer } = await import('./main.js'));
    state.mockRestore();
  });

  beforeEach(() => {
    renderer = { stepItem: vi.fn(() => false) };
    core = { advanceToNextLayout: vi.fn(), advanceToPreviousLayout: vi.fn(() => true) };
    buttons = {};
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: { setActionHandler: (name: string, handler: () => void) => { buttons[name] = handler; } },
    });
    listeners = new AbortController();
  });

  afterEach(() => {
    listeners.abort();
    delete (navigator as any).mediaSession;
    vi.restoreAllMocks();
  });

  function setUp(playbackControl = true) {
    for (const target of [document, window]) {
      const add = target.addEventListener.bind(target);
      vi.spyOn(target, 'addEventListener').mockImplementation((type: string, listener: any) => {
        add(type, listener, { signal: listeners.signal });
      });
    }
    const player = { renderer, core, getControls: () => ({ keyboard: { playbackControl } }) } as any;
    PwaPlayer.prototype.setupRemoteControls.call(player);
    player._iframeObserver.disconnect();
  }

  function press(key: string) {
    const event = new KeyboardEvent('keydown', { key, cancelable: true });
    document.dispatchEvent(event);
    return event;
  }

  it.each(['ArrowRight', 'PageDown'])('%s goes forward', (key) => {
    setUp();
    expect(press(key).defaultPrevented).toBe(true);
    expect(renderer.stepItem.mock.calls).toEqual([[1]]);
    expect(core.advanceToNextLayout).toHaveBeenCalledTimes(1);
    expect(core.advanceToPreviousLayout).not.toHaveBeenCalled();
  });

  it.each(['ArrowLeft', 'PageUp'])('%s goes back', (key) => {
    setUp();
    expect(press(key).defaultPrevented).toBe(true);
    expect(renderer.stepItem.mock.calls).toEqual([[-1]]);
    expect(core.advanceToPreviousLayout).toHaveBeenCalledTimes(1);
    expect(core.advanceToNextLayout).not.toHaveBeenCalled();
  });

  it('the media buttons go forward and back', () => {
    setUp();
    buttons.nexttrack();
    expect(renderer.stepItem.mock.calls).toEqual([[1]]);
    buttons.previoustrack();
    expect(renderer.stepItem.mock.calls).toEqual([[1], [-1]]);
  });

  it('does nothing when the keys are switched off', () => {
    setUp(false);
    for (const key of ['ArrowRight', 'PageDown', 'ArrowLeft', 'PageUp']) press(key);
    expect(renderer.stepItem).not.toHaveBeenCalled();
    expect(buttons).toEqual({});
  });
});
