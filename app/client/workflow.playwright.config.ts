import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests/e2e',
  testMatch: 'workflow-editor.spec.ts',
  workers: 1,
  reporter: 'list',
  outputDir: './.reports/workflow-artifacts',
  use: {
    channel: process.env['MP_CRM_BROWSER_CHANNEL'],
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
