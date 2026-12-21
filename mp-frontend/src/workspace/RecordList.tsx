import { Tabs } from '@base-ui/react/tabs'
import { useMutation } from '@tanstack/react-query'
import {
  IconCalendarMonth, IconChartBar, IconChecks, IconFilter, IconLayoutKanban, IconList, IconPhoto,
  IconPencil, IconPlus, IconTable, IconX,
} from '@tabler/icons-react'
import { lazy, Suspense, useContext, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { z } from 'zod'
import type { LiveQuery, LiveRecords } from '../record-live'
import { RecordRequestError, request, type RecordValues } from '../records'
import { initialCardLayout, panelInset } from '../ui/card/card-layout'
import { ButtonControl } from '../ui/ActionControls'
import { useLabels as usePrimitiveLabels } from '../ui/primitive-preview'
import { CalendarToolbarContext, nextViewName, useViewRename, viewAfterRemoval, ViewTab, ViewTabList, ViewTabMenu } from '../ui/ViewTabs'
import { SortableViewTab, SortableViewTabs, viewTabLayout } from '../ui/SortableViewTab'
import { LocalSearch } from '../ui/shell/ShellSearch'
import { searchLabels, searchTerm } from '../ui/shell/search-data'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { ColumnLayout } from '../ui/records/table-window'
import { ActionSubmenu, commandGroups, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { projectionKeys } from './display-path'
import { displayAliases, displayKeys, listFields, valueFields, type CatalogItem } from './schema'
import { ExchangeActions } from '../ui/shell/ShellActions'
import { useShellLabels } from '../ui/shell/shell-labels'
import { type Screen, useLabels } from './runtime'
import { defaultPipelineLabel } from './pipeline'
import { useWorkspaceState } from './workspace-state'
import type { ViewSource } from './card-navigation'
import { canEditMetadata, type WorkspaceSnapshot } from './preferences'
import { FilterTags } from './Filter'
import { combineFilter, filterPresets, type Preset } from './filter-model'
import { useBulk } from './Bulk'
import { useListActions } from './Actions'
import type { BoardRequest } from './AddBoardDialog'
import { Board, BoardVisibleFields, Analytics } from './Boards'
import { boardFields, boardSort, dimensions } from './board-model'
import { useBookingAccess } from './useBookingAccess'
import { calendarFields } from './calendar-model'
import { useExchange } from './Exchange'
import { useIdentityActions } from './Identity'
import { initialAppearance, RecordListRows, type Appearance, type CheckedRows, type RowMode } from './RecordListRows'
import { ListSettings } from './ListSettings'
import { listProjection, listSlots } from './list-model'
import { useRelatedFields } from './useRelationColumns'
import { SortDialog, ViewDialog, VisibleColumns, type ViewSubmission } from './RecordListDialogs'
import { DirectoryToolbar } from './SettingsTabs'
import { ListQueries, useLocalSearch } from './local-search'
import { PendingRecordList, useViewBarHeight, ViewQueryActions } from './PendingRecordList'
import { RecordViewShare } from './RecordViewShare'
import { SmartFilters, type SmartFilterWrite } from './RecordListFilters'
import { useSavedViews, view, type Saved, type Views } from './saved-views'
import { RecordColors } from './RecordColors'
import { colorPlan } from './record-colors'
import { automaticTabs, parentFields, personalColumns, shareableSettings, tabOrder, useRecordImage, useViewSettings, type ViewKind, type ViewSettings, type WorkspacePreferences } from './record-view-settings'

const Calendar = lazy(async () => ({ default: (await import('./Calendar')).Calendar }))
const AddBoardDialog = lazy(async () => ({ default: (await import('./AddBoardDialog')).AddBoardDialog }))
const BoardWip = lazy(async () => ({ default: (await import('./BoardWip')).BoardWip }))
export type { Saved } from './saved-views'
const icons = { table: IconTable, list: IconList, gallery: IconPhoto, board: IconLayoutKanban, calendar: IconCalendarMonth, analytics: IconChartBar }
const rowModes: RowMode[] = ['table', 'list', 'gallery']
const identityOrder = new Map([
  ['User', ['name', 'login', 'email', 'roles', 'groups', 'createdAt']],
  ['Group', ['name', 'users', 'roles']],
  ['Role', ['name', 'key', 'users', 'groups']],
])
type ViewWrite = (ViewSubmission & { quick?: boolean }) | { rename: Saved; name: string }
  | { view: Saved; filter?: object } | { smart: SmartFilterWrite }
type Dialog = 'filter' | 'viewFilter' | 'save' | 'update' | 'settings' | 'share' | 'sort' | 'colors' | 'publish' | 'addBoard' | 'boardUnavailable'
type Props = Screen & {
  createAction?: ReactNode
  createInLane?: (preset: RecordValues) => void
  createAt?: (preset: RecordValues) => void
  onVisibleOrder?: (ids: string[], versions?: number[]) => void
  viewSource?: RefObject<ViewSource>
  item: CatalogItem
  open: (id: string) => void
  refresh: () => void
  admin?: boolean
  onConfigure?: () => void
  kanbanWidth?: number
  panelOpen?: boolean
  openRecordId?: string
  listPane?: RefObject<HTMLElement | null>
  preferences?: WorkspacePreferences
}
type Selection = {
  key: string
  order?: LiveQuery['sort']
  checked?: CheckedRows
}
type Filters = { filter?: object; quick?: Preset[] }

function selectionKey(active: string, source?: Saved) {
  if (!source) return active
  return (source.id === active ? active : active + ':' + source.id) + ':' + source.version
}

export function RecordList({ catalogRevision, ...props }: Omit<Props, 'schema'> & { schema?: Screen['schema']; catalogRevision?: string }) {
  // Publishing a new field remounts the views with fresh metadata. Only then
  // can the usual Add action validate and persist the new board grouping.
  const [createdBoard, setCreatedBoard] = useState<BoardRequest>()
  const pending = useRef(false)
  async function published(board: BoardRequest) {
    await props.refresh()
    pending.current = true
    setCreatedBoard(board)
  }
  function consume() {
    // Suspense and Strict Mode can reconnect the same layout effect twice.
    if (!pending.current) return false
    pending.current = false
    setCreatedBoard(undefined)
    return true
  }
  const { item, dark, schema } = props
  const { t, action, problem } = useLabels(dark)
  const result = useSavedViews(item.object)
  // Rebinding the table must not discard an open role or membership editor.
  const directory = useContext(DirectoryToolbar)
  const identity = useIdentityActions(props, directory ? {
    admin: !!props.admin, canReadRoles: props.preferences?.read.data?.adminActions?.roles?.includes('read'),
  } : undefined)
  if (result.isError) return <><Alert tone="error" dark={dark} title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void result.refetch()} /></>
  if (!schema || result.isPending || props.preferences?.read.isPending) return <PendingRecordList item={item} schema={schema} admin={props.admin} createAction={props.createAction} dark={dark} />
  return <>
    <RecordViews key={catalogRevision ?? item.object} {...props} schema={schema} directoryCommands={identity.commands}
      createdBoard={createdBoard} consume={consume} published={published} list={result.data} loading={result.isFetching} reload={() => result.refetch()} />
    {identity.dialog}
  </>
}

// Hidden columns remain part of a preset. Changing visibility or moving a
// field must not discard widths or pinning set by another client.
function savedColumns(selected: Saved | undefined, fields: string[], available: string[], styles: ColumnLayout, update: boolean) {
  const original = selected?.columns ?? []
  if (!original.length && update && fields.length === available.length && fields.every((key, index) => available[index] === key)
    && !Object.values(styles).some(item => item.width || item.pinned)) return
  const byKey = new Map(original.map(column => [column.field, column]))
  const visible = fields.map(field => {
    const column = byKey.get(field)
    return { field, ...styles[field], hidden: column?.hidden ? false : column?.hidden }
  })
  const chosen = new Set(fields)
  const next: NonNullable<Saved['columns']> = [...visible]
  const offered = new Set(available)
  original.forEach((column, index) => {
    if (!chosen.has(column.field)) next.splice(index, 0, offered.has(column.field)
      ? { field: column.field, ...styles[column.field], hidden: true } : column)
  })
  for (const [field, style] of Object.entries(styles)) {
    if (!chosen.has(field) && !byKey.has(field) && (style.pinned || style.width)) next.push({ field, ...style, hidden: true })
  }
  return next
}

function RecordViews(props: Props & {
  directoryCommands: ReturnType<typeof useIdentityActions>['commands']
  list: Views; loading: boolean; reload: () => Promise<unknown>
  createdBoard?: BoardRequest; consume: () => boolean; published: (board: BoardRequest) => Promise<void>
}) {
  const { item, schema, csrfToken, dark, list, loading, reload } = props
  const { t, i18n, action, problem } = useLabels(dark)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const labels = useShellLabels(locale)
  const primitive = usePrimitiveLabels(locale)
  const barRef = useViewBarHeight()
  const directory = useContext(DirectoryToolbar)
  const memory = useContext(ListQueries)
  const previous = memory?.queries.get(schema.object)
  // Restore temporary filters on Back, or when switching identity tabs. A
  // fresh visit to another CRM directory still starts without a funnel.
  const restored = previous?.revision === schema.revision && (directory || previous.entry === memory?.entry) ? previous : undefined
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const { preferences, canCreatePersonal, canCreateShared } = list
  const { favorites, defaultId } = preferences
  const primaryKey = schema.pipelines?.[0]?.key
  const personal = useViewSettings(item.object, props.preferences, primaryKey)
  const [dialog, show] = useState<Dialog>()
  // The funnel follows the object. Sorting, search and selected rows belong
  // to a page. A favorite activated only on one tab must stay on that tab.
  const [global, setGlobal] = useState<Filters>(restored?.filters ?? {})
  const [tabTags, setTabTags] = useState<Record<string, Preset[]>>(restored?.tags ?? {})
  const [remove, confirmRemove] = useState<Saved>()
  const [limit, setLimit] = useState<{ field: string; stage?: string; editStage?: boolean }>()
  const [status, setStatus] = useState<LiveRecords['status']>('connecting')
  const [generation, restart] = useState(0)
  function reloadRows() {
    props.refresh()
    restart(n => n + 1)
  }
  const available = useMemo(() => {
    const fields = listFields(schema)
    const first = identityOrder.get(schema.object)
    if (!first) return fields
    return [...first.filter(key => fields.includes(key)), ...fields.filter(key => !first.includes(key))]
  }, [schema])
  // Named tabs can also contain just a filter. Keep every unflagged tab.
  const saved = new Map(list.items.filter(view => !view.smartFilter).map(view => [view.id, view]))
  const ordered = [...favorites.filter(key => saved.has(key)), ...Array.from(saved.keys()).filter(key => !favorites.includes(key))]
  const canBook = useBookingAccess()
  const { boardGroups, automatic, hasDates } = useMemo(() => {
    const boardGroups = boardFields(schema)
    const automatic = automaticTabs(schema, boardGroups, personal.tabs.board)
    const hasDates = calendarFields(schema).length > 0
    if (!hasDates && !canBook) automatic.delete('calendar')
    return { boardGroups, automatic, hasDates }
  }, [schema, personal.tabs.board, canBook])
  const modes: ViewKind[] = [...rowModes]
  if (boardGroups.length) modes.push('board')
  if (automatic.has('calendar') && hasDates) modes.push('calendar')
  if (dimensions(schema).length) modes.push('analytics')
  function savedMode(id: string): ViewKind {
    const preferred = personal.tabs?.[id]?.mode
    return preferred && modes.includes(preferred) ? preferred : 'table'
  }
  // Validate a remembered tab against the complete first response. Losing an
  // active saved filter during a refresh must not start an unfiltered query.
  const currentTab = (key: string) => key === 'pipeline:' && primaryKey ? key + primaryKey : key
  const [remembered, setActive] = useWorkspaceState('records.' + schema.object + '.view',
    z.string().refine(key => automatic.has(currentTab(key)) || saved.has(key)), () => {
      if (defaultId && saved.has(defaultId)) return defaultId
      const initial = savedMode('table')
      return [...automatic].find(([, tab]) => tab.mode === initial)?.[0] ?? 'table'
    })
  const active = directory ? 'table' : currentTab(remembered)
  const selected = saved.get(active)
  const builtin = automatic.get(active)
  const unavailable = !selected && !builtin
  const presentation = builtin?.mode ?? savedMode(active)
  const { viewSource } = props
  useLayoutEffect(() => {
    if (!viewSource) return
    viewSource.current = presentation === 'table' || presentation === 'board' || presentation === 'calendar' ? presentation : 'other'
    return () => { viewSource.current = 'table' }
  }, [viewSource, presentation])
  const pipeline = builtin?.pipeline
  const options: ViewSettings = pipeline
    ? { ...builtin?.inheritBoard && personal.tabs.board, ...personal.tabs[active], groupBy: pipeline.field, boardPipeline: pipeline.key }
    : personal.tabs[active] ?? {}
  const colors = presentation === 'board' ? options.boardColors : presentation === 'table' ? options.tableColors : undefined
  const decoration = useMemo(() => colorPlan(schema, list.items, colors), [schema, list.items, colors])
  const group = presentation !== 'board' ? undefined :
    options.groupBy && boardGroups.includes(options.groupBy) ? options.groupBy : boardGroups[0]
  const workspace = props.preferences?.read.data
  const editModel = props.admin || canEditMetadata(workspace)
  const openLimit = editModel && group && schema.pipelines?.some(graph => graph.field === group)
    ? (stage?: string, editStage?: boolean) => setLimit({ field: group, stage, editStage }) : undefined
  const showListImage = presentation === 'list' && !!options.listFields?.image && options.listFields.image !== 'none'
  const preview = useRecordImage(schema, presentation === 'gallery' || showListImage || presentation === 'list' && dialog === 'settings')
  const availableImage = preview.available?.mode
  const showImage = showListImage || presentation === 'gallery' && (!options.image || options.image === availableImage)
  const appearance: Appearance = { ...initialAppearance, ...options,
    image: showImage ? preview.available : undefined,
    imagePending: preview.pending && (showListImage || presentation === 'gallery' && options.image !== 'none'),
  }
  const parent = options.parentField && parentFields(schema).includes(options.parentField) ? options.parentField : undefined
  const updateSettings = (patch: ViewSettings) => personal.update(active, patch)
  const rows = rowModes.find(key => key === presentation)
  const reference = builtin && options.filterId ? options.filterId : undefined
  const referenced = reference ? list.items.find(view => view.id === reference && view.filter) : undefined
  const baseFilter = selected?.filter ?? referenced?.filter
  const key = selectionKey(active, selected ?? referenced)
  const scroll = useMemo(() => restored?.view === key ? restored.scroll : {}, [key, restored?.view, restored?.scroll])
  const [draft, setDraft] = useState<Selection | undefined>(restored?.sort)
  // Restore the query, never a bulk selection from a previous live window.
  useLayoutEffect(() => {
    memory?.queries.set(schema.object, { entry: memory.entry, view: key, scroll, revision: schema.revision, filters: global, tags: tabTags,
      sort: draft && { key: draft.key, order: draft.order } })
  }, [memory, key, scroll, schema.object, schema.revision, global, tabTags, draft])
  const defaults = personal.tabs?.table
  const personalView = selected?.scope === 'personal'
  const visibleFields = personalView ? personal.own?.[active]?.visibleFields : personal.defaults?.[active]?.visibleFields
  const layout = personal.columnLayouts?.[active]
  const publishing = dialog === 'publish'
  const slots = rows === 'list' || publishing ? options.listFields : undefined
  const related = useRelatedFields(schema, [
    ...(rows === 'table' || rows === 'gallery' || publishing ? visibleFields ?? [] : []),
    ...listSlots(slots),
    ...(presentation === 'board' || publishing ? options.extra ?? [] : []),
  ])
  const displaySchema = related.schema
  const { fields, styles } = useMemo(() => {
    const allowed = new Set(available)
    const original: Saved['columns'] = selected ? selected.columns : defaults?.columns
    const aliases = displayAliases(displaySchema)
    // An earlier hidden start must not hide a later visible deadline.
    const normalized = original?.map(column => ({ ...column, field: aliases.get(column.field) ?? column.field })) ?? []
    const shown = new Set(normalized.filter(column => !column.hidden).map(column => column.field))
    const columns = normalized.filter(column => (!column.hidden || !shown.has(column.field)) && allowed.delete(column.field))
    const base = columns.filter(column => !column.hidden).map(column => column.field)
    // Both layers of a legacy import can omit the title. Saved views and
    // explicit visibility choices still decide whether to show it.
    const title = !selected && schema.titleField
    const fallback = base.length || (selected && original) ? base : available
    const visible = new Set(displayKeys(displaySchema, visibleFields ?? fallback))
    if (!visibleFields && title) visible.add(title)
    const first = title ? [title] : []
    const placed = new Set<string>()
    const positions = (layout ?? []).flatMap(item => {
      const field = aliases.get(item.field) ?? item.field
      if (placed.has(field)) return []
      placed.add(field)
      return [{ ...item, field }]
    })
    const order = new Set([...positions.map(item => item.field), ...first, ...base, ...available, ...visible])
    const offered = new Set(listFields(displaySchema))
    const fields = [...order].filter(key => offered.has(key) && visible.has(key))
    const styles: ColumnLayout = Object.fromEntries([...columns, ...positions]
      .filter(item => offered.has(item.field)).map(({ field, width, pinned }) => [field, { width, pinned }]))
    return { fields, styles }
  }, [available, defaults?.columns, layout, schema.titleField, selected, visibleFields, displaySchema])
  const initial = useMemo(() => {
    const order = selected ? selected.sort : defaults?.sort?.filter(term =>
      valueFields(schema).some(name => schema.fields[name].attributes.some(attr => attr.sortable && attr.key === term.field)))
    return { key, order: order?.length ? order : undefined }
  }, [available, defaults, schema, selected, key])
  const current: Selection = draft?.key === key ? draft : initial
  const { checked } = current
  const [typed, setSearch] = useLocalSearch('records.' + item.object + '.' + active)
  const localStars = personal.own?.[active]?.filterFavorites ?? []
  const globalTags = global.quick ?? []
  const localTags = tabTags[active] ?? []
  const quick = [...globalTags, ...localTags.filter(item => !globalTags.some(tag => tag.id === item.id))]
    .filter(item => item.id !== reference && item.id !== selected?.id)
  const [invalidSearch, setInvalidSearch] = useState<string>()
  const search = typed.trim() || undefined
  function searchView(value: string) {
    if (searchTerm(value) === undefined) return setInvalidSearch(key)
    setInvalidSearch(undefined)
    setSearch(value)
    change({ checked: undefined })
  }
  const builtInBoard = builtin?.mode === 'board'
  // The list has its own server sort for page membership and a private
  // manual order among loaded rows. A table sort cannot lock the list.
  const order = rows === 'list' ? boardSort(schema, options.sort, selected?.sort)
    : builtInBoard ? boardSort(schema, options.sort, current.order) : current.order
  const pageFields = rows === 'list' ? listProjection(displaySchema, options) : fields
  const allPresets = useMemo(() => filterPresets(schema, list.items), [schema, list.items])
  const presets = allPresets.filter(item => item.id !== selected?.id && item.id !== reference)
  const filter = combineFilter(global.filter, quick, baseFilter)
  const criteria = { search, filter }
  const canShareFilter = canCreatePersonal && workspace?.adminActions?.sharedFilters?.includes('update') === true
  const preset = !!selected?.filter && !selected.columns?.length && !selected.sort?.length
  const editable = selected?.editable && (selected.scope === 'personal' ? canCreatePersonal : canCreateShared || canShareFilter && preset)
  const canEditBase = !!builtin || !!editable
  const columnsBusy = !!props.preferences && (personal.busy || !!personal.failure)
  const canChoose = personalView ? !!editable : !!(props.admin && workspace?.canManage)
  const canPublish = props.admin && workspace?.canManage && (!!builtin || selected?.scope === 'shared' && editable)
  // Publishing display options must leave shared membership and imported
  // column defaults intact, even if the administrator has a personal import.
  const display = { ...options }
  delete display.listOrder
  delete display.columns
  delete display.visibleFields
  delete display.filterFavorites
  const publication = { ...personal.defaults?.[active], ...display }
  const publishable = dialog === 'publish' && canPublish && shareableSettings(displaySchema, list.items, publication)
  const input = { ...props, criteria }
  const explicit = checked?.all ? undefined : checked?.items
  const exclude = checked?.all && checked.excluded.size ? [...checked.excluded] : undefined
  // Exchange and saved view definitions accept local columns only. Related
  // paths belong to the display preferences for the tab.
  const localFields = fields.filter(key => !key.includes('.'))
  const exchange = useExchange({ ...input, fields: localFields, selected: explicit, hasExclusions: !!exclude, canImport: item.actions.includes('create') })
  const bulk = useBulk({ ...input, selected: explicit, criteria: { ...criteria, exclude }, onDone: () => change({ checked: undefined }) })
  const workflows = useListActions({ ...input, checked: rows ? explicit : undefined, matching: !!rows && checked?.all, ready: status === 'ready' })
  const path = 'records/' + item.object + '/views'
  function updatePreset(id: string, next?: Preset) {
    const replace = (tags: Preset[]) => tags.flatMap(item => item.id !== id ? [item] : next ? [next] : [])
    if (globalTags.some(item => item.id === id)) setGlobal({ ...global, quick: replace(globalTags) })
    setTabTags(previous => Object.fromEntries(Object.entries(previous).map(([key, tags]) => [key, replace(tags)])))
    if (quick.some(item => item.id === id)) setDraft({ ...current, checked: undefined })
  }
  const adjust = useMutation({
    mutationFn: async (change: { remove: Saved; next?: string } | { preferences: Views['preferences'] }) => {
      if ('remove' in change) {
        const { id, version } = change.remove
        await request(path + '/' + id + '?version=' + version, { method: 'DELETE', csrfToken })
      } else {
        await request(path + '/preferences', { method: 'PUT', csrfToken, body: change.preferences })
      }
    },
    onSettled: async (_, error, change) => {
      confirmRemove(undefined)
      if (!error && 'remove' in change) {
        personal.remove(change.remove.id)
        if (active === change.remove.id && change.next) select(change.next)
        updatePreset(change.remove.id)
      }
      await reload()
    },
  })
  const save = useMutation({
    mutationFn: async (change: ViewWrite) => {
      if ('smart' in change) {
        const { id, ...body } = change.smart
        return view.parse(await request(id ? path + '/' + id : path, {
          method: id ? 'PUT' : 'POST', csrfToken, body: { ...body, smartFilter: true },
        }))
      }
      if ('rename' in change || 'view' in change) {
        // Updating the name or base filter must not publish the viewer's
        // temporary selection, column layout or order.
        const stored = 'rename' in change ? change.rename : change.view
        const { id, scope, version, sort, columns } = stored
        const name = 'rename' in change ? change.name : stored.name
        const filter = 'view' in change ? change.filter : stored.filter
        return view.parse(await request(path + '/' + id, { method: 'PUT', csrfToken,
          body: { name, scope, version, filter, sort, columns } }))
      }
      const { name, scope, filterOnly, quick } = change
      if (quick) return view.parse(await request(path, { method: 'POST', csrfToken, body: { name, scope } }))
      const update = dialog === 'update' && selected
      const columns = update && selected.scope === 'shared' ? selected.columns :
        savedColumns(selected, projectionKeys(localFields, schema), projectionKeys(available, schema),
          Object.fromEntries(Object.entries(styles).filter(([key]) => !key.includes('.'))
            .flatMap(([key, style]) => projectionKeys([key], schema).map(field => [field, style]))), !!update)
      const body = filterOnly ? { name, scope, filter, smartFilter: update ? undefined : true } : { name, scope, sort: order, filter, columns }
      return view.parse(await (update
        ? request(path + '/' + update.id, { method: 'PUT', csrfToken, body: { ...body, version: update.version } })
        : request(path, { method: 'POST', csrfToken, body })))
    },
    onSuccess: async (result, change) => {
      await reload()
      if ('rename' in change) return
      if ('view' in change) {
        setDraft({ ...current, key: selectionKey(active, result), checked: undefined })
        close()
        return
      }
      if ('smart' in change) {
        const [updated] = filterPresets(schema, [result])
        if (updated && change.smart.id) updatePreset(result.id, updated)
        if (result.id === reference) setDraft({ ...current, key: selectionKey(active, result), checked: undefined })
        return
      }
      const { mode, groupBy, filterOnly } = change
      if (result.smartFilter) return close()
      if (result.id !== active && !filterOnly) {
        const copy = !change.quick && mode === presentation && groupBy === group && !pipeline
        personal.update(result.id, { ...copy && options, columns: undefined, filterId: undefined, filterFavorites: undefined,
          visibleFields: copy && result.scope === 'personal' && fields.length !== localFields.length ? fields : undefined, sort: undefined,
          mode: mode === 'table' ? undefined : mode, groupBy })
      }
      select(result.id)
    },
    onError: async (error, change) => {
      if (error instanceof RecordRequestError && error.status === 409) {
        if (!('smart' in change)) close()
        await reload()
      }
    },
  })
  const canCreate = canCreatePersonal || canCreateShared
  const rename = useViewRename(key, labels, builtin || editable ? name => {
    if (selected) save.mutate({ rename: selected, name })
    else personal.rename(active, name === defaultName(active) ? undefined : name)
  } : undefined)
  const busy = adjust.isPending || loading || save.isPending
  const saveDisabled = busy || !!search || unavailable || !fields.length
  const starred = favorites.includes(active)
  const tabCommands: Command[] = []
  const displayCommands: ActionMenuEntry[] = []
  const modeCommands: Command[] = []
  const dataCommands: Command[] = []
  const defaultsCommands: Command[] = []
  const adminCommands: Command[] = []
  const removeCommands: Command[] = []
  const pendingStars = adjust.isPending && 'preferences' in adjust.variables ? adjust.variables.preferences.favorites : favorites
  const inherited = [...automatic].find(([, tab]) => tab.inheritBoard)?.[0]
  const tabKeys = tabOrder([...automatic.keys(), ...ordered], pendingStars,
    inherited ? personal.order?.map(key => key === 'board' ? inherited : key) : personal.order)
  function defaultName(key: string) {
    const tab = automatic.get(key)
    if (!tab) return saved.get(key)!.name
    return tab.name || (tab.pipeline ? defaultPipelineLabel(i18n.locale) : t(tab.mode))
  }
  function tabName(key: string) {
    if (save.isPending && 'rename' in save.variables && save.variables.rename.id === key) return save.variables.name
    return personal.names[key] ?? defaultName(key)
  }
  function createView(mode: ViewKind, name: string, groupBy?: string) {
    save.mutate({ quick: true, name, scope: canCreatePersonal ? 'personal' : 'shared', mode, groupBy, filterOnly: false })
  }
  useLayoutEffect(() => {
    if (!props.createdBoard || !props.consume()) return
    const { name, groupBy } = props.createdBoard
    if (canCreate && boardGroups.includes(groupBy)) createView('board', name, groupBy)
    else show('boardUnavailable')
  }, [props.createdBoard])
  const additions = [...modes]
  if (!boardGroups.length) additions.splice(rowModes.length, 0, 'board')
  const addItems = additions.map(mode => {
    const Icon = icons[mode]
    return { id: mode, label: t(mode), icon: <Icon />, onClick: () => {
      if (mode === 'board') {
        save.reset()
        show('addBoard')
      } else createView(mode, nextViewName(t(mode), tabKeys.map(tabName)))
    } }
  })
  const { visible, moveTab, overflow } = viewTabLayout({
    active, select, reorder: reorderTabs, overflowLabel: labels('otherViews'),
    items: tabKeys.map(key => {
      const tab = saved.get(key)
      const kind = automatic.get(key)?.mode ?? savedMode(key)
      return {
        value: key, name: tabName(key), icon: icons[kind],
        description: tab ? t(tab.scope === 'shared' ? 'sharedView' : 'personalView') : undefined,
      }
    }),
  })
  function reorderTabs(next: string[]) {
    if (busy) return
    const reordered = next.filter(key => favorites.includes(key))
    let slot = 0
    const stars = favorites.map(id => saved.has(id) ? reordered[slot++] : id)
    if (stars.some((key, i) => key !== favorites[i])) {
      if (!canCreatePersonal) return
      adjust.mutate({ preferences: { ...preferences, favorites: stars } })
    }
    // Swapping two favorite tabs alone only changes the canonical favorites.
    if (next.some((key, i) => key !== tabKeys[i] && (!favorites.includes(key) || !favorites.includes(tabKeys[i])))) {
      personal.reorder(next)
    }
  }
  function change(patch: Partial<Selection>) {
    setDraft({ ...current, ...patch })
    close()
  }
  function select(key: string) {
    setStatus('connecting')
    close()
    if (key !== active) setDraft(undefined)
    setActive(key)
  }
  function close() { show(undefined) }
  async function applyColumns(next: string[], sizes: ColumnLayout) {
    let patch: ViewSettings = {}
    let published: WorkspaceSnapshot | undefined
    const chosen = new Set(next)
    const changed = fields.length !== next.length || fields.some(key => !chosen.has(key))
    if (changed) {
      if (!canChoose) return
      // Share membership only. The administrator's order and widths belong
      // to their personal document just like those of any other user.
      const visibleFields = [...available.filter(key => chosen.has(key)), ...next.filter(key => key.includes('.'))]
      // A missing destination schema must not erase a saved path when
      // the administrator toggles a different field.
      for (const key of displayKeys(displaySchema, options.visibleFields ?? [])) {
        if (key.includes('.') && !displaySchema.fields[key] && !chosen.has(key)) visibleFields.push(key)
      }
      if (personalView) patch = { visibleFields }
      else {
        published = await personal.publish(active, { ...personal.defaults?.[active], visibleFields })
        if (!published) return close()
      }
    }
    const previous = new Set(fields)
    const ordered = [...fields.filter(key => chosen.has(key)), ...next.filter(key => !previous.has(key))]
    const moved = ordered.some((key, index) => key !== next[index])
    const resized = Object.keys(sizes).some(key =>
      sizes[key].width !== styles[key]?.width || sizes[key].pinned !== styles[key]?.pinned)
    personal.update(active, patch, moved || resized ? personalColumns(layout, next, sizes) : undefined, published)
    close()
  }
  function editor(update = false) { save.reset(); show(update ? 'update' : 'save') }
  function editBase() { save.reset(); adjust.reset(); show('viewFilter') }
  function favorite(id: string) {
    const next = favorites.includes(id) ? favorites.filter(key => key !== id) : [...favorites, id]
    adjust.mutate({ preferences: { ...preferences, favorites: next } })
  }
  function toggleTabFavorite(id: string) {
    const next = localStars.includes(id) ? localStars.filter(key => key !== id) : [...localStars, id]
    updateSettings({ filterFavorites: next.length ? next : undefined })
  }
  function changeFilters(patch: Filters) {
    if (patch.quick) {
      const currentIds = new Set(patch.quick.map(item => item.id))
      const addHere = (item: Preset) => localStars.includes(item.id) && !favorites.includes(item.id)
      const add = patch.quick.filter(item => !quick.some(prev => prev.id === item.id))
      const keep = (item: Preset) => currentIds.has(item.id) || item.id === reference || item.id === selected?.id
      setTabTags({ ...tabTags, [active]: [...localTags.filter(keep), ...add.filter(addHere)] })
      setGlobal({ ...global, quick: [...globalTags.filter(keep), ...add.filter(item => !addHere(item))] })
    } else setGlobal({ ...global, ...patch })
    change({ checked: undefined })
  }
  function setReference(filterId: string | null) {
    updateSettings({ filterId })
    setDraft({ ...current, key: selectionKey(active, list.items.find(item => item.id === filterId)), checked: undefined })
    close()
  }
  const inTab = dialog === 'viewFilter'
  const filters = (dialog === 'filter' || inTab && canEditBase) && <SmartFilters {...props}
    items={list.items.filter(item => item.smartFilter || inTab && item.id === reference)}
    favorites={inTab ? localStars : favorites} favorite={inTab ? toggleTabFavorite : favorite}
    personal={canCreatePersonal} shared={canCreateShared || canShareFilter} path={path} reload={reload}
    busy={busy || inTab && !!personal.busy && !!props.preferences} error={save.error ?? adjust.error ?? personal.failure}
    save={(smart, done) => save.mutate({ smart }, { onSuccess: done })}
    remove={(remove, done) => adjust.mutate({ remove }, { onSuccess: done })}
    close={() => { if (!busy) { save.reset(); adjust.reset(); close() } }}
    value={global.filter} active={globalTags} baseFilter={baseFilter}
    apply={(filter, quick) => { setGlobal({ filter, quick }); change({ checked: undefined }) }}
    tab={inTab ? { source: selected, filterId: reference, required: !!selected && selected.scope === 'shared' && !canCreateShared,
      save: filter => { if (selected) save.mutate({ view: selected, filter }) }, select: setReference } : undefined} />
  if (reference && !referenced) return <div className="flex flex-wrap items-center gap-2 shell-inset">
    <Alert dark={dark} tone="warning" title={t('missingViewFilter')} />
    <ButtonControl label={t('viewFilter')} appearance={{ ...action, size: 'md' }} onClick={editBase} />
    {filters}
  </div>
  // React Query can publish the mutation and the refreshed catalog in
  // separate renders. Keep the editor mounted during that one transition
  // between the submitted and acknowledged versions of our own write.
  const updating = save.variables && 'smart' in save.variables ? save.variables.smart : undefined
  const missingPreset = quick.some(item => {
    const loaded = presets.find(next => next.id === item.id)
    if (!loaded) return true
    if (loaded.version === item.version) return false
    if (updating?.id !== item.id) return true
    const acknowledged = save.data?.version === item.version && updating.version === loaded.version
    return !save.isPending && !acknowledged
  })
  if (missingPreset) return <div className="flex flex-wrap items-center gap-2 shell-inset">
    <Alert dark={dark} tone="warning" title={t('missingFilter')} />
    <ButtonControl label={t('resetFilters')} appearance={{ ...action, size: 'md' }}
      onClick={() => changeFilters({ quick: [] })} />
  </div>
  if (builtin || editable) tabCommands.push({ id: 'rename', label: t('renameView'), icon: <IconPencil />,
    disabled: busy, onClick: () => { save.reset(); rename.start(tabName(active)) } })
  const canQuery = !unavailable && (presentation !== 'calendar' || hasDates)
  const sortable = !!(rows || presentation === 'board') &&
    (!!order?.length || valueFields(schema).some(key => schema.fields[key].attributes.some(attr => attr.sortable)))
  if (canQuery) {
    if (canEditBase) displayCommands.push({ id: 'viewFilter', label: t('viewFilter'), icon: <IconFilter />,
      disabled: busy, onClick: editBase })
    if (selected) {
      for (const next of modes) if (next !== presentation) modeCommands.push({
        id: next, label: t(next) + ' · ' + t('localMode'), onClick: () => {
          setStatus('connecting')
          updateSettings({ mode: next })
        },
      })
    }
    if (rows) {
      if (rows === 'table' || (rows === 'gallery' && canChoose)) {
        displayCommands.push({
          id: 'visibleFields', content: <VisibleColumns dark={dark} schema={displaySchema} fields={fields}
            available={canChoose ? available : fields} disabled={columnsBusy || !canChoose} localOnly={!canChoose}
            change={next => void applyColumns(next, styles)} />,
        })
      }
      if (rows === 'list') {
        displayCommands.push({ id: 'settings', label: t('viewSettings'), onClick: () => show('settings') })
        const layout = appearance.layout === 'twoLines' ? 'singleLine' : 'twoLines'
        displayCommands.push({ id: 'layout', label: t(layout), onClick: () => updateSettings({ layout }) })
      }
      if (rows === 'gallery' && availableImage) {
        const shown = !!appearance.image
        const hide = availableImage === 'avatar' ? 'hideAvatars' : 'hideCovers'
        displayCommands.push({ id: 'image', label: t(shown ? hide : availableImage),
          onClick: () => updateSettings({ image: shown ? 'none' : availableImage }) })
        if (shown && availableImage === 'cover') {
          const format = appearance.format === 'portrait' ? 'square' : 'portrait'
          displayCommands.push({ id: 'format', label: t(format), onClick: () => updateSettings({ format }) })
        }
      }
      if (bulk) dataCommands.push({ ...bulk.command, disabled: bulk.command.disabled || status !== 'ready' || !fields.length })
    } else {
      if (group) displayCommands.push({
        id: 'visibleFields', content: <BoardVisibleFields schema={displaySchema} dark={dark} groupBy={group}
          extra={options.extra} change={extra => updateSettings({ extra })} />,
      })
      displayCommands.push({ id: 'settings', label: t('viewSettings'), onClick: () => show('settings') })
      if (openLimit) displayCommands.push({ id: 'wip', label: t('boardLimit'), onClick: () => openLimit() })
    }
    if (group || presentation === 'table') displayCommands.push({
      id: 'colors', label: t(group ? 'boardColors' : 'tableColors'), onClick: () => show('colors'),
    })
    if (personal.own?.[active] || personal.resources?.[active] || personal.rowOrder?.[active] || layout) {
      defaultsCommands.push({ id: 'reset', label: t('myDisplayReset'), onClick: () => personal.reset(active) })
      if (canPublish && personal.own?.[active]) defaultsCommands.push({ id: 'publish', label: t('publishDisplay'), disabled: busy || personal.busy || !!personal.failure,
        onClick: () => show('publish') })
    }
  }
  if (canCreate) tabCommands.push({ id: 'save', label: t('saveView'), disabled: saveDisabled, onClick: () => editor() })
  if (selected) {
    if (editable) tabCommands.push({ id: 'update', label: t('updateView'),
      disabled: saveDisabled || selected.scope === 'shared' && !canCreateShared && !filter, onClick: () => editor(true) })
    if (editable && selected.scope === 'personal') tabCommands.push({
      id: 'share', label: t('sendCopy'), disabled: busy, onClick: () => show('share'),
    })
    if (canCreatePersonal) tabCommands.push(
      { id: 'star', label: t(starred ? 'unstarView' : 'starView'), disabled: busy, onClick: () => favorite(active) },
      { id: 'default', label: t(defaultId === active ? 'unsetDefault' : 'makeDefault'), disabled: busy, onClick: () =>
        adjust.mutate({ preferences: { ...preferences, defaultId: defaultId === active ? undefined : active } }) },
    )
    if (editable) removeCommands.push({ id: 'delete', label: t('deleteView'), tone: 'danger', disabled: busy, onClick: () => confirmRemove(selected) })
  }
  if (props.admin && props.onConfigure) adminCommands.push({ id: 'configure', label: t('builder'), onClick: props.onConfigure })
  const commands = directory ? commandGroups<ActionMenuEntry>(displayCommands, dataCommands, defaultsCommands) : commandGroups<ActionMenuEntry>(
    canCreate ? [{ id: 'add', content: <ActionSubmenu label={primitive('add')} dark={dark} icon={<IconPlus />}
      disabled={saveDisabled} items={addItems} /> }] : [],
    tabCommands, displayCommands, modeCommands, dataCommands, defaultsCommands, adminCommands, removeCommands)
  const rowExchange = !unavailable && rows && exchange
  // Tables expose checkboxes directly. Lists and galleries need an explicit
  // selection mode so opening a record remains the default row action.
  const toggleSelection = canQuery && rows && rows !== 'table' && (exchange || bulk || workflows.canSelect || checked)
  const viewActions = (canQuery || rowExchange || props.createAction) && <>
    {toggleSelection && <ButtonControl label={t(checked ? 'stopSelecting' : 'selectRows')} iconOnly
      leading={checked ? <IconX /> : <IconChecks />} appearance={action}
      onClick={() => change({ checked: checked ? undefined : { items: new Map() } })} />}
    {canQuery && <ViewQueryActions dark={dark} filterActive={!!filter} sortable={sortable} open={show}
      search={<LocalSearch key={key} dark={dark} locale={locale}
        value={typed} onSearch={searchView} />} />}
    {rowExchange && <ExchangeActions t={labels} dark={dark} onImport={rowExchange.onImport} onExport={rowExchange.onExport} />}
    {props.createAction}
  </>
  const failed = ['revoked', 'invalid', 'resync'].includes(status)
  const settings = { settingsOpen: dialog === 'settings', onCloseSettings: close, options, updateSettings }
  const content = unavailable ? <Alert tone="warning" dark={dark} title={t('missingView')} /> :
    presentation === 'calendar' ? <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
      <Calendar key={active} calendarKey={'view.' + schema.object + '.' + active} {...input} {...settings} resources={personal.resources?.[active]}
        pickResources={ids => personal.pickResources(active, ids)} />
    </Suspense> :
    presentation === 'board' ? <Board {...input} {...settings} editCatalog={props.admin || canEditMetadata(workspace, 'catalogs')} fixedPipeline={!!pipeline} order={order}
      openLimit={openLimit} decoration={decoration} updateSettings={patch => updateSettings(
        active === 'board' && patch.groupBy && patch.groupBy !== group ? { ...patch, standaloneBoard: true } : patch
      )} /> :
    presentation === 'analytics' ? <Analytics {...input} {...settings} /> : <>
      {failed && <div className="flex items-center gap-2"><Alert tone="warning" dark={dark} title={status === 'revoked' ? t('denied') : t('error')} />
        <ButtonControl label={t('reload')} appearance={action} onClick={reloadRows} /></div>}
      {status === 'reconnecting' && <Alert tone="warning" dark={dark} title={t('reconnect')} />}
      {related.failed && <div className="flex items-center gap-2">
        <Alert tone="warning" dark={dark} title={t('relationColumnsUnavailable')} />
        <ButtonControl label={t('retry')} appearance={action} onClick={related.retry} />
      </div>}
      {related.loading && !pageFields.length ? <ShellLoading>{t('loading')}</ShellLoading> :
        !pageFields.length || pageFields.some(name => !Object.hasOwn(displaySchema.fields, name))
        ? <p className="m-auto">{t('noFields')}</p> : rows && <RecordListRows key={key + ':' + generation + ':' + workspace?.aclRevision}
          listPane={props.listPane} listGroupBy={options.listGroupBy} listGroupSum={options.listGroupSum} openRecordId={props.openRecordId}
          galleryPanel={{ open: !!props.panelOpen, width: (props.preferences?.values.cardWidth ?? initialCardLayout.width) + panelInset }}
          viewKey={key} scroll={scroll} pageKey={!search && !quick.length && !global.filter ? key : undefined}
          {...input} schema={displaySchema} {...appearance} fields={pageFields} columnLayout={styles} parentField={parent} decoration={decoration}
          canUpdate={item.actions.includes('update')} rowOrder={options.listOrder === 'automatic' ? undefined : personal.rowOrder?.[active]} reloadRows={reloadRows}
          reorderRows={(!props.preferences || workspace) && !personal.failure ? ids => personal.reorderRows(active, ids) : undefined}
          directory={directory ? props.directoryCommands : undefined}
          rowCommands={workflows.rowCommands} canDelete={item.actions.includes('delete')}
          applyColumns={applyColumns}
          order={order} sort={order => change({ order })} mode={rows}
          label={item.label || item.object} status={setStatus} checked={checked} check={checked =>
            change({ checked: rows === 'table' && !checked.all && !checked.items.size ? undefined : checked })} />}
    </>
  const panel = <CalendarToolbarContext value={presentation === 'calendar' ? toolbar : undefined}>{content}</CalendarToolbarContext>
  const inset = rows === 'list' ? 'shell-list' : 'shell-inset shell-inset-top'
  const panelStyle = `${inset} flex min-h-0 min-w-0 flex-1 flex-col outline-none`
  const body = <>
    {invalidSearch === key && <Alert tone="warning" dark={dark} title={searchLabels(locale)('limit')}
      dismiss={{ label: t('close'), onClick: () => setInvalidSearch(undefined) }} />}
    {canQuery && <FilterTags dark={dark} schema={schema} active={quick} value={global.filter}
      baseFilter={baseFilter} editBase={canEditBase ? editBase : undefined}
      favorites={[...new Set([...favorites, ...localStars])].flatMap(id => presets.filter(item => item.id === id))}
      edit={() => show('filter')} change={changeFilters} />}
    {!unavailable && workflows.controls}
    {!unavailable && decoration.invalid && <Alert dark={dark} tone="warning" title={t('invalidColor')} />}
    {remove && editable && selected?.id === remove.id && remove.version === selected.version && <MessageDialog open dark={dark}
      tone="error" size="md" title={t('deleteView')} description={remove.name}
      onClose={() => { if (!adjust.isPending) confirmRemove(undefined) }} cancelLabel={t('cancel')}
      confirm={{ label: t('deleteView'), onClick: () => {
        if (!adjust.isPending) adjust.mutate({ remove, next: viewAfterRemoval(tabKeys, remove.id) })
      } }} />}
    {adjust.isError && <Alert dark={dark} tone="error" title={problem(adjust.error)} />}
    {!!personal.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(personal.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void personal.reload()} />
    </div>}
    {!dialog && save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
    {/* Keep one live page when switching between List and Gallery. A different
        preset still remounts RecordListRows through its selection key. */}
    {directory ? <div className={panelStyle}>{panel}</div> :
      <Tabs.Panel key={rows === 'list' || rows === 'gallery' ? 'page' : active} value={active} className={panelStyle}>{panel}</Tabs.Panel>}
    {!unavailable && <>
      {dialog === 'colors' && (group || presentation === 'table') && <RecordColors {...props} views={list.items}
        settings={options} groupBy={group} close={close} apply={updateSettings} />}
      {canPublish && dialog === 'publish' && <MessageDialog open dark={dark}
        size="md" tone="warning" onClose={close} title={t('publishDisplay')}
        description={t(publishable ? 'publishDisplayHint' : 'privateDisplay')}
        cancelLabel={publishable ? t('cancel') : undefined}
        confirm={publishable ? { label: t('publishDisplay'), onClick: () => {
          if (busy || personal.busy) return
          close()
          void personal.publish(active, publication)
        } } : { label: t('close'), onClick: close }} />}
      {dialog === 'boardUnavailable' && <MessageDialog open dark={dark} tone="warning" size="md" onClose={close}
        title={t('board')} description={i18n._('builder.boardFieldUnavailable')} confirm={{ label: t('close'), onClick: close }} />}
      {dialog === 'addBoard' && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
        <AddBoardDialog {...props} allowed={editModel} groups={boardGroups} initialName={nextViewName(t('board'), tabKeys.map(tabName))}
          pending={save.isPending} error={save.error} close={() => { save.reset(); close() }} add={({ name, groupBy }) => createView('board', name, groupBy)} />
      </Suspense>}
      {limit && openLimit && limit.field === group && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
        <BoardWip {...props} {...limit} pipeline={options.boardPipeline || undefined} close={() => setLimit(undefined)} />
      </Suspense>}
      {rows && exchange?.dialog}
      {rows && bulk?.dialog}
      {filters}
      {dialog === 'sort' && <SortDialog {...props} available={valueFields(schema)} order={order} close={close}
        apply={order => {
          if (presentation === 'board') {
            updateSettings({ boardOrder: 'automatic', ...builtInBoard && { sort: [...order ?? []] } })
          }
          if (rows === 'list') updateSettings({ sort: [...order ?? []], listOrder: 'automatic' })
          if (builtInBoard || rows === 'list') close()
          else change({ order })
          restart(n => n + 1)
        }} />}
      {dialog === 'share' && editable && selected?.scope === 'personal' &&
        <RecordViewShare dark={dark} csrfToken={csrfToken} path={path} source={selected} close={close} reload={reload} />}
      {dialog === 'settings' && rows === 'list' && <ListSettings dark={dark} schema={displaySchema} settings={options} hierarchy grouping imageAvailable={!!availableImage}
        close={close} apply={patch => { updateSettings(patch); close() }} />}
      {(dialog === 'save' && canCreate || dialog === 'update' && editable) && <ViewDialog dark={dark} personal={canCreatePersonal}
        shared={canCreateShared} sharedFilter={canShareFilter} close={() => { if (!save.isPending) { save.reset(); close() } }} pending={save.isPending}
        error={save.error} active={dialog === 'update' ? selected : undefined} disabled={saveDisabled}
        hasFilter={!!filter} preset={dialog === 'update' && preset}
        schema={schema} modes={modes} groups={boardGroups} group={group}
        presentation={modes.includes(presentation) ? presentation : 'table'} save={value => save.mutate(value)} />}
    </>}
  </>
  const menu = commands.length ? { label: t('viewOptions'), items: commands, finalFocus: rename.finalFocus } : undefined
  if (directory) return <>
    {directory.menu && menu && createPortal(<ViewTabMenu menu={menu} dark={dark} />, directory.menu)}
    {directory.actions && createPortal(<>{workflows.buttons}{viewActions}</>, directory.actions)}
    {body}
  </>
  return <Tabs.Root value={active} onValueChange={select} className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <SortableViewTabs moveTab={moveTab}>
      <ViewTabList barRef={barRef} data-shell="views" variant="subtle-pill" label={t('views')} reveal={active} tools={!unavailable && workflows.buttons} endActions={viewActions}
        calendarRef={presentation === 'calendar' ? setToolbar : undefined} dark={dark}
        overflow={overflow} menu={menu}>
        {visible.map((tab, index) => <SortableViewTab key={tab.value} {...tab}
          index={index} moveTab={moveTab} active={active === tab.value} editor={rename.editor} />)}
        {unavailable && <ViewTab value={active} active name={t('missingView')} />}
      </ViewTabList>
    </SortableViewTabs>
    {body}
  </Tabs.Root>
}
