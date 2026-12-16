import { Tabs } from '@base-ui/react/tabs'
import { useLingui } from '@lingui/react'
import { IconCalendar, IconChartGantt, IconLayoutKanban, IconList, IconListTree, IconRefresh, IconSettings, IconUsers } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useMemo, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { queryRecords, RecordRequestError, recordRow, request, taskPage, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { CalendarToolbarContext, ViewTab, viewTabButton, ViewTabList } from '../ui/ViewTabs'
import { Alert } from '../ui/feedback/Feedback'
import { RecordList } from '../ui/records/RecordList'
import { useShellLabels } from '../ui/shell/shell-labels'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { capabilities, quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { listFields, type CatalogItem } from './schema'
import { boardFields, boardSort } from './board-model'
import { useViewSettings, type WorkspacePreferences } from './record-view-settings'
import { calendarFields } from './calendar-model'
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

const Board = lazy(() => import('./Boards').then(module => ({ default: module.Board })))
const SortDialog = lazy(() => import('./RecordListDialogs').then(module => ({ default: module.SortDialog })))
const Calendar = lazy(() => import('./Calendar').then(module => ({ default: module.Calendar })))
const TaskGantt = lazy(() => import('./TaskGantt').then(module => ({ default: module.TaskGantt })))

function position(row: RecordRow) {
  return typeof row.values.position === 'number' ? row.values.position : Number.MAX_SAFE_INTEGER
}

type Entry = { id: string; label: string; folder?: string; folderName?: string }
async function taskLists(csrfToken: string, signal: AbortSignal, folders: boolean): Promise<Entry[]> {
  const rows = new Map<string, RecordRow>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  do {
    const page = await queryRecords('TaskList', {
      cursor, limit: 200, fields: folders ? ['name', 'position', 'folder'] : ['name', 'position'],
      includeAvatar: false, includeCover: false,
    }, csrfToken, signal).catch(error => {
      if (folders && error instanceof RecordRequestError && [400, 403].includes(error.status)) return undefined
      throw error
    })
    if (!page) return taskLists(csrfToken, signal, false)
    for (const row of page.items) rows.set(row.id, row)
    cursor = page.nextCursor
    if (cursor && cursors.has(cursor)) throw new RecordRequestError(409)
    if (cursor) cursors.add(cursor)
  } while (cursor)
  return [...rows.values()]
    .sort((a, b) => position(a) - position(b) || a.id.localeCompare(b.id))
    .map(row => {
      const { folderId: folder, folderName } = row.values
      const entry = { id: row.id, label: title(row) }
      return typeof folder === 'string' && typeof folderName === 'string' ? { ...entry, folder, folderName } : entry
    })
}

export function useTaskLists(enabled: boolean, csrfToken: string, listsVisible = true, folders = false, catalog: CatalogItem[] = []) {
  const { i18n } = useLingui()
  const labels = useShellLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const subject = useSubject()
  const result = useQuery({
    ...quiet, enabled: enabled && listsVisible, queryKey: ['crm', 'task-lists', subject, folders],
    queryFn: ({ signal }) => taskLists(csrfToken, signal, folders),
  })
  const items: Entry[] = enabled ? scopes.map(id => ({ id, label: i18n._('tasks.' + id) })) : []
  if (enabled) for (const item of catalog) {
    if (!item.serviceOnly && item.tasksEnabled) items.push({ id: 'crm-' + item.object, label: item.pluralLabel || item.label || item.object,
      folder: 'crm', folderName: labels('crm') })
  }
  if (enabled && listsVisible && result.isSuccess) items.push(...result.data)
  const sections = new Map<string, Entry[]>([['', []]])
  for (const item of items) {
    const folder = item.folder ?? ''
    if (!sections.has(folder)) sections.set(folder, [])
    sections.get(folder)!.push(item)
  }
  return { items, sections, isLoading: result.isLoading, isError: result.isError, error: result.error, refetch: result.refetch }
}

type Props = {
  dark: boolean; csrfToken: string; scope: string; open: (id: string) => void
  catalog?: CatalogItem[]; preferences?: WorkspacePreferences; createAction?: ReactNode
}
type Setup = CatalogItem & { object: typeof taskObjects[number] }

export function Tasks({ dark, csrfToken, scope, open, catalog = [], preferences, createAction }: Props) {
  const { t, i18n, action, problem } = useLabels(dark)
  const text = (key: string) => i18n._('tasks.' + key)
  const subject = useSubject()
  const client = useQueryClient()
  const item = catalog.find(entry => entry.object === 'Task')
  const schema = useQuery({ ...schemaQuery(subject, 'Task', i18n.locale), enabled: !!item })
  const descriptor = schema.data
  const source = catalog.find(entry => !entry.serviceOnly && entry.tasksEnabled && scope === 'crm-' + entry.object)
  const byList = !scopes.includes(scope) && recordRow.shape.id.safeParse(scope).success
  const setup = catalog.filter((entry): entry is Setup => taskObjects.some(key => key === entry.object) &&
    (entry.actions.includes('create') || entry.actions.includes('update')))
  const [manager, manage] = useState<Setup>()
  const [context, link] = useState<RecordRow>()
  const targets = contextTargets(catalog)
  const [view, switchView] = useWorkspaceState('tasks.view.' + scope, taskView, 'list')
  const [sortOpen, showSort] = useState(false)
  const [listOpen, showListSettings] = useState(false)
  const personal = useViewSettings('Task', preferences)
  const listSettings = personal.tabs.list ?? {}
  const layout = listSettings.layout ?? 'twoLines'
  const nextLayout = layout === 'twoLines' ? 'singleLine' : 'twoLines'
  const editor = useTaskEditor({ dark, csrfToken })
  const [hierarchical, setHierarchical] = useWorkspaceState('tasks.hierarchy.' + scope, z.boolean(), true)
  // Gantt and resource planning reuse these pages for their loading progress.
  const timelineScope = !!item && (scope === 'all' || byList)
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'task-workspace', subject, scope], initialPageParam: 0,
    queryFn: async ({ pageParam: offset, signal }) => {
      if (!source && !byList && !scopes.includes(scope)) throw new RecordRequestError(404)
      const selection = source ? { scope: 'crm', object: source.object } : byList ? { scope: 'list', id: scope } : { scope }
      const body = { ...selection, limit: 50, offset, includeTotal: timelineScope && offset === 0 || undefined }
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
  // An inbox or digest has server-side visibility and time rules. Never
  // substitute an unfiltered presentation when an exact scope is unavailable.
  const allowedView = scope === 'all' || byList && descriptor?.fields.list?.attributes.some(attr =>
    attr.key === 'listId' && attr.operators?.includes('eq'))
  const criteria = byList ? { filter: { field: 'listId', op: 'eq', value: scope } } : {}
  const board = descriptor && allowedView && boardFields(descriptor).length > 0
  const settings = personal.tabs.board
  const boardOrder = settings?.boardOrder ?? 'automatic'
  const sort = board && boardSort(descriptor, settings?.sort ?? personal.tabs.table?.sort, undefined)
  const boardMenu = t('viewOptions')
  const calendar = descriptor && allowedView && calendarFields(descriptor).length > 0
  const gantt = timelineScope && descriptor?.fields.start?.type === 'datetime' &&
    descriptor.fields.end?.type === 'datetime'
  const selected = view === 'board' && board || view === 'calendar' && calendar ||
    (view === 'gantt' || view === 'planning') && gantt ? view : 'list'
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
  return <Tabs.Root value={selected} onValueChange={value => switchView(taskView.parse(value))}
    className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <ViewTabList data-shell="views" calendarRef={calendarBar ? setToolbar : undefined} label={t('tasks')} reveal={selected} tools={tools} endActions={createAction}>
      <ViewTab active={selected === 'list'} value="list" name={text('list')} icon={IconList}
        actions={<ActionMenu label={options} appearance={action} trigger={<MoreButton {...viewTabButton} aria-label={options} />}
          items={[
            { id: 'hierarchy', label: text(hierarchical ? 'flat' : 'hierarchy'), icon: hierarchical ? <IconList /> : <IconListTree />,
              onClick: () => setHierarchical(value => !value) },
            { id: 'layout', label: t(nextLayout), onClick: () => personal.update('list', { layout: nextLayout }) },
            { id: 'settings', label: t('viewSettings'), icon: <IconSettings />, disabled: !descriptor, onClick: () => showListSettings(true) },
            { id: 'reload', label: t('reload'), icon: <IconRefresh />, disabled: plan.busy, onClick: reload },
          ]} />} />
      {board && <ViewTab active={selected === 'board'} value="board" name={text('boardView')} icon={IconLayoutKanban}
        actions={<ActionMenu label={boardMenu} appearance={action} trigger={<MoreButton {...viewTabButton} aria-label={boardMenu} />}
          items={[
            ...(['automatic', 'manual'] as const).map(mode => ({
              id: mode, label: i18n._('board.' + mode), disabled: boardOrder === mode,
              onClick: () => personal.update('board', { boardOrder: mode }),
            })),
            { id: 'sort', label: t('sortOrder'), onClick: () => showSort(true) },
          ]} />} />}
      {calendar && <ViewTab active={selected === 'calendar'} value="calendar" name={text('calendar')} icon={IconCalendar} />}
      {gantt && <ViewTab active={selected === 'gantt'} value="gantt" name={text('gantt')} icon={IconChartGantt} />}
      {gantt && <ViewTab active={selected === 'planning'} value="planning" name={text('planning')} icon={IconUsers} />}
    </ViewTabList>
    {!!personal.failure && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={t('viewSettingsFailed') + ' ' + problem(personal.failure)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void personal.reload()} />
    </div>}
    {listOpen && descriptor && <ListSettings dark={dark} schema={descriptor} settings={listSettings}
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
    {canCreate && <div className="shell-inset my-2 min-w-0">
      <TaskQuickEntry key={scope} dark={dark} csrfToken={csrfToken} initial={{
        ...(byList && { listId: scope }),
        ...((scope === 'inbox' || scope === 'digest') && subject && { assigneeId: subject }),
      }} />
    </div>}
    {manager && <TaskCatalog item={manager} dark={dark} csrfToken={csrfToken} close={() => manage(undefined)} />}
    {context && targets.length > 0 && <TaskContext row={context} dark={dark} csrfToken={csrfToken} targets={targets} close={() => link(undefined)} />}
    {selected !== 'list' && descriptor && <Tabs.Panel value={selected} className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col">
      <CalendarToolbarContext value={calendarBar ? toolbar : undefined}>
        <Suspense fallback={<ShellLoading>{t('loading')}</ShellLoading>}>
          {selected === 'board' ? <>
            {sortOpen && <SortDialog dark={dark} csrfToken={csrfToken} schema={descriptor} available={listFields(descriptor)} order={sort || undefined}
              close={() => showSort(false)} apply={order => {
                personal.update('board', { boardOrder: 'automatic', sort: [...order ?? []] })
                showSort(false)
              }} />}
            <Board dark={dark} csrfToken={csrfToken} schema={descriptor} open={open} item={item}
              options={{ groupBy: 'status', boardOrder }} order={sort || undefined} criteria={criteria} kanbanWidth={preferences?.values.kanbanColumnWidth} />
          </> :
            selected === 'calendar' ? preferences?.read.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
              <Calendar dark={dark} csrfToken={csrfToken} schema={descriptor} open={open}
                calendarKey={'tasks.' + scope} criteria={criteria} options={personal.tabs.calendar} /> :
            loadState ?? <TaskGantt key={scope + selected} scope={scope} dark={dark} csrfToken={csrfToken} schema={descriptor} open={open} combined={selected === 'planning'}
              catalog={catalog} rows={rows} grants={grants} reload={reload} loading={result.isFetching}
              total={pages[0]?.total} more={result.hasNextPage ? more : undefined} />}
        </Suspense>
      </CalendarToolbarContext>
    </Tabs.Panel>}
    <Tabs.Panel value="list" className="shell-inset shell-inset-top flex min-h-0 flex-1 flex-col gap-2">
      {plan.feedback}
      {loadState ?? <>
        <RecordList {...listProps} key={scope} label={t('tasks')} emptyLabel={text('empty')} data={rows} rowId={row => row.id}>
          {(row, branch) => {
            const actions = commands(row)
            const grant = grants.get(row.id)
            const access = grant?.version === row.version && grant.actions.includes('update') ? 'granted'
              : rights.some(page => page.isFetching) ? 'checking' : 'denied'
            const menu = text('actions') + ' · ' + title(row)
            return <>
              <ListLine row={row} schema={descriptor} dark={dark} layout={layout} fields={listSettings.listFields}
                csrfToken={csrfToken} access={access} onTagsSaved={() => void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })}
                title={title(row)} branch={branch} completion={taskLineCompletion(descriptor, row, grant, {
                  dark, text, busy: plan.busy || editor.busy, show: editor.show,
                })} onOpen={() => {
                  if (unseen.has(row.id) && item) seen.mutate(row)
                  open(row.id)
                }} />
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
