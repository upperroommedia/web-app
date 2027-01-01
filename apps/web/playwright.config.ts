import { defineConfig, devices } from '@playwright/test';

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';

export default defineConfig({
  testDir: './tests',
  // Needs its own build and seed: see playwright.continuity.config.ts.
  testIgnore: '**/continuity/**',
  // Functional scenarios include fresh-context setup and browser execution.
  // Keep individual readiness/assertion deadlines independently bounded below.
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },
  use: {
    baseURL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'mobile-chrome',
      use: { ...devices['Pixel 5'] },
    },
    ...(process.env.PLAYWRIGHT_IPHONE_SAFARI === '1'
      ? [{ name: 'iphone-safari', use: { ...devices['iPhone 13'] } }]
      : []),
  ],
});
