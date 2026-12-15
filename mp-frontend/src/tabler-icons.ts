import { createRequire } from 'node:module'
import type { Plugin } from 'vite'

const namespace = '@tabler/icons-react/dynamic-imports'
const prefix = '\0' + namespace
const iconsPerPage = 384

function iconPages() {
  // Resolve the matching data package from icons-react itself, including with pnpm's isolated layout.
  const require = createRequire(import.meta.url)
  const fromTabler = createRequire(require.resolve('@tabler/icons-react/package.json'))
  const icons = new Map<string, unknown>()
  for (const style of ['outline', 'filled']) {
    const nodes = fromTabler('@tabler/icons/tabler-nodes-' + style + '.json') as Record<string, unknown>
    for (const [name, paths] of Object.entries(nodes)) icons.set(style === 'outline' ? name : name + '-filled', paths)
  }
  const names = [...icons.keys()].sort()
  const pages = []
  for (let i = 0; i < names.length; i += iconsPerPage) {
    const keys = names.slice(i, i + iconsPerPage)
    pages.push({ keys, paths: Object.fromEntries(keys.map(name => [name, icons.get(name)])) })
  }
  return pages
}

// The searchable name index is shared by previews and the picker. Each lazy module
// supplies adjacent glyphs together, avoiding thousands of individual icon imports.
export function tablerIcons(): Plugin {
  let pages: ReturnType<typeof iconPages> | undefined
  return {
    name: 'mp-crm-tabler',
    enforce: 'pre',
    resolveId(id) {
      if (id === namespace || id.startsWith(namespace + '/')) return '\0' + id
    },
    load(id) {
      if (id !== prefix && !id.startsWith(prefix + '/')) return
      pages ??= iconPages()
      if (id === prefix) {
        // Preserve the library loader contract while grouping adjacent names
        // into one request. Tools that use the package directly need no adapter.
        const entries = pages.map(({ keys }, index) =>
          `for (const name of ${JSON.stringify(keys)}) {
            loaders[name] = () => import("${namespace}/${index}").then(page => page.icon(name))
          }`)
        return 'const loaders = {}\n' + entries.join('\n') + '\nexport default loaders'
      }
      const page = pages[Number(id.slice(prefix.length + 1))]
      if (page) return `
        import { createReactComponent } from '@tabler/icons-react'
        const glyphs = ${JSON.stringify(page.paths)}
        export function icon(name) {
          const nodes = glyphs[name].map(([tag, props], index) => [tag, { ...props, key: String(index) }])
          const style = name.endsWith('-filled') ? 'filled' : 'outline'
          return { default: createReactComponent(style, name, name, nodes), __iconNode: nodes }
        }`
    },
  }
}
