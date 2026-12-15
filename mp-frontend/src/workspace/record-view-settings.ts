import { useEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError } from '../records'
import type { useWorkspacePreferences } from './preferences'
import type { Schema } from './schema'
import { fieldVisible, totalOperation as operation } from './schema'
import { colorPlan, colorSettings, colorTone, type ColorView } from './record-colors'
import { boardFields, boardSelection, columnTotal, lanes, maxTableMeasures } from './board-model'
import { summary, validSummary } from './dashboard-model'
import { calendarDisplay, calendarMapping, configuredSource } from './calendar-model'

const kind = z.enum(['table', 'list', 'gallery', 'board', 'analytics', 'calendar'])
const key = z.union([kind, z.guid()])
const field = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)
const lane = z.union([z.string(), z.boolean(), z.null()])
export { columnTotal, maxTableMeasures }
// Built-in table defaults can come from an imported workspace. A selected
// saved view owns its complete column and sort definitions independently.
const tab = z.strictObject({
  mode: kind.optional(),
  columns: z.array(z.strictObject({ field, width: z.int().min(40).max(4096).optional() })).max(1000).optional(),
  sort: z.array(z.strictObject({ field, desc: z.boolean().optional() })).max(5).optional(),
  layout: z.enum(['singleLine', 'twoLines']).optional(),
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
  laneOrder: lane.array().max(32).optional(),
  boardTotal: z.strictObject({ field, op: operation }).nullable().optional(),
  colorColumns: z.boolean().optional(),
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
  tabs: z.record(key, tab).optional(),
  resources: z.record(key, z.guid().array().max(100)).optional(),
})
export const publishedViewSettings = settings.omit({ order: true, resources: true, rowOrder: true })
export type ViewSettings = z.infer<typeof tab>
export type WorkspacePreferences = ReturnType<typeof useWorkspacePreferences>
type Settings = z.infer<typeof settings>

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
  if (options.parentField && !parentFields(schema).includes(options.parentField) ||
      options.columns?.some(column => !names.has(column.field)) ||
      options.sort?.some(term => !visible.some(([, field]) => field.attributes.some(attr => attr.sortable && attr.key === term.field))) ||
      options.extra?.some(key => !names.has(key)) ||
      options.analyticsBy && options.analyticsBy !== '$all' && !names.has(options.analyticsBy) ||
      options.measure && options.measure !== '$count' && !visible.some(([, field]) =>
        field.attributes.some(attr => attr.key === options.measure))) return false
  if (!options.groupBy) return !options.hidden?.length && !options.laneColors?.length && !options.laneOrder?.length
  if (!boardFields(schema).includes(options.groupBy)) return false
  const allowed = new Set(lanes(schema.fields[options.groupBy], key => key).map(item => item.value))
  if (options.laneOrder?.some(key => !allowed.has(key)) || new Set(options.laneOrder).size !== (options.laneOrder?.length ?? 0)) return false
  return !options.hidden?.some(key => !allowed.has(key)) && !options.laneColors?.some(item => !allowed.has(item.key))
}

export function usePersonalDocument<T extends object>(key: `recordViews.${string}` | 'calendar', model: z.ZodType<T>,
  preferences?: WorkspacePreferences) {
  const snapshot = preferences?.read.data
  const raw = snapshot?.personal.values[key] ?? (key === 'calendar' ? snapshot?.workspace.values[key] : undefined)
  const parsed = useMemo(() => model.safeParse(raw === undefined ? {} : raw), [model, raw])
  const [draft, setDraft] = useState<T>()
  const [failure, setFailure] = useState<unknown>()
  const writing = useRef(false)
  const [written, setWritten] = useState<{ revision: number; submitted: T }>()
  const save = preferences?.save
  // Multiple quick changes share the latest draft. A subsequent write starts
  // only once the previous response has updated both document revisions.
  useEffect(() => {
    if (!draft || failure || !save || save.isPending || writing.current || !snapshot) return
    // A mutation can finish before the query observer receives the new
    // snapshot. Keep the submitted values visible across that gap.
    if (written) {
      if (snapshot.personal.revision < written.revision) return
      setWritten(undefined)
      if (draft === written.submitted) {
        setDraft(undefined)
        return
      }
    }
    if (!parsed.success) {
      setFailure(new RecordRequestError(409))
      return
    }
    writing.current = true
    const value = z.json().parse(draft)
    void save.mutateAsync({ base: snapshot, layer: 'personal', patch: { [key]: value } })
      .then(result => {
        setWritten({ revision: result.personal.revision, submitted: draft })
      })
      .catch(error => setFailure(error))
      .finally(() => { writing.current = false })
  }, [draft, failure, key, parsed.success, save, snapshot, written])
  const busy = !!draft || !!save?.isPending || !!preferences?.read.isFetching
  async function reload() {
    const result = await preferences?.read.refetch()
    if (result?.isError) return setFailure(result.error)
    setDraft(undefined)
    setWritten(undefined)
    setFailure(undefined)
    save?.reset()
  }
  return { current: draft ?? parsed.data, setDraft, busy, failure, reload, setFailure, writing }
}

