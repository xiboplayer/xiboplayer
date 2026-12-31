// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Starts a player on the port of PLAYER_URL and makes it a display of the CMS:
 * registered by its own page, authorised, in the group of the test displays.
 *
 * This needs CMS_KEY, the secret key of the CMS (scripts/cms-seed.sh exports it).
 * Without it the player has to be there: PLAYER_URL and TEST_DISPLAY_HARDWARE_KEY.
 */
import { chromium, expect } from '@playwright/test';
import { createTestHelper } from '../../src/cms-test-helper.js';
import { startPlayer } from '../../../pwa/e2e/helpers/player-server';
import { screenOf } from './e2e-helpers.js';

const HARDWARE_KEY = 'ci-test-player';
const DISPLAY_GROUP = process.env.TEST_DISPLAY_GROUP || 'CI Test Displays';
const COLLECT_INTERVAL = 60; // seconds; the player accepts no less

export default async function globalSetup() {
  const { CMS_URL, CMS_KEY, PLAYER_URL, TEST_DISPLAY_HARDWARE_KEY } = process.env;
  if (!CMS_KEY) {
    if (PLAYER_URL && TEST_DISPLAY_HARDWARE_KEY) return;
    throw new Error('No player to test: set CMS_KEY to start one, or PLAYER_URL and TEST_DISPLAY_HARDWARE_KEY of one that runs');
  }

  const port = Number(new URL(PLAYER_URL).port);
  const player = await startPlayer({
    cmsUrl: CMS_URL, cmsKey: CMS_KEY, hardwareKey: HARDWARE_KEY, displayName: 'CI Test Player',
    controls: { mouse: { statusBarOnHover: true } }, // the bar names the layout that plays
  }, port);
  try {
    const helper = createTestHelper();
    await helper.setup();
    const display = await register(player.url, helper.getApi());
    process.env.TEST_DISPLAY_HARDWARE_KEY = HARDWARE_KEY;
    process.env.TEST_DISPLAY_GROUP_ID = String(await makeReady(display, helper.getApi()));
  } catch (error) {
    player.stop();
    throw error;
  }
  return () => player.stop();
}

/** Opens the player until the CMS lists it. */
async function register(url, api) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url);
    let display;
    await expect.poll(async () => (display = await api.findDisplay(HARDWARE_KEY)), { timeout: 60_000 })
      .toBeTruthy()
      .catch(async () => {
        throw new Error(`The CMS has no display ${HARDWARE_KEY} after 60 s. The player shows ${JSON.stringify(await screenOf(page))}`);
      });
    return display;
  } finally {
    await browser.close();
  }
}

/** Authorises the display, makes it collect often and puts it in the group. Returns the group's id. */
async function makeReady({ displayId, display, defaultLayoutId }, api) {
  await api.editDisplay(displayId, {
    display, defaultLayoutId, license: HARDWARE_KEY, licensed: 1, incSchedule: 0, emailAlert: 0,
    collectInterval: COLLECT_INTERVAL,
  });

  const group = (await api.listDisplayGroups({ displayGroup: DISPLAY_GROUP })).find((g) => g.displayGroup === DISPLAY_GROUP);
  if (!group) throw new Error(`The CMS has no display group '${DISPLAY_GROUP}': run scripts/cms-seed.sh`);
  await api.assignDisplayToGroup(group.displayGroupId, displayId);
  return group.displayGroupId;
}
