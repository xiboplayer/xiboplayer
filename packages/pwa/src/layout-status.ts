// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * When to tell the CMS which layout is on screen: at every change if the
 * display profile asks for it ("Notify current layout"), otherwise once per
 * collection. The status also carries the result of the last command, the
 * position and the LAN address, so it is always sent once per collection.
 */
export class LayoutStatus {
  private due = true;

  /**
   * @param send - Sends the status for a layout to the CMS
   * @param everyLayout - Whether the display profile wants every change
   */
  constructor(private send: (layoutId: number) => void, private everyLayout: () => boolean) {}

  layoutStarted(layoutId: number): void {
    if (this.due || this.everyLayout()) this.report(layoutId);
  }

  /** @param layoutId - Layout on screen, or null between two layouts */
  collected(layoutId: number | null): void {
    if (layoutId) this.report(layoutId);
    else this.due = true;
  }

  private report(layoutId: number): void {
    this.due = false;
    this.send(layoutId);
  }
}
