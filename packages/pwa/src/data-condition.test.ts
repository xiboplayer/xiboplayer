// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Items with a data condition, with the real data client and renderer: from the
 * answer of the server to the item on screen.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DatasourceClient } from '@xiboplayer/datasource';
import { RendererLite } from '@xiboplayer/renderer';

const item = (id: string, match: string) => `<media id="${id}" type="image" duration="10" fileId="1" useDuration="1"><options>
  <uri>${id}.png</uri><xpDatasource>https://rooms.example/7</xpDatasource>
  <xpJsonpath>$.current_status</xpJsonpath><xpMatch>${match}</xpMatch></options></media>`;
const XLF = `<layout width="100" height="100" duration="3600" bgcolor="#000000">
  <region id="door" width="100" height="100" top="0" left="0">${item('red', 'busy')}${item('green', 'free')}</region></layout>`;

let server: () => Promise<any>;
let client: DatasourceClient;
let renderer: RendererLite;
let container: HTMLElement;

const answer = (status: string) => async () =>
  new Response(JSON.stringify({ current_status: status }), { headers: { 'content-type': 'application/json' } });
const shown = () => [...container.querySelectorAll<HTMLImageElement>('img.renderer-lite-widget')]
  .filter((el) => el.style.visibility === 'visible' && el.style.opacity !== '0')
  .map((el) => /(red|green)\.png/.exec(el.src)?.[1]);

beforeEach(() => {
  vi.useFakeTimers();
  container = document.body.appendChild(document.createElement('div'));
  client = new DatasourceClient({ fetchImpl: () => server(), storage: null });
  renderer = new RendererLite({ cmsUrl: 'https://cms.example', hardwareKey: 'k' }, container);
  renderer.setDatasourceClient(client);
});

afterEach(() => {
  renderer.cleanup();
  client.stop();
  container.remove();
  vi.useRealTimers();
});

it('follows the data, and keeps the last value without network', async () => {
  server = answer('free');
  await renderer.renderLayout(XLF, 1);
  await vi.advanceTimersByTimeAsync(100);
  expect(shown()).toEqual(['green']);

  server = answer('busy');
  await vi.advanceTimersByTimeAsync(30_000);
  expect(shown()).toEqual(['red']);

  server = async () => { throw new Error('offline'); };
  await vi.advanceTimersByTimeAsync(300_000);
  expect(shown()).toEqual(['red']);
});

it('is never empty when the first answer does not come', async () => {
  server = async () => { throw new Error('offline'); };
  await renderer.renderLayout(XLF, 1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(shown()).toHaveLength(1);
});
