import { Tabs } from '@base-ui/react/tabs'
import { IconCalendar, IconChartGantt, IconLayoutKanban, IconList, IconListTree, IconRefresh, IconSettings, IconUsers } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { RecordRequestError, recordRow, request, taskPage, type RecordRow, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { CalendarToolbarContext, ViewTab, viewTabButton, ViewTabList } from '../ui/ViewTabs'
import { Alert } from '../ui/feedback/Feedback'
import { RecordList } from '../ui/records/RecordList'
import { Temporal } from 'temporal-polyfill'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { capabilities, quiet, schemaQuery, useLabels, useSubject } from './runtime'
import type { CatalogItem } from './schema'
import { PreferencesContext } from './preferences'
import { boardSort } from './board-model'
import { displayProjection } from './display-path'
import { listProjection } from './list-model'
import { useRelatedFields } from './useRelationColumns'
import type { WeekStart } from './task-lists'
export { useTaskLists } from './task-lists'
import { usePersonalDocument, useViewSettings, type WorkspacePreferences } from './record-view-settings'
import { calendarFields, taskCalendarSource } from './calendar-model'
import { ListLine } from './ListLine'
import { ListSettings } from './ListSettings'
import { contextTargets, TaskCatalog, TaskContext } from './TaskCatalog'
import { TaskQuickEntry, useTaskEditor } from './TaskEditor'
import { taskCompletion, taskLineCompletion } from './task-completion'
import { editableTaskField, taskName as title, taskObjects, taskScopes as scopes, type TaskMode } from './task-model'
import { taskOrder } from './task-order'
import { useTaskPlan } from './task-plan'
import { useWorkspaceState } from './workspace-state'

const taskView = z.enum(['list', 'board', 'calendar', 'gantt', 'planning'])

const taskViews = z.record(z.string(), taskView.array())
const TaskBoards = lazy(() => import('./TaskBoards').then(module => ({ default: module.TaskBoards })))
const Calendar = lazy(() => import('./Calendar').then(module => ({ default: module.Calendar })))
const TaskGantt = lazy(() => import('./TaskGantt').then(module => ({ default: module.TaskGantt })))

type Props = {
  dark: boolean; csrfToken: string; scope: string; open: (id: string) => void
  weekStart?: WeekStart; boardRequested?: boolean; onBoardOpened?: () => void
  catalog?: CatalogItem[]; preferences?: WorkspacePreferences; createAction?: ReactNode
}
type Setup = CatalogItem & { object: typeof taskObjects[number] }

export function Tasks({ dark, csrfToken, scope, open, catalog = [], preferences, createAction,
  weekStart = 'monday', boardRequested, onBoardOpened }: Props) {
  const { t, i18n, action, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const subject = useSubject()
  const client = useQueryClient()
  const item = catalog.find(entry => entry.object === 'Task')
  const schema = useQuery({ ...schemaQuery(subject, 'Task', i18n.locale), enabled: !!item })
  const descriptor = schema.data
  const source = catalog.find(entry => !entry.serviceOnly && entry.tasksEnabled && scope === 'crm-' + entry.object)
  const byList = !scopes.includes(scope) && recordRow.shape.id.safeParse(scope).success
  const setup = catalog.filter((entry): entry is Setup => (entry.object === 'TaskFolder' || entry.object === 'TaskType') &&
    (entry.actions.includes('create') || entry.actions.includes('update')))
  const [manager, manage] = useState<Setup>()
  const [context, link] = useState<RecordRow>()
  const targets = contextTargets(catalog)
  const [view, switchView] = useWorkspaceState('tasks.view.' + scope, taskView, 'list')
  const views = usePersonalDocument('taskViews', taskViews, preferences)
  const { timeZone } = useContext(PreferencesContext)
  const [listOpen, showListSettings] = useState(false)
  const personal = useViewSettings('Task', preferences)
  const listSettings = personal.tabs.list ?? {}
  const layout = listSettings.layout ?? 'twoLines'
  const nextLayout = layout === 'twoLines' ? 'singleLine' : 'twoLines'
  const [hierarchical, setHierarchical] = useWorkspaceState('tasks.hierarchy.' + scope, z.boolean(), true)
  // Gantt and resource planning reuse these pages for their loading progress.
  const timelineScope = !!item && (scope === 'all' || byList)
  const board = !!item && descriptor?.fields.status?.type === 'enum' && Array.isArray(descriptor.fields.status.settings?.options)
  const [usesPresentation, setUsesPresentation] = useState(false)
  const boardSettings = personal.tabs.board
  const sort = descriptor && boardSort(descriptor, boardSettings?.sort ?? personal.tabs.table?.sort, undefined)
  const calendar = !!descriptor && (scope === 'all' ? calendarFields(descriptor).length > 0 :
    (byList || !!source) && !!taskCalendarSource(descriptor, scope))
  const gantt = timelineScope && descriptor?.fields.start?.type === 'datetime' &&
    descriptor.fields.end?.type === 'datetime'
  const choices = [
    { id: 'board', enabled: board, label: text('boardView'), icon: IconLayoutKanban },
    { id: 'calendar', enabled: calendar, label: text('calendar'), icon: IconCalendar },
    { id: 'gantt', enabled: gantt, label: text('gantt'), icon: IconChartGantt },
    { id: 'planning', enabled: gantt, label: text('planning'), icon: IconUsers },
  ] as const
  type ExtraView = typeof choices[number]['id']
  const active = views.current?.[scope] ?? (view === 'list' ? [] : [view])
  const tabs = active.flatMap(id => choices.filter(choice => choice.id === id && choice.enabled))
  const selected = tabs.some(tab => tab.id === view) ? view : 'list'
  function addView(id: ExtraView) {
    if (!active.includes(id)) views.setDraft({ ...views.current, [scope]: [...active, id] })
    switchView(id)
  }
  useEffect(() => {
    if (boardRequested && board && !preferences?.read.isPending) {
      addView('board')
      onBoardOpened?.()
    }
  }, [scope, boardRequested, board, preferences?.read.isPending])
  const available = choices.filter(option => option.enabled && !active.includes(option.id))
  const timeline = selected === 'gantt' || selected === 'planning'
  const dates = scope === 'week' || scope === 'today' ? { timeZone, ...(scope === 'week' && { weekStart }) } : {}
  const slots = listSettings.listFields
  const related = useRelatedFields(descriptor, selected === 'list' && slots ? [...slots.top, ...slots.bottom] : [])
  const listSchema = related.schema
  const projection = useMemo(() => {
    if (!listSchema) return
    const keys = timeline ? ['name', 'start', 'end', 'milestone', 'duration', 'deadline', 'parentTask', 'predecessors',
      'assignee', ...(selected === 'planning' ? ['requestedPerformers'] : [])] :
      [...listProjection(listSchema, listSettings), 'name', 'list', 'assignee', 'status', 'parentTask', 'position']
    return displayProjection([...new Set(keys.filter(key => listSchema.fields[key]))])
  }, [listSchema, timeline, selected, listSettings])
  const editor = useTaskEditor({ dark, csrfToken, fields: projection?.fields })
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'task-workspace', subject, scope, dates, projection, timeline], initialPageParam: 0,
    enabled: (selected === 'list' || timeline) && (!item || schema.isSuccess) && !preferences?.read.isPending && !related.loading,
    queryFn: async ({ pageParam: offset, signal }) => {
      if (!source && !byList && !scopes.includes(scope)) throw new RecordRequestError(404)
      const selection = source ? { scope: 'crm', object: source.object } : byList ? { scope: 'list', id: scope } : { scope }
      const body = { ...selection, ...dates, ...projection, limit: 50, offset, includeTotal: timeline && offset === 0 || undefined }
      const page = taskPage.parse(await request('tasks/query', { method: 'POST', csrfToken, body }, signal))
      if (page.nextOffset !== undefined && page.nextOffset <= offset) throw new RecordRequestError(409)
      return page
    },
    getNextPageParam: page => page.nextOffset,
  })
  const pages = result.data?.pages ?? []
  // Rows can cross an offset between reads. Render each ID only once and
  // attach a child only when its parent is present in the loaded projection.
  const { records, rows, unseen } = useMemo(() => {
    const records = new Map<string, RecordRow>()
    const unseen = new Set<string>()
    for (const page of result.data?.pages ?? []) {
      for (const row of page.items) {
        records.set(row.id, row)
        if (page.unseen?.includes(row.id)) unseen.add(row.id)
        else unseen.delete(row.id)
      }
    }
    return { records, rows: [...records.values()], unseen }
  }, [result.data])
  const rights = useQueries({ queries: descriptor && item?.actions.includes('update') ? pages.map(page => {
    const ids = page.items.map(row => row.id)
    return {
      ...quiet, enabled: ids.length > 0, queryKey: ['crm', 'rights', 'Task', descriptor.revision, ids, page.items.map(row => row.version)],
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const result = capabilities.parse(await request('records/Task/capabilities', {
          method: 'POST', csrfToken, body: { ids },
        }, signal))
        if (result.revision !== descriptor.revision) throw new RecordRequestError(409)
        return result.items
      },
    }
  }) : [] })
  const grants = new Map(rights.flatMap(page => page.isError ? [] : page.data ?? []).map(row => [row.id, row]))
  const seen = useMutation({
    ...quiet,
    mutationFn: (row: RecordRow) => request('tasks/seen', { method: 'POST', csrfToken, body: { id: row.id, version: row.version } }),
    onSuccess: () => client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] }),
  })
  const canCreate = !source && item?.actions.includes('create') && descriptor && editableTaskField(descriptor, 'name', true) &&
    (!byList || editableTaskField(descriptor, 'list', true))
  const quick = (parent: RecordRow) => {
    const list = parent.values.listId ?? (byList ? scope : undefined)
    editor.create({ object: 'Task', initial: {
      ...(list ? { listId: list } : {}),
      parentTaskId: parent.id,
    } })
  }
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
    if (canCreate && descriptor && editableTaskField(descriptor, 'parentTask', true)) add('subtask', () => quick(row))
    if (update && descriptor) {
      const writable = (name: string) => editableTaskField(descriptor, name, false)
      const completion = taskCompletion(descriptor, row)
      if (completion?.available && writable('status') && row.ruleStates?.status?.editable !== false &&
        typeof row.values.status === 'string') edit(completion.mode)
      if (writable('name') || writable('assignee') || writable('priority') || descriptor.tagField && writable(descriptor.tagField)) edit('organize')
      if (writable('start') || writable('deadline') || writable('allDay')) edit('schedule')
      if (relate && writable('predecessors')) edit('dependencies')
      if (relate && writable('list')) edit('move')
      if (relate && targets.length) add('context', () => link(row))
    }
    return items
  }
  const plan = useTaskPlan({ schema: descriptor, dark, csrfToken, records, grants,
    loading: result.isFetching, reload: () => void result.refetch() })
  const reload = plan.refresh
  const more = () => void result.fetchNextPage()
  const options = text('options')
  const initial = useMemo(() => {
    const values: RecordValues = {}
    if (byList) values.listId = scope
    if ((scope === 'inbox' || scope === 'mine') && subject) values.assigneeId = subject
    if ((scope === 'today' || scope === 'week') && descriptor &&
      ['start', 'end', 'allDay'].every(name => editableTaskField(descriptor, name, true))) {
      const start = Temporal.Now.plainDateISO(timeZone).toZonedDateTime(timeZone)
      values.start = start.toInstant().toString()
      values.end = start.add({ days: 1 }).toInstant().toString()
      values.allDay = true
    }
    return values
  }, [scope, byList, subject, descriptor, timeZone])
  const loadState = result.isError ? <>
    <Alert dark={dark} tone="error" title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={action} disabled={result.isFetching}
      onClick={result.isFetchNextPageError ? more : reload} />
  </> : result.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : null
  const error = seen.error ?? schema.error ?? rights.find(page => page.isError)?.error
  const order = taskOrder(descriptor, records, grants, hierarchical, result.hasNextPage)
  const hierarchy = hierarchical ? {
    parentId: (row: RecordRow) => typeof row.values.parentTaskId === 'string' ? row.values.parentTaskId : undefined,
    completed: (row: RecordRow) => row.values.status === 'completed',
    countLabel: text('subtasks'), expandAllLabel: text('expandAll'), collapseAllLabel: text('collapseAll'),
    toggleLabel: (row: RecordRow, expanded: boolean) => text(expanded ? 'collapse' : 'expand') + ' ' + title(row),
  } : undefined
  const listProps = rows.some(order.canMove) ? {
    readOnly: false as const,
    hierarchy: hierarchy && { ...hierarchy, rootLabel: text('root'), canAccept: order.canAccept },
    moveLabel: (row: RecordRow) => text('move') + ' · ' + title(row),
    canMove: (row: RecordRow) => !plan.busy && !editor.busy && order.canMove(row),
    onReorder: (row: RecordRow, siblings: readonly RecordRow[], index: number, parent?: RecordRow) =>
      plan.propose(order.change(row, siblings, index, parent)),
  } : { readOnly: true as const, hierarchy }
  const tools = setup.length > 0 && <ActionMenu label={text('setup')} appearance={action}
    trigger={<ButtonControl label={text('setup')} appearance={action} iconOnly leading={<IconSettings />} />}
    items={setup.map(entry => ({ id: entry.object, label: text(entry.object), onClick: () => manage(entry) }))} />
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null)
  const calendarBar = selected !== 'list' && selected !== 'board'
  const add = available.length ? { label: t('addTab'), items: available.map(({ id, label, icon: Icon }) =>
    ({ id, label, icon: <Icon />, onClick: () => addView(id) })) } : undefined
  return <Tabs.Root value={selected} onValueChange={value => switchView(taskView.parse(value))}
    className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <ViewTabList data-shell="views" add={add} dark={dark} calendarRef={calendarBar ? setToolbar : undefined} label={t('tasks')} reveal={selected} tools={tools} endActions={selected === 'list' && !source ? createAction : undefined}>
      <ViewTab active={selected === 'list'} value="list" name={text('list')} icon={IconList}
        actions={<ActionMenu label={options} appearance={action} trigger={<MoreButton {...viewTabButton} aria-label={options} />}
          items={[
            { id: 'hierarchy', label: text(hierarchical ? 'flat' : 'hierarchy'), icon: hierarchical ? <IconList /> : <IconListTree />,
              onClick: () => setHierarchical(value => !value) },
            { id: 'layout', label: t(nextLayout), onClick: () => personal.update('list', { layout: nextLayout }) },
            { id: 'settings', label: t('viewSettings'), icon: <IconSettings />, disabled: !descriptor || related.loading, onClick: () => showListSettings(true) },
            { id: 'reload', label: t('reload'), icon: <IconRefresh />, disabled: plan.busy, onClick: reload },
          ]} />} />
      {tabs.map(({ id, label, icon }) => <ViewTab key={id} active={selected === id} value={id} name={label} icon={icon}
        actions={<ActionMenu label={t('viewOptions')} appearance={action}
          trigger={<MoreButton {...viewTabButton} aria-label={t('viewOptions')} />}
          items={[...id === 'board' && usesPresentation ? (['automatic', 'manual'] as const).map(mode => ({
            id: mode, label: i18n._('board.' + mode), disabled: (boardSettings?.boardOrder ?? 'automatic') === mode,
            onClick: () => personal.update('board', { boardOrder: mode }),
          })) : [], { id: 'remove', label: t('remove'), onClick: () => {
            views.setDraft({ ...views.current, [scope]: active.filter(key => key !== id) })
            switchView('list')
          } }]} />} />)}
    </ViewTabList>
    {!!views.failure && <Alert dark={dark} tone="error" title={t('viewSettingsFailed')} onClick={views.reload} />}
    {!!personal.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(personal.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void personal.reload()} />
    </div>}
    {listOpen && listSchema && <ListSettings dark={dark} schema={listSchema} settings={listSettings}
      close={() => showListSettings(false)} apply={patch => {
        personal.update('list', patch)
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
    {selected === 'list' && canCreate && <div className="shell-inset mt-1.25 min-w-0">
      <TaskQuickEntry key={scope} dark={dark} csrfToken={csrfToken} initial={initial} />
    </div>}
    {manager && <TaskCatalog item={manager} dark={dark} csrfToken={csrfToken} close={() => manage(undefined)} />}
    {context && targets.length > 0 && <TaskContext row={context} dark={dark} csrfToken={csrfToken} targets={targets} close={() => link(undefined)} />}
    {selected !== 'list' && descriptor && <Tabs.Panel value={selected} className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col">
      <CalendarToolbarContext value={calendarBar ? toolbar : undefined}>
        <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          {selected === 'board' ? <TaskBoards key={scope} dark={dark} csrfToken={csrfToken} schema={descriptor}
            scope={scope} weekStart={weekStart} open={open} catalog={catalog} initial={canCreate ? initial : undefined}
            onUsePresentation={setUsesPresentation} options={boardSettings} order={sort} updateSettings={patch => personal.update('board', patch)}
            kanbanWidth={preferences?.values.kanbanColumnWidth} /> :
            selected === 'calendar' ? preferences?.read.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
              <Calendar dark={dark} csrfToken={csrfToken} schema={descriptor} open={open}
                calendarKey={'tasks.' + scope} taskScope={scope} options={personal.tabs.calendar} /> :
            loadState ?? <TaskGantt key={scope + selected} scope={scope} dark={dark} csrfToken={csrfToken} schema={descriptor} open={open} combined={selected === 'planning'}
              catalog={catalog} rows={rows} grants={grants} reload={reload} loading={result.isFetching}
              total={pages[0]?.total} more={result.hasNextPage ? more : undefined} />}
        </Suspense>
      </CalendarToolbarContext>
    </Tabs.Panel>}
    <Tabs.Panel value="list" className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col gap-2">
      {plan.feedback}
      {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
      {loadState ?? <>
        <RecordList {...listProps} onRowOpen={openTask} key={scope} label={t('tasks')} emptyLabel={text('empty')} data={rows} rowId={row => row.id}>
          {(row, branch) => {
            const actions = commands(row)
            const grant = grants.get(row.id)
            const access = grant?.version === row.version && grant.actions.includes('update') ? 'granted'
              : rights.some(page => page.isFetching) ? 'checking' : 'denied'
            const menu = text('actions') + ' · ' + title(row)
            return <>
              <ListLine row={row} schema={listSchema} dark={dark} layout={layout} fields={listSettings.listFields}
                csrfToken={csrfToken} access={access} onTagsSaved={() => void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })}
                title={title(row)} branch={branch} completion={taskLineCompletion(descriptor, row, grant, {
                  dark, text, busy: plan.busy || editor.busy, show: editor.show,
                })} onOpen={() => openTask(row)} />
              {unseen.has(row.id) && <span className="max-w-1/4 truncate text-xs font-semibold">{text('new')}</span>}
              {!!actions.length && <ActionMenu label={menu} items={actions} appearance={action}
                trigger={<MoreButton aria-label={menu} disabled={editor.busy} />} />}
            </>
          }}
        </RecordList>
        {result.hasNextPage && <ButtonControl label={t('more')} appearance={action} disabled={result.isFetching} onClick={more} />}
      </>}
    </Tabs.Panel>
  </Tabs.Root>
}
