import { defineConfig } from '@playwright/test';
export default defineConfig({
    testDir: './tests/e2e', fullyParallel: false, workers: 1, retries: 0,
    reporter: [['list'], ['json', { outputFile: './client/.reports/browser-results.json' }]],
    outputDir: './client/.reports/browser-artifacts',
    use: { baseURL: 'http://127.0.0.1:3200', trace: 'off', video: 'off', screenshot: 'off' },
});
