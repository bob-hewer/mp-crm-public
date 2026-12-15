import { useEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError } from '../records'
import type { ColumnLayout } from '../ui/records/table-window'
import type { useWorkspacePreferences, WorkspaceSnapshot } from './preferences'
import type { Schema } from './schema'
import { fieldVisible, options, totalOperation as operation } from './schema'
import { colorPlan, colorSettings, colorTone, type ColorView } from './record-colors'
import { boardFields, boardSelection, columnTotal, lanes, maxTableMeasures } from './board-model'
import { summary, validSummary } from './dashboard-model'
import { calendarDisplay, calendarMapping, canCalendar, configuredSource } from './calendar-model'

const kind = z.enum(['table', 'list', 'gallery', 'board', 'analytics', 'calendar'])
export type ViewKind = z.infer<typeof kind>
// A single pipeline has an empty key. A selector key is unique within its object.
const key = z.union([kind, z.guid(), z.string().regex(/^pipeline:[A-Za-z0-9_-]{0,128}$/)])
const field = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)
const lane = z.string().nullable()
export { columnTotal, maxTableMeasures }
const column = z.strictObject({ field, width: z.int().min(40).max(4096).optional() })
const columnLayout = column.extend({ pinned: z.enum(['left', 'right']).optional() }).array().max(1000)
const tab = z.strictObject({
  mode: kind.optional(),
  columns: column.array().max(1000).optional(),
  visibleFields: field.array().min(1).max(1000).optional(),
  sort: z.array(z.strictObject({ field, desc: z.boolean().optional() })).max(5).optional(),
  layout: z.enum(['singleLine', 'twoLines']).optional(),
  listFields: z.strictObject({ top: field.array().max(2), bottom: field.array().max(2) }).optional(),
  listOrder: z.enum(['manual', 'automatic']).optional(),
  lines: z.enum(['oneLine', 'twoLines', 'fourLines']).optional(),
  image: z.enum(['avatar', 'cover']).optional(),
  format: z.enum(['portrait', 'square']).optional(),
  parentField: field.nullable().optional(),
  locked: z.boolean().optional(),
  groupBy: field.optional(),
  boardOrder: z.enum(['manual', 'automatic']).optional(),
  boardPipeline: z.string().max(128).optional(),
  extra: field.array().optional(),
  hidden: lane.array().optional(),
  laneOrder: lane.array().max(1001).optional(),
  boardTotal: z.strictObject({ field, op: operation }).nullable().optional(),
  colorColumns: z.boolean().optional(),
  createInOptions: z.string().array().max(1000).optional(),
  laneColors: z.array(z.strictObject({ key: lane, tone: colorTone })).optional(),
  boardColors: colorSettings.optional(),
  tableColors: colorSettings.optional(),
  totals: z.record(field, operation).optional(),
  calendar: calendarMapping.optional(),
  display: calendarDisplay.optional(),
  summary: summary.nullable().optional(),
  analyticsBy: z.union([field, z.literal('$all')]).optional(),
  measure: z.union([field, z.literal('$count')]).optional(),
})
const settings = z.strictObject({
  order: key.array().optional(),
  rowOrder: z.record(key, z.guid().array()).optional(),
  columnLayouts: z.record(key, columnLayout).optional(),
  tabs: z.record(key, tab).optional(),
  resources: z.record(key, z.guid().array().max(100)).optional(),
})
export const publishedViewSettings = settings.omit({ order: true, resources: true, rowOrder: true, columnLayouts: true })
export type ViewSettings = z.infer<typeof tab>
export type WorkspacePreferences = ReturnType<typeof useWorkspacePreferences>
type Settings = z.infer<typeof settings>
type Layout = z.infer<typeof columnLayout>

type AutomaticTab = {
  mode: ViewKind
  name?: string
  pipeline?: NonNullable<Schema['pipelines']>[number]
  inheritBoard?: boolean
}

