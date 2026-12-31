import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  globalSetup: './tests/e2e/global-setup.js',
  timeout: 180000, // more than one expectOnScreen, which says what is wrong
  retries: 1,
  maxFailures: 2, // a player that shows nothing fails every test: stop before the job does
  workers: 1, // Serial — shared CMS state
  use: {
    // Player URL from env
    baseURL: process.env.PLAYER_URL || 'https://your-cms.example.com/player/pwa/',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    trace: 'retain-on-failure'
  },
  reporter: [
    ['html', { open: 'never' }],
    ['list']
  ]
});
