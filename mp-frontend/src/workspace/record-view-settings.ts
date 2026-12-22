import { skipToken, useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { displayPath, projectionKeys } from './display-path'
import { RecordRequestError } from '../records'
import { colorAccent } from '../ui/catalog-colors'
import type { ColumnLayout } from '../ui/records/table-window'
import type { useWorkspacePreferences, WorkspaceSnapshot } from './preferences'
import type { Schema } from './schema'
import { fieldVisible, layoutFields, listFields, totalOperation as operation, valueFields } from './schema'
import { layoutQuery } from './card-layout-model'
import { quiet } from './runtime'
import { colorPlan, colorSettings, colorTone, type ColorView } from './record-colors'
import { boardFields, boardSelection, columnTotal, lanes, maxTableMeasures } from './board-model'
import { summary, validSummary } from './dashboard-model'
import { calendarDisplay, calendarMapping, canCalendar, configuredSource } from './calendar-model'
import { taskScopes } from './task-model'
import { listBadgeFields, listGroupFields, listSlots, listSumFields } from './list-model'

const kind = z.enum(['table', 'list', 'gallery', 'board', 'analytics', 'calendar'])
export type ViewKind = z.infer<typeof kind>
// Older single-pipeline boards used an empty suffix.
const key = z.union([kind, z.guid(), z.string().regex(/^pipeline:[A-Za-z0-9_-]{0,128}$/)])
const viewName = z.string().trim().min(1).max(128)
const field = z.string().regex(/^[a-z][A-Za-z0-9]{0,127}$/)
const lane = z.string().nullable()
export const maxBoardLanes = 1001
export { columnTotal, maxTableMeasures }
const column = z.strictObject({ field, width: z.int().min(40).max(4096).optional() })
const columnLayout = column.extend({ field: displayPath, pinned: z.enum(['left', 'right']).optional() }).array().max(1000)
export const viewDisplay = z.strictObject({
  mode: kind.optional(),
  filterId: z.guid().nullable().optional(),
  filterFavorites: z.array(z.guid()).max(200).optional(),
  columns: column.array().max(1000).optional(),
  visibleFields: displayPath.array().min(1).max(1000).optional(),
  sort: z.array(z.strictObject({ field, desc: z.boolean().optional() })).max(5).optional(),
  layout: z.enum(['singleLine', 'twoLines']).optional(),
  listFields: z.strictObject({
    top: displayPath.array().max(2), bottom: displayPath.array().max(2),
    detail: displayPath.nullable().optional(),
    badge: field.nullable().optional(), endBadge: field.nullable().optional(),
    image: z.enum(['avatar', 'cover', 'none']).optional(),
  }).optional(),
  listOrder: z.enum(['manual', 'automatic']).optional(),
  listGroupBy: field.nullable().optional(),
  listGroupSum: field.nullable().optional(),
  lines: z.enum(['oneLine', 'twoLines', 'fourLines']).optional(),
  image: z.enum(['avatar', 'cover', 'none']).optional(),
  format: z.enum(['portrait', 'square']).optional(),
  parentField: field.nullable().optional(),
  locked: z.boolean().optional(),
  groupBy: field.optional(),
  boardOrder: z.enum(['manual', 'automatic']).optional(),
  standaloneBoard: z.boolean().optional(),
  boardPipeline: z.string().max(128).optional(),
  extra: displayPath.array().optional(),
  hidden: lane.array().optional(),
  laneOrder: lane.array().max(maxBoardLanes).optional(),
  boardTotal: z.strictObject({ field, op: operation }).nullable().optional(),
  colorColumns: z.boolean().optional(),
  createInOptions: z.string().array().max(1000).optional(),
  quickEntry: z.boolean().optional(),
  quickEntryHidden: z.string().array().max(maxBoardLanes).optional(),
  // Accept both historic formats, then drop them so they cannot mask or republish catalog colors.
  laneColors: z.array(z.union([
    z.strictObject({ key: lane, color: z.string().refine(value => !!colorAccent(value)) }),
    z.strictObject({ key: lane, tone: colorTone }),
  ])).optional(),
  boardColors: colorSettings.optional(),
  tableColors: colorSettings.optional(),
  totals: z.record(field, operation).optional(),
  calendar: calendarMapping.optional(),
  display: calendarDisplay.optional(),
  summary: summary.nullable().optional(),
  analyticsBy: z.union([field, z.literal('$all')]).optional(),
  measure: z.union([field, z.literal('$count')]).optional(),
}).transform(({ laneColors: _legacy, ...view }) => view)
const baseSettings = z.strictObject({
  order: key.array().optional(),
  names: z.record(key, viewName).optional(),
  rowOrder: z.record(key, z.guid().array()).optional(),
  columnLayouts: z.record(key, columnLayout).optional(),
  tabs: z.record(key, viewDisplay).optional(),
  resources: z.record(key, z.guid().array().max(100)).optional(),
})
export const publishedViewSettings = baseSettings.omit({ order: true, names: true, resources: true, rowOrder: true, columnLayouts: true })
// An aggregate task board has no board ID. Keep its fields separate from
// the list's own settings and from the defaults for all tasks.
const virtualList = z.string().regex(/^(?:inbox|crm-[A-Z][A-Za-z0-9]{0,127})$/)
const taskList = z.union([z.guid(), virtualList, z.enum(taskScopes)])
const personalKey = z.union([key, z.templateLiteral(['task:', virtualList]),
  z.templateLiteral(['task:', z.enum(['boards', 'assignee', 'week']), ':', taskList])])
const settings = baseSettings.extend({ tabs: z.record(personalKey, viewDisplay).optional() })

export function taskBoardViewKey(scope: string, boardId?: string) {
  return boardId ?? (taskList.safeParse(scope).success ? 'task:boards:' + scope : 'board')
}

export type ViewSettings = z.infer<typeof viewDisplay>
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
  // An imported pipeline can still own the old board's settings. Changing an
  // independent board to the same stage field must not merge those two tabs.
  if (board?.groupBy && groups.includes(board.groupBy) && (board.standaloneBoard || board.groupBy !== schema.pipelines?.[0]?.field)) {
    tabs.set('board', { mode: 'board' })
  }
  for (const graph of schema.pipelines ?? []) {
    if (!groups.includes(graph.field)) continue
    tabs.set('pipeline:' + graph.key, {
      mode: 'board', pipeline: graph,
      inheritBoard: !board?.standaloneBoard && board?.groupBy === graph.field && (!board.boardPipeline || board.boardPipeline === graph.key),
      name: graph.label,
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

export function galleryImage(schema: Schema): { field: string; mode: 'avatar' | 'cover' } | undefined {
  for (const [field, info] of Object.entries(schema.fields)) {
    if (info.type !== 'image' || !fieldVisible(info, 'list') || !fieldVisible(info, 'compact')) continue
    const mode = info.settings?.mode
    if (mode === 'avatar' || mode === 'cover') return { field, mode }
  }
}

// Lists and galleries share the card layout so publishing it updates both.
export function useRecordImage(schema: Schema | undefined, active: boolean) {
  const candidate = active && schema ? galleryImage(schema) : undefined
  const query = schema && layoutQuery(schema, 'compact')
  const card = useQuery({ ...quiet, queryKey: query?.queryKey ?? ['crm', 'layout', null],
    queryFn: query?.queryFn ?? skipToken, enabled: !!candidate })
  const placed = candidate && card.isSuccess && card.data.layout && layoutFields(card.data.layout).includes(candidate.field)
  return { available: placed ? candidate : undefined, pending: !!candidate && card.isPending }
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
  if (!totals) return []
  // Board totals address scalar fields directly. Table footers can group
  // several saved totals into the same composite display column.
  const targets = new Map<string, string>()
  for (const column of columns) {
    for (const key of projectionKeys([column], schema)) targets.set(key, column)
  }
  return Object.entries(totals).flatMap(([column, op]) => {
    const target = targets.get(column)
    if (!target || !Object.hasOwn(schema.fields, column)) return []
    const source = columnTotal(schema.fields[column])
    if (!source?.operations.includes(op)) return []
    return [{ column, target, field: source.attr.key, kind: source.attr.kind, op, unit: op === 'count' ? undefined : source.unit }]
  })
}

// Shared documents can be read by every workspace user. Recheck even a
// restored preference against the current catalog before publishing it.
export function shareableSettings(schema: Schema, views: ColorView[], options: ViewSettings) {
  if (options.filterFavorites || !boardSelection(schema, {}, options.boardPipeline)) return false
  if (options.summary && !validSummary(schema, options.summary)) return false
  const total = options.boardTotal
  if (total && (!Object.hasOwn(schema.fields, total.field) || !columnTotal(schema.fields[total.field])?.operations.includes(total.op))) return false
  const totals = Object.keys(options.totals ?? {})
  if (totals.length > maxTableMeasures || tableMeasures(schema, totals, options.totals).length !== totals.length) return false
  if (options.calendar && !configuredSource(schema, options.calendar)) return false
  const shared = views.filter(view => view.scope === 'shared')
  if (options.filterId && !shared.some(view => view.id === options.filterId && view.filter)) return false
  if ([options.boardColors, options.tableColors].some(rule => colorPlan(schema, shared, rule).invalid)) return false
  const display = listFields(schema)
  // Restored selections can still refer to authorized component names.
  const names = new Set([...display, ...projectionKeys(display, schema)])
  const values = valueFields(schema)
  if (options.listFields) {
    const slots = listSlots(options.listFields)
    const badges = listBadgeFields(schema)
    if (new Set(slots).size !== slots.length || slots.some(key => !names.has(key) || schema.fields[key]?.type === 'image') ||
        [options.listFields.badge, options.listFields.endBadge].some(key => key && !badges.includes(key))) return false
  }
  if (options.parentField && !parentFields(schema).includes(options.parentField) ||
      options.listGroupBy && !listGroupFields(schema).includes(options.listGroupBy) ||
      options.listGroupSum && !listSumFields(schema).includes(options.listGroupSum) ||
      options.visibleFields?.some(key => !names.has(key)) ||
      options.columns?.some(column => !names.has(column.field)) ||
      options.sort?.some(term => !values.some(key => schema.fields[key].attributes.some(attr => attr.sortable && attr.key === term.field))) ||
      options.extra?.some(key => !names.has(key)) ||
      options.analyticsBy && options.analyticsBy !== '$all' && !values.includes(options.analyticsBy) ||
      options.measure && options.measure !== '$count' && !values.some(key =>
        schema.fields[key].attributes.some(attr => attr.key === options.measure))) return false
  if (!options.groupBy) return !options.hidden?.length && !options.laneOrder?.length &&
    !options.createInOptions?.length && !options.quickEntryHidden?.length
  if (!boardFields(schema).includes(options.groupBy)) return false
  const allowed = new Set(lanes(schema.fields[options.groupBy], key => key).map(item => item.value))
  if (options.createInOptions?.some(key => !allowed.has(key)) || options.quickEntryHidden?.some(key => !allowed.has(key))) return false
  if (options.laneOrder?.some(key => !allowed.has(key)) || new Set(options.laneOrder).size !== (options.laneOrder?.length ?? 0)) return false
  return !options.hidden?.some(key => !allowed.has(key))
}

export function usePersonalDocument<T extends object>(key: `recordViews.${string}` | `relatedTable.${string}` | 'calendar' | 'cardSections' | 'taskNavigation' | 'taskViews' | 'sidebarFolders', model: z.ZodType<T>,
  preferences?: WorkspacePreferences) {
  const snapshot = preferences?.read.data
  const raw = snapshot?.personal.values[key] ?? (key === 'calendar' || key === 'sidebarFolders' ? snapshot?.workspace.values[key] : undefined)
  const parsed = useMemo(() => model.safeParse(raw === undefined ? {} : raw), [model, raw])
  const [draft, display] = useState<T>()
  const pending = useRef<T>(undefined)
  const [failure, setFailure] = useState<unknown>()
  const rejectedBase = useRef<WorkspaceSnapshot>(undefined)
  const writing = useRef(false)
  const sectionWrite = useRef<{ timer: ReturnType<typeof setTimeout>; submit: () => void }>(undefined)
  useEffect(() => () => sectionWrite.current?.submit(), [])
  const [written, setWritten] = useState<{ base: WorkspaceSnapshot; submitted: T }>()
  const save = preferences?.save
  // Start writes from the edit itself. The last resize or a follow-up to
  // publishing visibility must still reach the API if the table unmounts.
  function setDraft(change: T | ((previous?: T) => T), base = snapshot) {
    const next = typeof change === 'function' ? change(pending.current) : change
    pending.current = next
    display(next)
    if (!save || !base) return
    if (failure) {
      if (!rejectedBase.current) return
      // Correct a rejected edit against its own revision. An intervening
      // update must still surface a conflict instead of being overwritten.
      base = rejectedBase.current
      rejectedBase.current = undefined
      setFailure(undefined)
    }
    if (!parsed.success) return setFailure(new RecordRequestError(409))
    if (writing.current) return
    if (written && written.base.personal.revision > base.personal.revision) base = written.base
    if (key === 'cardSections') {
      // Saving invalidates the workspace query. Coalesce rapid toggles and keep
      // that render outside the panel's 200 ms transition. Capture the original
      // revision so a concurrent edit still goes through conflict detection.
      clearTimeout(sectionWrite.current?.timer)
      const revision = base
      const submit = sectionWrite.current?.submit ?? (() => {
        clearTimeout(sectionWrite.current?.timer)
        sectionWrite.current = undefined
        void flush(revision, save)
      })
      sectionWrite.current = { timer: setTimeout(submit, 250), submit }
    } else void flush(base, save)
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
      // The sidebar reports a failed disclosure save and returns to the
      // server state. Other editors keep their unsaved draft for review.
      if (key === 'sidebarFolders') {
        pending.current = undefined
        display(undefined)
        void preferences?.read.refetch()
        return
      }
      if (key.startsWith('recordViews.') && !(error instanceof RecordRequestError && error.status === 409)) {
        rejectedBase.current = base
      }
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
    rejectedBase.current = undefined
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

// A single graph used to have no public key. Resolve its preferences before
// merging layers so adding a second graph keeps the primary board intact.
export function resolvePrimaryBoard(settings: Settings, primary?: string): Settings {
  const legacy = 'pipeline:'
  if (!primary) return settings
  const id = legacy + primary
  function resolve<T>(items: Record<string, T>) {
    if (!(legacy in items)) return items
    const { [legacy]: old, ...rest } = items
    return { [id]: old, ...rest }
  }
  return {
    ...settings,
    ...settings.tabs && { tabs: resolve(settings.tabs) },
    ...settings.names && { names: resolve(settings.names) },
    ...settings.order?.includes(legacy) && {
      order: settings.order.includes(id) ? settings.order.filter(key => key !== legacy)
        : settings.order.map(key => key === legacy ? id : key),
    },
  }
}

export function useViewSettings(object: string, preferences?: WorkspacePreferences, primary?: string) {
  const key = `recordViews.${object}` as const
  const snapshot = preferences?.read.data
  const shared = snapshot?.workspace.values[key]
  const baseline = useMemo(() => {
    const parsed = publishedViewSettings.safeParse(shared === undefined ? {} : shared)
    return parsed.success ? { success: true, data: resolvePrimaryBoard(parsed.data, primary) } as const : parsed
  }, [shared, primary])
  const { current: value, setDraft, busy, failure, reload, setFailure, writing, finishPublication } =
    usePersonalDocument(key, settings, preferences)
  const current = useMemo(() => resolvePrimaryBoard(value ?? {}, primary), [value, primary])
  const save = preferences?.save
  const tabs = useMemo(() => {
    const tabs = { ...baseline.data?.tabs }
    for (const [id, personal] of Object.entries(current.tabs ?? {})) {
      const base = tabs[id]
      // Lanes belong to one grouping field, even when two fields share a key.
      const changed = base?.groupBy && personal.groupBy && personal.groupBy !== base.groupBy
      tabs[id] = { ...base, ...changed && { hidden: [], laneOrder: [], createInOptions: undefined, quickEntryHidden: undefined }, ...personal }
    }
    return tabs
  }, [baseline.data, current.tabs])
  function update(id: string, patch: ViewSettings, layout?: Layout, published?: WorkspaceSnapshot) {
    const previous = current.tabs?.[id] ?? {}
    const changed = patch.groupBy && tabs[id]?.groupBy && patch.groupBy !== tabs[id].groupBy
    const merged = { ...previous, ...changed && { hidden: [], laneOrder: [], createInOptions: undefined, quickEntryHidden: undefined }, ...patch }
    const next = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined))
    const changedTab = JSON.stringify(previous) !== JSON.stringify(next)
    if (!changedTab && !layout) return
    setDraft(draft => {
      const base = draft ?? current
      return { ...base,
        ...changedTab && { tabs: { ...base.tabs, [id]: viewDisplay.parse(next) } },
        ...layout && { columnLayouts: { ...base.columnLayouts, [id]: layout } },
      }
    }, published)
  }
  function withName(base: Settings, id: string, name?: string) {
    const names = { ...base.names }
    if (name === undefined) delete names[id]
    else names[id] = name
    const next: Settings = { ...base, names }
    if (!Object.keys(names).length) delete next.names
    return next
  }
  function rename(id: string, name?: string) {
    const value = name === undefined ? undefined : viewName.parse(name)
    if (current.names?.[id] === value) return
    setDraft(draft => withName(draft ?? current, id, value))
  }
  function remove(id: string) {
    if (!current.order?.includes(id) && !current.names?.[id] && !current.tabs?.[id] &&
      !current.resources?.[id] && !current.rowOrder?.[id] && !current.columnLayouts?.[id]) return
    const next = withName(current, id)
    if (next.order) next.order = next.order.filter(key => key !== id)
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
  async function publish(id: string, options: ViewSettings) {
    if (!save || !snapshot?.canManage || busy || writing.current || failure) return
    if (!baseline.success) {
      setFailure(new RecordRequestError(409))
      return
    }
    const tabs = { ...baseline.data.tabs, [id]: viewDisplay.parse(options) }
    writing.current = true
    let result: WorkspaceSnapshot | undefined
    try {
      const value = z.json().parse({ tabs })
      result = await save.mutateAsync({ base: snapshot, layer: 'workspace', patch: { [key]: value } })
      return result
    } catch (error) {
      setFailure(error)
    } finally {
      finishPublication(result)
    }
  }
  return { order: current.order, names: current.names ?? {}, rename, tabs, own: current.tabs, defaults: baseline.data?.tabs, busy, publish,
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
    update, remove, failure, reload,
    reorder: (order: string[]) => setDraft({ ...current, order }) }
}
