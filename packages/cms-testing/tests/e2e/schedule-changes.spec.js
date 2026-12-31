/**
 * E2E Visual Test: Schedule Changes
 *
 * The whole way from the CMS to the screen:
 * 1. Schedule layout A → the player shows it
 * 2. Replace A by B in the schedule → the player shows B, without a reload
 */
import { test } from '@playwright/test';
import { createTestHelper } from '../../src/cms-test-helper.js';
import { expectOnScreen, gotoPlayer, scheduleText } from './e2e-helpers.js';

test.describe('Schedule Changes', () => {
  let helper;

  test.beforeAll(async () => {
    helper = createTestHelper();
    await helper.setup();
  });

  test.afterAll(async () => {
    await helper.teardown();
  });

  test('should show the scheduled layout, then the one that replaces it', async ({ page }) => {
    test.setTimeout(300000); // two waits of 2 min at most

    const a = await scheduleText(helper, 'SCHEDULE A', { background: '#1565C0' });
    await gotoPlayer(page);
    await expectOnScreen(page, helper, a);
    await page.screenshot({ path: 'test-results/schedule-change-before.png', fullPage: true });

    const b = await scheduleText(helper, 'SCHEDULE B', { background: '#FF6F00' });
    await helper.getApi().deleteSchedule(a.eventId);
    await expectOnScreen(page, helper, b);
    await page.screenshot({ path: 'test-results/schedule-change-after.png', fullPage: true });
  });
});
