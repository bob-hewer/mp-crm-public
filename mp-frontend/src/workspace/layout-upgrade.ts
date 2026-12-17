import { factoryLayout, isAuditField, layoutFields, type Layout, type LayoutGroup, type Schema } from './schema'

// Old imports put a second copy of the overview and its service widgets
// in the body. Project those defaults once, before the document reaches
// the common editor. Saving any edit persists the resulting placements.
export function upgradeLayout(source: Layout, schema: Schema): Layout {
  if (source[0].formatVersion || schema.object !== 'Task') return source
  const legacy = source.some(tab => tab.sections?.some(part =>
    part.titleKey === 'taskOverview' || part.titleKey === 'taskRecordInfo') ||
    tab.groups.some(item => item.widget === 'taskContexts' || item.widget === 'resources'))
  // An author adding the first service widget to a plain layout must
  // not trigger the import migration when the edited card is reloaded.
  if (!legacy) return [{ ...source[0], formatVersion: 2 }, ...source.slice(1)]
  const defaults = factoryLayout(schema)!
  const [main, resources] = defaults
  const owned = new Set([...layoutFields(defaults), 'status', 'allDay', 'start', 'end', 'duration',
    'deadline', 'isCrmRoot', 'completedAt', 'position', 'subtasks', schema.descriptionField, schema.tagField, 'priority'])
  const copy = structuredClone(source)
  const pages: Layout = []
  function keep(group: LayoutGroup) {
    if (['taskContexts', 'tasks', 'resources'].includes(group.widget)) return false
    const keys = group.rows.flat()
    if (!keys.length) return true
    group.rows = group.rows.map(row => row.filter(name => !owned.has(name) && !isAuditField(name)))
      .filter(row => row.length)
    const retained = new Set(group.rows.flat())
    for (const key of Object.keys(group.settings ?? {})) {
      if (!retained.has(key)) delete group.settings![key]
    }
    return !!group.rows.length
  }
  for (const [index, page] of copy.entries()) {
    const sections = page.sections ?? [{ title: '', columns: 1 }]
    const groups = page.groups.filter(keep)
    const original = groups[0]
    if (!index && original && original === page.groups[0] && original.widget === 'fields' &&
        !original.title && !original.titleKey && !original.section && !sections[0].title && !sections[0].titleKey &&
        original.style === 'linear' && !original.linearBlock && !original.collapsed) {
      // Retain custom primary fields, their overrides and label widths.
      const fields = main.groups[0]
      fields.rows.push(...original.rows)
      fields.settings = { ...fields.settings, ...original.settings }
      fields.labelWidth = original.labelWidth
      groups.shift()
    }
    const target = !index ? { ...page, formatVersion: main.formatVersion, groups: main.groups, sections: main.sections! } :
      { ...page, groups: [] as LayoutGroup[], sections: [] as typeof sections }
    sections.forEach((section, s) => {
      const members = groups.filter(group => (group.section ?? 0) === s)
      if (!members.length) return
      const position = target.sections.length
      target.sections.push(section)
      target.groups.push(...members.map(group => ({ ...group, section: position })))
    })
    if (target.groups.length) {
      target.tabOrder ??= index
      pages.push(target)
    }
  }
  // Old documents may have a selected template with its own tab order.
  // Removing service-only pages must leave a permutation of the new indices.
  pages.map(page => ({ page, order: page.tabOrder! }))
    .sort((a, b) => a.order - b.order).forEach(({ page }, i) => { page.tabOrder = i })
  if (resources.groups[0].rows.length || source.some(tab => tab.groups.some(g => g.widget === 'resources'))) {
    pages.push(resources)
  }
  return pages
}
