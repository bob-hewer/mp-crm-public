import { IconChevronLeft, IconChevronRight, IconPlus, IconSettings } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useRef, useState } from 'react'
import { z } from 'zod'
import {
  getRecordFields, queryRecords, RecordRequestError, recordRow, request, taskPage, type RecordRow, type RecordValues,
} from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import type { LiveQuery } from '../record-live'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { RecordBoard, type BoardColumn } from '../ui/records/RecordBoard'
import { RecordCard } from '../ui/records/RecordCard'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { Board, ColumnMenu, LoadError, useBoardLabels } from './Boards'
import { useFieldDisplay } from './field-display'
import { PreferencesContext } from './preferences'
import { quiet, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'
import { TaskQuickEntry, useTaskEditor } from './TaskEditor'
import { useBoardColumns } from './TaskBoardColumns'
import type { WeekStart } from './task-lists'
import { boardFields, boardPreset, lanes, type Lane } from './board-model'
import type { ViewSettings } from './record-view-settings'
import { laneAppearance } from './RecordColors'
import { canPlanTaskField, editableTaskField, taskPlan, taskSections } from './task-model'
import { taskOrder } from './task-order'
import { useTaskRights } from './task-rights'
import { useWorkspaceState } from './workspace-state'

type Props = Screen & {
  onUsePresentation: (active: boolean) => void
  options?: ViewSettings; order?: LiveQuery['sort']; updateSettings: (patch: ViewSettings) => void
  scope: string; catalog: CatalogItem[]; open: (id: string) => void; kanbanWidth?: number; initial?: RecordValues; weekStart: WeekStart
}

export function TaskBoards(props: Props) {
  const { scope, dark, csrfToken, catalog } = props
  const { t, b, i18n, action, primary, problem } = useBoardLabels(dark)
  const subject = useSubject()
  const byList = recordRow.shape.id.safeParse(scope).success
  const item = catalog.find(entry => entry.object === 'TaskBoard')
  const readable = item?.actions.includes('read') && !!props.schema.fields.board
  const [picked, select] = useWorkspaceState('tasks.board.' + scope, z.union([z.guid(), z.literal('all')]), 'all')
  const list = useQuery({
    ...quiet, enabled: byList && readable, queryKey: ['crm', 'task-list', subject, scope, ['board']],
    queryFn: ({ signal }) => getRecordFields('TaskList', scope, ['board'], csrfToken, signal),
  })
  const bound = byList && readable && list.data?.ruleStates?.board?.visible !== false && list.data?.values.boardId
  const mandatory = typeof bound === 'string' ? bound : undefined
  const client = useQueryClient()
  const boardsKey = ['crm', 'task-catalog', subject, 'TaskBoard', 'names']
  const boards = useInfiniteQuery({
    enabled: !!readable && !mandatory && (!byList || list.isSuccess),
    ...quiet, queryKey: boardsKey, initialPageParam: '',
    queryFn: ({ pageParam, signal }) => queryRecords('TaskBoard', {
      fields: ['name'], includeAvatar: false, includeCover: false, cursor: pageParam || undefined, limit: 100,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const visible = boards.data?.pages.flatMap(page => page.items).filter(row => row.ruleStates?.name?.visible !== false) ?? []
  // A remembered selection may be beyond the names page. Resolve just that
  // record so switching back never opens the unfiltered board by accident.
  const selected = useQuery({
    ...quiet, queryKey: ['crm', 'task-catalog', subject, 'TaskBoard', picked, 'name'],
    enabled: !!readable && !mandatory && picked !== 'all' && !!boards.data && !visible.some(row => row.id === picked),
    queryFn: ({ signal }) => getRecordFields('TaskBoard', picked, ['name'], csrfToken, signal),
  })
  if (selected.isSuccess && selected.data.ruleStates?.name?.visible !== false && !visible.some(row => row.id === picked)) {
    visible.push(selected.data)
  }
  const id = mandatory ?? (readable && picked !== 'all' ? picked : undefined)
  const setup = useBoardColumns({ ...props, id })
  const editor = useTaskEditor({ dark, csrfToken })
  const settings = useMutation({
    ...quiet,
    mutationFn: (id: string) => getRecordFields('TaskBoard', id, taskSections.TaskBoard, csrfToken),
    onSuccess: row => editor.show({ object: 'TaskBoard', mode: 'TaskBoard', row }),
  })
  const [draft, create] = useState<string>()
  const key = useRef<string>(undefined)
  const save = useMutation({
    ...quiet,
    mutationFn: async (name: string) => {
      const row = recordRow.parse(await request('records/TaskBoard', {
        method: 'POST', csrfToken, idempotencyKey: key.current ??= crypto.randomUUID(), body: { values: { name } },
      }))
      return row
    },
    onSuccess(row) {
      key.current = undefined
      client.setQueryData<typeof boards.data>(boardsKey, current => {
        if (!current?.pages.length || current.pages.some(page => page.items.some(item => item.id === row.id))) return current
        const [first, ...rest] = current.pages
        return { ...current, pages: [{ ...first, items: [{ ...row, object: 'TaskBoard' }, ...first.items] }, ...rest] }
      })
      select(row.id)
      create(undefined)
    },
  })
  // An unfiltered workspace or a list with an exact relation predicate can use the
  // shared presentation API, including its versioned manual card order. Other
  // scopes must keep the task service's visibility and date predicates.
  const aggregate = (!readable || !byList || list.isSuccess) && !id && boardFields(props.schema).includes('status') && (scope === 'all' || byList &&
    props.schema.fields.list?.attributes.some(attr => attr.key === 'listId' && attr.operators?.includes('eq')))
  const { onUsePresentation } = props
  useEffect(() => {
    onUsePresentation(!!aggregate)
    return () => onUsePresentation(false)
  }, [aggregate, onUsePresentation])
  const canCreate = readable && !!boards.data && !mandatory && item?.actions.includes('create')
  if (readable && (boards.isError || list.isError)) return <LoadError dark={dark} error={boards.error ?? list.error}
    reload={() => { if (boards.isError) void boards.refetch(); if (list.isError) void list.refetch() }} />
  if (readable && selected.isError && !mandatory && !visible.some(row => row.id === picked)) {
    return <div><Alert dark={dark} tone="error" title={problem(selected.error)} />
      <ButtonControl label={b('allBoards')} appearance={action} onClick={() => select('all')} /></div>
  }
  if (selected.isFetching && !visible.some(row => row.id === picked)) return <ShellLoading>{t('loading')}</ShellLoading>
  if (readable && (byList && !list.data || picked !== 'all' && !mandatory && !boards.data)) {
    return <ShellLoading>{t('loading')}</ShellLoading>
  }
  const options = { ...props.options, groupBy: 'status', boardPipeline: undefined,
    ...props.options?.groupBy && props.options.groupBy !== 'status' &&
      { laneOrder: [], hidden: [], createInOptions: [] } }
  const task = catalog.find(row => row.object === 'Task')
  return <FieldSet usage="admin" locale={i18n.locale}>
    {!!readable && (canCreate || id || visible.length > 0) && <div className="mb-2 flex flex-wrap items-end gap-2">
      {mandatory ? <span className="self-center text-sm">{String(list.data?.values.boardName ?? b('taskBoard'))}</span> :
        !!visible.length && <div className="w-64 max-w-full"><Choice dark={dark} label={b('taskBoard')}
          items={['all', ...visible.map(row => row.id)]} value={id ?? 'all'} change={select}
          display={key => key === 'all' ? b('allBoards') : String(visible.find(row => row.id === key)?.values.name ?? t('record'))} /></div>}
      {!mandatory && boards.hasNextPage && <ButtonControl label={b('more')} appearance={action}
        disabled={boards.isFetching} onClick={() => void boards.fetchNextPage()} />}
      {id && item?.actions.includes('update') && <ButtonControl label={b('boardSettings')} appearance={action} leading={<IconSettings />}
        disabled={settings.isPending} onClick={() => settings.mutate(id)} />}
      {id && setup.controls}
      {canCreate && <ButtonControl label={b('newBoard')} appearance={action} leading={<IconPlus />}
        onClick={() => { key.current = undefined; save.reset(); create('') }} />}
    </div>}
    {editor.content}
    {settings.isError && <Alert dark={dark} tone="error" title={problem(settings.error)} />}
    {draft !== undefined && <Modal title={b('newBoard')} open onClose={() => { if (!save.isPending) create(undefined) }}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        <TextEntry dark={dark} label={b('boardName')} value={draft} disabled={save.isPending}
          change={name => { key.current = undefined; create(name) }} />
        {save.isError && <Alert dark={dark} tone="error" title={problem(save.error)} />}
        <footer className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={save.isPending} onClick={() => create(undefined)} />
          <ButtonControl label={t('apply')} appearance={primary} disabled={save.isPending || !draft.trim() || draft.trim().length > 120}
            onClick={() => save.mutate(draft.trim())} />
        </footer>
      </div>
    </Modal>}
    {aggregate ? <Board {...props} item={task} options={options} fixedGroup="status"
      quickEntry={props.initial ? preset => <div className="mb-2 min-w-0"><TaskQuickEntry compact dark={dark}
        csrfToken={csrfToken} initial={{ ...props.initial, ...preset }} /></div> : undefined}
      criteria={byList ? { filter: { field: 'listId', op: 'eq', value: scope } } : {}} /> :
      <TasksByColumn key={id ?? 'all'} {...props} setup={setup} options={options} id={id} mandatory={!!mandatory} />}
  </FieldSet>
}

function useBoardTasks({ scope, weekStart, csrfToken, schema }: Props, boardId: string | undefined, enabled: boolean) {
  const subject = useSubject()
  const { timeZone } = useContext(PreferencesContext)
  const selection = scope.startsWith('crm-') ? { scope: 'crm', object: scope.slice(4) } :
    z.guid().safeParse(scope).success ? { scope: 'list', id: scope } : { scope }
  const dates = scope === 'week' || scope === 'today' ? { timeZone, ...(scope === 'week' && { weekStart }) } : {}
  const fields = ['name', 'position', 'status', 'deadline', 'stage'].filter(key => schema.fields[key])
  const filter = { ...selection, ...dates, boardId, fields, limit: 50 }
  return useInfiniteQuery({
    ...quiet, enabled, queryKey: ['crm', 'task-workspace', subject, scope, 'board', filter], initialPageParam: 0,
    queryFn: async ({ pageParam: offset, signal }) => {
      const page = taskPage.parse(await request('tasks/query', {
        method: 'POST', csrfToken, body: { ...filter, offset, includeTotal: boardId === 'none' && !offset || undefined },
      }, signal))
      if (page.nextOffset !== undefined && page.nextOffset <= offset) throw new RecordRequestError(409)
      return page
    },
    getNextPageParam: page => page.nextOffset,
  })
}

function TasksByColumn(props: Props & { id?: string; mandatory: boolean; setup: ReturnType<typeof useBoardColumns> }) {
  const { dark, csrfToken, catalog, schema, id, scope, mandatory, initial, open, options, updateSettings } = props
  const { t, b, i18n, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const client = useQueryClient()
  const [expanded, expand] = useWorkspaceState('tasks.backlog.' + scope, z.boolean(), false)
  const { setup } = props
  const stages = setup.custom ? [...setup.choices.values()] :
    lanes(schema.fields.status, b, options?.laneOrder).filter(stage => stage.value !== null)
  const move = setup.custom ? setup.move : (from: number, to: number) => {
    const laneOrder = stages.map(stage => stage.value)
    laneOrder.splice(to, 0, ...laneOrder.splice(from, 1))
    updateSettings({ groupBy: 'status', laneOrder })
  }
  const backlog = !!id && !mandatory
  const tasks = useBoardTasks(props, id, true)
  const free = useBoardTasks(props, 'none', backlog && expanded)
  const assigned = tasks.data?.pages ?? []
  const unassigned = !backlog || !expanded ? [] : free.data?.pages ?? []
  const item = catalog.find(entry => entry.object === 'Task')
  const { rights, grants } = useTaskRights(item?.actions.includes('update') ? schema : undefined, [...assigned, ...unassigned], csrfToken)
  const records = new Map([...unassigned, ...assigned].flatMap(page => page.items).map(row => [row.id, row]))
  // The scoped query already identifies membership. A task may occur on both
  // pages during a concurrent move. Prefer the selected board in that case.
  const unassignedIDs = new Set(unassigned.flatMap(page => page.items.map(row => row.id)))
  for (const page of assigned) for (const row of page.items) unassignedIDs.delete(row.id)
  function canWrite(row: RecordRow, field: string) {
    const grant = grants.get(row.id)
    if (field === 'boardId') return !!grant?.actions.includes('relate') && canPlanTaskField(schema, row, grant, 'board')
    return canPlanTaskField(schema, row, grant, field)
  }
  const transfer = useMutation({
    ...quiet,
    mutationFn: async ({ row, lane, index }: { row: RecordRow; lane: BoardColumn<RecordRow>; index: number }) => {
      const unassign = lane.id === 'none'
      const values: RecordValues = {}
      if (id && unassignedIDs.has(row.id) !== unassign) values.boardId = unassign ? null : id
      if (!lane.fixed && lane.id !== row.values[setup.custom ? 'stageId' : 'status']) {
        if (!stages.some(stage => stage.value === lane.id && stage.active)) throw new RecordRequestError(400)
        values[setup.custom ? 'stageId' : 'status'] = lane.id
      }
      if (Object.keys(values).some(key => !canWrite(row, key))) throw new RecordRequestError(403)
      const order = taskOrder(schema, records, grants, false, unassign ? free.hasNextPage : tasks.hasNextPage)
      const ranked = order.change(row, lane.records, index)
      if (typeof ranked === 'string' && !Object.keys(values).length) throw new RecordRequestError(400, ranked)
      const changes = typeof ranked === 'string' ? [] : ranked
      const moving = changes.find(change => change.id === row.id)
      if (moving) Object.assign(moving.values, values)
      else if (Object.keys(values).length) changes.push({ id: row.id, version: row.version, values })
      if (!changes.length) return
      if (changes.length > 200) throw new RecordRequestError(400, 'planLimit')
      await taskPlan(changes, csrfToken)
      await taskPlan(changes, csrfToken, crypto.randomUUID())
    },
    onSuccess: async () => {
      await Promise.all(['task-workspace', 'tasks', 'planning', 'calendar', 'kanban'].map(key =>
        client.invalidateQueries({ queryKey: ['crm', key] })))
    },
    onError: error => {
      if (error instanceof RecordRequestError && error.status === 409) void client.invalidateQueries({ queryKey: ['crm', 'task-workspace'] })
    },
  })
  if (setup.query.isError) return <LoadError error={setup.query.error} dark={dark} reload={() => void setup.query.refetch()} />
  if (tasks.isError) return <LoadError error={tasks.error} dark={dark} reload={() => void tasks.refetch()} />
  if (setup.loading || !tasks.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const busy = transfer.isPending || setup.busy
  function entry(stage?: Lane) {
    if (!initial || !item?.actions.includes('create') || stage && id && !editableTaskField(schema, 'board', true)) return
    if (stage && setup.custom && !editableTaskField(schema, 'stage', true)) return
    const preset = stage && setup.custom ? { stageId: stage.value } :
      stage ? boardPreset(schema, 'status', stage, undefined, options?.createInOptions) : {}
    if (preset) return <div className="mb-2 min-w-0"><TaskQuickEntry compact dark={dark} csrfToken={csrfToken}
      initial={{ ...initial, ...preset, ...stage && id && { boardId: id } }} /></div>
  }
  function more(result: typeof tasks) {
    return result.hasNextPage && <ButtonControl label={b('more')} appearance={action} className="mt-2"
      disabled={result.isFetching || busy} onClick={() => void result.fetchNextPage()} />
  }
  const byColumn = new Map<string, RecordRow[]>()
  const stageIds = new Set(stages.map(stage => stage.value))
  const firstByStatus = new Map<unknown, string>()
  for (const stage of setup.choices.values()) {
    if (stage.outcome && !firstByStatus.has(stage.outcome)) firstByStatus.set(stage.outcome, stage.value)
  }
  for (const row of records.values()) {
    // Existing tasks keep their status when the board is customized. An
    // explicit stage always wins, including two columns with the same outcome.
    const status = row.ruleStates?.status?.visible !== false ? row.values.status : undefined
    const key = !setup.custom ? status : row.ruleStates?.stage?.visible === false ? undefined :
      row.values.stageId ?? firstByStatus.get(status === 'in_progress' ? 'open' : status)
    const lane = unassignedIDs.has(row.id) ? 'none' : typeof key === 'string' && stageIds.has(key) ? key : 'unplaced'
    const rows = byColumn.get(lane) ?? []
    rows.push(row)
    byColumn.set(lane, rows)
  }
  const columns: BoardColumn<RecordRow>[] = []
  if (backlog) {
    const label = b('backlog')
    columns.push({
      id: 'none', label, heading: label, fixed: true, records: byColumn.get('none') ?? [],
      collapsed: !expanded && <button type="button" className="flex w-full cursor-pointer flex-col items-center gap-2 rounded-lg py-3 hover:bg-surface"
        aria-label={label} aria-expanded={false} onClick={() => expand(true)}>
        <IconChevronRight aria-hidden size={18} /><span className="[writing-mode:vertical-rl]">{label}</span>
      </button>,
      summary: <ButtonControl iconOnly appearance={action} label={label} leading={<IconChevronLeft />} onClick={() => expand(false)} />,
      quickEntry: expanded && entry(), total: unassigned[0]?.total,
      footer: free.isError ? <LoadError error={free.error} dark={dark} reload={() => void free.refetch()} />
        : free.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : more(free),
    })
  }
  if (byColumn.has('unplaced')) columns.push({
    id: 'unplaced', label: b('unplaced'), heading: b('unplaced'), fixed: true, records: byColumn.get('unplaced') ?? [],
  })
  const start = columns.length
  stages.forEach((stage, index) => {
    if (stage.value === null) return
    columns.push({
      id: stage.value, label: stage.label, heading: stage.label,
      ...laneAppearance(stage),
      records: byColumn.get(stage.value) ?? [], quickEntry: entry(stage),
      summary: <ColumnMenu dark={dark} label={stage.label} commands={busy ? [] : setup.menu(index, !!byColumn.get(stage.value)?.some(
        row => row.values.stageId === stage.value))}
        index={index} length={stages.length} move={busy ? undefined : move} />,
    })
  })
  const field = (row: RecordRow, key: string) => schema.fields[key] && row.ruleStates?.[key]?.visible !== false
    ? display(schema.fields[key], row.values, key) : ''
  const name = (row: RecordRow) => field(row, 'name') || t('record')
  const code = transfer.error instanceof RecordRequestError ? transfer.error.code : undefined
  return <>
    {transfer.isError && <Alert tone="error" dark={dark} onClick={() => open(transfer.variables.row.id)}
      title={code && ['planLimit', 'orderUnavailable', 'orderMore'].includes(code) ? i18n._('tasks.' + code) :
        code === 'PIPELINE_CAPACITY' ? t('capacity') : b('moveFailed')} />}
    {rights.some(page => page.isError) && <LoadError dark={dark} error={rights.find(page => page.isError)?.error}
      reload={() => { for (const page of rights) if (page.isError) void page.refetch() }} />}
    <div className="min-h-0 flex-1 overflow-auto">
      <RecordBoard<RecordRow> columns={columns} label={b('board')} emptyLabel={t('empty')}
        columnWidth={props.kanbanWidth ?? 300} pending={busy} rowId={row => row.id} moveLabel={row => t('move') + ' · ' + name(row)}
        canMove={row => [...(backlog ? ['boardId'] : []), setup.custom ? 'stageId' : 'status', 'position'].some(key => canWrite(row, key))}
        onMoveColumn={move && ((from, to) => move(from - start, to - start))}
        onMove={(row, lane, index) => transfer.mutate({ row, lane, index })}>
        {row => <RecordCard title={name(row)} onOpen={() => open(row.id)}
          summary={field(row, 'status')} footer={field(row, 'deadline')} />}
      </RecordBoard>
      {more(tasks)}
    </div>
  </>
}
