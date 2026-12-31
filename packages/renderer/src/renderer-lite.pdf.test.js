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

describe('What people see of a PDF whose pages take time to draw', () => {
  const REGION = { width: 400, height: 400 };
  let container;
  let renderer;
  let widget;
  let drawTime; // ms for each page
  let surfaces; // canvas -> what is on it
  let seen; // [ms since the start, picture] at every change of the canvas on the screen
  let start;
  let cleanedUp;
  let broken; // number of a page that cannot be drawn
  let slow; // number of a page that takes 11 s, once

  const picture = () => surfaces.get(widget.querySelector('canvas.pdf-page')) ?? 'empty';

  function put(canvas, content) {
    surfaces.set(canvas, content);
    if (widget && canvas === widget.querySelector('canvas.pdf-page') && seen.at(-1)?.[1] !== content) {
      seen.push([Math.round(performance.now() - start), content]);
    }
  }

  function makePage(number) {
    return {
      getViewport: ({ scale }) => ({ width: 200 * scale, height: 100 * scale }),
      cleanup: () => { cleanedUp.push(number); },
      // As PDF.js does: one drawing at a time on a canvas, white first and the photograph last.
      render: ({ canvasContext: { canvas } }) => {
        if (canvas.busy) throw new Error('Cannot use the same canvas during multiple render() operations.');
        canvas.busy = true;
        put(canvas, 'white');
        let cancel;
        const promise = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            canvas.busy = false;
            if (number === broken) return reject(new Error('Bad picture'));
            put(canvas, `page ${number}`);
            resolve();
          }, number === slow ? 11_000 : drawTime);
          if (number === slow) slow = 0;
          cancel = () => {
            clearTimeout(timer);
            canvas.busy = false;
            reject(new Error('Rendering cancelled'));
          };
        });
        return { promise, cancel };
      },
    };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    drawTime = 400;
    surfaces = new Map();
    seen = [];
    cleanedUp = [];
    broken = 0;
    slow = 0;
    widget = null;
    window.pdfjsLib = {
      getDocument: () => ({
        promise: Promise.resolve({ numPages: 4, getPage: async (number) => makePage(number) }),
        destroy: async () => {},
      }),
    };
    vi.spyOn(Object.getPrototypeOf(document.createElement('canvas')), 'getContext')
      .mockImplementation(function () {
        return {
          canvas: this,
          clearRect: () => put(this, 'empty'),
          drawImage: (from) => put(this, surfaces.get(from)),
        };
      });
    container = document.createElement('div');
    document.body.appendChild(container);
    renderer = new RendererLite({ cmsUrl: 'https://test.com', hardwareKey: 'k' }, container, { fileIdToSaveAs: new Map() });
  });

  afterEach(() => {
    widget?._pdfDestroy?.();
    renderer.cleanup();
    container.remove();
    delete window.pdfjsLib;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Make the widget ahead of its turn, as the player does, then put it on the screen. */
  async function show(duration = 20) {
    const made = renderer.renderPdf({ id: '1', type: 'pdf', duration, options: { uri: 'a.pdf' } }, REGION);
    await vi.advanceTimersByTimeAsync(3000);
    widget = await made;
    resume();
  }

  function resume() {
    start = performance.now();
    seen = [[0, picture()]];
    widget._pdfResume();
  }

  /** What was seen, to 10 ms, without the changes that nobody can see as they last no time. */
  const visible = () => seen
    .filter(([time], i) => seen[i + 1]?.[0] !== time)
    .map(([time, content]) => [Math.round(time / 10) * 10, content]);

  it('goes from page to page without white, each page for the same time', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(19_900);

    expect(visible()).toEqual([[0, 'page 1'], [5000, 'page 2'], [10_000, 'page 3'], [15_000, 'page 4']]);
  });

  it('starts again with page 1 at once', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(19_900);
    widget._pdfCleanup();
    resume();
    await vi.advanceTimersByTimeAsync(5100);

    expect(visible()).toEqual([[0, 'page 1'], [5000, 'page 2']]);
  });

  it('does not show the page of last time when it was stopped half-way', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(5100); // Page 2 on the screen, page 3 half drawn
    widget._pdfCleanup();
    await vi.advanceTimersByTimeAsync(60_000);
    resume();
    await vi.advanceTimersByTimeAsync(5100);

    expect(visible()).toEqual([[0, 'empty'], [400, 'page 1'], [5000, 'page 2']]);
  });

  it('draws the first page to its end when the layout ends before it is ready', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(5100);
    widget._pdfCleanup();
    resume();
    await vi.advanceTimersByTimeAsync(100);
    widget._pdfCleanup(true);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(visible()).toEqual([[0, 'empty'], [400, 'page 1']]);
  });

  it('keeps the page on the screen when the layout ends', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(5100);
    widget._pdfCleanup(true);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(visible().at(-1)).toEqual([5000, 'page 2']);
  });

  it('shows whole pages on a computer that draws slower than the pages change', async () => {
    drawTime = 1500;
    await show(4); // One second for each page
    await vi.advanceTimersByTimeAsync(7000);

    expect(visible()).toEqual([[0, 'page 1'], [1500, 'page 2'], [3000, 'page 3'], [4500, 'page 4'], [6000, 'page 1']]);
  });

  it('goes back to the times of the pages after one that took too long', async () => {
    await show();
    slow = 2;
    widget._pdfCleanup();
    resume();
    await vi.advanceTimersByTimeAsync(19_900);

    expect(visible()).toEqual([[0, 'page 1'], [11_000, 'page 2'], [11_400, 'page 3'], [15_000, 'page 4']]);
  });

  it('does not go back to page 1 in the last moment of the layout', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(19_000);
    vi.spyOn(renderer, '_isTimeOver').mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(visible().at(-1)).toEqual([15_000, 'page 4']);
  });

  it('keeps the page before when a page cannot be drawn, and says so', async () => {
    broken = 3;
    const report = vi.spyOn(renderer, '_reportWidgetError').mockImplementation(() => {});
    await show();
    await vi.advanceTimersByTimeAsync(19_900);

    expect(visible()).toEqual([[0, 'page 1'], [5000, 'page 2'], [15_000, 'page 4']]);
    expect(report).toHaveBeenCalledTimes(1);
  });

  it('gives back the memory of every page drawn', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(10_500);

    expect([...new Set(cleanedUp)]).toEqual([1, 2, 3, 4]);
  });

  it('does nothing more after it was removed', async () => {
    await show();
    await vi.advanceTimersByTimeAsync(10_100); // Page 4 half drawn
    widget._pdfDestroy();
    seen = [];
    await vi.advanceTimersByTimeAsync(60_000);

    expect(seen).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(widget.querySelector('canvas.pdf-page').width).toBe(0);
  });
});
