// @vitest-environment node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas

import { describe, it, expect, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pdfWorker, pdfWorkerPath, WORKER_NAME } from './pdf-worker.js';

const fromRenderer = createRequire(new URL('../renderer/package.json', import.meta.url));
const versionIn = (file) => /pdfjsVersion = ([\d.]+)/.exec(readFileSync(file, 'utf8'))?.[1];

describe('worker of PDF.js', () => {
  it('has the version of the library the renderer imports', () => {
    const library = versionIn(fromRenderer.resolve('pdfjs-dist'));

    expect(library).toMatch(/^\d+\.\d+\.\d+$/);
    expect(versionIn(pdfWorkerPath())).toBe(library);
  });

  it('is written next to the page under the name the renderer asks for', () => {
    const emitFile = vi.fn();

    pdfWorker().generateBundle.call({ emitFile });

    expect(emitFile).toHaveBeenCalledTimes(1);
    const file = emitFile.mock.calls[0][0];
    expect(file.fileName).toBe(WORKER_NAME);
    expect(file.source.equals(readFileSync(pdfWorkerPath()))).toBe(true);
    const renderer = readFileSync(new URL('../renderer/src/renderer-lite.js', import.meta.url), 'utf8');
    expect(renderer).toContain(`\${basePath}${WORKER_NAME}`);
  });

  it('has no second copy that the build would take instead', () => {
    expect(existsSync(new URL(`./public/${WORKER_NAME}`, import.meta.url))).toBe(false);
  });
});
