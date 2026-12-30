// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
import { describe, expect, it } from 'vitest';
import { withoutTrailingSlashes } from './url.js';

describe('withoutTrailingSlashes', () => {
  it.each([
    ['https://cms.example.com/', 'https://cms.example.com'],
    ['https://cms.example.com///', 'https://cms.example.com'],
    ['/player/api/v2', '/player/api/v2'],
    ['//a//b', '//a//b'],
    ['///', ''],
    ['', ''],
  ])('%j becomes %j', (url, result) => {
    expect(withoutTrailingSlashes(url)).toBe(result);
  });
});
