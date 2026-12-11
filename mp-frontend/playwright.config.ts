import { defineConfig } from '@playwright/test'

const externalURL = process.env.PLAYWRIGHT_BASE_URL
const localURL = 'http://127.0.0.1:4173'

export default defineConfig({
  testDir: './e2e',
  use: { baseURL: externalURL || localURL, browserName: 'chromium' },
  webServer: externalURL ? undefined : {
    command: 'node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4173 --strictPort',
    url: localURL,
  },
})
