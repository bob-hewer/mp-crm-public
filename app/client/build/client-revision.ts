import { randomUUID } from 'node:crypto';
import { normalizePath, type Plugin } from 'vite';

/** Stamp the HTML and its companion resource in the same build. */
export function clientRevision(): Plugin {
  let revision = randomUUID();
  return {
    name: 'mp-crm-client-revision',
    // Vite already updates or reloads the page when HMR is enabled.
    apply: (config, { command }) => command === 'build' || config.server?.hmr === false,
    transformIndexHtml() {
      return [
        { tag: 'meta', attrs: { name: 'mp-crm-revision', content: revision }, injectTo: 'head' },
      ];
    },
    configureServer(server) {
      server.watcher.on('all', (event, file) => {
        if (
          ['add', 'change', 'unlink'].includes(event) &&
          /\/(?:client\/(?:src|public)\/|client\/index\.html$|resources\/client\/|modules\/[^/]+\/client\/)/.test(
            normalizePath(file),
          )
        ) {
          revision = randomUUID();
        }
      });
      server.middlewares.use('/client-revision.json', (_req, res) => {
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ revision }));
      });
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'client-revision.json',
        source: JSON.stringify({ revision }),
      });
    },
  };
}
