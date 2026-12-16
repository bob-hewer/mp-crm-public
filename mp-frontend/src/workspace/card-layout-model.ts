import { createContext } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import type { usePersonalDocument } from './record-view-settings'
import {
  describeLayout, fieldVisible, layoutFields, parseLayout, recordSchema,
  type Layout, type LayoutGroup, type LayoutSection, type Placement, type Schema,
} from './schema'

export type Variant = 'compact' | 'detail' | 'create'
export type Location = { tab: number; group: number; row?: number; field?: string }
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

export function startTab(layout: Layout) {
  return Math.max(0, layout.findIndex(tab => tab.start))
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
  return name !== schema.titleField && !!field && fieldVisible(field, 'layoutEditor') &&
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
  widget.rows = widget.rows.map(row => row.filter(key => key !== name)).filter(row => row.length)
  setPlacement(widget, name)
}

// Within a section, move the placement with its overrides. Other sections own
// independent placements of the same field. Resolve an existing destination row
// by identity before removing an empty source row in the same widget.
export function placeField(layout: Layout, target: Location, name: string, newRow: boolean): Location {
  const group = layout[target.tab].groups[target.group]
  const current = group.rows[target.row ?? group.rows.length - 1]
  const before = current && group.rows.indexOf(current)
  let settings: Placement | undefined
  for (const widget of layout[target.tab].groups) {
    if ((widget.section ?? 0) !== (group.section ?? 0)) continue
    if (!widget.rows.some(row => row.includes(name))) continue
    settings = widget.settings?.[name]
    removePlacement(widget, name)
    break
  }
  const neighbor = current?.find(key => key !== name)
  const row = neighbor ? group.rows.findIndex(keys => keys.includes(neighbor)) : before ?? group.rows.length - 1
  const next = newRow ? Math.min(row + 1, group.rows.length) : row
  if (newRow || !group.rows[next]) group.rows.splice(next, 0, [name])
  else group.rows[next].push(name)
  setPlacement(group, name, settings)
  return { ...target, row: next, field: name }
}

export function placementId({ tab, group, field }: FieldLocation) {
  return tab + ':' + group + ':' + field
}

export function canSwap(layout: Layout, from: FieldLocation, to: FieldLocation, schema: Schema) {
  if (from.tab !== to.tab) return false
  const tab = layout[from.tab]
  const first = tab.groups[from.group]
  const second = tab.groups[to.group]
  if (!first?.rows.some(row => row.includes(from.field)) || !second?.rows.some(row => row.includes(to.field)) ||
    !eligible(schema, first, to.field) || !eligible(schema, second, from.field)) return false
  const a = first.section ?? 0
  const b = second.section ?? 0
  return a === b || from.field === to.field ||
    !sectionFields(tab, a).has(to.field) && !sectionFields(tab, b).has(from.field)
}

export function swapFields(layout: Layout, from: FieldLocation, to: FieldLocation, schema: Schema) {
  if (!canSwap(layout, from, to, schema)) return
  const next = structuredClone(layout)
  const groups = next[from.tab].groups
  const first = groups[from.group]
  const second = groups[to.group]
  const a = from.field
  const b = to.field
  if (first !== second) {
    const left = first.settings?.[a]
    const right = second.settings?.[b]
    setPlacement(first, a)
    setPlacement(second, b)
    setPlacement(first, b, right)
    setPlacement(second, a, left)
  }
  for (const widget of new Set([first, second])) {
    widget.rows = widget.rows.map(row => row.map(name => name === a ? b : name === b ? a : name))
  }
  return next
}

export function publishable(layout: Layout, schema: Schema) {
  const fields = layoutFields(layout)
  return fields.length <= 1000 && !!parseLayout(layout, fields, schema)
}
