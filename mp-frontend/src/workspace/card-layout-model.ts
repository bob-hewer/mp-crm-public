import { createContext } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import type { usePersonalDocument } from './record-view-settings'
import {
  describeLayout, descriptionKey, disabledPriorityKey, fieldVisible, primaryChecklistKey, layoutFields, parseLayout, priorityKey, recordSchema,
  type Layout, type LayoutGroup, type LayoutSection, type Placement, type Schema,
} from './schema'

export type Variant = 'compact' | 'detail' | 'create'
export type Location = { tab: number; group: number; row?: number; field?: string; descriptionSide?: 'before' | 'after' }
export type FieldLocation = Location & { field: string }
export type WorkingCopy = { layout: Layout; version: number }
export const cardSections = z.record(z.string(), z.object({
  version: z.int().nonnegative(), open: z.record(z.string(), z.boolean()),
}))
type PersonalSections = ReturnType<typeof usePersonalDocument<z.infer<typeof cardSections>>>
export const CardSectionsContext = createContext<Pick<PersonalSections, 'current' | 'setDraft' | 'failure' | 'reload'> | undefined>(undefined)
export const publication = z.object({
  revision: z.string(), version: z.int().positive(), fields: z.string().array(), content: z.unknown(),
})

export function layoutPath(schema: Schema, variant: Variant, template?: string) {
  return 'records/' + schema.object + '/layouts/' + (template ?? variant)
}

export function layoutQuery(schema: Schema, variant: Variant, fallback: 'compact' | 'detail', template?: string) {
  return {
    queryKey: ['crm', 'layout', layoutPath(schema, variant, template), schema.revision, fallback],
    queryFn: ({ signal }: { signal: AbortSignal }) => readLayout(schema, variant, signal, fallback, template),
  }
}

export async function readLayout(schema: Schema, variant: Variant, signal: AbortSignal,
  fallback: 'compact' | 'detail' = 'compact', template?: string): Promise<{
    version: number; layout?: Layout; template?: string; inheritedVersion?: number
  }> {
  try {
    const { layout, schema: projection } = z.object({ layout: publication, schema: recordSchema })
      .parse(await request(layoutPath(schema, variant, template), { method: 'GET' }, signal))
    if (projection.object !== schema.object || layout.revision !== schema.revision ||
      projection.revision !== schema.revision) throw new RecordRequestError(409)
    const parsed = parseLayout(layout.content, layout.fields, projection, 'read')
    if (parsed) separateRelationTables(parsed)
    return { version: layout.version, layout: parsed && parseLayout(parsed, layoutFields(parsed), schema), template }
  } catch (reason) {
    if (reason instanceof RecordRequestError && reason.status === 404) {
      if (template) return readLayout(schema, variant, signal, fallback)
      // Creation inherits the current card until its own layout is published.
      // Keep version zero so publishing never overwrites the inherited variant.
      if (variant === 'create') {
        const inherited = await readLayout(schema, fallback, signal)
        return { version: 0, layout: inherited.layout, inheritedVersion: inherited.version }
      }
      return { version: 0, layout: describeLayout(schema) }
    }
    throw reason
  }
}

export function layoutTitle(item: Pick<LayoutGroup, 'title' | 'titleKey'>, t: (key: string) => string) {
  return item.title || (item.titleKey ? t(item.titleKey) : '')
}

type Service = typeof import('../ui/card/CardBody').activityTabs[number]
export type LayoutTab = { id: string; index: number; name: string; service?: Service }

export function startTab(layout: Layout, tabs: LayoutTab[]) {
  return tabs.find(tab => layout[tab.index]?.start)?.index ?? tabs[0]?.index
}

function tabPosition(layout: Layout, index: number) {
  return layout[index]?.tabOrder ?? index
}

function setTabPosition(layout: Layout, index: number, position: number) {
  if (index === position) delete layout[index].tabOrder
  else layout[index].tabOrder = position
}