export function useViewSettings(object: string, preferences?: WorkspacePreferences) {
  const key = `recordViews.${object}` as const
  const snapshot = preferences?.read.data
  const shared = snapshot?.workspace.values[key]
  const baseline = useMemo(() => publishedViewSettings.safeParse(shared === undefined ? {} : shared), [shared])
  const { current: value, setDraft, busy, failure, reload, setFailure, writing } = usePersonalDocument(key, settings, preferences)
  const current: Settings = value ?? {}
  const save = preferences?.save
  const tabs = useMemo(() => {
    const tabs = { ...baseline.data?.tabs }
    for (const [id, personal] of Object.entries(current.tabs ?? {})) {
      const base = tabs[id]
      // Lanes belong to one grouping field, even when two fields share a key.
      const changed = base?.groupBy && personal.groupBy && personal.groupBy !== base.groupBy
      tabs[id] = { ...base, ...changed && { hidden: [], laneColors: [], laneOrder: [] }, ...personal }
    }
    return tabs
  }, [baseline.data, current.tabs])
  function update(id: string, patch: ViewSettings) {
    const previous = current.tabs?.[id] ?? {}
    const changed = patch.groupBy && tabs[id]?.groupBy && patch.groupBy !== tabs[id].groupBy
    const merged = { ...previous, ...changed && { hidden: [], laneColors: [], laneOrder: [] }, ...patch }
    const next = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined))
    if (JSON.stringify(previous) === JSON.stringify(next)) return
    setDraft({ ...current, tabs: { ...current.tabs, [id]: tab.parse(next) } })
  }
  function remove(id: string, keepPosition = false) {
    if (!current.order?.includes(id) && !current.tabs?.[id] && !current.resources?.[id] && !current.rowOrder?.[id]) return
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
    if (next.resources) {
      next.resources = { ...next.resources }
      delete next.resources[id]
    }
    setDraft(next)
  }
  async function publish(id: string, options?: ViewSettings) {
    if (!save || !snapshot?.canManage || busy || writing.current || failure) return
    if (!baseline.success) return setFailure(new RecordRequestError(409))
    const tabs = { ...baseline.data.tabs }
    if (options) tabs[id] = tab.parse(options)
    else delete tabs[id]
    writing.current = true
    try {
      const value = Object.keys(tabs).length ? z.json().parse({ tabs }) : undefined
      await save.mutateAsync({ base: snapshot, layer: 'workspace', patch: { [key]: value } })
    } catch (error) {
      setFailure(error)
    } finally {
      writing.current = false
    }
  }
  return { order: current.order, tabs, own: current.tabs, defaults: baseline.data?.tabs, busy, publish,
    rowOrder: current.rowOrder,
    reorderRows(id: string, rows: string[]) {
      setDraft(draft => {
        const base = draft ?? current
        const order = mergeVisibleOrder(base.rowOrder?.[id] ?? [], rows)
        return { ...base, rowOrder: { ...base.rowOrder, [id]: order } }
      })
    },
    resources: current.resources, pickResources: (id: string, resources: string[]) =>
      setDraft({ ...current, resources: { ...current.resources, [id]: resources } }),
    update, remove, reset: (id: string) => remove(id, true), failure, reload,
    reorder: (order: string[]) => setDraft({ ...current, order }) }
}
