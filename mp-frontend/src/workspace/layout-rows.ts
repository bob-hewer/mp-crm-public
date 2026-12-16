import {
  blank, eligible, removePlacement, rowWidths, sectionFields, sectionGroups, setPlacement, type FieldLocation, type Location,
} from './card-layout-model'
import type { Layout, LayoutGroup, Schema } from './schema'

export function tiles(section: number): LayoutGroup {
  return { ...blank(section), style: 'tile' }
}

// Keep named groups, tables and dedicated linear blocks intact. A flat tile
// row has its own slot in the section so it can move past a widget as a unit.
export function isTileRow(group: LayoutGroup) {
  return group.widget === 'fields' && !group.linearBlock && group.width === 'full' &&
    !group.title && !group.titleKey && !group.collapsed && !group.hideTitle &&
    !Object.values(group.settings ?? {}).some(option => option.relationView === 'table')
}

export function prepareLayout(layout: Layout, main: boolean) {
  const draft = structuredClone(layout)
  draft.forEach((page, tab) => {
    page.groups = page.groups.flatMap((group, i) => {
      group.rows = group.rows.filter(row => row.length)
      if (main && tab === 0 && i === 0 || !isTileRow(group) || group.rows.length < 2) return [group]
      return group.rows.map(keys => {
        const part = { ...group, rows: [keys] }
        delete part.settings
        for (const key of keys) setPlacement(part, key, group.settings?.[key])
        return part
      })
    })
  })
  return draft
}

export function sectionRows(page: Layout[number], section: number, pinned: boolean) {
  return sectionGroups(page, section).filter(i => !(pinned && i === 0) && isTileRow(page.groups[i]))
}

function free(group: LayoutGroup, row: string[], capacity: number) {
  return row.length < 4 && rowWidths(group, row, capacity).reduce((a, b) => a + b, 0) <= capacity - 2
}

export function showField(page: Layout[number], at: number, sectionWide: boolean, pinned: boolean, name: string, capacity: number) {
  const current = page.groups[at]
  const section = current.section ?? 0
  if (sectionFields(page, section).has(name)) return
  const linear = !sectionWide && current.style === 'linear'
  let target = current
  if (sectionWide) {
    const available = sectionRows(page, section, pinned).map(i => page.groups[i]).find(group =>
      !group.rows.length || free(group, group.rows[0], capacity))
    target = available ?? tiles(section)
    if (!available) page.groups.push(target)
  }
  const row = !linear && target.rows.find(row => free(target, row, capacity))
  if (row) row.push(name)
  else target.rows.push([name])
  if (!linear) setPlacement(target, name, { units: 2 })
}

export function cleanRows(page: Layout[number], pinned: boolean) {
  const used = new Set<number>()
  for (const [i, group] of page.groups.entries()) {
    group.rows = group.rows.filter(row => row.length)
    if (pinned && i === 0 || !isTileRow(group) || group.rows.length) used.add(group.section ?? 0)
  }
  // An otherwise empty section retains its single field container. The
  // document requires a group per section, but no placeholder row is saved.
  page.groups = page.groups.filter(group => {
    const section = group.section ?? 0
    if (!isTileRow(group) || group.rows.length) return true
    if (pinned && group === page.groups[0]) return true
    if (used.has(section)) return false
    used.add(section)
    return true
  })
}

export function canAppend(layout: Layout, from: FieldLocation, to: Location, schema: Schema) {
  const page = layout[to.tab]
  if (from.tab !== to.tab || !page.groups[from.group] || !page.groups[to.group]) return false
  const src = page.groups[from.group]
  const dest = page.groups[to.group]
  const section = dest.section ?? 0
  if ((src.section ?? 0) !== section && sectionFields(page, section).has(from.field)) return false
  return eligible(schema, tiles(section), from.field)
}

export function appendField(layout: Layout, from: FieldLocation, to: Location, schema: Schema, main: boolean, block: boolean) {
  if (!canAppend(layout, from, to, schema)) return
  const next = structuredClone(layout)
  const page = next[to.tab]
  const src = page.groups[from.group]
  const anchor = page.groups[to.group]
  const options = src.settings?.[from.field]
  const dest = block ? anchor : tiles(anchor.section ?? 0)
  removePlacement(src, from.field)
  dest.rows.push([from.field])
  const setting = block ? options : { ...options, units: options?.units ?? 2 }
  setPlacement(dest, from.field, dest.linearBlock ? { ...setting, units: undefined, style: undefined } : setting)
  if (!block) page.groups.push(dest)
  cleanRows(page, main && to.tab === 0)
  return next
}