// Keep page indices for field placements. Legacy layouts can embed a service in a regular
// page or omit it entirely. Those tabs appear once, after the authored pages.
export function layoutTabs(layout: Layout, services: readonly Service[], enabled: Record<Service, boolean>,
  t: (key: string) => string) {
  const tabs: LayoutTab[] = []
  const pending = new Set(services.filter(id => enabled[id]))
  layout.forEach((page, index) => {
    const first = page.groups.find(group => group.widget !== 'comments' && !services.some(id => id === group.widget))
    if (first) {
      const fallback = first.widget === 'fields' ? (index === 0 ? 'main' : 'details') : first.widget
      tabs.push({ id: String(index), index, name: layoutTitle(page, t) || t(fallback) })
      return
    }
    if (page.groups.length !== 1) return
    const service = services.find(id => id === page.groups[0].widget)
    if (service && pending.delete(service)) tabs.push({ id: service, index, name: t(service), service })
  })
  let index = layout.length
  for (const service of pending) tabs.push({ id: service, index: index++, name: t(service), service })
  return tabs.sort((a, b) => tabPosition(layout, a.index) - tabPosition(layout, b.index))
}

// Add a position for each implicit tab only when an edit needs its index.
// Hidden pages and the docked discussion retain their original contents.
export function orderedLayout(layout: Layout, tabs: LayoutTab[]) {
  const next = structuredClone(layout)
  for (const tab of tabs) {
    if (tab.service && tab.index >= layout.length) next.push({ title: '', groups: [blank(0, tab.service)] })
  }
  return next
}

// The primary block belongs to the first physical page even when its tab
// is last. Include tabs in the overflow menu, leaving inaccessible pages alone.
export function reorderLayoutTabs(layout: Layout, tabs: LayoutTab[], ids: string[]) {
  const byId = new Map(tabs.map(tab => [tab.id, tab.index]))
  if (ids.length !== tabs.length || new Set(ids).size !== ids.length ||
    ids.some(id => !byId.has(id)) || ids.every((id, i) => id === tabs[i].id)) return
  const next = orderedLayout(layout, tabs)
  ids.forEach((id, i) => setTabPosition(next, byId.get(id)!, tabPosition(layout, tabs[i].index)))
  return next
}

// Removing a tab keeps its sections on the first remaining custom tab.
export function removeLayoutTab(layout: Layout, tabs: LayoutTab[], index: number, pinned: boolean) {
  const source = tabs.find(tab => !tab.service && tab.index === index)
  const destination = tabs.find(tab => !tab.service && tab.index !== index)
  if (!source || !destination || pinned && index === 0) return
  const next = structuredClone(layout)
  const target = next[destination.index]
  const [removed] = next.splice(index, 1)
  // Closing a gap in the document and closing the corresponding gap in
  // the tab strip can affect different pages, including hidden services.
  const removedPosition = tabPosition(layout, index)
  next.forEach((_, i) => {
    const position = tabPosition(layout, i < index ? i : i + 1)
    setTabPosition(next, i, position < removedPosition ? position : position - 1)
  })
  if (removed.start) target.start = true
  const [first] = removed.groups
  const empty = !removed.sections && removed.groups.length === 1 && first.widget === 'fields' &&
    !first.rows.length && !first.title && !first.titleKey && !first.linearBlock
  if (!empty) {
    const targetSections = target.sections ??= sections(target)
    const offset = targetSections.length
    targetSections.push(...sections(removed))
    for (const group of removed.groups) {
      target.groups.push({ ...group, section: offset + (group.section ?? 0) })
    }
  }
  return { layout: next, index: next.indexOf(target) }
}

// A tab published before section settings existed has a single unnamed two-column surface.
export function sections(tab: Layout[number]): LayoutSection[] {
  return tab.sections ?? [{ title: '', columns: 2 }]
}

export function sectionGroups(tab: Layout[number], section: number) {
  return tab.groups.flatMap((item, index) => (item.section ?? 0) === section ? [index] : [])
}

export function blank(section: number, widget: LayoutGroup['widget'] = 'fields'): LayoutGroup {
  return { widget, section, title: '', width: 'full', labelWidth: 160, style: 'linear', rows: [] }
}

