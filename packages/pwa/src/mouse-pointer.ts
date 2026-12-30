// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * "Enable Mouse" of the CMS display profile. When it is off the pointer is
 * never shown over the layouts and their widgets. When it is on, or the profile
 * does not have it, the shell decides (hideMouseCursor in config.json).
 *
 * Only the pointer is hidden: touch and clicks keep working. Pages of other
 * sites cannot be styled from here and keep their own pointer.
 */
const STYLE_ID = 'xiboplayer-no-pointer';

export class MousePointer {
  private observer: MutationObserver | null = null;
  private watched = new WeakSet<HTMLIFrameElement>();

  /** @param player - The element with the layouts. The setup screen is outside it. */
  constructor(private player: HTMLElement) {}

  /** @param enabled - The CMS setting, null if the profile does not have it */
  apply(enabled: boolean | null): void {
    const hide = enabled === false;
    if (hide === !!this.observer) return;

    if (hide) {
      this.observer = new MutationObserver((changes) => {
        if (changes.some(c => c.addedNodes.length > 0)) this.updateFrames();
      });
      this.observer.observe(this.player, { childList: true, subtree: true });
    } else {
      this.observer!.disconnect();
      this.observer = null;
    }
    this.style(this.player.ownerDocument, `#${this.player.id}`);
    this.updateFrames();
  }

  private updateFrames(): void {
    for (const frame of this.player.querySelectorAll('iframe')) {
      if (!this.watched.has(frame)) {
        this.watched.add(frame);
        frame.addEventListener('load', () => this.styleFrame(frame));
      }
      this.styleFrame(frame);
    }
  }

  private styleFrame(frame: HTMLIFrameElement): void {
    try {
      if (frame.contentDocument) this.style(frame.contentDocument);
    } catch { /* a page of another site */ }
  }

  private style(doc: Document, scope = ''): void {
    const current = doc.getElementById(STYLE_ID);
    if (!this.observer) {
      current?.remove();
    } else if (!current) {
      const style = doc.createElement('style');
      style.id = STYLE_ID;
      style.textContent = `${scope || ':root'}, ${scope} * { cursor: none !important; }`;
      (doc.head || doc.documentElement)?.append(style);
    }
  }
}
