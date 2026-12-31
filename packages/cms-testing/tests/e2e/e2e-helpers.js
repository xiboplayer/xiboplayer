// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Shared Playwright helpers for the CMS e2e specs.
 *
 * The player renders every XLF region as `<div class="renderer-lite-region">`
 * with an id that ends in the region's id (see @xiboplayer/renderer), and the
 * text of a widget in an iframe inside it. Specs create a layout through the CMS API, schedule it,
 * then wait until the running player shows it.
 */
import { expect } from '@playwright/test';

/**
 * What the player shows now: its status line, a notice that covers the screen,
 * and the text of each region that can be seen.
 *
 * @param {import('@playwright/test').Page} page
 * @returns {Promise<{ status?: string, notice?: string, regions: Record<string, string> }>}
 */
export function screenOf(page) {
  return page.evaluate(() => {
    const seen = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const textOf = (region) => [...region.querySelectorAll('iframe')].filter(seen)
      .map((frame) => frame.contentDocument?.body?.innerText.trim()).join(' ');
    const notice = document.querySelector('#player-notice');
    return {
      status: document.querySelector('#status')?.textContent.trim(),
      notice: notice && seen(notice) ? notice.innerText.replace(/\s+/g, ' ').trim() : undefined,
      regions: Object.fromEntries([...document.querySelectorAll('#player-container .renderer-lite-region')]
        .filter(seen).map((region) => [region.id.match(/\d+$/)[0], textOf(region)])),
    };
  });
}

/** Opens the player (baseURL comes from PLAYER_URL). */
export async function gotoPlayer(page, query = '') {
  await page.goto(`./${query}`, { waitUntil: 'domcontentloaded' });
}

/**
 * Makes a layout that shows one text, scheduled for the test display.
 *
 * @param {import('../../src/cms-test-helper.js').CmsTestHelper} helper
 * @param {string} text
 * @param {{ background: string, duration?: number, priority?: number }} options - duration in seconds
 * @returns {Promise<{ layoutId: number, texts: Record<string, string>, eventId: number }>}
 */
export async function scheduleText(helper, text, { background, duration = 60, priority = 0 }) {
  const { layoutId, regionId } = await helper.createSimpleLayout({
    name: `E2E ${text} ${Date.now()}`,
    widgetProps: {
      text: `<div style="background:${background};color:#fff;height:100vh;display:flex;align-items:center;justify-content:center;font-size:72px;">${text}</div>`,
      duration
    }
  });
  const campaignId = await helper.createCampaignWithLayouts(`E2E ${text} Campaign ${Date.now()}`, [layoutId]);
  const eventId = await helper.scheduleOnTestDisplay(campaignId, { priority });
  return { layoutId, texts: { [regionId]: text }, eventId };
}

/**
 * Wait until the player plays the layout and its texts can be read on the screen.
 * A change in the CMS arrives with the next collection, so the limit is generous.
 *
 * @param {import('@playwright/test').Page} page
 * @param {import('../../src/cms-test-helper.js').CmsTestHelper} helper
 * @param {{ layoutId: number, texts: Record<string, string> }} wanted - texts by region id
 * @param {number} [timeout]
 */
export async function expectOnScreen(page, helper, { layoutId, texts }, timeout = 120_000) {
  let screen;
  await expect.poll(async () => {
    screen = await screenOf(page);
    return screen.status === `Playing layout ${layoutId}` && !screen.notice
      && Object.entries(texts).every(([regionId, text]) => screen.regions[regionId]?.includes(text));
  }, { timeout }).toBe(true).catch(async () => {
    throw new Error([
      `The player does not show layout ${layoutId} with ${JSON.stringify(texts)} after ${timeout / 1000} s.`,
      `On the screen: ${JSON.stringify(screen)}`,
      `In the CMS: ${await helper.describeTestDisplay()}`,
    ].join('\n'));
  });
}
