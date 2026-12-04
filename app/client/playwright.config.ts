import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

const fixtureOrigin = process.env['MP_CRM_BROWSER_FIXTURE_ORIGIN'];
const reports = process.env['MP_CRM_BROWSER_REPORT_DIR'] ?? '.reports';
export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: false,
  // Fixture files own isolated browser contexts. Live tests share an installation.
  workers: fixtureOrigin ? Math.min(4, availableParallelism()) : 1,
  retries: 0,
  timeout: 90_000,
  reporter: [['list'], ['json', { outputFile: join(reports, 'browser-results.json') }]],
  outputDir: join(reports, 'browser-artifacts'),
  use: {
    baseURL: fixtureOrigin ?? 'http://127.0.0.1:3200',
    actionTimeout: 15_000,
    navigationTimeout: 45_000,
    trace: 'retain-on-failure',
  },
});
