// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * "Next" and "previous" of the keyboard and of a remote control: first through the items of the
 * playing layout, then through the layouts. Both act on this display only, also in a sync group.
 * A paused player stays paused while the item changes; another layout starts playing.
 */
interface Renderer {
  stepItem(direction: 1 | -1, wrap?: boolean): boolean;
}

interface Core {
  advanceToNextLayout(): void;
  advanceToPreviousLayout(): boolean;
}

/** To the next item; after the last one to the next layout, which may be the same one again */
export function goForward(renderer: Renderer, core: Core): void {
  if (!renderer.stepItem(1)) core.advanceToNextLayout();
}

/** To the item before; from the first one to the previous layout, or to the last item when there is no other layout */
export function goBack(renderer: Renderer, core: Core): void {
  if (!renderer.stepItem(-1) && !core.advanceToPreviousLayout()) renderer.stepItem(-1, true);
}
