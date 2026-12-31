// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2024-2026 Pau Aliagas <linuxnow@gmail.com>
/**
 * Setup screen tests -- verifies the player shows setup when unconfigured.
 *
 * Note: the test proxy server injects config into every page. These tests either
 * navigate directly to setup.html or start a server that has no config.
 */
import { test, expect } from '@playwright/test';
import { startPlayer } from './helpers/player-server';

test.describe('Setup screen', () => {
  test('redirects to setup.html when no config is present', async ({ page }) => {
    const player = await startPlayer();
    try {
      await page.goto(player.url);
      await expect(page).toHaveURL(/\/setup\.html/);
    } finally {
      player.stop();
    }
  });

  test('setup page shows CMS URL and CMS Key fields', async ({ page }) => {
    await page.goto('/player/setup.html');

    await expect(page.locator('#cms-url')).toBeVisible();
    await expect(page.locator('#cms-key')).toBeVisible();
    await expect(page.locator('#display-name')).toBeVisible();
  });

  test('setup page has xiboplayer branding', async ({ page }) => {
    await page.goto('/player/setup.html');

    await expect(page).toHaveTitle(/xiboplayer Setup/);
  });
});