// Creating a main block must leave every existing placement in its own
// section, even when the first imported tab had only an implicit section.
export function withMainBlock(layout: Layout): Layout {
  const next = structuredClone(layout)
  const page = next[0]
  page.sections = [{ title: '', columns: 1 }, ...sections(page)]
  for (const group of page.groups) group.section = (group.section ?? 0) + 1
  page.groups.unshift(blank(0))
  return next
}

export function hasMainBlock(layout: Layout) {
  const page = layout[0]
  const first = page.groups[0]
  const section = page.sections?.[0]
  return first.widget === 'fields' && !first.linearBlock && first.width === 'full' &&
    !first.title && !first.titleKey && !first.collapsed &&
    (section ? !first.section && !section.title && !section.titleKey && !section.collapsed :
      !page.title && !page.titleKey && page.groups.length === 1 && first.style === 'linear')
}

export function relationTable(section: number, name: string, settings?: Placement): LayoutGroup {
  const options: Placement = { ...settings, relationView: 'table' }
  delete options.units
  delete options.style
  return { ...blank(section, 'relations'), hideTitle: true, rows: [[name]], settings: { [name]: options } }
}

// Older authors could place a table in a tile row. Split the decoded copy
// before either editor sees it. Keep the remaining fields below the table
// and never split the pinned block or an explicitly linear collection.
function separateRelationTables(layout: Layout) {
  const primary = hasMainBlock(layout) && layout[0].groups[0]
  for (const page of layout) {
    const parts = sections(page)
    if (!page.groups.some(group => Object.values(group.settings ?? {}).some(option => option.relationView === 'table'))) continue
    for (let s = parts.length - 1; s >= 0; s--) {
      if (s === 0 && primary && page === layout[0]) continue
      const members = sectionGroups(page, s).map(i => page.groups[i])
      const tables: LayoutGroup[] = []
      const empty = new Set<LayoutGroup>()
      for (const group of members) {
        if (group === primary || group.linearBlock || !group.settings) continue
        const names = group.rows.flat()
        if (members.length === 1 && names.length === 1) continue
        for (const name of names) {
          const options = group.settings?.[name]
          if (options?.relationView !== 'table') continue
          tables.push(relationTable(s + tables.length, name, options))
          removePlacement(group, name)
          if (!group.rows.length) empty.add(group)
        }
      }
      if (!tables.length) continue
      const replace = empty.size === members.length
      const offset = tables.length - Number(replace)
      page.groups = page.groups.filter(group => !empty.has(group))
      for (const group of page.groups) {
        const index = group.section ?? 0
        if (index >= s && group !== primary) group.section = index + offset
      }
      const headings = tables.map(group => ({ title: group.settings?.[group.rows[0][0]]?.title ?? '', columns: 1 }))
      parts.splice(s, Number(replace), ...headings)
      page.sections = parts
      page.groups.push(...tables)
    }
  }
}

// Apply to a private document before rendering and after every layout edit.
// A tile's width belongs to its old slot. Keep table settings for a future
// return to a tiled section, but render collections as tags in a single line.
export function normalizeLinearBlocks(layout: Layout, main: boolean, schema: Schema) {
  for (const page of layout) for (const group of page.groups) {
    if (!group.linearBlock && !(main && page === layout[0] && group === page.groups[0])) continue
    group.style = 'linear'
    group.width = 'full'
    group.rows = group.rows.flat().map(name => {
      const field = schema.fields[name]
      const options = { ...group.settings?.[name] }
      delete options.units
      delete options.style
      if (field?.relation === 'many' || field?.relation === 'parents') options.relationView = 'tags'
      setPlacement(group, name, options)
      return [name]
    })
  }
  return layout
}

export function move<T>(items: T[], from: number, to: number) {
  items.splice(to, 0, ...items.splice(from, 1))
}

export function moveSection(tab: Layout[number], from: number, to: number) {
  const order = sections(tab)
  const previous = [...order]
  move(order, from, to)
  tab.sections = order
  for (const widget of tab.groups) widget.section = order.indexOf(previous[widget.section ?? 0])
}

