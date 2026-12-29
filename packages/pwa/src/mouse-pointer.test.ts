// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MousePointer } from './mouse-pointer.js';

const hidden = (doc: Document | null | undefined) =>
  [...(doc?.querySelectorAll('style') ?? [])].some(s => /cursor:\s*none\s*!important/.test(s.textContent || ''));

describe('MousePointer', () => {
  let pointer: MousePointer;
  const addFrame = () => {
    const frame = document.createElement('iframe');
    document.getElementById('player')!.append(frame);
    return frame;
  };

  beforeEach(() => {
    document.body.innerHTML = '<div id="player"></div>';
    pointer = new MousePointer(document.getElementById('player')!);
  });

  afterEach(() => pointer.apply(null));

  it('leaves the pointer to the player when the CMS says nothing', () => {
    pointer.apply(null);
    expect(hidden(document)).toBe(false);
  });

  it('hides it in the player and in the widgets, also those shown later', async () => {
    const first = addFrame();
    pointer.apply(false);
    expect(hidden(document)).toBe(true);
    expect(hidden(first.contentDocument)).toBe(true);

    const later = addFrame();
    await vi.waitFor(() => expect(hidden(later.contentDocument)).toBe(true));
  });

  it('hides it again in a widget that is loaded again', () => {
    const frame = addFrame();
    pointer.apply(false);
    frame.contentDocument!.head.innerHTML = '';
    frame.dispatchEvent(new Event('load'));
    expect(hidden(frame.contentDocument)).toBe(true);
  });

  it('shows it again when the CMS enables the mouse', async () => {
    const frame = addFrame();
    pointer.apply(false);
    pointer.apply(true);
    expect(hidden(document)).toBe(false);
    expect(hidden(frame.contentDocument)).toBe(false);
    const later = addFrame();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(hidden(later.contentDocument)).toBe(false);
  });

  it('leaves the setup screen usable', async () => {
    const setup = document.createElement('iframe');
    document.body.append(setup);
    pointer.apply(false);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(hidden(setup.contentDocument)).toBe(false);
    expect(document.querySelector('style')!.textContent).toContain('#player');
  });

  it('is not disturbed by pages of other sites', () => {
    const frame = addFrame();
    Object.defineProperty(frame, 'contentDocument', { get() { throw new DOMException('cross-origin'); } });
    expect(() => pointer.apply(false)).not.toThrow();
  });
});
