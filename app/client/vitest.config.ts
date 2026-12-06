import { fileURLToPath, URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { defineConfig } from 'vitest/config';
import vue from '@vitejs/plugin-vue';
import { tablerIcons } from './build/tabler-icons.ts';
import ui from '@nuxt/ui/vite';
import { uiIcons } from './src/core/ui/nuxt-icons.ts';
import { displayVersion } from './build/app-version.ts';
const packageVersion = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;
export default defineConfig({
  define: {
    __MP_CRM_APP_VERSION__: JSON.stringify(displayVersion(packageVersion, { development: true })),
  },
  plugins: [
    vue(),
    tablerIcons(),
    ui({
      root: fileURLToPath(new URL('..', import.meta.url)),
      components: false,
      autoImport: false,
      colorMode: false,
      ui: { colors: { primary: 'neutral', neutral: 'zinc' }, icons: uiIcons },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@core': fileURLToPath(new URL('./src/core', import.meta.url)),
      '@platform': fileURLToPath(new URL('./src/platform', import.meta.url)),
      '@resources': fileURLToPath(new URL('../resources/client', import.meta.url)),
    },
  },
  test: {
    include: ['client/tests/unit/**/*.test.ts'],
    environment: 'node',
    // Let Happy DOM own browser storage in component tests.
    execArgv: ['--no-experimental-webstorage'],
    restoreMocks: true,
    // Each Vue worker loads the component compiler and a DOM for component suites.
    maxWorkers: Math.min(4, availableParallelism()),
  },
});
