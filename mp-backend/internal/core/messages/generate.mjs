import { readFileSync, readdirSync, writeFileSync } from 'node:fs'

const root = '../../../../mp-frontend/'
const modules = readFileSync(root + 'src/i18n.ts', 'utf8')
const signatures = {}
for (const locale of ['en', 'ru']) {
  const dir = root + 'resources/i18n/' + locale + '/'
  const entries = signatures[locale] = {}
  for (const file of readdirSync(dir).sort()) {
    const prefix = modules.includes('/' + locale + '/' + file + "'") ? '' : file.slice(0, -5) + '.'
    for (const [key, text] of Object.entries(JSON.parse(readFileSync(dir + file, 'utf8')))) {
      entries[prefix + key] = text.match(/\{\{[^{}]*\}\}|\{@?[a-zA-Z_][\w.-]*(?:\|[^{}]*)?\}/g)?.join('') ?? ''
    }
  }
}
writeFileSync('parameters.json', JSON.stringify(signatures, null, 2) + '\n')
