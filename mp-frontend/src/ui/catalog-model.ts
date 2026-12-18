export type CatalogOption = {
  key: string
  label: string
  labels?: { ru?: string; en?: string }
  color?: string
  icon?: string
  description?: string
  active?: boolean
  id?: string
  order?: number
}

export type CatalogValue = { name: string; key: string; options: CatalogOption[] }
export function legacyPriority(option: CatalogOption) {
  return option.active === false && (option.key === 'low' || option.key === 'urgent')
}

export type CatalogRow = { rowId: string; fixed: boolean; option: CatalogOption }
export type LabelLanguage = 'en' | 'ru'
export const catalogKey = /^[a-z][a-zA-Z0-9_]{0,127}$/
export const optionKey = /^[A-Za-z][A-Za-z0-9_-]{0,62}$/

// Keep the generated English caption out of the stored translations. A
// translator can override it later without changing the technical key.
export function englishOptionName(key: string) {
  const words = key.replace(/[_-]+/g, ' ')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .trim().toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function tagLabel(option: Pick<CatalogOption, 'label' | 'labels'>, locale: string) {
  return (locale === 'ru' || locale === 'en' ? option.labels?.[locale] : undefined) || option.label
}

export function optionLabel(option: Pick<CatalogOption, 'key' | 'label' | 'labels'>, locale: string) {
  if (locale === 'en') {
    if (option.labels?.en) return option.labels.en
    if (option.labels?.ru || option.key === option.label) return englishOptionName(option.key)
  }
  return locale === 'ru' && option.labels?.ru || option.label
}

export function cleanOption(option: CatalogOption, order: number) {
  const next = { ...option, key: option.key.trim(), label: option.label.trim() }
  if (next.order !== undefined) next.order = order
  if (option.labels) next.labels = Object.fromEntries(Object.entries(option.labels).map(([locale, name]) => [locale, name.trim()]))
  return next
}

// Assign errors to stable row IDs so that reordering does not change validation.
export function optionIssues(rows: CatalogRow[], tags: boolean) {
  const keys = new Map<string, string>()
  const names = new Map<string, string>()
  const issues = new Map<string, string>()
  function unique(index: Map<string, string>, name: string, id: string, issue: string) {
    const previous = index.get(name)
    if (previous && previous !== id) {
      issues.set(previous, issue)
      issues.set(id, issue)
    }
    index.set(name, id)
  }
  for (const { option, fixed, rowId } of rows) {
    const key = option.key.trim()
    if (!fixed && (key || !tags) && !optionKey.test(key)) issues.set(rowId, 'optionKeyHint')
    if (key) unique(keys, key, rowId, 'duplicateOption')
    for (const text of [option.label, option.labels?.en, option.labels?.ru]) {
      if (text === undefined) continue
      const label = text.trim()
      if (!label || label.includes('\0') || Array.from(label).length > (tags ? 128 : 120)) {
        issues.set(rowId, tags ? 'tagLabelHint' : 'optionLabelHint')
        continue
      }
      if (tags) unique(names, label.toLowerCase(), rowId, 'duplicateTag')
    }
  }
  return issues
}
