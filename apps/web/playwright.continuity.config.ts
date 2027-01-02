import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { defineConfig, devices, type Project } from '@playwright/test';

const desktop = { viewport: { width: 1280, height: 800 } };

// CI gives each part its own machine, because the emulators and the preview use fixed ports.
// Every spec and device belongs to exactly one part; a new spec joins `rest`.
const PARTS = ['cards', 'recovery', 'phone-lists', 'desktop-lists', 'rest'];
const partOf = (spec: string, project: string) => {
  if (spec === 'card-layout.spec.ts') return 'cards';
  if (spec === 'recovery.spec.ts') return 'recovery';
  if (spec === 'continuity.spec.ts') return project.startsWith('iphone') ? 'phone-lists' : 'desktop-lists';
  return spec === 'artwork.spec.ts' ? 'desktop-lists' : 'rest';
};
const part = process.env.CONTINUITY_PART;
if (part && !PARTS.includes(part)) throw new Error(`Unknown continuity part: ${part}`);
const specs = readdirSync(join(__dirname, 'tests/continuity')).filter((name) => name.endsWith('.spec.ts'));

const projects: Project[] = [
  { name: 'iphone-webkit-dark', use: { ...devices['iPhone 15'], colorScheme: 'dark' } },
  { name: 'iphone-webkit-light', use: { ...devices['iPhone 15'], colorScheme: 'light' } },
  { name: 'desktop-webkit-dark', use: { ...devices['Desktop Safari'], ...desktop, colorScheme: 'dark' } },
  { name: 'desktop-chromium-light', use: { ...devices['Desktop Chrome'], ...desktop, colorScheme: 'light' } },
];

/** Frame-by-frame checks that loaded lists stay put. Run with `pnpm run test:continuity`. */
export default defineConfig({
  testDir: './tests/continuity',
  globalSetup: './tests/continuity/seed.ts',
  outputDir: './.tmp/continuity/results',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  workers: 1,
  forbidOnly: !!process.env.CI,
  // A retry would hide a real flash. Tracing adds work to the frames being measured.
  retries: 0,
  reporter: 'list',
  use: { baseURL: 'http://127.0.0.1:3004', trace: 'off', screenshot: 'only-on-failure' },
  webServer: {
    command:
      'pnpm exec vite build --config tests/continuity/vite.config.mts && pnpm exec vite preview --config tests/continuity/vite.config.mts --host 127.0.0.1 --port 3004 --strictPort',
    url: 'http://127.0.0.1:3004/login',
    timeout: 120_000,
  },
  projects: projects.map((project) => ({
    ...project,
    testMatch: specs.filter((spec) => !part || partOf(spec, project.name!) === part).map((spec) => `**/${spec}`),
  })),
});
