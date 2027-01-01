import { randomUUID } from 'node:crypto'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'
import pkg from './package.json' with { type: 'json' }
import { tablerIcons } from './src/tabler-icons.js'

// The HTML and its companion file are published together, including when
// two different builds share a release version. HMR owns edits in dev.
function clientRevision(): Plugin {
  const revision = randomUUID()
  const stamp = JSON.stringify({ revision, version: pkg.version })
  const fileName = 'client-revision.json'
  return {
    name: 'mp-crm-client-revision',
    transformIndexHtml(_html, { filename }) {
      if (!filename.endsWith('/index.html')) return
      return [{ tag: 'meta', attrs: { name: 'mp-crm-revision', content: revision }, injectTo: 'head' }]
    },
    configureServer(server) {
      server.middlewares.use('/' + fileName, (_req, res) => {
        res.setHeader('Cache-Control', 'no-store')
        res.setHeader('Content-Type', 'application/json')
        res.end(stamp)
      })
    },
    generateBundle() {
      this.emitFile({ type: 'asset', fileName, source: stamp })
    },
  }
}

export default defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [react(), tailwindcss(), clientRevision(), tablerIcons()],
  server: { port: 3201, strictPort: true },
})
