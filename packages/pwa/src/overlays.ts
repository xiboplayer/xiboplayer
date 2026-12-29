// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Overlay layouts on top of the main one.
 *
 * Loading and rendering take time, and meanwhile an overlay can be cleared or
 * replaced. So this keeps the overlays that are wanted, and brings the screen
 * in line with them, one step at a time.
 */

// Above every scheduled overlay
const PUSHED_PRIORITY = 10000;

interface OverlayRenderer {
  getActiveOverlays(): number[];
  renderOverlay(xlf: string, layoutId: number, priority: number): Promise<void>;
  stopOverlay(layoutId: number): void;
}

export class OverlayManager {
  private pushed: number | null = null;
  private scheduled = new Map<number, number>(); // layout → priority
  private running: Promise<void> | null = null;
  private again = false;

  /**
   * @param renderer
   * @param load - Get the XLF of a layout ready to render, or null if files are missing.
   *   Call update() when they arrive.
   * @param onError - An overlay could not be shown
   */
  constructor(
    private renderer: OverlayRenderer,
    private load: (layoutId: number) => Promise<string | null>,
    private onError: (layoutId: number, error: any) => void,
  ) {}

  /** Show these overlays, instead of the earlier scheduled ones */
  setScheduled(overlays: Array<{ layoutId: number; priority: number }>): Promise<void> {
    this.scheduled = new Map(overlays.map(o => [o.layoutId, o.priority]));
    return this.update();
  }

  /** Show the overlay pushed over XMR, from its start, instead of an earlier one */
  push(layoutId: number): Promise<void> {
    this.clearPushed();
    this.pushed = layoutId;
    return this.update();
  }

  /** Remove the overlay pushed over XMR, if any */
  clearPushed() {
    const layoutId = this.pushed;
    this.pushed = null;
    if (layoutId !== null) this.stop(layoutId);
    this.stopUnwanted();
  }

  wants(layoutId: number): boolean {
    return this.wanted().has(layoutId);
  }

  /** Bring the screen in line with the wanted overlays */
  update(): Promise<void> {
    this.stopUnwanted();
    this.again = true;
    this.running ??= this.showWanted();
    return this.running;
  }

  /** Wanted overlays: layout → priority */
  private wanted(): Map<number, number> {
    const wanted = new Map(this.scheduled);
    if (this.pushed !== null) wanted.set(this.pushed, PUSHED_PRIORITY);
    return wanted;
  }

  private async showWanted() {
    await null; // update() has to note that this is running first
    while (this.again) {
      this.again = false;
      for (const [layoutId, priority] of this.wanted()) {
        if (!this.wants(layoutId) || this.isShown(layoutId)) continue;
        try {
          const xlf = await this.load(layoutId);
          if (xlf && this.wants(layoutId)) {
            await this.renderer.renderOverlay(xlf, layoutId, priority);
          }
        } catch (error) {
          this.onError(layoutId, error);
        }
        this.stopUnwanted(); // cleared or replaced meanwhile
      }
    }
    this.running = null; // in the same step as the last check of `again`
  }

  private isShown(layoutId: number): boolean {
    return this.renderer.getActiveOverlays().includes(layoutId);
  }

  private stop(layoutId: number) {
    if (this.isShown(layoutId)) this.renderer.stopOverlay(layoutId);
  }

  private stopUnwanted() {
    const wanted = this.wanted();
    for (const layoutId of this.renderer.getActiveOverlays()) {
      if (!wanted.has(layoutId)) this.stop(layoutId);
    }
  }
}
