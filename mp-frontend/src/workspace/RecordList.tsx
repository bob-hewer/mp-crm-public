import { Tabs } from '@base-ui/react/tabs'
import { useMutation, useQuery } from '@tanstack/react-query'
import {
  IconCalendarMonth, IconChartBar, IconColumns, IconFilter, IconLayoutKanban, IconList, IconPhoto,
  IconSearch, IconStarFilled, IconTable, IconUsers,
} from '@tabler/icons-react'
import { lazy, Suspense, useLayoutEffect, useMemo, useState, type ReactNode, type RefObject } from 'react'
import { z } from 'zod'
import type { LiveQuery, LiveRecords } from '../record-live'
import { RecordRequestError, request, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { MoreButton } from '../ui/MoreButton'
import { ViewTab, ViewTabList, viewTabButton } from '../ui/ViewTabs'
import { SortableViewTab, SortableViewTabs } from '../ui/SortableViewTab'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { ColumnLayout } from '../ui/records/table-window'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { listFields, type CatalogItem } from './schema'
import { ExchangeActions } from '../ui/shell/ShellActions'
import { useShellLabels } from '../ui/shell/shell-labels'
import { quiet, type Screen, useLabels, useSubject } from './runtime'
import { useWorkspaceState } from './workspace-state'
import type { ViewSource, WorkspaceSnapshot } from './preferences'
import { Filter, FilterTags } from './Filter'
import { combineFilter, filterPresets, type Preset } from './filter-model'
import { useBulk } from './Bulk'
import { useListActions } from './Actions'
import { Board, Analytics } from './Boards'
import { boardFields, boardSort, dimensions } from './board-model'
import { calendarFields } from './calendar-model'
import { useExchange } from './Exchange'
import { initialAppearance, RecordListRows, type CheckedRows, type RowMode } from './RecordListRows'
import { ListSettings } from './ListSettings'
import { listProjection } from './list-model'
import { ColumnSettings, SearchDialog, SortDialog, ViewDialog, type ViewSubmission } from './RecordListDialogs'
import { PendingRecordList, useViewBarHeight } from './PendingRecordList'
import { RecordViewShare } from './RecordViewShare'
import { RecordColors } from './RecordColors'
import { colorPlan } from './record-colors'
import { automaticTabs, parentFields, personalColumns, shareableSettings, tabOrder, useViewSettings, type ViewKind, type ViewSettings, type WorkspacePreferences } from './record-view-settings'

const Calendar = lazy(async () => ({ default: (await import('./Calendar')).Calendar }))
const BoardWip = lazy(async () => ({ default: (await import('./BoardWip')).BoardWip }))
const view = z.object({
  id: z.guid(), name: z.string(), version: z.int(), editable: z.boolean(), scope: z.enum(['personal', 'shared']),
  columns: z.array(z.object({ field: z.string(), hidden: z.boolean().optional(), width: z.int().min(40).max(4096).optional(),
    pinned: z.enum(['left', 'right']).optional() })).optional(),
  sort: z.array(z.object({ field: z.string(), desc: z.boolean().optional() })).optional(),
  filter: z.record(z.string(), z.json()).optional(),
})
const views = z.object({
  items: view.array(), canCreatePersonal: z.boolean(), canCreateShared: z.boolean(),
  preferences: z.object({ version: z.int(), favorites: z.guid().array(), defaultId: z.guid().optional() }),
})
type Saved = z.infer<typeof view>
type Views = z.infer<typeof views>
const icons = { table: IconTable, list: IconList, gallery: IconPhoto, board: IconLayoutKanban, calendar: IconCalendarMonth, analytics: IconChartBar }
const rowModes: RowMode[] = ['table', 'list', 'gallery']
const identityOrder = new Map([
  ['User', ['name', 'login', 'email', 'roles', 'groups', 'createdAt']],
  ['Group', ['name', 'users', 'roles']],
  ['Role', ['name', 'key', 'users', 'groups']],
])
type Dialog = 'search' | 'columns' | 'filter' | 'save' | 'update' | 'settings' | 'share' | 'sort' | 'colors' | 'publish' | 'clearDefaults'
type Props = Screen & {
  createAction?: ReactNode
  createInLane?: (preset: RecordValues) => void
  onVisibleOrder?: (ids: string[]) => void
  viewSource?: RefObject<ViewSource>
  item: CatalogItem
  open: (id: string) => void
  refresh: () => void
  admin?: boolean
  onConfigure?: () => void
  kanbanWidth?: number
  preferences?: WorkspacePreferences
}
type Selection = {
  key: string
  search?: string
  filter?: object
  quick?: Preset[]
  order?: LiveQuery['sort']
  checked?: CheckedRows
}

export function RecordList(props: Omit<Props, 'schema'> & { schema?: Screen['schema'] }) {
  const { item, dark, schema } = props
  const subject = useSubject()
  const { t, action, problem } = useLabels(dark)
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'views', subject, item.object],
    queryFn: async ({ signal }) => views.parse(await request('records/' + item.object + '/views', { method: 'GET' }, signal)),
  })
  if (result.isError) return <><Alert tone="error" dark={dark} title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void result.refetch()} /></>
  if (!schema || result.isPending || props.preferences?.read.isPending) return <PendingRecordList createAction={props.createAction} dark={dark} />
  return <RecordViews key={item.object} {...props} schema={schema} list={result.data} loading={result.isFetching} reload={() => result.refetch()} />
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

