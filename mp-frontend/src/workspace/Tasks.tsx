import { Tabs } from '@base-ui/react/tabs'
import { IconCalendar, IconCalendarWeek, IconChartGantt, IconLayoutKanban, IconList, IconListTree, IconPlus, IconRefresh, IconSettings, IconTrash, IconUserCheck, IconUsers } from '@tabler/icons-react'
import { hashKey, useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useContext, useEffect, useMemo, useState, useTransition, type ReactNode } from 'react'
import { z } from 'zod'
import { RecordRequestError, recordRow, request, taskPage, type RecordRow, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu, ActionSubmenu, commandGroups, type ActionMenuEntry, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { CalendarToolbarContext, viewAfterRemoval, ViewTab, ViewTabList } from '../ui/ViewTabs'
import { useLabels as usePrimitiveLabels } from '../ui/primitive-preview'
import { Alert } from '../ui/feedback/Feedback'
import { feedbackLabels } from '../ui/feedback/messages'
import { Lifecycle } from './Trash'
import { RecordList } from '../ui/records/RecordList'
import { Temporal } from 'temporal-polyfill'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { scheduleKey, valueFields, type CatalogItem } from './schema'
import { PreferencesContext } from './preferences'
import { boardSort } from './board-model'
import { displayProjection } from './display-path'
import { listProjection, listSlots } from './list-model'
import { useRelatedFields } from './useRelationColumns'
import { weekPeriods, type WeekPeriod, type WeekStart } from './task-lists'
export { useTaskLists } from './task-lists'
import { ViewFilterButton } from './ViewFilter'
import { ViewScope } from './ViewScope'
import { useSavedViews, view as savedView } from './saved-views'
import { savedDisplay, useViewDisplayWrites } from './useViewDisplayWrites'
import { taskBoardViewKey, type ViewSettings, usePersonalDocument, useRecordImage, useViewSettings, type WorkspacePreferences } from './record-view-settings'
import { calendarFields, taskCalendarSource } from './calendar-model'
import { ListQueries } from './local-search'
import { useListActions } from './Actions'
import { useTaskFilters } from './useTaskFilters'
import { listAccessLost, ListViewport } from './ListViewport'
import { ListLine, useListGrouping } from './ListLine'
import { ListSettings } from './ListSettings'
import { BoardVisibleFields, SortDialog } from './RecordListDialogs'
import { taskFieldContext, taskFieldSchema } from './task-fields'
import { canReassignTask, taskGroupings } from './task-summary'
import { TaskQuickEntry, useTaskEditor } from './TaskEditor'
import { taskCompletion, taskLineCompletion, useTaskToggle } from './task-completion'
import { TaskTransitionAlert } from './TaskTransitionAlert'
import { bookingAccess } from './useBookingAccess'
import { canPlanTaskField, editableTaskField, subtaskInitial, taskName as title, taskScopes as scopes, type TaskMode } from './task-model'
import { TaskDragContext } from './task-drag'
import { taskOrder } from './task-order'
import { usePageRights } from './page-rights'
import { useTaskPlan } from './task-plan'
import { useWorkspaceState } from './workspace-state'

const taskView = z.enum(['list', 'assignee', 'week', 'board', 'calendar', 'gantt', 'planning'])

const taskViews = z.record(z.string(), taskView.array())
const TaskBoards = lazy(() => import('./TaskBoards').then(module => ({ default: module.TaskBoards })))
const Calendar = lazy(() => import('./Calendar').then(module => ({ default: module.Calendar })))
const TaskGantt = lazy(() => import('./TaskGantt').then(module => ({ default: module.TaskGantt })))

type Props = {
  dark: boolean; csrfToken: string; scope: string; open: (id: string, source?: 'board' | 'calendar') => void
  assignments?: ReactNode; weekStart?: WeekStart
  onWeekPeriod?: (period: WeekPeriod) => void
  catalog?: CatalogItem[]; preferences?: WorkspacePreferences
  renderCreateAction?: (board?: RecordValues) => ReactNode
  createAt?: (values: RecordValues) => void
}
export function Tasks({ dark, csrfToken, scope, open, assignments, catalog = [], preferences, renderCreateAction, createAt,
  weekStart = 'monday', onWeekPeriod }: Props) {
  const { t, i18n, action, problem } = useLabels(dark)
  const primitive = usePrimitiveLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const text = (key: string) => i18n._('tasks.' + key)
  const subject = useSubject()
  const memory = useContext(ListQueries)
  const client = useQueryClient()
  const item = catalog.find(entry => entry.object === 'Task')
  const schema = useQuery({ ...schemaQuery(subject, 'Task', i18n.locale), enabled: !!item })
  const descriptor = schema.data
  const source = catalog.find(entry => !entry.serviceOnly && entry.tasksEnabled && scope === 'crm-' + entry.object)
  const byList = !scopes.includes(scope) && recordRow.shape.id.safeParse(scope).success
  const [deleting, remove] = useState<RecordRow>()
  const [view, switchView] = useWorkspaceState('tasks.view.' + scope, taskView, 'list')
  const views = usePersonalDocument('taskViews', taskViews, preferences)
  const { timeZone } = useContext(PreferencesContext)
  const [listOpen, showListSettings] = useState(false)
  const [configure, setConfigure] = useState<string>()
  const [sortBoard, setSortBoard] = useState<string>()
  const personal = useViewSettings('Task', preferences)
  const listKey = byList ? scope : source || scope === 'inbox' ? 'task:' + scope : 'list'
  const listSettings = { ...personal.tabs.list, ...personal.tabs[listKey] }
  const layout = listSettings.layout ?? 'twoLines'
  const nextLayout = layout === 'twoLines' ? 'singleLine' : 'twoLines'
  const [hierarchical, setHierarchical] = useWorkspaceState('tasks.hierarchy.' + scope, z.boolean(), true)
  // Gantt and resource planning reuse these pages for their loading progress.
  const timelineScope = !!item && (scope === 'all' || byList)
  const scoped = useMemo(() => descriptor && taskFieldSchema(descriptor, taskFieldContext(scope)), [descriptor, scope])
  const summary = scopes.includes(scope)
  const board = !!item && !!scoped && (summary ? taskGroupings(scoped).length > 0 :
    (byList || !!source) && scoped.fields.status?.type === 'enum' && Array.isArray(scoped.fields.status.settings?.options))
  const [boardSelection, setBoardSelection] = useState<{ id?: string; aggregate: boolean; custom?: boolean }>()
  const usesPresentation = boardSelection?.aggregate
  const fixedGroup = view === 'assignee' ? 'assignee' : view === 'week' ? 'deadline' : undefined
  const boardKey = fixedGroup ? 'task:' + view + ':' + scope : taskBoardViewKey(scope, summary ? undefined : boardSelection?.id)
  const catalogViews = useSavedViews('Task', !!scoped)
  const writes = useViewDisplayWrites('Task', csrfToken)
  const definition = view === 'board' ? catalogViews.data?.items.find(item => item.taskBoard === boardKey) : undefined
  const pending = definition && writes.drafts.get(definition.id)
  const stored = definition?.editable && pending?.value || definition
  const boardSettings = stored?.display
    ? { ...stored.display, ...!stored.editable && personal.own?.[boardKey] }
    : { ...personal.tabs.board, ...personal.tabs[boardKey] }
  const savedOrder = stored && !stored.editable ? personal.own?.[boardKey]?.sort ?? stored.sort : stored?.sort
  const sort = descriptor && boardSort(descriptor, savedOrder ?? boardSettings.sort ?? personal.tabs.table?.sort, undefined)
  function updateBoard(patch: ViewSettings, key = boardKey) {
    if (!definition?.editable) return personal.update(stored ? boardKey : key, patch)
    writes.update(definition, { display: savedDisplay({ ...boardSettings, ...patch }),
      ...'sort' in patch && { sort: patch.sort } })
  }
  const scopeChange = useMutation({
    mutationFn: async (shared: boolean) => {
      const path = 'records/Task/views'
      const display = savedDisplay({ ...boardSettings, mode: 'board' })
      if (shared && [display.boardColors, display.tableColors].some(colors => colors?.mode === 'rules' &&
        colors.rules.some(rule => !catalogViews.data?.items.some(item => item.scope === 'shared' && item.id === rule.view && item.filter)))) {
        throw new RecordRequestError(400, 'privateDisplay')
      }
      return savedView.parse(await request(definition ? path + '/' + definition.id : path, {
        method: definition ? 'PUT' : 'POST', csrfToken, body: {
          name: definition?.name ?? text('boards'), scope: shared ? 'shared' : 'personal',
          display, taskBoard: boardKey, version: definition?.version, sort: stored?.sort ?? boardSettings.sort, filter: stored?.filter,
        },
      }))
    },
    onSettled: () => catalogViews.refetch(),
  })
  const calendar = !!descriptor && (scope === 'all' ? calendarFields(descriptor).length > 0 :
    (byList || !!source) && !!taskCalendarSource(descriptor, scope))
  const gantt = timelineScope && descriptor?.fields.start?.type === 'datetime' &&
    descriptor.fields.end?.type === 'datetime'
  const grouped = !!scoped && (summary || byList || !!source)
  const fixed = [
    { id: 'assignee', enabled: grouped, label: text('byAssignee'), icon: IconUserCheck },
    { id: 'week', enabled: grouped, label: text('weekFilter'), icon: IconCalendarWeek },
    { id: 'board', enabled: board, label: text('boards'), icon: IconLayoutKanban },
  ] as const
  const choices = [
    { id: 'calendar', enabled: calendar, label: text('calendar'), icon: IconCalendar },
    { id: 'gantt', enabled: gantt, label: text('gantt'), icon: IconChartGantt },
    { id: 'planning', enabled: gantt && bookingAccess(catalog), label: text('planning'), icon: IconUsers },
  ] as const
  type ExtraView = typeof choices[number]['id']
  // Older preferences stored Boards among the optional tabs.
  const active = (views.current?.[scope] ?? [view]).filter(id => choices.some(choice => choice.id === id))
  const tabs = [...fixed.filter(tab => tab.enabled),
    ...active.flatMap(id => choices.filter(choice => choice.id === id && choice.enabled))]
  const selected = tabs.some(tab => tab.id === view) ? view : 'list'
  function addView(id: ExtraView) {
    if (!active.includes(id)) views.setDraft({ ...views.current, [scope]: [...active, id] })
    switchView(id)
  }
  const available = choices.filter(option => option.enabled && !active.includes(option.id))
  const timeline = selected === 'gantt' || selected === 'planning'
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const calendarBar = selected === 'calendar' || timeline
  const filterKey = selected === 'calendar' || selected === 'list' ? 'task:' + selected + ':' + scope : selected === 'board' || fixedGroup ? boardKey : undefined
  const filterView = selected === 'board' ? definition : filterKey ? catalogViews.data?.items.find(item => item.builtin === filterKey) : undefined
  const unavailable = !!filterKey && catalogViews.data?.unavailable?.includes(filterKey)
  const filters = useTaskFilters({ baseFilter: filterView?.filter, dark, csrfToken, schema: scoped, catalog: catalogViews, view: scope + '.' + selected,
    calendarRef: calendarBar ? setToolbar : undefined,
    delegate: preferences?.read.data?.adminActions?.sharedFilters?.includes('update') === true })
  const workflows = useListActions({ dark, csrfToken, schema: scoped, ready: !!scoped })
  const { criteria } = filters
  const dates = scope === 'week' || scope === 'today' ? { timeZone, ...(scope === 'week' && { weekStart }) } : {}
  const slots = listSettings.listFields
  const related = useRelatedFields(scoped, selected === 'list' ? listSlots(slots) : [])
  const boardTab = selected === 'board' || !!fixedGroup
  const boardModel = fixedGroup ? scoped : selected === 'board' && descriptor && taskFieldSchema(descriptor, taskFieldContext(scope, boardSelection?.id))
  const boardGroup = fixedGroup ?? (boardSelection?.custom ? 'stage' : summary && boardSettings.groupBy || 'status')
  const filterSchema = boardModel || scoped
  const canFilter = filterKey && filterSchema && !unavailable && !catalogViews.isError &&
    (filterView ? filterView.editable : catalogViews.data?.canCreatePersonal)
  const viewFilter = canFilter && <ViewFilterButton dark={dark} schema={filterSchema} csrfToken={csrfToken}
    busy={!!pending || catalogViews.isFetching || scopeChange.isPending || !!preferences && (personal.busy || !!personal.failure)}
    source={filterView ?? (selected === 'board' ? {
      name: text('boards'), scope: 'personal', taskBoard: boardKey, sort: boardSettings.sort,
      display: savedDisplay({ ...boardSettings, mode: 'board' }),
    } : { name: selected === 'list' ? text('list') : tabs.find(tab => tab.id === selected)!.label, scope: 'personal', builtin: filterKey })} />
  const loading = <ShellLoading foreground>{t('loading')}</ShellLoading>
  const filterBlock = catalogViews.isPending || preferences?.read.isPending ? loading :
    catalogViews.isError || unavailable ? <>
      <Alert dark={dark} tone="warning" title={t('blockedViewFilter')} />
      <ButtonControl appearance={action} label={t('retry')} disabled={catalogViews.isFetching} onClick={() => void catalogViews.refetch()} />
    </> : undefined
  const listSchema = related.schema
  const showImage = selected === 'list' && !!slots?.image && slots.image !== 'none'
  const preview = useRecordImage(descriptor, showImage || listOpen)
  const availableImage = preview.available && scoped?.fields[preview.available.field] ? preview.available : undefined
  const image = showImage ? availableImage : undefined
  const projection = useMemo(() => {
    if (!listSchema) return
    const keys = timeline ? ['name', 'start', 'end', 'milestone', 'duration', 'deadline', 'parentTask', 'predecessors',
      'assignee', ...(selected === 'planning' ? ['requestedPerformers'] : [])] :
      [...listProjection(listSchema, listSettings), 'name', 'list', 'board', 'stage', 'assignee', 'deadline', 'status', 'parentTask', 'position']
    if (image) keys.push(image.field)
    const fields = displayProjection([...new Set(keys.filter(key => listSchema.fields[key]))], listSchema)
    return timeline ? fields : { ...fields, includeAvatar: image?.mode === 'avatar', includeCover: image?.mode === 'cover' }
  }, [listSchema, timeline, selected, listSettings, image])
  const editor = useTaskEditor({ dark, csrfToken, fields: projection?.fields })
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'task-workspace', subject, scope, dates, projection, timeline, criteria], initialPageParam: 0,
    enabled: !filters.blocked && (selected === 'list' && (!item || !filterBlock) || timeline) && (!item || schema.isSuccess) && !preferences?.read.isPending && !related.loading &&
      !(showImage && preview.pending),
    queryFn: async ({ pageParam: offset, signal }) => {
      if (!source && !byList && !scopes.includes(scope)) throw new RecordRequestError(404)
      const selection = source ? { scope: 'crm', object: source.object } : byList ? { scope: 'list', id: scope } : { scope }
      const body = { ...selection, ...dates, ...criteria, ...projection, limit: 50, offset, includeTotal: timeline && offset === 0 || undefined }
      const page = taskPage.parse(await request('tasks/query', { method: 'POST', csrfToken, body }, signal))
      if (page.nextOffset !== undefined && page.nextOffset <= offset) throw new RecordRequestError(409)
      return page
    },
    getNextPageParam: page => page.nextOffset,
  })
  const grouping = useListGrouping(dark, listSchema, listSettings, result.hasNextPage)
  const data = listAccessLost(result.error) ? undefined : result.data
  const pages = data?.pages ?? []
  // Rows can cross an offset between reads. Render each ID only once and
  // attach a child only when its parent is present in the loaded projection.
  const { records, rows, unseen } = useMemo(() => {
    const records = new Map<string, RecordRow>()
    const unseen = new Set<string>()
    for (const page of data?.pages ?? []) {
      for (const row of page.items) {
        records.set(row.id, row)
        if (page.unseen?.includes(row.id)) unseen.add(row.id)
        else unseen.delete(row.id)
      }
    }
    return { records, rows: [...records.values()], unseen }
  }, [data])
  const { rights, grants } = usePageRights(item?.actions.some(action => action === 'update' || action === 'delete')
    ? descriptor : undefined, pages, csrfToken)
  const completion = useTaskToggle({ schema: descriptor, csrfToken, show: editor.show,
    current: id => ({ row: records.get(id), grant: grants.get(id) }) })
  const seen = useMutation({
    ...quiet,
    mutationFn: (row: RecordRow) => request('tasks/seen', { method: 'POST', csrfToken, body: { id: row.id, version: row.version } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] }),
  })
  const canCreate = (!source || source.actions.includes('relate') && item?.actions.includes('relate')) &&
    item?.actions.includes('create') && descriptor && editableTaskField(descriptor, 'name', true) &&
    (!byList || editableTaskField(descriptor, 'list', true))
  const [parentId, setParentId] = useState<string>()
  useEffect(() => setParentId(undefined), [scope, selected])
  const parent = parentId && records.get(parentId)
  function openTask(row: RecordRow) {
    if (unseen.has(row.id) && item) seen.mutate(row)
    open(row.id)
  }

  function commands(row: RecordRow) {
    const rights = grants.get(row.id)
    const update = rights?.version === row.version && rights.actions.includes('update')
    const relate = update && rights?.actions.includes('relate')
    const items: Command[] = []
    function add(id: string, onClick: () => void) {
      items.push({ id, label: text(id), onClick })
    }
    const edit = (mode: TaskMode) => add(mode, () => editor.show({ object: 'Task', mode, row }))
    if (unseen.has(row.id)) add('markSeen', () => seen.mutate(row))
    if (canCreate && descriptor && editableTaskField(descriptor, 'parentTask', true) &&
      (!row.values.listId || editableTaskField(descriptor, 'list', true))) add('subtask', () => setParentId(row.id))
    if (update && descriptor) {
      const writable = (name: string) => editableTaskField(descriptor, name, false) && row.ruleStates?.[name]?.editable !== false
      const state = taskCompletion(descriptor, row)
      if (state && typeof row.values.status === 'string' && canPlanTaskField(descriptor, row, rights, 'status')) {
        if (state.available) {
          if (state.checked) edit('reopen')
          else add('complete', () => completion.toggle({ id: row.id, version: row.version, status: 'completed', review: true }))
        }
        if (state.canCancel) add('cancelTask', () => completion.toggle({ id: row.id, version: row.version, status: 'cancelled' }))
      }
      if (writable('name') || writable('assignee') || writable('priority') || descriptor.tagField && writable(descriptor.tagField)) edit('organize')
      if (writable('start') || writable('deadline') || writable('allDay')) edit('schedule')
      if (relate && writable('predecessors')) edit('dependencies')
      if (relate && writable('list')) edit('move')
    }
    if (rights?.version === row.version && rights.actions.includes('delete')) {
      items.push({ id: 'delete', label: feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')('delete'),
        icon: <IconTrash />, tone: 'danger', separatorBefore: true, onClick: () => remove(row) })
    }
    return items
  }
  const [refreshing, startRefresh] = useTransition()
  const plan = useTaskPlan({ schema: descriptor, dark, csrfToken, records, grants,
    loading: result.isFetching, reload: () => startRefresh(async () => { await result.refetch() }) })
  const reload = plan.refresh
  const more = () => void result.fetchNextPage({ cancelRefetch: false })
  const initial = useMemo(() => {
    const values: RecordValues = {}
    if (byList) values.listId = scope
    if (scope === 'mine' && subject && descriptor && editableTaskField(descriptor, 'assignee', true)) values.assigneeId = subject
    if (fixedGroup !== 'deadline' && (scope === 'today' || scope === 'week') && descriptor &&
      ['start', 'end', 'allDay'].every(name => editableTaskField(descriptor, name, true))) {
      const start = Temporal.Now.plainDateISO(timeZone).toZonedDateTime(timeZone)
      values.start = start.toInstant().toString()
      values.end = start.add({ days: 1 }).toInstant().toString()
      values.allDay = true
    }
    return values
  }, [scope, byList, subject, descriptor, timeZone, fixedGroup])
  const retryPage = result.isFetchNextPageError && !!data
  const loadState = result.isError && (timeline || !retryPage) ? <>
    <Alert dark={dark} tone="error" title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={action} disabled={result.isFetching}
      onClick={retryPage ? more : reload} />
  </> : result.isPending ? <ShellLoading foreground>{t('loading')}</ShellLoading> : null
  const error = seen.error ?? schema.error ?? rights.find(page => page.isError)?.error
  const order = taskOrder(descriptor, records, grants, hierarchical, result.hasNextPage)
  const hierarchy = hierarchical ? {
    parentId: (row: RecordRow) => row.ruleStates?.parentTask?.visible !== false && row.relationAccess?.parentTask?.canOpen !== false &&
      typeof row.values.parentTaskId === 'string' ? row.values.parentTaskId : undefined,
    completed: (row: RecordRow) => row.ruleStates?.status?.visible !== false && row.values.status === 'completed',
    expandAllLabel: grouping ? t('expandBranches') : text('expandAll'),
    collapseAllLabel: grouping ? t('collapseBranches') : text('collapseAll'),
    toggleLabel: (row: RecordRow, expanded: boolean) => text(expanded ? 'collapse' : 'expand') + ' ' + title(row),
  } : undefined
  const drag = useContext(TaskDragContext)
  function canMove(row: RecordRow) {
    if (order.canMove(row)) return true
    if (!drag || !descriptor) return false
    const grant = grants.get(row.id)
    return canReassignTask(descriptor, row, grant) ||
      ['deadline', 'listId', 'boardId', 'stageId'].some(field => canPlanTaskField(descriptor, row, grant, field))
  }
  // Keep the same trailing column for rows with and without menu permissions.
  const reserveMenu = selected === 'list' && rows.some(row => commands(row).length > 0)
  const listProps = rows.some(canMove) ? {
    onPointerDrag: (row: RecordRow, event: PointerEvent, cancelLocal: () => void) => {
      const grant = grants.get(row.id)
      if (grant && descriptor) drag?.start({ scope, row, schema: descriptor, grant }, event, cancelLocal)
    },
    readOnly: false as const,
    hierarchy: hierarchy && { ...hierarchy, rootLabel: text('root'), canAccept: order.canAccept },
    moveLabel: (row: RecordRow) => text('move') + ' · ' + title(row),
    canMove: (row: RecordRow) => !plan.busy && !editor.busy && !completion.pending.has(row.id) && canMove(row),
    onReorder: (row: RecordRow, siblings: readonly RecordRow[], index: number, parent?: RecordRow) =>
      plan.propose(order.change(row, siblings, index, parent)),
  } : { readOnly: true as const, hierarchy }
  if (filters.blocked) return filters.blocked
  const addItems = available.map(({ id, label, icon: Icon }) =>
    ({ id, label, icon: <Icon />, onClick: () => addView(id) }))
  const viewCommands = commandGroups<ActionMenuEntry>(
    addItems.length ? [{ id: 'add', content: <ActionSubmenu label={primitive('add')} dark={dark} icon={<IconPlus />} items={addItems} /> }] : [],
    selected === 'list' ? [
      { id: 'hierarchy', label: text(hierarchical ? 'flat' : 'hierarchy'), icon: hierarchical ? <IconList /> : <IconListTree />,
        onClick: () => setHierarchical(value => !value) },
      { id: 'layout', label: t(nextLayout), onClick: () => personal.update(listKey, { layout: nextLayout }) },
      { id: 'settings', label: t('viewSettings'), icon: <IconSettings />, disabled: !descriptor || related.loading, onClick: () => showListSettings(true) },
      { id: 'reload', label: t('reload'), icon: <IconRefresh />, disabled: plan.busy, onClick: reload },
    ] : [],
    selected === 'calendar' && viewFilter && !filterBlock ? [{
      id: 'settings', label: t('viewSettings'), icon: <IconSettings />, onClick: () => setConfigure(filterKey),
    }] : [],
    boardModel && boardSelection && !filterBlock ? [{ id: 'fields', content: <BoardVisibleFields
      dark={dark} schema={boardModel} groupBy={boardGroup}
      extra={boardSettings.extra ?? (usesPresentation ? undefined : [scheduleKey(boardModel) ?? 'deadline'])}
      change={extra => updateBoard({ extra }, boardKey)} /> }] : [],
    boardModel && boardSelection && !filterBlock ? [
      { id: 'settings', label: t('viewSettings'), icon: <IconSettings />, onClick: () => setConfigure(boardKey) },
      ...((usesPresentation || boardSelection.id) && valueFields(boardModel).some(key => boardModel.fields[key].attributes.some(attr => attr.sortable))
        ? [{ id: 'sortOrder', label: t('sortOrder'), onClick: () => setSortBoard(boardKey) }] : []),
    ] : [],
    selected === 'board' && !filterBlock && boardSelection && catalogViews.data?.canCreateShared && catalogViews.data.canCreatePersonal &&
      (!definition || definition.editable) ? [{ id: 'scope', content: <ViewScope dark={dark} kind="taskBoard"
        shared={definition?.scope === 'shared'} disabled={!!pending || scopeChange.isPending || catalogViews.isFetching ||
          !!preferences && (personal.busy || !!personal.failure)} change={shared => scopeChange.mutate(shared)} /> }] : [],
    choices.some(choice => choice.id === selected) ? [{ id: 'remove', label: t('remove'), onClick: () => {
      views.setDraft({ ...views.current, [scope]: active.filter(key => key !== selected) })
      switchView(taskView.parse(viewAfterRemoval(['list', ...tabs.map(tab => tab.id)], selected)))
    } }] : [],
  )
  function tabTarget(id: z.infer<typeof taskView>) {
    const open = selected === id ? undefined : () => switchView(id)
    if (id === 'list' && byList) return drag?.placement({ listId: scope, boardId: null }, open)
    if (id === 'board') return drag?.placement({ listId: byList ? scope : undefined }, open)
    if (id === 'assignee' || id === 'week') return drag?.grouping(id, open)
  }
  const boardId = selected === 'board' && boardSelection?.id
  const createAction = boardTab && canCreate ? renderCreateAction?.({
    ...initial, ...boardId && editableTaskField(descriptor, 'board', true) && { boardId },
  }) : (!source || selected === 'list' && canCreate) && renderCreateAction?.()
  return <Tabs.Root value={selected} onValueChange={value => switchView(taskView.parse(value))}
    className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <ViewTabList data-shell="views" variant="subtle-pill" dark={dark} tools={workflows.buttons}
      label={t('tasks')} reveal={selected} endActions={createAction}
      menu={viewCommands.length ? { label: t('viewOptions'), items: viewCommands } : undefined}>
      <ViewTab ref={tabTarget('list')} active={selected === 'list'} value="list" name={text('list')} icon={IconList} />
      {tabs.map(({ id, label, icon }) => <ViewTab key={id} ref={tabTarget(id)} active={selected === id} value={id} name={label} icon={icon} />)}
    </ViewTabList>
    {(refreshing || timeline && result.isFetchingNextPage) && loading}
    {filters.toolbar}
    {workflows.controls}
    {scopeChange.isError && <Alert dark={dark} tone="error" title={scopeChange.error instanceof RecordRequestError && scopeChange.error.code === 'privateDisplay' ? t('privateDisplay') : problem(scopeChange.error)} />}
    {!!pending?.error && <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(pending.error)}
      onClick={async () => { await catalogViews.refetch(); writes.discard(pending.value.id) }} />}
    {!!views.failure && <Alert dark={dark} tone="error" title={t('viewSettingsFailed')} onClick={views.reload} />}
    {!!personal.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(personal.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void personal.reload()} />
    </div>}
    {boardModel && sortBoard === boardKey && <SortDialog schema={boardModel} dark={dark} csrfToken={csrfToken}
      order={sort} available={valueFields(boardModel)} close={() => setSortBoard(undefined)}
      apply={order => { updateBoard({ sort: [...order ?? []], boardOrder: 'automatic' }); setSortBoard(undefined) }} />}
    {listOpen && listSchema && <ListSettings grouping viewFilter={viewFilter} dark={dark} schema={listSchema} settings={listSettings} imageAvailable={!!availableImage}
      close={() => showListSettings(false)} apply={patch => {
        personal.update(listKey, patch)
        showListSettings(false)
      }} />}
    {error && <div className="flex items-center gap-1">
      <Alert dark={dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('retry')} appearance={action} onClick={() => {
        if (seen.isError) seen.mutate(seen.variables)
        if (schema.isError) void schema.refetch()
        for (const page of rights) if (page.isError) void page.refetch()
      }} />
    </div>}
    {editor.content}
    {deleting && descriptor && <Lifecycle dark={dark} csrfToken={csrfToken} schema={descriptor} row={deleting}
      operation="delete" onDismiss={() => remove(undefined)} done={() => {
        remove(undefined)
        for (const key of ['task-workspace', 'tasks', 'rights', 'workspace-calendar', 'trash-overview']) {
          void client.invalidateQueries({ queryKey: ['crm', key] })
        }
      }} />}
    {selected !== 'list' && descriptor && <Tabs.Panel value={selected} className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col">
      {selected === 'week' && onWeekPeriod && <div role="group" aria-label={text('weekSettings')} className="mb-2 flex flex-wrap gap-1">
        {weekPeriods.map(period => {
          const active = period === (weekStart === 'today' ? 'today' : 'calendar')
          return <ButtonControl key={period} label={text(period + 'Week')} aria-pressed={active}
            appearance={{ ...action, variant: active ? 'subtle' : 'ghost', tone: 'content' }} onClick={() => onWeekPeriod(period)} />
        })}
      </div>}
      <CalendarToolbarContext value={calendarBar ? toolbar : undefined}>
        <Suspense fallback={<ShellLoading foreground>{t('loading')}</ShellLoading>}>
          {boardTab ? <TaskBoards key={scope + selected} fixedGroup={fixedGroup} dark={dark} csrfToken={csrfToken} schema={descriptor}
            scope={scope} criteria={criteria} weekStart={weekStart} open={id => open(id, 'board')} catalog={catalog} initial={canCreate && !source ? initial : undefined}
            onSelection={setBoardSelection} options={stored || summary || fixedGroup ? boardSettings : personal.tabs.board}
            boardSettings={id => stored && taskBoardViewKey(scope, id) === boardKey ? boardSettings : personal.tabs[taskBoardViewKey(scope, id)]}
            viewFilter={viewFilter} filterBlock={filterBlock} selectedBoard={boardSelection?.id}
            settingsOpen={configure === boardKey} onCloseSettings={() => setConfigure(undefined)}
            displayError={pending?.error ?? personal.failure}
            colorViews={catalogViews.data?.items.filter(item => !item.builtin && !item.taskBoard && (!definition?.editable || definition.scope === 'personal' || item.scope === 'shared'))}
            order={sort} updateSettings={updateBoard}
            kanbanWidth={preferences?.values.kanbanColumnWidth} /> :
            selected === 'calendar' ? filterBlock ??
              <Calendar dark={dark} csrfToken={csrfToken} schema={descriptor} open={id => open(id, 'calendar')}
                createAt={canCreate && createAt ? values => createAt({ ...initial, ...values }) : undefined}
                settingsOpen={configure === filterKey} onCloseSettings={() => setConfigure(undefined)} viewFilter={viewFilter}
                updateSettings={patch => personal.update('calendar', patch)}
                calendarKey={'tasks.' + scope} taskScope={scope} criteria={criteria} options={personal.tabs.calendar} /> :
            loadState ?? <TaskGantt key={scope + selected} scope={scope} dark={dark} csrfToken={csrfToken} schema={descriptor} open={open} combined={selected === 'planning'}
              catalog={catalog} rows={rows} grants={grants} reload={reload} loading={result.isFetching}
              total={pages[0]?.total} more={result.hasNextPage ? more : undefined} />}
        </Suspense>
      </CalendarToolbarContext>
    </Tabs.Panel>}
    <Tabs.Panel value="list" className="shell-list flex min-h-0 flex-1 flex-col gap-2">
      {canCreate && (parent ? <TaskQuickEntry key={parent.id} dark={dark} csrfToken={csrfToken} parentTitle={title(parent)}
        initial={subtaskInitial(parent, byList ? scope : undefined)} onClose={() => setParentId(undefined)} /> :
        !source && <TaskQuickEntry key={scope} dark={dark} csrfToken={csrfToken} initial={initial} />)}
      {assignments}
      {plan.feedback}
      {completion.failure && <TaskTransitionAlert {...completion.failure} dark={dark} csrfToken={csrfToken} open={open} />}
      {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
      {item && filterBlock ? filterBlock : loadState ?? <ListViewport scroll={memory?.tasks} criteria={hashKey([memory?.entry, scope, descriptor?.revision, dates, projection, criteria])}
        key={'list:' + scope} dark={dark} pages={pages.length} loading={result.isFetching}
        error={result.isFetchNextPageError ? result.error : undefined} more={result.hasNextPage ? more : undefined}>
        {(!assignments || !!rows.length) && <RecordList {...listProps} grouping={grouping} workspace compactTree onRowOpen={openTask} label={t('tasks')} emptyLabel={text('empty')}
          data={completion.pending.size ? rows.map(completion.project) : rows} rowId={row => row.id}>
          {(row, branch) => {
            const actions = commands(row)
            const grant = grants.get(row.id)
            const pending = completion.pending.has(row.id)
            const access = pending ? 'checking' : grant?.version === row.version && grant.actions.includes('update') ? 'granted'
              : rights.some(page => page.isFetching) ? 'checking' : 'denied'
            const menu = text('actions') + ' · ' + title(row)
            return <>
              <ListLine row={row} schema={listSchema} dark={dark} layout={layout} fields={listSettings.listFields} image={image}
                csrfToken={csrfToken} access={access} onTagsSaved={() => void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })}
                title={title(row)} branch={branch} notice={unseen.has(row.id) ? text('new') : undefined}
                completion={taskLineCompletion(descriptor, row, grant, {
                  dark, text, pending, busy: plan.busy || editor.busy, toggle: completion.toggle,
                })} onOpen={() => openTask(row)} />
              {actions.length ? <ActionMenu label={menu} items={actions} appearance={action}
                trigger={<MoreButton aria-label={menu} disabled={editor.busy || pending} />} /> :
                reserveMenu && <span aria-hidden className="aspect-[1/2] h-control-sm shrink-0" />}
            </>
          }}
        </RecordList>}
      </ListViewport>}
    </Tabs.Panel>
  </Tabs.Root>
}
