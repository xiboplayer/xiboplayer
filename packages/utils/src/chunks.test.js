// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, it, expect } from 'vitest';
import { chunkPieces } from './chunks.js';

const pieces = (...args) => [...chunkPieces(...args)].map(p => [p.chunk, p.start, p.end]);

describe('chunkPieces', () => {
  it.each([
    ['a whole file with a short last chunk', 0, 24, [[0, 0, 9], [1, 0, 9], [2, 0, 4]]],
    ['a part of one chunk', 12, 17, [[1, 2, 7]]],
    ['the last byte of a chunk and the first of the next', 9, 10, [[0, 9, 9], [1, 0, 0]]],
    ['exactly one chunk', 10, 19, [[1, 0, 9]]],
    ['one byte', 20, 20, [[2, 0, 0]]],
    ['nothing', 5, 4, []],
  ])('%s', (_name, start, end, expected) => {
    expect(pieces(start, end, 10)).toEqual(expected);
  });

  it('is exact in files over 4 GB', () => {
    const MB = 1024 * 1024;
    expect(pieces(5000 * MB - 1, 5000 * MB, 50 * MB)).toEqual([[99, 50 * MB - 1, 50 * MB - 1], [100, 0, 0]]);
  });
});