export function removeSection(tab: Layout[number], section: number) {
  if (!tab.sections || tab.sections.length === 1) return
  tab.sections.splice(section, 1)
  tab.groups = tab.groups.filter(group => (group.section ?? 0) !== section)
  for (const group of tab.groups) if (group.section !== undefined && group.section > section) group.section--
}

export function sectionFields(tab: Layout[number], section: number) {
  return new Set(sectionGroups(tab, section).flatMap(index => tab.groups[index].rows.flat()))
}

export function acceptsWidget(tab: Layout[number], section: number, widget: LayoutGroup) {
  const placed = sectionFields(tab, section)
  return !widget.rows.some(row => row.some(name => placed.has(name)))
}

export function transferWidget(layout: Layout, from: Location, tab: number, section: number): Location {
  const source = layout[from.tab]
  if (!acceptsWidget(layout[tab], section, source.groups[from.group])) return from
  const [widget] = source.groups.splice(from.group, 1)
  const original = widget.section ?? 0
  if (!sectionGroups(source, original).length) source.groups.push(blank(original))
  widget.section = section
  return { tab, group: layout[tab].groups.push(widget) - 1 }
}

export function eligible(schema: Schema, widget: LayoutGroup, name: string) {
  const field = schema.fields[name]
  const priority = disabledPriorityKey(schema) ?? priorityKey(schema)
  return name !== priority && name !== schema.titleField && name !== schema.tagField && name !== descriptionKey(schema) &&
    name !== primaryChecklistKey(schema) &&
    name !== schema.pipelines?.[0]?.field && !!field && fieldVisible(field, 'layoutEditor') &&
    (widget.widget === 'fields' || widget.widget === 'relations' && !!field.relation)
}

export function setPlacement(widget: LayoutGroup, name: string, setting?: Placement) {
  if (setting && Object.values(setting).some(value => value !== undefined)) {
    widget.settings = { ...widget.settings, [name]: setting }
  } else if (widget.settings) {
    delete widget.settings[name]
    if (!Object.keys(widget.settings).length) delete widget.settings
  }
}

export function removePlacement(widget: LayoutGroup, name: string) {
  widget.rows = widget.rows.filter(row => row.length !== 1 || row[0] !== name)
    .map(row => row.filter(key => key !== name))
  setPlacement(widget, name)
}

// Within a section, move the placement with its overrides. Other sections own
// independent placements of the same field. Resolve an existing destination row
// by identity before removing an empty source row in the same widget.
export function placeField(layout: Layout, target: Location, name: string, newRow: boolean): Location {
  const group = layout[target.tab].groups[target.group]
  const current = group.rows[target.row ?? group.rows.length - 1]
  let settings: Placement | undefined
  for (const widget of layout[target.tab].groups) {
    if ((widget.section ?? 0) !== (group.section ?? 0)) continue
    const source = widget.rows.find(row => row.includes(name))
    if (!source) continue
    settings = widget.settings?.[name]
    source.splice(source.indexOf(name), 1)
    if (!source.length && source !== current) widget.rows.splice(widget.rows.indexOf(source), 1)
    setPlacement(widget, name)
    break
  }
  const row = current ? group.rows.indexOf(current) : group.rows.length - 1
  const next = newRow || row < 0 ? row + 1 : row
  if (newRow || !group.rows[next]) group.rows.splice(next, 0, [name])
  else group.rows[next].push(name)
  setPlacement(group, name, settings)
  return { ...target, row: next, field: name }
}

export function placementId({ tab, group, field }: FieldLocation) {
  return tab + ':' + group + ':' + field
}

export function canSwap(layout: Layout, from: FieldLocation, to: FieldLocation, schema: Schema) {
  const tab = layout[from.tab]
  const destination = layout[to.tab]
  const first = tab?.groups[from.group]
  const second = destination?.groups[to.group]
  if (!first?.rows.some(row => row.includes(from.field)) || !second?.rows.some(row => row.includes(to.field)) ||
    !eligible(schema, first, to.field) || !eligible(schema, second, from.field)) return false
  const a = first.section ?? 0
  const b = second.section ?? 0
  return tab === destination && a === b || from.field === to.field ||
    !sectionFields(tab, a).has(to.field) && !sectionFields(destination, b).has(from.field)
}

