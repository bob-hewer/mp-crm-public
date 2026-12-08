import { fileURLToPath, URL } from 'node:url';
import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';
import vue from '@vitejs/plugin-vue';
import { tablerIcons } from './build/tabler-icons.ts';
import ui from '@nuxt/ui/vite';
import { uiIcons } from './src/core/ui/nuxt-icons.ts';
import { clientRevision } from './build/client-revision.ts';
import { displayVersion } from './build/app-version.ts';

const root = fileURLToPath(new URL('.', import.meta.url));
const workspace = fileURLToPath(new URL('..', import.meta.url));
const scrollableMenu = { slots: { viewport: 'app-menu-viewport' } };

function bundledFontNotice(): Plugin {
  return {
    name: 'mp-crm-bundled-font-notice',
    apply: 'build',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'licenses/OFL-CountryFlags.txt',
        source: readFileSync(
          new URL('../resources/client/fonts/OFL-CountryFlags.txt', import.meta.url),
        ),
      });
    },
  };
}

function tablerIconContract(): Plugin {
  return {
    name: 'mp-crm-tabler-icons',
    transform(code, id) {
      if (id !== 'virtual:nuxt-ui-app-config') return;
      const foreignIcons = [...new Set(code.match(/i-(?!tabler-)[a-z]+-[a-z0-9-]*/g) ?? [])];
      if (foreignIcons.length) {
        this.error(
          `Nuxt UI contains non-Tabler icons: ${foreignIcons.join(', ')}. Update uiIcons.`,
        );
      }
    },
  };
}

function clientHealth(): Plugin {
  return {
    name: 'mp-crm-client-health',
    configureServer(server) {
      server.middlewares.use('/__client_health', (_request, response) => {
        response.statusCode = 200;
        response.setHeader('content-type', 'application/json; charset=utf-8');
        response.end(JSON.stringify({ client: 'vue', mode: 'vite' }));
      });
    },
  };
}

export default defineConfig(({ command }) => ({
  root,
  envDir: root,
  define: {
    __MP_CRM_APP_VERSION__: JSON.stringify(
      displayVersion(
        (
          JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
            version: string;
          }
        ).version,
        {
          development: command !== 'build' || process.env['MP_CRM_RELEASE_BUILD'] !== '1',
        },
      ),
    ),
  },
  plugins: [
    vue(),
    tablerIcons(),
    bundledFontNotice(),
    clientHealth(),
    clientRevision(),
    tablerIconContract(),
    ui({
      root: workspace,
      components: false,
      autoImport: false,
      colorMode: false,
      icon: {
        clientBundle: {
          icons: Object.values(uiIcons),
          scan: {
            globInclude: [
              'client/src/**/*.{vue,ts}',
              'resources/client/**/*.json',
              'modules/**/*.{vue,ts,json}',
            ],
          },
        },
      },
      ui: {
        colors: { primary: 'neutral', neutral: 'zinc' },
        icons: uiIcons,
        dropdownMenu: scrollableMenu,
        contextMenu: scrollableMenu,
        select: scrollableMenu,
        selectMenu: scrollableMenu,
        inputMenu: scrollableMenu,
      },
    }),
  ],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
      '@core': fileURLToPath(new URL('./src/core', import.meta.url)),
      '@platform': fileURLToPath(new URL('./src/platform', import.meta.url)),
      '@resources': fileURLToPath(new URL('../resources/client', import.meta.url)),
    },
    dedupe: ['vue', 'vue-router', 'pinia', '@tanstack/vue-query', '@nuxt/ui'],
  },
  optimizeDeps: {
    include: ['@dizzy_yakov/vue-gantt', 'date-fns/locale/ru'],
    // The prebundle can separate wasm-bindgen's initializer from its imported glue.
    exclude: ['formualizer'],
  },
  server: {
    host: '0.0.0.0',
    port: 3200,
    strictPort: true,
    allowedHosts: process.env['MP_CRM_AUTH_WEB_ORIGIN']
      ? [new URL(process.env['MP_CRM_AUTH_WEB_ORIGIN']).hostname]
      : [],
    // Compose makes Vite's WebSocket available through the same public origin.
    hmr: process.env['MP_CRM_VITE_HMR'] === '1',
    watch: {
      // Polling can be enabled when bind-mounted edits do not emit inotify events.
      usePolling: process.env['MP_CRM_WATCH_POLLING'] === '1',
      interval: 300,
      // Infrastructure changes use the development reload command. A config restart can race
      // with a simultaneous source full-reload and leave the browser offline.
      ignored: [/[\\/]dist[\\/]/, /[\\/]\.reports[\\/]/, /[\\/]vite\.config\.ts$/],
    },
    fs: { allow: [workspace] },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    license: { fileName: 'licenses/client-dependencies.md' },
    sourcemap: true,
  },
}));
