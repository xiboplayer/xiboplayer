// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Screenshot size from the CMS display profile: the pixels of the largest
 * side. 0 means the size of the screen.
 */
import { createLogger } from '@xiboplayer/utils';

const log = createLogger('Screenshot');

export function fitLargestSide(width: number, height: number, largestSide: number): { width: number; height: number } {
  const scale = largestSide > 0 ? Math.min(1, largestSide / Math.max(width, height)) : 1;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Reduce a JPEG picture to the given largest side.
 * @param picture - JPEG in base64
 * @returns JPEG in base64: the same one if it is small enough or cannot be resized
 */
export async function limitScreenshot(picture: string, largestSide: number): Promise<string> {
  if (!(largestSide > 0)) return picture;
  try {
    const bytes = Uint8Array.from(atob(picture), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      const size = fitLargestSide(bitmap.width, bitmap.height, largestSide);
      if (size.width === bitmap.width && size.height === bitmap.height) return picture;
      const canvas = document.createElement('canvas');
      canvas.width = size.width;
      canvas.height = size.height;
      const ctx = canvas.getContext('2d')!;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(bitmap, 0, 0, size.width, size.height);
      return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
    } finally {
      bitmap.close();
    }
  } catch (error) {
    log.warn('Screenshot could not be resized, sending it in full size:', error);
    return picture;
  }
}
