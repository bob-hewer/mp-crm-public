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
export type CatalogRow = { rowId: string; fixed: boolean; option: CatalogOption }
export type LabelLanguage = 'base' | 'en' | 'ru'
export const catalogKey = /^[a-z][a-zA-Z0-9_]{0,127}$/
export const optionKey = /^[a-z][a-z0-9_]{0,62}$/

export function optionLabel(option: Pick<CatalogOption, 'label' | 'labels'>, locale: string) {
  return (locale === 'en' || locale === 'ru') && option.labels?.[locale]?.trim() || option.label
}

export function translatedLabel(option: CatalogOption, language: LabelLanguage, text: string): CatalogOption {
  if (language === 'base') return { ...option, label: text }
  const labels = { ...option.labels, [language]: text }
  if (!text) delete labels[language]
  return { ...option, labels: Object.keys(labels).length ? labels : undefined }
}

export function cleanOption(option: CatalogOption, order: number) {
  let next = { ...option, key: option.key.trim(), label: option.label.trim() }
  if (next.order !== undefined) next.order = order
  for (const language of ['ru', 'en'] as const) {
    const text = next.labels?.[language]
    if (text !== undefined) next = translatedLabel(next, language, text.trim())
  }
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
    if (!option.label.trim()) issues.set(rowId, tags ? 'tagLabelHint' : 'optionLabelHint')
    for (const [index, text] of [option.label, option.labels?.en, option.labels?.ru].entries()) {
      const label = text?.trim()
      if (!label) continue
      const tagName = tags && index === 0
      if (Array.from(label).length > (tagName ? 128 : 120)) issues.set(rowId, tagName ? 'tagLabelHint' : 'optionLabelHint')
      if (tags) unique(names, label.toLowerCase(), rowId, 'duplicateTag')
    }
  }
  return issues
}
