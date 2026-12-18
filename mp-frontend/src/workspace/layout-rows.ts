import {
  blank, eligible, hasMainBlock, keepRowWidths, removePlacement, rowWidths, sectionFields, sectionGroups, setPlacement, withMainBlock,
  type FieldLocation, type Location,
} from './card-layout-model'
import { descriptionKey, type Layout, type LayoutGroup, type Schema } from './schema'

export function tiles(section: number): LayoutGroup {
  return { ...blank(section), style: 'tile' }
}

export function relationBlock(group: LayoutGroup) {
  return group.rows.length === 1 && group.rows[0].length === 1 &&
    group.settings?.[group.rows[0][0]]?.relationView === 'table'
}

// Keep named groups, tables and dedicated linear blocks intact. A flat tile
// row has its own slot in the section so it can move past a widget as a unit.
export function isTileRow(group: LayoutGroup) {
  return group.widget === 'fields' && !group.linearBlock && group.width === 'full' &&
    !group.title && !group.titleKey && !group.collapsed && !group.hideTitle &&
    !Object.values(group.settings ?? {}).some(option => option.relationView === 'table')
}

export function prepareLayout(layout: Layout, main: boolean, schema?: Schema) {
  const draft = structuredClone(layout)
  draft.forEach((page, tab) => {
    page.groups = page.groups.flatMap((group, i) => {
      // A single collection under its own section title has no inner
      // disclosure. Give it ordinary tile ownership as well, so the section
      // picker and field menu address the same placement.
      const name = group.rows[0]?.[0]
      const relation = schema?.fields[name]?.relation
      const view = group.settings?.[name]?.relationView
      const single = group.rows.length === 1 && group.rows[0].length === 1
      const section = page.sections?.[group.section ?? 0]
      const collection = relation === 'many' || relation === 'parents' || view === 'tags' || view === 'rows'
      if (single && collection && view !== 'table' && !group.linearBlock && !(main && !tab && !i) &&
        (group.widget === 'relations' || group.widget === 'fields') &&
        (group.hideTitle && !group.title && !group.titleKey ||
          section && (section.title || section.titleKey) && !section.hideTitle && sectionGroups(page, group.section ?? 0).length === 1)) {
        if (group.widget === 'relations' && !view) setPlacement(group, name, { ...group.settings?.[name], relationView: 'rows' })
        group.widget = 'fields'
        group.style = 'tile'
        group.width = 'full'
        group.title = ''
        delete group.titleKey
        delete group.collapsed
        delete group.hideTitle
      }
      group.rows = group.rows.filter(row => row.length)
      if (main && tab === 0 && i === 0 || !isTileRow(group) || group.rows.length < 2) return [group]
      return group.rows.map(keys => {
        const part = { ...group, rows: [keys] }
        delete part.settings
        for (const key of keys) setPlacement(part, key, group.settings?.[key])
        return part
      })
    })
    cleanRows(page, main && tab === 0)
  })
  if (!main && hasMainBlock(draft) && draft[0].sections) draft[0].sections[0].titleKey = 'details'
  return draft
}

export function maximumWidth(widths: readonly number[], index: number, capacity: number) {
  // Only the outer edge controls how many columns the row occupies.
  if (index < widths.length - 1) {
    return widths.slice(index + 1).reduce((max, width) => max + width - 1, widths[index])
  }
  const before = widths.slice(0, index).reduce((sum, width) => sum + width, 0)
  return Math.max(1, capacity - before)
}

// Move a shared boundary by transferring columns to or from the nearest
// neighbours on the right. Preview from the original row on every movement.
export function resizeRow(widths: readonly number[], index: number, units: number, capacity: number) {
  const next = [...widths]
  next[index] = Math.max(1, Math.min(units, maximumWidth(widths, index, capacity)))
  let excess = next[index] - widths[index]
  if (excess < 0 && index + 1 < next.length) next[index + 1] -= excess
  for (let i = index + 1; i < next.length && excess > 0; i++) {
    const take = Math.min(next[i] - 1, excess)
    next[i] -= take
    excess -= take
  }
  return next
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
  const src = layout[from.tab]?.groups[from.group]
  if (!src?.rows.some(row => row.includes(from.field)) || relationBlock(src)) return false
  if (to.descriptionSide) {
    const main = to.tab === 0 && (to.group === -1 || to.group === 0 && hasMainBlock(layout))
    if (!main || !descriptionKey(schema)) return false
  }
  if (to.tab === 0 && to.group === -1) return eligible(schema, blank(0), from.field)
  const dest = page?.groups[to.group]
  if (!dest) return false
  const section = dest.section ?? 0
  if ((from.tab !== to.tab || (src.section ?? 0) !== section) && sectionFields(page, section).has(from.field)) return false
  return eligible(schema, tiles(section), from.field)
}

export function appendField(layout: Layout, from: FieldLocation, to: Location, schema: Schema, main: boolean, block: boolean, capacity = 4) {
  if (!canAppend(layout, from, to, schema)) return
  // A virtual main target creates the missing section only on a real drop.
  const createMain = to.group === -1
  if (createMain && (!block || main)) return
  const next = createMain ? withMainBlock(layout) : structuredClone(layout)
  const page = next[to.tab]
  const src = next[from.tab].groups[from.group + Number(createMain && from.tab === 0)]
  const anchor = page.groups[createMain ? 0 : to.group]
  keepRowWidths(src, from.field, capacity)
  const options = src.settings?.[from.field]
  const dest = block ? anchor : tiles(anchor.section ?? 0)
  const description = block && (createMain || main && to.tab === 0 && to.group === 0) ? descriptionKey(schema) : undefined
  const boundary = description ? dest.rows.findIndex(row => row.includes(description)) : -1
  // Only moves within the same visible run of fields rotate occupied slots.
  // A move across the editor inserts before its target, like a different block.
  const sourceRow = src === dest ? src.rows.findIndex(row => row.includes(from.field)) : -1
  let index = block ? to.row ?? dest.rows.length : 0
  if (sourceRow >= 0 && sourceRow < boundary && index > boundary) index--
  removePlacement(src, from.field)
  if (description && to.descriptionSide) {
    // Older layouts have no explicit marker. Only a drop below the editor
    // needs to persist one. The source removal may have shifted its index.
    if (to.descriptionSide === 'after' && boundary < 0) {
      for (const i of sectionGroups(page, 0)) removePlacement(page.groups[i], description)
      dest.rows.push([description])
    }
    index = to.descriptionSide === 'before' && boundary >= 0
      ? dest.rows.findIndex(row => row.includes(description)) : dest.rows.length
  }
  dest.rows.splice(index, 0, [from.field])
  setPlacement(dest, from.field, block ? { ...options, units: undefined, style: undefined } :
    { ...options, units: options?.units ?? 2 })
  if (!block) page.groups.push(dest)
  cleanRows(next[from.tab], (main || createMain) && from.tab === 0)
  if (from.tab !== to.tab) cleanRows(page, (main || createMain) && to.tab === 0)
  return next
}
