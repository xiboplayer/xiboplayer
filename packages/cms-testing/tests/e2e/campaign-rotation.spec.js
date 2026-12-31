/**
 * E2E Visual Test: Campaign Rotation
 *
 * Creates a campaign with 3 different layouts and verifies the player
 * shows them one after the other, and starts over.
 */
import { test } from '@playwright/test';
import { createTestHelper } from '../../src/cms-test-helper.js';
import { expectOnScreen, gotoPlayer } from './e2e-helpers.js';

test.describe('Campaign Layout Rotation', () => {
  let helper;

  test.beforeAll(async () => {
    helper = createTestHelper();
    await helper.setup();
  });

  test.afterAll(async () => {
    await helper.teardown();
  });

  test('should cycle through multiple layouts in a campaign', async ({ page }) => {
    test.setTimeout(180000); // 3 min — need time for rotation

    const layouts = [];
    const colors = ['#E91E63', '#9C27B0', '#3F51B5'];

    for (let i = 0; i < 3; i++) {
      const result = await helper.createSimpleLayout({
        name: `E2E Rotation ${i + 1} ${Date.now()}`,
        widgetProps: {
          text: `<div style="background:${colors[i]};color:#fff;height:100vh;display:flex;align-items:center;justify-content:center;font-size:120px;">${i + 1}</div>`,
          duration: 10
        }
      });
      layouts.push(result);
    }

    const campaignId = await helper.createCampaignWithLayouts(
      `E2E Rotation Campaign ${Date.now()}`,
      layouts.map(l => l.layoutId)
    );

    await helper.scheduleOnTestDisplay(campaignId, { priority: 10 });

    await gotoPlayer(page);
    for (const i of [0, 1, 2, 0]) { // the first one again: the campaign starts over
      const { layoutId, regionId } = layouts[i];
      await expectOnScreen(page, helper, { layoutId, texts: { [regionId]: `${i + 1}` } });
      await page.screenshot({ path: `test-results/rotation-${i + 1}.png`, fullPage: true });
    }
  });
});
