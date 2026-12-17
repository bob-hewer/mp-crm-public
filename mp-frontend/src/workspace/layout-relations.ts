import { blank, eligible, hasMainBlock, relationTable, removeSection, sectionGroups, sections } from './card-layout-model'
import { tiles } from './layout-rows'
import type { Layout, LayoutGroup, Schema } from './schema'

type SectionLocation = { tab: number; section: number; group: number }

export function supportsRelationTable(schema: Schema, name: string) {
  const kind = schema.fields[name]?.relation
  return (kind === 'many' || kind === 'parents') && eligible(schema, blank(0, 'relations'), name)
}

export function availableRelations(schema: Schema, page: Layout[number]) {
  const placed = new Set(page.groups.flatMap(group => {
    const name = tableField(group)
    return name && sectionKind(page, group.section ?? 0) === 'table' ? [name] : []
  }))
  return Object.keys(schema.fields).filter(name => !placed.has(name) && supportsRelationTable(schema, name))
}

export function tableField(group: LayoutGroup) {
  if (group.linearBlock || group.rows.length !== 1 || group.rows[0].length !== 1) return
  const name = group.rows[0][0]
  if (group.settings?.[name]?.relationView === 'table') return name
}

export function sectionKind(page: Layout[number], section: number) {
  const members = sectionGroups(page, section)
  if (members.length !== 1) return 'ordinary'
  const item = page.groups[members[0]]
  if (tableField(item)) return 'table'
  if (item.hideTitle && !item.title && !item.titleKey) {
    if (item.linearBlock) return 'linear'
    if (item.widget === 'analytics') return 'analytics'
  }
  return 'ordinary'
}

// The relation editor targets only whole table sections. An ordinary
// placement of the same field on any tab must survive toggling a table.
export function relationSections(layout: Layout, name: string) {
  const found: SectionLocation[] = []
  layout.forEach((page, tab) => {
    page.groups.forEach((item, group) => {
      if (tableField(item) !== name || tab === 0 && group === 0 && hasMainBlock(layout)) return
      const section = item.section ?? 0
      if (sectionGroups(page, section).length === 1) found.push({ tab, section, group })
    })
  })
  return found
}

export function appendSection(layout: Layout, tab: number, title: string, group: LayoutGroup) {
  const next = structuredClone(layout)
  const page = next[tab]
  const first = page.groups[0]
  const primary = tab === 0 && hasMainBlock(layout)
  // Reuse only the implicit, empty placeholder of a newly created tab.
  if (!primary && !page.sections && page.groups.length === 1 && first.widget === 'fields' &&
    !first.linearBlock && !first.title && !first.titleKey && !first.rows.flat().length) {
    page.sections = []
    page.groups = []
  }
  const parts = page.sections ??= sections(page)
  const section = parts.push({ title, columns: 1 }) - 1
  page.groups.push({ ...group, section })
  // An unnamed first section can be mistaken for a newly pinned block.
  if (tab === 0 && !primary && hasMainBlock(next)) parts[0].titleKey = 'details'
  return next
}

export function addRelationSection(layout: Layout, tab: number, name: string, title: string) {
  if (relationSections(layout, name).some(loc => loc.tab === tab)) return layout
  return appendSection(layout, tab, title, relationTable(0, name))
}

export function removeRelationSection(layout: Layout, { tab, section, group }: SectionLocation) {
  const page = layout[tab]
  if (!page?.groups[group] || !tableField(page.groups[group]) ||
    (page.groups[group].section ?? 0) !== section || sectionGroups(page, section).length !== 1) return layout
  const next = structuredClone(layout)
  const target = next[tab]
  if (sections(target).length === 1) {
    delete target.sections
    target.groups = [tiles(0)]
  } else {
    removeSection(target, section)
    if (!tab && !hasMainBlock(layout) && hasMainBlock(next)) target.sections![0].titleKey = 'details'
  }
  return next
}
