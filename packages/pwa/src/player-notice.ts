// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Player Notice
 *
 * Says on an empty screen why nothing plays: the display waits to be authorized
 * in the CMS, or the CMS gives no content. Looks like the waiting page of setup.html.
 */

import { CARD_STYLE, LOGO_HTML } from './setup-overlay.js';

export class PlayerNotice {
  private backdrop: HTMLElement | null = null;

  /** The display is registered at this CMS, and somebody has to authorize it there */
  showWaiting(displayName: string, cmsUrl: string) {
    this.show('Waiting for Authorization',
      `Display <strong style="color: #E0E0E0;"></strong> has been registered.<br>
       Authorize it in your CMS: playback then starts by itself, in about a minute.`, displayName, cmsUrl);
  }

  /** The CMS gives no content, for this reason */
  showProblem(cmsUrl: string, reason: string) {
    this.show('Cannot get content from the CMS',
      `<strong style="color: #E0E0E0;"></strong><br>
       The player tries again by itself.`, cmsUrl, reason);
  }

  hide() {
    this.backdrop?.remove();
    this.backdrop = null;
  }

  private show(title: string, text: string, name: string, detail: string) {
    if (!this.backdrop) {
      this.backdrop = document.createElement('div');
      this.backdrop.id = 'player-notice';
      // Below the status bar, the panels and the setup screen
      this.backdrop.style.cssText = `
        position: fixed;
        inset: 0;
        background: #1D1D1D;
        z-index: 9998;
        display: flex;
        align-items: center;
        justify-content: center;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      `;
      document.body.appendChild(this.backdrop);
    }
    this.backdrop.innerHTML = `
      <style>@keyframes notice-spin { to { transform: rotate(360deg); } }</style>
      <div style="${CARD_STYLE} text-align: center; overflow-wrap: anywhere;">
        ${LOGO_HTML}
        <div style="width: 48px; height: 48px; border: 3px solid #3A3A3A; border-top-color: #0097D8; border-radius: 50%; animation: notice-spin 1s linear infinite; margin: 0 auto 24px;"></div>
        <div style="font-size: 20px; font-weight: 600; color: #fff; margin-bottom: 12px;">${title}</div>
        <div style="font-size: 14px; color: #888; line-height: 1.6;">${text}</div>
        <div id="player-notice-detail" style="margin-top: 24px; padding: 12px 14px; background: #1D1D1D; border-radius: 8px; font-size: 12px; color: #888;"></div>
      </div>
    `;
    this.backdrop.querySelector('strong')!.textContent = name;
    this.backdrop.querySelector('#player-notice-detail')!.textContent = detail;
  }
}
