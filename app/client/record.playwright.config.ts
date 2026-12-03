import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: [
    'record-layout.spec.ts',
    'related-display-fields.spec.ts',
    'record-summary-spacing.spec.ts',
    'compact-card-scroll.spec.ts',
    'kanban-viewport.spec.ts',
    'table-column-drag.spec.ts',
    'table-viewport.spec.ts',
  ],
  workers: 1,
  retries: 0,
  reporter: 'list',
  outputDir: './.reports/record-layout-artifacts',
  use: {
    channel: process.env['MP_CRM_BROWSER_CHANNEL'],
    launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] },
    trace: 'off',
    video: 'off',
    screenshot: 'only-on-failure',
  },
});
