import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'happy-dom',
    // Resolve rrule's named exports through Vite as in the browser. Node loads its UMD build.
    server: { deps: { inline: ['@fullcalendar/rrule', 'rrule'] } },
    include: ['src/**/*.test.{ts,tsx}'],
    setupFiles: ['./src/test-setup.ts'],
  },
})