export function automaticTabs(schema: Schema, groups: string[], board?: ViewSettings) {
  const tabs = new Map<string, AutomaticTab>([['table', { mode: 'table' }]])
  const defaults = schema.views
  // A resource calendar displays bookings even when the resource itself has no dates.
  if ((defaults?.calendarEnabled || defaults?.scheduleStartField || schema.object === 'PlanningResource') && canCalendar(schema)) {
    tabs.set('calendar', { mode: 'calendar' })
  }
  // All variants share the stage and selector fields. Preserve an explicitly
  // configured legacy board without adding a duplicate of its pipeline.
  const selector = schema.pipelines?.[0]?.selector
  const labels = new Map(selector && schema.fields[selector]
    ? options(schema.fields[selector]).map(item => [item.key, item.label]) : [])
  if (board?.groupBy && groups.includes(board.groupBy) && board.groupBy !== schema.pipelines?.[0]?.field) {
    tabs.set('board', { mode: 'board' })
  }
  for (const graph of schema.pipelines ?? []) {
    if (!groups.includes(graph.field)) continue
    const translated = labels.get(graph.key)
    tabs.set('pipeline:' + graph.key, {
      mode: 'board', pipeline: graph,
      inheritBoard: board?.groupBy === graph.field && (!board.boardPipeline || board.boardPipeline === graph.key),
      name: translated && translated !== graph.key ? translated : graph.label || graph.key,
    })
  }
  return tabs
}

export function tabOrder(available: string[], favorites: string[], order: string[] = []) {
  const allowed = new Set(available)
  const stars = favorites.filter(id => allowed.has(id))
  const seen = new Set(stars)
  // The positions of favorite slots are personal UI choices. Their relative
  // order always follows the versioned favorites array from the views API.
  const sequence = [...new Set([...order.filter(id => allowed.has(id)), ...allowed])]
  let slot = 0
  return sequence.map(id => seen.has(id) ? stars[slot++] : id)
}

// A drag may occur on a filtered or paginated list. Replace only the
// visible slots, leaving the relative order of other rows intact.
export function mergeVisibleOrder(previous: string[], rows: string[]) {
  const visible = new Set(rows)
  let index = 0
  const next = Array.from(new Set(previous), id => visible.has(id) ? rows[index++] : id)
  return next.concat(rows.slice(index))
}

// Keep positions and widths for temporarily hidden fields. At the document
// limit, current fields take priority over entries left from an older catalog.
export function personalColumns(previous: Layout = [], fields: string[], styles: ColumnLayout): Layout {
  const kept = new Set(fields)
  for (const { field } of previous) if (kept.size < 1000) kept.add(field)
  const order = mergeVisibleOrder(previous.map(item => item.field).filter(key => kept.has(key)), fields)
  const stored = new Map(previous.map(item => [item.field, item]))
  return order.map(field => {
    const { width, pinned } = styles[field] ?? stored.get(field) ?? {}
    return { field, ...width && { width }, ...pinned && { pinned } }
  })
}

export function parentFields(schema: Schema) {
  return Object.keys(schema.fields).filter(name => {
    const item = schema.fields[name]
    return fieldVisible(item, 'list') && !item.multiple && item.targets?.includes(schema.object) &&
      item.attributes.some(attribute => attribute.role === 'id') &&
      (item.relation === 'one' || item.relation === 'parent' && item.attributes.some(attribute => attribute.role === 'type'))
  })
}

export function tableMeasures(schema: Schema, columns: string[], totals: ViewSettings['totals']) {
  const visible = new Set(columns)
  return Object.entries(totals ?? {}).flatMap(([column, op]) => {
    if (!visible.has(column) || !Object.hasOwn(schema.fields, column)) return []
    const source = columnTotal(schema.fields[column])
    if (!source?.operations.includes(op)) return []
    return [{ column, field: source.attr.key, kind: source.attr.kind, op, unit: op === 'count' ? undefined : source.unit }]
  })
}

