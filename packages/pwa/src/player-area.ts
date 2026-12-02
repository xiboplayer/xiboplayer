// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Player area: size and position of the player inside the window, taken from
 * the CMS display profile (see DisplaySettings.getPlayerArea()).
 *
 * The window itself stays fullscreen, so the video output keeps the mode the
 * display asks for. Only #player-container is moved and resized. The renderer
 * scales layouts to the container, so a layout of the same size as the area is
 * shown 1:1. Everything outside the area shows the black page background.
 */

export interface PlayerArea {
  left: number;
  top: number;
  /** Width in CSS pixels, 0 = full window width */
  width: number;
  /** Height in CSS pixels, 0 = full window height */
  height: number;
}

/**
 * Apply a player area to the player container.
 * @param container - The #player-container element
 * @param area - Area from the display profile, or null for the full window
 */
export function applyPlayerArea(container: HTMLElement, area: PlayerArea | null): void {
  const style = container.style;

  if (!area) {
    style.position = '';
    style.left = '';
    style.top = '';
    style.width = '';
    style.height = '';
    return;
  }

  style.position = 'absolute';
  style.left = `${area.left}px`;
  style.top = `${area.top}px`;
  style.width = area.width > 0 ? `${area.width}px` : '100vw';
  style.height = area.height > 0 ? `${area.height}px` : '100vh';
}