function RecordViews(props: Props & { list: Views; loading: boolean; reload: () => Promise<unknown> }) {
  const { item, schema, csrfToken, dark, list, loading, reload } = props
  const { t, i18n, action, problem } = useLabels(dark)
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const barRef = useViewBarHeight()
  const { preferences, canCreatePersonal, canCreateShared } = list
  const { favorites, defaultId } = preferences
  const personal = useViewSettings(item.object, props.preferences)
  const [dialog, show] = useState<Dialog>()
  const [remove, confirmRemove] = useState<Saved>()
  const [limit, setLimit] = useState<{ field: string; stage?: string }>()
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
  const saved = new Map(list.items.map(view => [view.id, view]))
  const ordered = [...favorites.filter(key => saved.has(key)), ...Array.from(saved.keys()).filter(key => !favorites.includes(key))]
  const { boardGroups, automatic, hasDates } = useMemo(() => {
    const boardGroups = boardFields(schema)
    return { boardGroups, automatic: automaticTabs(schema, boardGroups, personal.tabs.board), hasDates: calendarFields(schema).length > 0 }
  }, [schema, personal.tabs.board])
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
  const [active, setActive] = useWorkspaceState('records.' + schema.object + '.view',
    z.string().refine(key => automatic.has(key) || saved.has(key)), () => {
      if (defaultId && saved.has(defaultId)) return defaultId
      const initial = savedMode('table')
      return [...automatic].find(([, tab]) => tab.mode === initial)?.[0] ?? 'table'
    })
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
  const editModel = props.admin || workspace?.adminActions?.metadata?.includes('read') && workspace.adminActions.metadata.includes('update')
  const openLimit = editModel && group && schema.pipelines?.some(graph => graph.field === group)
    ? (stage?: string) => setLimit({ field: group, stage }) : undefined
  const appearance = { ...initialAppearance, ...options }
  const parent = options.parentField && parentFields(schema).includes(options.parentField) ? options.parentField : undefined
  const updateSettings = (patch: ViewSettings) => personal.update(active, patch)
  const rows = rowModes.find(key => key === presentation)
  const key = selected ? active + ':' + selected.version : active
  const [draft, setDraft] = useState<Selection>()
  const defaults = personal.tabs?.table
  const personalView = selected?.scope === 'personal'
  const visibleFields = personalView ? personal.own?.[active]?.visibleFields : personal.defaults?.[active]?.visibleFields
  const layout = personal.columnLayouts?.[active]
  const { fields, styles } = useMemo(() => {
    const allowed = new Set(available)
    const original: Saved['columns'] = selected ? selected.columns : defaults?.columns
    const columns = original?.filter(column => allowed.delete(column.field)) ?? []
    const base = columns.filter(column => !column.hidden).map(column => column.field)
    // Both layers of a legacy import can omit the title. Saved views and
    // explicit visibility choices still decide whether to show it.
    const title = !selected && schema.titleField
    const fallback = base.length || (selected && original) ? base : available
    const visible = new Set(visibleFields ?? fallback)
    if (!visibleFields && title) visible.add(title)
    const first = title ? [title] : []
    const order = new Set([...(layout ?? []).map(item => item.field), ...first, ...base, ...available])
    const offered = new Set(available)
    const fields = [...order].filter(key => offered.has(key) && visible.has(key))
    const styles: ColumnLayout = Object.fromEntries([...columns, ...(layout ?? [])]
      .filter(item => offered.has(item.field)).map(({ field, width, pinned }) => [field, { width, pinned }]))
    return { fields, styles }
  }, [available, defaults?.columns, layout, schema.titleField, selected, visibleFields])
  const initial = useMemo(() => {
    const order = selected ? selected.sort : defaults?.sort?.filter(term =>
      available.some(name => schema.fields[name].attributes.some(attr => attr.sortable && attr.key === term.field)))
    return { key, order: order?.length ? order : undefined, filter: selected?.filter }
  }, [available, defaults, schema, selected, key])
  const current: Selection = draft?.key === key ? draft : initial
  const { search, quick = [], checked } = current
  const builtInBoard = builtin?.mode === 'board'
  // The list has its own server sort for page membership and a private
  // manual order within each page. A table sort cannot lock the list.
  const order = rows === 'list' ? boardSort(schema, options.sort, selected?.sort)
    : builtInBoard ? boardSort(schema, options.sort, current.order) : current.order
  const pageFields = rows === 'list' ? listProjection(schema, options) : fields
  const presets = useMemo(() => filterPresets(schema, list.items), [schema, list.items])
  const filter = combineFilter(current.filter, quick)
  const missingPreset = quick.some(item => !presets.some(next => next.id === item.id && next.version === item.version))
  const criteria = { search, filter }
  const canShareFilter = canCreatePersonal && workspace?.adminActions?.sharedFilters?.includes('update') === true
  const preset = !!selected?.filter && !selected.columns?.length && !selected.sort?.length
  const editable = selected?.editable && (selected.scope === 'personal' ? canCreatePersonal : canCreateShared || canShareFilter && preset)
  const canChoose = personalView ? !!editable : !!(props.admin && workspace?.canManage)
  const canPublish = props.admin && workspace?.canManage && (!!builtin || selected?.scope === 'shared' && editable)
  // Publishing display options must leave shared membership and imported
  // column defaults intact, even if the administrator has a personal import.
  const display = { ...options }
  delete display.listOrder
  delete display.columns
  delete display.visibleFields
  const publication = { ...personal.defaults?.[active], ...display }
  const publishable = dialog === 'publish' && canPublish && shareableSettings(schema, list.items, publication)
  const input = { ...props, criteria }
  const explicit = checked?.all ? undefined : checked?.items
  const exclude = checked?.all && checked.excluded.size ? [...checked.excluded] : undefined
  const exchange = useExchange({ ...input, fields, selected: explicit, hasExclusions: !!exclude, canImport: item.actions.includes('create') })
  const bulk = useBulk({ ...input, selected: explicit, criteria: { ...criteria, exclude }, onDone: () => change({ checked: undefined }) })
  const workflows = useListActions({ ...input, checked: rows ? explicit : undefined, matching: !!rows && checked?.all, ready: status === 'ready' })
  const path = 'records/' + item.object + '/views'
  const adjust = useMutation({
    mutationFn: async (change: { remove: Saved } | { preferences: Views['preferences'] }) => {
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
        select('table')
      }
      await reload()
    },
  })
  const save = useMutation({
    mutationFn: async ({ name, scope, filterOnly }: ViewSubmission) => {
      const update = dialog === 'update' && selected
      const columns = update && selected.scope === 'shared' ? selected.columns :
        savedColumns(selected, fields, available, styles, !!update)
      const body = filterOnly ? { name, scope, filter } : { name, scope, sort: order, filter, columns }
      return view.parse(await (update
        ? request(path + '/' + update.id, { method: 'PUT', csrfToken, body: { ...body, version: update.version } })
        : request(path, { method: 'POST', csrfToken, body })))
    },
    onSuccess: async (result, { mode, groupBy, filterOnly }) => {
      await reload()
      if (result.id !== active && !filterOnly) {
        const copy = mode === presentation && groupBy === group && !pipeline
        personal.update(result.id, { ...copy && options, columns: undefined, visibleFields: undefined, sort: undefined,
          mode: mode === 'table' ? undefined : mode, groupBy })
      }
      select(result.id)
    },
    onError: async error => {
      if (error instanceof RecordRequestError && error.status === 409) {
        show(undefined)
        await reload()
      }
    },
  })
  const canCreate = canCreatePersonal || canCreateShared
  const busy = adjust.isPending || loading || save.isPending
  const saveDisabled = busy || !!search || unavailable || !fields.length
  const starred = favorites.includes(active)
  const commands: Command[] = []
  const pendingStars = adjust.isPending && 'preferences' in adjust.variables ? adjust.variables.preferences.favorites : favorites
  const inherited = [...automatic].find(([, tab]) => tab.inheritBoard)?.[0]
  const tabKeys = tabOrder([...automatic.keys(), ...ordered], pendingStars,
    inherited ? personal.order?.map(key => key === 'board' ? inherited : key) : personal.order)
  function moveTab(id: string, index: number) {
    const start = tabKeys.indexOf(id)
    if (busy || start === index || start < 0 || index < 0 || index >= tabKeys.length) return
    const next = [...tabKeys]
    next.splice(index, 0, ...next.splice(start, 1))
    const stars = next.filter(key => favorites.includes(key))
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
    show(undefined)
  }
  function select(key: string) {
    setStatus('connecting')
    show(undefined)
    if (key !== active) setDraft(undefined)
    setActive(key)
  }
  function close() { show(undefined) }
  async function applyColumns(next: string[], sizes: ColumnLayout, patch: ViewSettings = {}) {
    let published: WorkspaceSnapshot | undefined
    const chosen = new Set(next)
    const changed = fields.length !== next.length || fields.some(key => !chosen.has(key))
    if (changed) {
      if (!canChoose) return
      // Share membership only. The administrator's order and widths belong
      // to their personal document just like those of any other user.
      const visibleFields = available.filter(key => chosen.has(key))
      if (personalView) patch = { ...patch, visibleFields }
      else {
        published = await personal.publish(active, { ...personal.defaults?.[active], visibleFields })
        if (!published) return close()
      }
    }
    const previous = new Set(fields)
    const ordered = [...fields.filter(key => chosen.has(key)), ...available.filter(key => chosen.has(key) && !previous.has(key))]
    const moved = ordered.some((key, index) => key !== next[index])
    const resized = Object.keys(sizes).some(key =>
      sizes[key].width !== styles[key]?.width || sizes[key].pinned !== styles[key]?.pinned)
    personal.update(active, patch, moved || resized ? personalColumns(layout, next, sizes) : undefined, published)
    close()
  }
  function editor(update = false) { save.reset(); show(update ? 'update' : 'save') }
  // A retired or changed preset must not silently broaden the active query.
  if (missingPreset) return <div className="flex flex-wrap items-center gap-2 shell-inset">
    <Alert dark={dark} tone="warning" title={t('missingFilter')} />
    <ButtonControl label={t('resetFilters')} appearance={{ ...action, size: 'md' }}
      onClick={() => change({ quick: undefined, checked: undefined })} />
  </div>
  if (!unavailable && (presentation !== 'calendar' || hasDates)) {
    commands.push({ id: 'search', label: t('search'), icon: <IconSearch />, onClick: () => show('search') })
    if (search) commands.push({ id: 'clear', label: t('clearSearch'), onClick: () => change({ search: undefined, checked: undefined }) })
    commands.push({ id: 'filter', label: t(filter ? 'filterActive' : 'filter'), icon: <IconFilter />, onClick: () => show('filter') })
    if ((rows || presentation === 'board') && (order?.length || available.some(key => schema.fields[key].attributes.some(attr => attr.sortable)))) {
      commands.push({ id: 'sort', label: t('sortOrder'), onClick: () => show('sort') })
    }
    if (selected) {
      for (const next of modes) if (next !== presentation) commands.push({
        id: next, label: t(next) + ' · ' + t('localMode'), onClick: () => {
          setStatus('connecting')
          updateSettings({ mode: next })
        },
      })
    }
    if (rows) {
      if (rows !== 'list') commands.push({ id: 'columns', label: t('columns'), icon: <IconColumns />, onClick: () => show('columns') })
      if (rows === 'list') {
        commands.push({ id: 'settings', label: t('viewSettings'), onClick: () => show('settings') })
        const layout = appearance.layout === 'twoLines' ? 'singleLine' : 'twoLines'
        commands.push({ id: 'layout', label: t(layout), onClick: () => updateSettings({ layout }) })
      }
      if (rows === 'gallery') {
        const image = appearance.image === 'avatar' ? 'cover' : 'avatar'
        commands.push({ id: 'image', label: t(image), onClick: () => updateSettings({ image }) })
        if (appearance.image === 'cover') {
          const format = appearance.format === 'portrait' ? 'square' : 'portrait'
          commands.push({ id: 'format', label: t(format), onClick: () => updateSettings({ format }) })
        }
      }
      if (exchange || bulk || workflows.canSelect || checked) commands.push({ id: 'selection', label: t(checked ? 'stopSelecting' : 'selectRows'),
        onClick: () => change({ checked: checked ? undefined : { items: new Map() } }) })
      if (exchange) commands.push(exchange.command)
      if (bulk) commands.push({ ...bulk.command, disabled: bulk.command.disabled || status !== 'ready' || !fields.length })
    } else {
      commands.push({ id: 'settings', label: t('viewSettings'), onClick: () => show('settings') })
      if (openLimit) commands.push({ id: 'wip', label: t('boardLimit'), onClick: () => openLimit() })
    }
    if (group || presentation === 'table') commands.push({
      id: 'colors', label: t(group ? 'boardColors' : 'tableColors'), onClick: () => show('colors'),
    })
    if (personal.own?.[active] || personal.resources?.[active] || personal.rowOrder?.[active] || layout) {
      commands.push({ id: 'reset', label: t('myDisplayReset'), onClick: () => personal.reset(active) })
      if (canPublish && personal.own?.[active]) commands.push({ id: 'publish', label: t('publishDisplay'), disabled: busy || personal.busy || !!personal.failure,
        onClick: () => show('publish') })
    }
    if (canPublish && personal.defaults?.[active]) commands.push({ id: 'clearDefaults', label: t('clearDisplay'),
      disabled: busy || personal.busy || !!personal.failure, onClick: () => show('clearDefaults') })
  }
  if (canCreate) commands.push({ id: 'save', label: t('saveView'), disabled: saveDisabled, onClick: () => editor() })
  if (selected) {
    if (editable) commands.push({ id: 'update', label: t('updateView'),
      disabled: saveDisabled || selected.scope === 'shared' && !canCreateShared && !filter, onClick: () => editor(true) })
    if (editable && selected.scope === 'personal') commands.push({
      id: 'share', label: t('sendCopy'), disabled: busy, onClick: () => show('share'),
    })
    if (canCreatePersonal) commands.push(
      { id: 'star', label: t(starred ? 'unstarView' : 'starView'), disabled: busy, onClick: () =>
        adjust.mutate({ preferences: { ...preferences, favorites: starred ? favorites.filter(key => key !== active) : [...favorites, active] } }) },
      { id: 'default', label: t(defaultId === active ? 'unsetDefault' : 'makeDefault'), disabled: busy, onClick: () =>
        adjust.mutate({ preferences: { ...preferences, defaultId: defaultId === active ? undefined : active } }) },
    )
    if (editable) commands.push({ id: 'delete', label: t('deleteView'), disabled: busy, onClick: () => confirmRemove(selected) })
  }
  if (props.admin && props.onConfigure) commands.push({ id: 'configure', label: t('builder'), onClick: props.onConfigure })
  const menu = !!commands.length && <ActionMenu label={t('viewOptions')} appearance={action} items={commands}
    trigger={<MoreButton {...viewTabButton} aria-label={t('viewOptions')} />} />
  const rowExchange = !unavailable && rows && exchange
  const viewActions = (rowExchange || props.createAction) && <>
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
    presentation === 'board' ? <Board {...input} {...settings} fixedPipeline={!!pipeline} order={order} openLimit={openLimit} decoration={decoration} /> :
    presentation === 'analytics' ? <Analytics {...input} {...settings} /> : <>
      {failed && <div className="flex items-center gap-2"><Alert tone="warning" dark={dark} title={status === 'revoked' ? t('denied') : t('error')} />
        <ButtonControl label={t('reload')} appearance={action} onClick={reloadRows} /></div>}
      {status === 'reconnecting' && <Alert tone="warning" dark={dark} title={t('reconnect')} />}
      {!pageFields.length || pageFields.some(name => !Object.hasOwn(schema.fields, name))
        ? <p className="m-auto">{t('noFields')}</p> : rows && <RecordListRows key={key + ':' + generation}
          viewKey={key} pageKey={!search && !quick.length && current.filter === initial.filter ? key : undefined}
          {...input} {...appearance} fields={pageFields} columnLayout={styles} parentField={parent} decoration={decoration}
          canUpdate={item.actions.includes('update')} rowOrder={options.listOrder === 'automatic' ? undefined : personal.rowOrder?.[active]} reloadRows={reloadRows}
          reorderRows={(!props.preferences || workspace) && !personal.failure ? ids => personal.reorderRows(active, ids) : undefined}
          rowCommands={workflows.rowCommands} canDelete={item.actions.includes('delete')}
          applyColumns={applyColumns}
          order={order} sort={order => change({ order })} mode={rows}
          label={item.label || item.object} status={setStatus} checked={checked} check={checked => change({ checked })} />}
    </>
  return <Tabs.Root value={active} onValueChange={select} className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <SortableViewTabs moveTab={moveTab}>
      <ViewTabList barRef={barRef} data-shell="views" label={t('views')} reveal={active} tools={!unavailable && workflows.buttons} endActions={viewActions}
        add={canCreate ? { label: t('addView'), disabled: saveDisabled, onClick: () => editor() } : undefined}>
        {tabKeys.map((key, index) => {
          const tab = saved.get(key)
          const shared = tab?.scope === 'shared'
          const builtin = automatic.get(key)
          const kind = builtin?.mode ?? savedMode(key)
          return <SortableViewTab key={key} index={index} moveTab={moveTab} value={key}
            name={tab?.name || builtin?.name || t(kind)} icon={icons[kind]} active={active === key}
            description={tab ? t(shared ? 'sharedView' : 'personalView') : undefined} actions={menu}
            badge={<>
              {favorites.includes(key) && <IconStarFilled aria-hidden className="size-icon-xs" />}
              {shared && <IconUsers aria-hidden className="size-icon-xs" />}
            </>} />
        })}
        {unavailable && <ViewTab value={active} active name={t('missingView')} />}
      </ViewTabList>
    </SortableViewTabs>
    {!unavailable && <FilterTags dark={dark} schema={schema} active={quick} value={current.filter} search={search}
      favorites={favorites.flatMap(id => presets.filter(item => item.id === id))}
      edit={() => show('filter')} change={patch => change({ ...patch, checked: undefined })} />}
    {!unavailable && workflows.controls}
    {!unavailable && decoration.invalid && <Alert dark={dark} tone="warning" title={t('invalidColor')} />}
    {remove && editable && selected?.id === remove.id && remove.version === selected.version && <MessageDialog open dark={dark}
      tone="warning" size="md" title={t('deleteView')} description={remove.name}
      onClose={() => { if (!adjust.isPending) confirmRemove(undefined) }} cancelLabel={t('cancel')}
      confirm={{ label: t('deleteView'), onClick: () => { if (!adjust.isPending) adjust.mutate({ remove }) } }} />}
    {adjust.isError && <Alert dark={dark} tone="error" title={problem(adjust.error)} />}
    {!!personal.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(personal.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void personal.reload()} />
    </div>}
    {!dialog && save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
    {/* Keep one live page when switching between List and Gallery. A different
        preset still remounts RecordListRows through its selection key. */}
    <Tabs.Panel key={rows === 'list' || rows === 'gallery' ? 'page' : active} value={active}
      className="shell-inset flex min-h-0 min-w-0 flex-1 flex-col outline-none">{content}</Tabs.Panel>
    {!unavailable && <>
      {dialog === 'colors' && (group || presentation === 'table') && <RecordColors {...props} views={list.items}
        settings={options} groupBy={group} fixedPipeline={!!pipeline} close={close} apply={updateSettings} />}
      {canPublish && (dialog === 'publish' || dialog === 'clearDefaults') && <MessageDialog open dark={dark}
        size="md" tone="warning" onClose={close} title={t(dialog === 'publish' ? 'publishDisplay' : 'clearDisplay')}
        description={t(dialog === 'clearDefaults' ? 'clearDisplayHint' : publishable ? 'publishDisplayHint' : 'privateDisplay')}
        cancelLabel={publishable || dialog === 'clearDefaults' ? t('cancel') : undefined}
        confirm={dialog === 'publish' && !publishable ? { label: t('close'), onClick: close } :
          { label: t(dialog === 'publish' ? 'publishDisplay' : 'clearDisplay'), onClick: () => {
            if (busy || personal.busy) return
            close()
            void personal.publish(active, publishable ? publication : undefined)
          } }} />}
      {limit && openLimit && limit.field === group && <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
        <BoardWip {...props} {...limit} pipeline={options.boardPipeline || undefined} close={() => setLimit(undefined)} />
      </Suspense>}
      {rows && exchange?.dialog}
      {rows && bulk?.dialog}
      {dialog === 'filter' && <Filter {...props} value={current.filter} presets={presets} active={quick}
        onApply={(filter, quick) => change({ filter, quick, checked: undefined })} onClose={close} />}
      {dialog === 'sort' && <SortDialog {...props} available={available} order={order} close={close}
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
      {dialog === 'search' && <SearchDialog dark={dark} value={search} close={close} apply={search => change({ search, checked: undefined })} />}
      {dialog === 'settings' && rows === 'list' && <ListSettings dark={dark} schema={schema} settings={options} hierarchy
        close={close} apply={patch => { updateSettings(patch); close() }} />}
      {dialog === 'columns' && <ColumnSettings {...props} available={available} fields={fields} close={close}
        lines={rows === 'table' ? appearance.lines : undefined} styles={styles} settings={options}
        canChoose={canChoose} sharedVisibility={canChoose && !personalView}
        busy={!!props.preferences && (personal.busy || !!personal.failure)} apply={applyColumns} />}
      {(dialog === 'save' && canCreate || dialog === 'update' && editable) && <ViewDialog dark={dark} personal={canCreatePersonal}
        shared={canCreateShared} sharedFilter={canShareFilter} close={() => { if (!save.isPending) { save.reset(); close() } }} pending={save.isPending}
        error={save.error} active={dialog === 'update' ? selected : undefined} disabled={saveDisabled}
        hasFilter={!!filter} preset={dialog === 'update' && preset}
        schema={schema} modes={modes} groups={boardGroups} group={group}
        presentation={modes.includes(presentation) ? presentation : 'table'} save={value => save.mutate(value)} />}
    </>}
  </Tabs.Root>
}