// Shared documents can be read by every workspace user. Recheck even a
// restored preference against the current catalog before publishing it.
export function shareableSettings(schema: Schema, views: ColorView[], options: ViewSettings) {
  if (!boardSelection(schema, {}, options.boardPipeline)) return false
  if (options.summary && !validSummary(schema, options.summary)) return false
  const total = options.boardTotal
  if (total && (!Object.hasOwn(schema.fields, total.field) || !columnTotal(schema.fields[total.field])?.operations.includes(total.op))) return false
  const totals = Object.keys(options.totals ?? {})
  if (totals.length > maxTableMeasures || tableMeasures(schema, totals, options.totals).length !== totals.length) return false
  if (options.calendar && !configuredSource(schema, options.calendar)) return false
  const shared = views.filter(view => view.scope === 'shared')
  if ([options.boardColors, options.tableColors].some(rule => colorPlan(schema, shared, rule).invalid)) return false
  const visible = Object.entries(schema.fields).filter(([, field]) => fieldVisible(field, 'list'))
  const names = new Set(visible.map(([name]) => name))
  if (options.listFields) {
    const slots = [...options.listFields.top, ...options.listFields.bottom]
    if (new Set(slots).size !== slots.length || slots.some(key => !names.has(key))) return false
  }
  if (options.parentField && !parentFields(schema).includes(options.parentField) ||
      options.visibleFields?.some(key => !names.has(key)) ||
      options.columns?.some(column => !names.has(column.field)) ||
      options.sort?.some(term => !visible.some(([, field]) => field.attributes.some(attr => attr.sortable && attr.key === term.field))) ||
      options.extra?.some(key => !names.has(key)) ||
      options.analyticsBy && options.analyticsBy !== '$all' && !names.has(options.analyticsBy) ||
      options.measure && options.measure !== '$count' && !visible.some(([, field]) =>
        field.attributes.some(attr => attr.key === options.measure))) return false
  if (!options.groupBy) return !options.hidden?.length && !options.laneColors?.length && !options.laneOrder?.length && !options.createInOptions?.length
  if (!boardFields(schema).includes(options.groupBy)) return false
  const allowed = new Set(lanes(schema.fields[options.groupBy], key => key).map(item => item.value))
  if (options.createInOptions?.some(key => !allowed.has(key))) return false
  if (options.laneOrder?.some(key => !allowed.has(key)) || new Set(options.laneOrder).size !== (options.laneOrder?.length ?? 0)) return false
  return !options.hidden?.some(key => !allowed.has(key)) && !options.laneColors?.some(item => !allowed.has(item.key))
}

export function usePersonalDocument<T extends object>(key: `recordViews.${string}` | 'calendar' | 'cardSections', model: z.ZodType<T>,
  preferences?: WorkspacePreferences) {
  const snapshot = preferences?.read.data
  const raw = snapshot?.personal.values[key] ?? (key === 'calendar' ? snapshot?.workspace.values[key] : undefined)
  const parsed = useMemo(() => model.safeParse(raw === undefined ? {} : raw), [model, raw])
  const [draft, display] = useState<T>()
  const pending = useRef<T>(undefined)
  const [failure, setFailure] = useState<unknown>()
  const writing = useRef(false)
  const [written, setWritten] = useState<{ base: WorkspaceSnapshot; submitted: T }>()
  const save = preferences?.save
  // Start writes from the edit itself. The last resize or a follow-up to
  // publishing visibility must still reach the API if the table unmounts.
  function setDraft(change: T | ((previous?: T) => T), base = snapshot) {
    const next = typeof change === 'function' ? change(pending.current) : change
    pending.current = next
    display(next)
    if (!save || !base || failure) return
    if (!parsed.success) return setFailure(new RecordRequestError(409))
    if (writing.current) return
    if (written && written.base.personal.revision > base.personal.revision) base = written.base
    void flush(base, save)
  }
  async function flush(base: WorkspaceSnapshot, mutation: WorkspacePreferences['save']) {
    writing.current = true
    try {
      while (pending.current) {
        const submitted = pending.current
        const value = z.json().parse(submitted)
        base = await mutation.mutateAsync({ base, layer: 'personal', patch: { [key]: value } })
        if (pending.current === submitted) {
          setWritten({ base, submitted })
          return
        }
      }
    } catch (error) {
      setFailure(error)
    } finally {
      writing.current = false
    }
  }
  // Keep the submitted values visible until the query observes the response.
  useEffect(() => {
    if (!written || !snapshot || snapshot.personal.revision < written.base.personal.revision) return
    setWritten(undefined)
    if (pending.current === written.submitted) {
      pending.current = undefined
      display(undefined)
    }
  }, [snapshot, written])
  const busy = !!draft || !!save?.isPending || !!preferences?.read.isFetching
  async function reload() {
    const result = await preferences?.read.refetch()
    if (result?.isError) return setFailure(result.error)
    pending.current = undefined
    display(undefined)
    setWritten(undefined)
    setFailure(undefined)
    save?.reset()
  }
  // The dialog can close while shared defaults are still saving. Resume any
  // personal edits made in that interval against the acknowledged revision.
  function finishPublication(result?: WorkspaceSnapshot) {
    writing.current = false
    if (result && pending.current && parsed.success && save) void flush(result, save)
  }
  return { current: draft ?? parsed.data, setDraft, busy, failure, reload, setFailure, writing, finishPublication }
}

