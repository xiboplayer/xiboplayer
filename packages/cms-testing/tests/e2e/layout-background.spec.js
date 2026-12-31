/**
 * E2E Visual Test: Layout Background
 *
 * Creates a layout with a text widget on an orange background and verifies rendering.
 */
import { test, expect } from '@playwright/test';
import { createTestHelper } from '../../src/cms-test-helper.js';
import { expectOnScreen, gotoPlayer } from './e2e-helpers.js';

test.describe('Layout Background Rendering', () => {
  let helper;

  test.beforeAll(async () => {
    helper = createTestHelper();
    await helper.setup();
  });

  test.afterAll(async () => {
    await helper.teardown();
  });

  test('should render a layout with custom background color', async ({ page }) => {
    const { layoutId: parentId, draftId, regionId } = await helper.createSimpleLayout({
      name: `E2E Background ${Date.now()}`,
      widgetProps: { text: '<h1>Orange Background Test</h1>', duration: 30 },
      publish: false
    });
    await helper.getApi().editLayoutBackground(draftId, {
      backgroundColor: '#FF9800', backgroundzIndex: 0, resolutionId: helper.defaultResolutionId
    });
    await helper.publishLayout(parentId, draftId);

    const campaignId = await helper.createCampaignWithLayouts(
      `E2E BG Campaign ${Date.now()}`,
      [draftId]
    );

    await helper.scheduleOnTestDisplay(campaignId, { priority: 10 });

    await gotoPlayer(page);
    await expectOnScreen(page, helper, { layoutId: draftId, texts: { [regionId]: 'Orange Background Test' } });
    await expect(page.locator('#player-container')).toHaveCSS('background-color', 'rgb(255, 152, 0)');

    await page.screenshot({ path: 'test-results/layout-background.png', fullPage: true });
  });
});
