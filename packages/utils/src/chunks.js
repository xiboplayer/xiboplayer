// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>

/**
 * Where the bytes from start to end of a file are when it is stored in chunks.
 * All positions are included, those in the file and those in a chunk.
 * @param {number} start
 * @param {number} end
 * @param {number} chunkSize
 * @returns {Generator<{ chunk: number, start: number, end: number }>}
 */
export function* chunkPieces(start, end, chunkSize) {
  for (let at = start; at <= end;) {
    const chunk = Math.floor(at / chunkSize);
    const last = Math.min(end, (chunk + 1) * chunkSize - 1);
    yield { chunk, start: at % chunkSize, end: last % chunkSize };
    at = last + 1;
  }
}
