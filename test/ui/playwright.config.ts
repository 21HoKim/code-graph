import { defineConfig } from '@playwright/test';
import { BROWSER } from './demo.mjs';

// Browser tests of the circuit view. The page under test is out/demo.html (or CODE_GRAPH_DEMO), built by
// `npm run demo` at the repository root.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.ts',
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  // a failure must be real: one retry on CI, and the run says when a test only passed the second time
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [['list'], ['html', { open: 'never', outputFolder: 'report' }]] : 'list',
  outputDir: 'results',
  use: {
    browserName: 'chromium',
    launchOptions: BROWSER,
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});
