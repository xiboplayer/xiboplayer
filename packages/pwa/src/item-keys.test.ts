// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * The keys "next" and "previous": first the items of the layout, then the layouts.
 */
import { describe, it, expect, vi } from 'vitest';
import { goBack, goForward } from './item-keys.js';

function player({ moves = [] as boolean[], hasPrevious = true } = {}) {
  const renderer = { stepItem: vi.fn(() => moves.shift() ?? false) };
  const core = { advanceToNextLayout: vi.fn(), advanceToPreviousLayout: vi.fn(() => hasPrevious) };
  return { renderer, core };
}

describe('goForward', () => {
  it('goes to the next item and leaves the layout alone', () => {
    const { renderer, core } = player({ moves: [true] });
    goForward(renderer, core);
    expect(renderer.stepItem.mock.calls).toEqual([[1]]);
    expect(core.advanceToNextLayout).not.toHaveBeenCalled();
  });

  it('goes to the next layout after the last item', () => {
    const { renderer, core } = player();
    goForward(renderer, core);
    expect(core.advanceToNextLayout).toHaveBeenCalledTimes(1);
  });
});

describe('goBack', () => {
  it('goes to the item before and leaves the layout alone', () => {
    const { renderer, core } = player({ moves: [true] });
    goBack(renderer, core);
    expect(renderer.stepItem.mock.calls).toEqual([[-1]]);
    expect(core.advanceToPreviousLayout).not.toHaveBeenCalled();
  });

  it('goes to the previous layout from the first item', () => {
    const { renderer, core } = player();
    goBack(renderer, core);
    expect(core.advanceToPreviousLayout).toHaveBeenCalledTimes(1);
    expect(renderer.stepItem).toHaveBeenCalledTimes(1);
  });

  it('goes to the last item when there is no other layout', () => {
    const { renderer, core } = player({ moves: [false, true], hasPrevious: false });
    goBack(renderer, core);
    expect(renderer.stepItem.mock.calls).toEqual([[-1], [-1, true]]);
  });
});
