import { interfaceMessages } from '../i18n'
import { factoryCaptions } from './schema'
import { validateCatalog } from '../message-ref'
import { fieldCaption, objectValue, setting, withFieldTranslation, withTranslation, type Manager, type Settings } from './builder-model'

export type Category = 'objects' | 'interface' | 'components'
export type Row = {
  id: string; section: string; category: Category; key: string; factory: string; value: string
  object?: string; field?: boolean; readonly?: boolean
}

type Messages = Record<string, string>
const files = import.meta.glob<Messages>('../../resources/i18n/{en,ru}/*.json', { eager: true, import: 'default' })

export function inventory(data: Manager, locale: string) {
  const rows: Row[] = []
  const objects: Record<string, Settings> = {}
  const aliases = new Map<string, { section: string; key: string }[]>()
  for (const item of data.objects) {
    const property = setting(item, 'translations')
    if (!item.open || setting(item, 'archived')?.value) continue
    if (item.instance === false) {
      const keys = factoryCaptions(item.key, locale, true)
      if (!keys) continue
      function alias(id: string | undefined, key: string) {
        if (id) aliases.set(id, [...aliases.get(id) ?? [], { section: item.key, key }])
      }
      alias(keys.label, 'label')
      alias(keys.pluralLabel, 'pluralLabel')
      for (const field of item.fields ?? []) if (field.open) alias(keys.field(field.key), field.key)
      continue
    }
    if (!property) continue
    const all = objects[item.key] = objectValue(property.value)
    const translations = objectValue(all[locale])
    function add(key: string, fallback: unknown, field = false) {
      const factory = typeof fallback === 'string' ? fallback : ''
      const current = (field ? objectValue(translations.fields) : translations)[key]
      rows.push({ category: 'objects', section: item.key, object: item.key, key, field,
        id: item.key + (field ? '.fields.' : '.') + key, readonly: !item.instance || !property?.editable,
        factory, value: typeof current === 'string' ? current : factory })
    }
    for (const key of ['label', 'pluralLabel']) if (setting(item, key)) add(key, setting(item, key)?.value)
    const base = { ...item, properties: item.properties?.filter(p => p !== property) }
    for (const field of item.fields ?? []) {
      if (field.open && setting(field, 'label') && !setting(field, 'archived')?.value && !setting(field, 'deleted')?.value)
        add(field.key, fieldCaption(base, field, locale), true)
    }
  }
  const factory: Messages = {}
  const overrides = data.messageOverrides?.[locale] ?? {}
  function catalog(entries: Messages, category: Category, prefix = '') {
    for (const [name, text] of Object.entries(entries)) {
      const id = prefix + name
      const parts = id.split('.')
      const key = parts.pop()!
      factory[id] = text
      const row = { id, section: parts.join('.') || category, category, key, factory: text, value: overrides[id] ?? text }
      const targets = aliases.get(id)
      if (targets) for (const target of targets) rows.push({ ...row, ...target, category: 'objects' })
      else rows.push(row)
    }
  }
  const ui = interfaceMessages[locale === 'ru' ? 'ru' : 'en']
  catalog(ui, 'interface')
  for (const [path, entries] of Object.entries(files)) {
    if (!path.includes('/' + locale + '/') || Object.keys(entries).every(key => Object.hasOwn(ui, key))) continue
    catalog(entries, 'components', path.split('/').at(-1)!.slice(0, -4))
  }
  return { rows, factory, objects, overrides, revision: data.revision, locale }
}

export function publication(source: ReturnType<typeof inventory>, edits: Messages) {
  const { factory, overrides, revision, locale } = source
  const messages = { ...overrides }
  const objects: Record<string, Settings> = {}
  const issues: Messages = {}
  for (const row of source.rows) {
    if (!Object.hasOwn(edits, row.id)) continue
    const text = edits[row.id]
    const reset = text === row.factory
    if (!reset && !text.trim()) issues[row.id] = 'empty'
    if (row.object) {
      const settings = { translations: objects[row.object] ?? source.objects[row.object] }
      const next = row.field ? withFieldTranslation(settings, locale, row.key, reset ? '' : text)
        : withTranslation(settings, locale, row.key, reset ? undefined : text)
      objects[row.object] = objectValue(next.translations)
    } else if (reset) delete messages[row.id]
    else messages[row.id] = text
  }
  if (Object.keys(edits).length) {
    const active = Object.fromEntries(Object.entries(messages).filter(([key]) => Object.hasOwn(factory, key)))
    Object.assign(issues, validateCatalog(factory, active))
  }
  return { issues, body: { revision, objects, locale, messages } }
}
