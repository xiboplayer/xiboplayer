/**
 * E2E Visual Test: Priority Scheduling
 *
 * Creates two overlapping schedules with different priorities.
 * Verifies the high-priority schedule wins.
 */
import { test, expect } from '@playwright/test';
import { createTestHelper } from '../../src/cms-test-helper.js';
import { expectOnScreen, gotoPlayer, scheduleText } from './e2e-helpers.js';

test.describe('Priority Scheduling', () => {
  let helper;

  test.beforeAll(async () => {
    helper = createTestHelper();
    await helper.setup();
  });

  test.afterAll(async () => {
    await helper.teardown();
  });

  test('should display high priority layout over low priority', async ({ page }) => {
    const started = []; // ids of the layouts, as the player's log names them
    page.on('console', (message) => {
      if (!message.text().includes('Layout started:')) return;
      started.push(Number(message.text().match(/Layout started: (\d+)/)?.[1]));
    });

    const low = await scheduleText(helper, 'LOW PRIORITY', { background: '#F44336', duration: 10 });
    const high = await scheduleText(helper, 'HIGH PRIORITY', { background: '#4CAF50', duration: 10, priority: 10 });

    await gotoPlayer(page, '?logLevel=INFO');
    await expectOnScreen(page, helper, high);
    await page.screenshot({ path: 'test-results/priority.png', fullPage: true });

    // Two events of one priority take turns, so the second start of the high one decides
    await expect.poll(() => started.filter((id) => id === high.layoutId).length, { timeout: 60_000 })
      .toBeGreaterThan(1);
    expect(started).not.toContain(low.layoutId);
  });
});
