// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas
/**
 * PDF widgets with the real PDF.js and a real two-page file.
 *
 * Nothing of PDF.js is replaced here except the drawing surface, which jsdom
 * does not have. A new major version of PDF.js that changes one of the calls
 * the renderer makes turns these tests red.
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { RendererLite } from './renderer-lite.js';

const require = createRequire(import.meta.url);

/** The smallest PDF with the number of pages given, each 200 x 100 points. */
function makePdf(pages) {
  const kids = Array.from({ length: pages }, (_, i) => `${3 + i} 0 R`).join(' ');
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${kids}] /Count ${pages} >>`,
    ...Array.from({ length: pages }, () => '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>'),
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return Uint8Array.from(body, (character) => character.charCodeAt(0));
}

/**
 * The answer of a server to a request for a file, 404 without a file.
 *
 * Written by hand: PDF.js compares with the Uint8Array of the page, and a
 * Response of Node in jsdom gives another one.
 */
function respond(bytes, url) {
  const parts = bytes ? [bytes.slice()] : [];
  return {
    status: bytes ? 200 : 404,
    url: String(url),
    headers: new Headers(bytes ? { 'Content-Length': String(bytes.length) } : {}),
    body: {
      getReader: () => ({
        read: async () => (parts.length ? { value: parts.shift(), done: false } : { value: undefined, done: true }),
        cancel: async () => {},
      }),
    },
  };
}

/** A drawing surface that accepts every call and keeps nothing. */
function makeContext(canvas) {
  const matrix = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, invertSelf: () => matrix };
  return new Proxy({ canvas, getTransform: () => matrix }, {
    get: (target, name) => (name in target ? target[name] : () => undefined),
    set: (target, name, value) => { target[name] = value; return true; },
  });
}

describe('PDF widgets with the real PDF.js', () => {
  let container;
  let renderer;
  let widgets;

  beforeAll(async () => {
    const files = { '/two-pages.pdf': makePdf(2) };

    // A copy, as a test can only watch the calls of an object that may be changed.
    window.pdfjsLib = { ...await import('pdfjs-dist/legacy/build/pdf.mjs') };
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.worker.min.mjs')).href;
    vi.stubGlobal('fetch', async (url) => respond(files[new URL(url).pathname], url));
    // Not HTMLCanvasElement.prototype: the shared setup gives that name to another class.
    vi.spyOn(Object.getPrototypeOf(document.createElement('canvas')), 'getContext')
      .mockImplementation(function () { return makeContext(this); });
  });

  afterAll(() => {
    delete window.pdfjsLib;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    widgets = [];
    container = document.createElement('div');
    document.body.appendChild(container);
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
    renderer._mediaFileUrl = (name) => `https://player.test/${name}`;
  });

  afterEach(() => {
    widgets.forEach((widget) => widget._pdfDestroy?.());
    renderer.cleanup();
    container.remove();
  });

  async function render(uri) {
    const widget = await renderer.renderPdf(
      { id: '1', type: 'pdf', duration: 60, options: { uri } },
      { width: 400, height: 400 }
    );
    widgets.push(widget);
    return widget;
  }

  it('draws the first page as large as the region allows', async () => {
    const widget = await render('two-pages.pdf');

    const canvas = widget.querySelector('canvas.pdf-page');
    expect(canvas).not.toBeNull();
    expect([canvas.width, canvas.height]).toEqual([400, 200]);
    expect(widget.textContent).toContain('Page 1 / 2');
  });

  it('closes the document when the widget is removed, and only once', async () => {
    const getDocument = vi.spyOn(window.pdfjsLib, 'getDocument');
    const widget = await render('two-pages.pdf');
    const loadingTask = getDocument.mock.results[0].value;
    getDocument.mockRestore();
    const destroy = vi.spyOn(loadingTask, 'destroy');

    expect(() => widget._pdfDestroy()).not.toThrow();
    widget._pdfDestroy();

    expect(destroy).toHaveBeenCalledTimes(1);
    expect(loadingTask.destroyed).toBe(true);
  });

  it('keeps PDF.js from decoding pictures with the ImageDecoder of the browser', async () => {
    // Without a graphics card, pictures decoded that way stay in memory: 500 MB
    // measured, too much for a player with 2 GB. No unit test can see the memory.
    const getDocument = vi.spyOn(window.pdfjsLib, 'getDocument');
    await render('two-pages.pdf');
    const [options] = getDocument.mock.calls[0];
    getDocument.mockRestore();

    expect(options.isImageDecoderSupported).toBe(false);
    // PDF.js says nothing about an option it does not know: notice a new name.
    expect(readFileSync(require.resolve('pdfjs-dist'), 'utf8')).toContain('src.isImageDecoderSupported');
  });

  it('leaves the region empty when the file cannot be read', async () => {
    const widget = await render('missing.pdf');

    expect(widget.textContent).toBe('');
    expect(widget.style.opacity).toBe('1');
  });
});
