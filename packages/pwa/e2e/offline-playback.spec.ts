// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * From online to offline: once everything is stored, the CMS stops for good and
 * the player has to go on, with its media, and to come back from a reload.
 *
 * Nothing is mocked in the page: the service worker, the store and the renderer
 * are the real ones, and the CMS is a server of its own (cms-server.ts).
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'fs';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { tmpdir } from 'os';
import path from 'path';
import { startServer } from '../../proxy/src/index.js';
import { computeCmsId } from '../../utils/src/config.js';
import { PWA_DIST, startCms, type CmsServer } from './helpers/cms-server';

test.use({
  // No name outside this computer resolves: the player asks nobody but the CMS
  launchOptions: { args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost'] },
});

const configFor = (cmsUrl: string) => ({
  cmsUrl,
  cmsKey: 'test-key-offline',
  displayName: 'Offline Test Display',
  hardwareKey: 'test-hardware-key-offline',
  cmsId: computeCmsId(cmsUrl),
  transport: 'xmds',
});

/** A turn of the layout with the image: on the screen, and with its pixels. */
async function imageTurn(page: Page) {
  await page.waitForFunction(() =>
    [...document.querySelectorAll<HTMLImageElement>('#player-container img')].some((img) =>
      img.naturalWidth > 0 && img.checkVisibility({ opacityProperty: true, visibilityProperty: true })));
}

/** A turn of the layout with the video: on the screen, from its start to past 2 s. */
async function videoTurn(page: Page) {
  for (const [from, to] of [[0, 1], [2, 60]]) {
    await page.waitForFunction(([from, to]) =>
      [...document.querySelectorAll<HTMLVideoElement>('#player-container video')].some((video) =>
        video.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        && !video.paused && video.currentTime > from && video.currentTime < to), [from, to]);
  }
}

async function round(page: Page) {
  await imageTurn(page);
  await videoTurn(page);
}

async function newPlayer(context: BrowserContext, url: string): Promise<Page> {
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  await page.goto(url);
  return page;
}

async function playsOnWithoutCms(page: Page, cutNetwork: () => Promise<void>) {
  await test.step('online: a whole round', () => round(page));
  await test.step('cut the network', cutNetwork);
  await test.step('offline: two more rounds', async () => { await round(page); await round(page); });
  await test.step('offline: a whole round after a reload', async () => {
    await page.reload();
    await round(page);
  });
}

test.describe('Offline playback', () => {
  test.setTimeout(90_000);
  let cms: CmsServer;

  test.beforeEach(async () => { cms = await startCms(); });
  test.afterEach(() => cms.stop());

  test('the player with its local server plays on without the CMS', async ({ browser }) => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'xibo-offline-'));
    const { server }: { server: Server } = await startServer({
      port: 0, pwaPath: PWA_DIST, dataDir, pwaConfig: configFor(`http://localhost:${cms.port}`), relaxSslCerts: false,
    });
    const context = await browser.newContext({ serviceWorkers: 'allow' });
    try {
      const page = await newPlayer(context, `http://localhost:${(server.address() as AddressInfo).port}/player/`);
      await playsOnWithoutCms(page, () => cms.stop());
    } finally {
      await context.close();
      server.closeAllConnections();
      server.close();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('the player that the CMS serves plays on without the network', async ({ browser }) => {
    // Any name but localhost: the service worker keeps the files itself
    const origin = `http://cms.localhost:${cms.port}`;
    const config = configFor(origin);
    const context = await browser.newContext({
      serviceWorkers: 'allow',
      storageState: { cookies: [], origins: [{ origin, localStorage: [
        { name: 'xibo_global', value: JSON.stringify({ hardwareKey: config.hardwareKey }) },
        { name: `xibo_cms:${config.cmsId}`, value: JSON.stringify(config) },
        { name: 'xibo_active_cms', value: config.cmsId },
      ] }] },
    });
    try {
      const page = await newPlayer(context, `${origin}/player/`);
      await expect.poll(() => cms.requests, { timeout: 20_000 })
        .toEqual(expect.arrayContaining(['picture.png', 'clip.webm'].map((name) => `GET /player/api/v2/media/file/${name}`)));

      test.fail(true, 'The page reads layouts and media from /store/, which only the local server '
        + 'answers: with the service worker alone the files are fetched, but nothing is shown');
      page.setDefaultTimeout(10_000);
      await playsOnWithoutCms(page, async () => { await context.setOffline(true); await cms.stop(); });
    } finally {
      await context.close();
    }
  });
});