export function swapFields(layout: Layout, from: FieldLocation, to: FieldLocation, schema: Schema) {
  if (!canSwap(layout, from, to, schema)) return
  const next = structuredClone(layout)
  const first = next[from.tab].groups[from.group]
  const second = next[to.tab].groups[to.group]
  const a = from.field
  const b = to.field
  // Width belongs to the slot. Swapping different-sized fields must not
  // overflow one row or leave a hole in the other.
  const left = first.settings?.[a]
  const right = second.settings?.[b]
  setPlacement(first, a)
  setPlacement(second, b)
  setPlacement(first, b, { ...right, units: left?.units })
  setPlacement(second, a, { ...left, units: right?.units })
  for (const widget of new Set([first, second])) {
    widget.rows = widget.rows.map(row => row.map(name => name === a ? b : name === b ? a : name))
  }
  return next
}

export function publishable(layout: Layout, schema: Schema) {
  const fields = layoutFields(layout)
  return fields.length <= 1000 && !!parseLayout(layout, fields, schema)
}

// Reserve one column for each neighbour, including when a layout prepared
// on an expanded card is opened on a compact one.
export function rowWidths(group: LayoutGroup, names: string[], capacity: number) {
  let remaining = Math.max(0, capacity - names.length)
  let automatic = 0
  const widths = names.map(name => {
    const units = group.settings?.[name]?.units
    if (!units) {
      automatic++
      return
    }
    const extra = Math.min(remaining, units - 1)
    remaining -= extra
    return 1 + extra
  })
  return widths.map(width => {
    if (width) return width
    const share = Math.ceil(remaining / automatic--)
    remaining -= share
    return 1 + share
  })
}

// Materialize the other tiles before a field leaves. Otherwise automatic
// neighbours expand to fill its slot, making a return drop impossible.
export function keepRowWidths(group: LayoutGroup, name: string, capacity: number) {
  const row = group.rows.find(row => row.includes(name))
  if (!row || row.length < 2) return
  const widths = rowWidths(group, row, capacity)
  row.forEach((key, i) => setPlacement(group, key, { ...group.settings?.[key], units: widths[i] }))
}

export type RowLocation = Location & { row: number }
export function canDropInRow(layout: Layout, from: FieldLocation, to: RowLocation, schema: Schema) {
  const page = layout[to.tab]
  const source = layout[from.tab]?.groups[from.group]
  const dest = page?.groups[to.group]
  const row = dest?.rows[to.row]
  return !!row && !dest.linearBlock && !!source?.rows.some(row => row.includes(from.field)) && eligible(schema, dest, from.field) &&
    !row.includes(from.field) && row.length < 4 &&
    (from.tab === to.tab && (source.section ?? 0) === (dest.section ?? 0) || !sectionFields(page, dest.section ?? 0).has(from.field))
}

export function dropInRow(layout: Layout, from: FieldLocation, to: RowLocation, schema: Schema, free: number, capacity = 4) {
  if (!canDropInRow(layout, from, to, schema) || free < 1) return
  const next = structuredClone(layout)
  const source = next[from.tab].groups[from.group]
  const dest = next[to.tab].groups[to.group]
  const row = source.rows.find(row => row.includes(from.field))
  if (!row) return
  keepRowWidths(source, from.field, capacity)
  const options = source.settings?.[from.field]
  row.splice(row.indexOf(from.field), 1)
  setPlacement(source, from.field)
  dest.rows[to.row].push(from.field)
  // Resolve the target before removing a preceding row in the same group.
  if (!row.length) source.rows.splice(source.rows.indexOf(row), 1)
  setPlacement(dest, from.field, { ...options, units: Math.min(free, options?.units ?? 2) })
  return next
}
