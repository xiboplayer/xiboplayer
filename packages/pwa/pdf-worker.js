// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * Puts the worker of PDF.js next to the player page.
 *
 * PDF.js refuses to work with a worker of another version, so the file is taken
 * at build time from the same installed package the renderer imports, and never
 * kept in the repository.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/** The name the renderer asks for, in the folder of the page. */
export const WORKER_NAME = 'pdf.worker.min.mjs';

const fromRenderer = createRequire(new URL('../renderer/package.json', import.meta.url));

/**
 * The worker that belongs to the PDF.js of the renderer.
 *
 * @returns {string} absolute path of the file
 */
export function pdfWorkerPath() {
  return fromRenderer.resolve(`pdfjs-dist/build/${WORKER_NAME}`);
}

/**
 * Vite plugin: adds the worker to the build and serves it in development.
 *
 * @returns {import('vite').Plugin}
 */
export function pdfWorker() {
  return {
    name: 'xiboplayer-pdf-worker',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: WORKER_NAME, source: readFileSync(pdfWorkerPath()) });
    },
    configureServer(server) {
      server.middlewares.use(`/${WORKER_NAME}`, (_request, response) => {
        response.setHeader('Content-Type', 'text/javascript');
        response.end(readFileSync(pdfWorkerPath()));
      });
    },
  };
}