export function useViewSettings(object: string, preferences?: WorkspacePreferences) {
  const key = `recordViews.${object}` as const
  const snapshot = preferences?.read.data
  const shared = snapshot?.workspace.values[key]
  const baseline = useMemo(() => publishedViewSettings.safeParse(shared === undefined ? {} : shared), [shared])
  const { current: value, setDraft, busy, failure, reload, setFailure, writing, finishPublication } =
    usePersonalDocument(key, settings, preferences)
  const current: Settings = value ?? {}
  const save = preferences?.save
  const tabs = useMemo(() => {
    const tabs = { ...baseline.data?.tabs }
    for (const [id, personal] of Object.entries(current.tabs ?? {})) {
      const base = tabs[id]
      // Lanes belong to one grouping field, even when two fields share a key.
      const changed = base?.groupBy && personal.groupBy && personal.groupBy !== base.groupBy
      tabs[id] = { ...base, ...changed && { hidden: [], laneColors: [], laneOrder: [], createInOptions: undefined }, ...personal }
    }
    return tabs
  }, [baseline.data, current.tabs])
  function update(id: string, patch: ViewSettings, layout?: Layout, published?: WorkspaceSnapshot) {
    const previous = current.tabs?.[id] ?? {}
    const changed = patch.groupBy && tabs[id]?.groupBy && patch.groupBy !== tabs[id].groupBy
    const merged = { ...previous, ...changed && { hidden: [], laneColors: [], laneOrder: [], createInOptions: undefined }, ...patch }
    const next = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined))
    const changedTab = JSON.stringify(previous) !== JSON.stringify(next)
    if (!changedTab && !layout) return
    setDraft(draft => {
      const base = draft ?? current
      return { ...base,
        ...changedTab && { tabs: { ...base.tabs, [id]: tab.parse(next) } },
        ...layout && { columnLayouts: { ...base.columnLayouts, [id]: layout } },
      }
    }, published)
  }
  function remove(id: string, keepPosition = false) {
    if (!current.order?.includes(id) && !current.tabs?.[id] && !current.resources?.[id] && !current.rowOrder?.[id] && !current.columnLayouts?.[id]) return
    const next = { ...current }
    if (next.order && !keepPosition) next.order = next.order.filter(key => key !== id)
    if (next.tabs) {
      next.tabs = { ...next.tabs }
      delete next.tabs[id]
    }
    if (next.rowOrder) {
      next.rowOrder = { ...next.rowOrder }
      delete next.rowOrder[id]
    }
    if (next.columnLayouts) {
      next.columnLayouts = { ...next.columnLayouts }
      delete next.columnLayouts[id]
      if (!Object.keys(next.columnLayouts).length) delete next.columnLayouts
    }
    if (next.resources) {
      next.resources = { ...next.resources }
      delete next.resources[id]
    }
    setDraft(next)
  }
  async function publish(id: string, options?: ViewSettings) {
    if (!save || !snapshot?.canManage || busy || writing.current || failure) return
    if (!baseline.success) {
      setFailure(new RecordRequestError(409))
      return
    }
    const tabs = { ...baseline.data.tabs }
    if (options) tabs[id] = tab.parse(options)
    else delete tabs[id]
    writing.current = true
    let result: WorkspaceSnapshot | undefined
    try {
      const value = Object.keys(tabs).length ? z.json().parse({ tabs }) : undefined
      result = await save.mutateAsync({ base: snapshot, layer: 'workspace', patch: { [key]: value } })
      return result
    } catch (error) {
      setFailure(error)
    } finally {
      finishPublication(result)
    }
  }
  return { order: current.order, tabs, own: current.tabs, defaults: baseline.data?.tabs, busy, publish,
    rowOrder: current.rowOrder, columnLayouts: current.columnLayouts,
    reorderRows(id: string, rows: string[]) {
      setDraft(draft => {
        const base = draft ?? current
        const order = mergeVisibleOrder(base.rowOrder?.[id] ?? [], rows)
        return { ...base, rowOrder: { ...base.rowOrder, [id]: order },
          tabs: { ...base.tabs, [id]: { ...base.tabs?.[id], listOrder: 'manual' } } }
      })
    },
    resources: current.resources, pickResources: (id: string, resources: string[]) =>
      setDraft({ ...current, resources: { ...current.resources, [id]: resources } }),
    update, remove, reset: (id: string) => remove(id, true), failure, reload,
    reorder: (order: string[]) => setDraft({ ...current, order }) }
}
