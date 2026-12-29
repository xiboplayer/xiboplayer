// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fitLargestSide, limitScreenshot } from './screenshot-size.js';

describe('fitLargestSide', () => {
  it('limits the largest side and keeps the proportions', () => {
    expect(fitLargestSide(1920, 1080, 200)).toEqual({ width: 200, height: 113 });
    expect(fitLargestSide(1080, 1920, 200)).toEqual({ width: 113, height: 200 });
  });

  it('never enlarges, and never goes below one pixel', () => {
    expect(fitLargestSide(640, 360, 1000)).toEqual({ width: 640, height: 360 });
    expect(fitLargestSide(5000, 10, 100)).toEqual({ width: 100, height: 1 });
  });

  it('0 means the size of the screen', () => {
    expect(fitLargestSide(1920, 1080, 0)).toEqual({ width: 1920, height: 1080 });
  });
});

describe('limitScreenshot', () => {
  const picture = btoa('a full size picture');
  const drawImage = vi.fn();
  let canvas: any;

  beforeEach(() => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1920, height: 1080, close: vi.fn() })));
    canvas = { getContext: () => ({ drawImage }), toDataURL: () => 'data:image/jpeg;base64,c21hbGw=' };
    vi.spyOn(document, 'createElement').mockReturnValue(canvas);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('returns a smaller picture', async () => {
    expect(await limitScreenshot(picture, 200)).toBe('c21hbGw=');
    expect([canvas.width, canvas.height]).toEqual([200, 113]);
    const blob = (createImageBitmap as any).mock.calls[0][0];
    expect(await blob.text()).toBe('a full size picture');
  });

  it('leaves the picture alone when it is small enough or no size is set', async () => {
    expect(await limitScreenshot(picture, 1920)).toBe(picture);
    expect(await limitScreenshot(picture, 0)).toBe(picture);
    expect(createImageBitmap).toHaveBeenCalledTimes(1);
  });

  it('sends the full picture rather than none if it cannot be resized', async () => {
    vi.stubGlobal('createImageBitmap', vi.fn(async () => { throw new Error('bad image'); }));
    expect(await limitScreenshot(picture, 200)).toBe(picture);
  });
});
