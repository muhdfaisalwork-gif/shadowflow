import fs from 'node:fs';
import { defineConfig, devices } from '@playwright/test';

const noProxy = [process.env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',');
process.env.NO_PROXY = noProxy;
process.env.no_proxy = noProxy;

const systemChromePath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const browserChannel =
  process.env.PLAYWRIGHT_CHANNEL || (!process.env.CI && fs.existsSync(systemChromePath) ? 'chrome' : undefined);
const hasLocalFfmpeg = fs.existsSync(
  `${process.env.LOCALAPPDATA || ''}\\ms-playwright\\ffmpeg-1013\\ffmpeg-win64.exe`
);

export default defineConfig({
  testDir: './e2e/specs',
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 1,
  workers: process.env.CI ? 1 : 2,
  timeout: 45_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [
    ['list'],
    ['html', { open: 'never', outputFolder: 'playwright-report' }],
  ],
  use: {
    baseURL: 'http://localhost:8080',
    ...(browserChannel ? { channel: browserChannel } : {}),
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: process.env.CI || hasLocalFfmpeg ? 'retain-on-failure' : 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
      testIgnore: /09-responsive-a11y\.spec\.ts/,
    },
    {
      name: 'mobile',
      use: { ...devices['Pixel 7'] },
      testMatch: /09-responsive-a11y\.spec\.ts/,
    },
  ],
  webServer: [
    {
      command: 'node ./node_modules/wrangler/bin/wrangler.js dev --local --port 8787',
      cwd: './worker',
      url: 'http://127.0.0.1:8787/api/health',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: {
        ...process.env,
        NO_PROXY: noProxy,
        no_proxy: noProxy,
      },
    },
    {
      command: 'npm run dev',
      url: 'http://localhost:8080',
      reuseExistingServer: !process.env.CI,
      timeout: 60_000,
      env: {
        ...process.env,
        NO_PROXY: noProxy,
        no_proxy: noProxy,
      },
    },
  ],
});
