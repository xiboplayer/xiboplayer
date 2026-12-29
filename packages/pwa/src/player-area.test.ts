// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Tests for applyPlayerArea
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { applyPlayerArea } from './player-area.js';

describe('applyPlayerArea', () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement('div');
    container.id = 'player-container';
  });

  it('places and sizes the container for a profile area', () => {
    applyPlayerArea(container, { left: 0, top: 0, width: 384, height: 216 });

    expect(container.style.position).toBe('absolute');
    expect(container.style.left).toBe('0px');
    expect(container.style.top).toBe('0px');
    expect(container.style.width).toBe('384px');
    expect(container.style.height).toBe('216px');
  });

  it('uses the offset as position', () => {
    applyPlayerArea(container, { left: 100, top: 50, width: 576, height: 432 });

    expect(container.style.left).toBe('100px');
    expect(container.style.top).toBe('50px');
  });

  it('uses the full window for a width or height of 0', () => {
    applyPlayerArea(container, { left: 0, top: 0, width: 384, height: 0 });

    expect(container.style.width).toBe('384px');
    expect(container.style.height).toBe('100vh');
  });

  it('resets to the stylesheet (full window) for null', () => {
    applyPlayerArea(container, { left: 10, top: 10, width: 384, height: 216 });
    applyPlayerArea(container, null);

    expect(container.style.position).toBe('');
    expect(container.style.left).toBe('');
    expect(container.style.top).toBe('');
    expect(container.style.width).toBe('');
    expect(container.style.height).toBe('');
  });
});
