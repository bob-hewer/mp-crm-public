/** Run Vite's configuration hooks to materialize Nuxt UI themes before vue-tsc. */
import { resolveConfig } from 'vite';
import { fileURLToPath } from 'node:url';
await resolveConfig({ configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)) }, 'build');
console.info('Nuxt UI Vue theme/type resources prepared by the official Vite plugin');
