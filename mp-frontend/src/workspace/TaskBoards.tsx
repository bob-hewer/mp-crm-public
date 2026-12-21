import { IconChevronLeft, IconChevronRight, IconPlus, IconSettings, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { z } from 'zod'
import {
  getRecordFields, queryRecords, RecordRequestError, recordRow, request, type RecordRow, type RecordValues,
} from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import type { LiveQuery } from '../record-live'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { Modal } from '../ui/Modal'
import { RecordBoard, type BoardColumn } from '../ui/records/RecordBoard'
import { RecordCard } from '../ui/records/RecordCard'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { Board, ColumnMenu, CreateInColumn, LoadError, useBoardLabels } from './Boards'
import { useFieldDisplay } from './field-display'
import { PreferencesContext } from './preferences'
import { quiet, schemaQuery, useCapabilities, useSubject, type Screen } from './runtime'
import { displayKeys, label, listFields, scheduleKey, type CatalogItem } from './schema'
import { displayProjection, displayValues } from './display-path'
import { useRelatedFields } from './useRelationColumns'
import { taskFieldContext, taskFieldSchema } from './task-fields'
import { TaskQuickEntry, useTaskEditor } from './TaskEditor'
import { useBoardColumns } from './TaskBoardColumns'
import type { WeekStart } from './task-lists'
import { boardFields, boardPreset, lanes, type Lane } from './board-model'
import { maxBoardLanes, type ViewSettings } from './record-view-settings'
import { laneAppearance } from './RecordColors'
import { canPlanTaskField, editableTaskField, taskScopes, taskSections, type TaskGrant } from './task-model'
import { canReassignTask, deadlineForDay, taskGroupingProjection, taskGroupings, taskSummaryLanes } from './task-summary'
import { TaskDragContext } from './task-drag'
import { taskOrder } from './task-order'
import { allowsTaskStatus } from './task-completion'
import { useTaskBoardPages } from './useTaskBoardPages'
import { useTaskTransition } from './task-transition'
import { usePageRights } from './page-rights'
import { useWorkspaceState } from './workspace-state'

type Props = Screen & {
  fixedGroup?: 'assignee' | 'deadline'
  createInLane?: (values: RecordValues) => void
  onSelection: (selection?: { id?: string; aggregate: boolean }) => void
  boardFields: (id?: string) => string[] | undefined
  options?: ViewSettings; order?: LiveQuery['sort']; updateSettings: (patch: ViewSettings) => void
  scope: string; catalog: CatalogItem[]; open: (id: string) => void; kanbanWidth?: number; initial?: RecordValues; weekStart: WeekStart
}

export function TaskBoards(props: Props) {
  if (props.fixedGroup || taskScopes.includes(props.scope)) {
    const schema = taskFieldSchema(props.schema, taskFieldContext(props.scope))
    return <TaskOverview {...props} schema={schema} />
  }
  return <ListBoards {...props} />
}

function TaskOverview(props: Props) {
  const { schema, scope, dark, csrfToken, onSelection, options, updateSettings } = props
  const { b, i18n } = useBoardLabels(dark)
  const groups = taskGroupings(schema)
  const group = props.fixedGroup ?? (options?.groupBy && groups.includes(options.groupBy) ? options.groupBy : groups[0])
  const aggregate = scope === 'all' && group === 'status' && boardFields(schema).includes(group)
  useEffect(() => {
    onSelection({ aggregate })
    return () => onSelection()
  }, [aggregate, onSelection])
  if (!group) return null
  if (group === 'deadline' && !taskGroupingProjection(schema, group).length) {
    return <Alert dark={dark} tone="warning" title={b('deadlineUnavailable')} />
  }
  const settings = { ...options, groupBy: group, boardPipeline: undefined,
    ...options?.groupBy && options.groupBy !== group && { laneOrder: [], hidden: [], createInOptions: [] } }
  const task = props.catalog.find(row => row.object === 'Task')
  return <FieldSet usage="admin" locale={i18n.locale}>
    {!props.fixedGroup && <div className="mb-2 w-64 max-w-full">
      <Choice dark={dark} label={b('taskGroup')} items={groups} value={group}
        display={key => key === 'start' ? b('weekday') : key === 'status' ? b('taskState') : label(key, schema.fields[key])}
        change={groupBy => updateSettings({ groupBy, laneOrder: [], hidden: [], createInOptions: [] })} />
    </div>}
    {aggregate ? <Board {...props} item={task} options={settings} fixedGroup="status" criteria={{}}
      quickEntry={props.initial ? preset => <div className="mb-2 min-w-0"><TaskQuickEntry compact dark={dark}
        csrfToken={csrfToken} initial={{ ...props.initial, ...preset }} /></div> : undefined} /> :
      <TasksByColumn key={group} {...props} options={settings} grouping={group === 'status' ? undefined : group} />}
  </FieldSet>
}

function ListBoards(props: Props) {
  const drag = useContext(TaskDragContext)
  const { scope, dark, csrfToken, catalog } = props
  const { t, b, i18n, action, primary, problem } = useBoardLabels(dark)
  const subject = useSubject()
  const byList = recordRow.shape.id.safeParse(scope).success
  const item = catalog.find(entry => entry.object === 'TaskBoard')
  const readable = item?.actions.includes('read') && !!props.schema.fields.board
  const crmObject = scope.startsWith('crm-') ? scope.slice(4) : undefined
  const owner = byList ? { listId: scope } : { crmObject }
  const [picked, select] = useWorkspaceState('tasks.board.' + scope, z.union([z.guid(), z.enum(['first', 'all'])]), 'first')
  // An older list may reference a shared board. Keep it alongside the
  // list's own boards without making it mandatory for every task.
  const list = useQuery({
    ...quiet, enabled: byList && readable, queryKey: ['crm', 'task-list', subject, scope, ['board']],
    queryFn: ({ signal }) => getRecordFields('TaskList', scope, ['board'], csrfToken, signal),
  })
  const bound = byList && list.data?.ruleStates?.board?.visible !== false && list.data?.values.boardId
  const client = useQueryClient()
  const boardsKey = ['crm', 'task-catalog', subject, 'TaskBoard', 'names', owner]
  const boards = useInfiniteQuery({
    enabled: !!readable,
    ...quiet, queryKey: boardsKey, initialPageParam: '',
    queryFn: ({ pageParam, signal }) => queryRecords('TaskBoard', {
      fields: ['name'], includeAvatar: false, includeCover: false, cursor: pageParam || undefined, limit: 100,
      filter: byList ? { field: 'list', op: 'has', value: scope } :
        crmObject ? { field: 'crmObject', op: 'eq', value: crmObject } : undefined,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const visible = boards.data?.pages.flatMap(page => page.items).filter(row => row.ruleStates?.name?.visible !== false) ?? []
  const remembered = z.guid().safeParse(picked).success
  const extra = typeof bound === 'string' ? bound : undefined
  const selected = useQuery({
    ...quiet, queryKey: ['crm', 'task-catalog', subject, 'TaskBoard', extra, 'name'],
    enabled: !!readable && !!extra && !!boards.data && !visible.some(row => row.id === extra),
    queryFn: ({ signal }) => getRecordFields('TaskBoard', extra!, ['name'], csrfToken, signal),
  })
  if (selected.isSuccess && selected.data.ruleStates?.name?.visible !== false && !visible.some(row => row.id === extra)) {
    visible.push(selected.data)
  }
  const exact = visible.find(row => row.id === picked)
  const findPage = remembered && !exact && boards.hasNextPage
  useEffect(() => {
    if (findPage && !boards.isFetching && !boards.isError) void boards.fetchNextPage()
  }, [findPage, boards.isFetching, boards.isError, boards.fetchNextPage])
  const active = readable && !findPage ? exact ?? (picked !== 'all' ? visible[0] : undefined) : undefined
  const id = active?.id
  const descriptor = useQuery({ ...schemaQuery(subject, 'TaskBoard', i18n.locale),
    enabled: !!active && !!item?.actions.includes('delete') })
  const rights = useCapabilities(descriptor.data && { schema: descriptor.data, dark, csrfToken },
    active ? [active.id] : [], false, active?.version)
  const [removing, askRemove] = useState<RecordRow>()
  const remove = useMutation({
    ...quiet,
    mutationFn: (board: RecordRow) => request('records/TaskBoard/' + board.id + '?version=' + board.version,
      { method: 'DELETE', csrfToken, idempotencyKey: crypto.randomUUID() }),
    onSuccess: (_, board) => {
      select(visible.find(row => row.id !== board.id)?.id ?? 'first')
      askRemove(undefined)
    },
    onSettled: async () => {
      await Promise.all(['task-catalog', 'task-list', 'task-workspace', 'taskStages', 'tasks', 'rights', 'trash-overview']
        .map(name => client.invalidateQueries({ queryKey: ['crm', name] })))
    },
  })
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
        method: 'POST', csrfToken, idempotencyKey: key.current ??= crypto.randomUUID(), body: { values: { name, ...owner } },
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
      void client.invalidateQueries({ queryKey: ['crm', 'rights', 'TaskBoard'] })
      select(row.id)
      create(undefined)
    },
  })
  // Only an exact list predicate can use the shared manual card order.
  const aggregate = byList && picked === 'all' && !id && boardFields(props.schema).includes('status') &&
    props.schema.fields.list?.attributes.some(attr => attr.key === 'listId' && attr.operators?.includes('eq'))
  const { onSelection } = props
  useEffect(() => {
    onSelection({ id, aggregate: !!aggregate })
    return () => onSelection()
  }, [id, aggregate, onSelection])
  const canCreate = readable && !!boards.data && item?.actions.includes('create')
  const boardActions: Command[] = []
  if (active && item?.actions.includes('update')) boardActions.push({ id: 'edit', label: b('boardSettings'),
    icon: <IconSettings />, disabled: settings.isPending, onClick: () => settings.mutate(active.id) })
  if (active && (visible.length > 1 || boards.hasNextPage) && rights.data?.some(row =>
    row.id === active.id && row.version === active.version && row.actions.includes('delete'))) {
    boardActions.push({ id: 'delete', label: b('deleteBoard'), icon: <IconTrash />, tone: 'danger',
      onClick: () => { remove.reset(); askRemove(active) } })
  }
  if (readable && (boards.isError || list.isError)) return <LoadError dark={dark} error={boards.error ?? list.error}
    reload={() => { if (boards.isError) void boards.refetch(); if (list.isError) void list.refetch() }} />
  if (selected.isFetching && !visible.some(row => row.id === picked)) return <ShellLoading>{t('loading')}</ShellLoading>
  if (readable && (byList && !list.data || !boards.data || findPage)) {
    return <ShellLoading>{t('loading')}</ShellLoading>
  }
  const options = { ...props.options, groupBy: 'status', boardPipeline: undefined,
    extra: props.boardFields(id) ?? props.options?.extra,
    ...props.options?.groupBy && props.options.groupBy !== 'status' &&
      { laneOrder: [], hidden: [], createInOptions: [] } }
  const task = catalog.find(row => row.object === 'Task')
  const schema = taskFieldSchema(props.schema, taskFieldContext(scope, id))
  return <FieldSet usage="admin" locale={i18n.locale}>
    {!!readable && (canCreate || id || visible.length > 0) && <div className="mb-2 flex flex-wrap items-end gap-2">
      <div role="group" aria-label={b('taskBoard')} className="flex flex-wrap items-center gap-1">
        {[undefined, ...visible].map(row => {
          const selected = row?.id === id
          const name = row ? String(row.values.name ?? t('record')) : b('allBoards')
          return <div key={row?.id ?? 'all'} className="flex min-w-0 items-center">
            <ButtonControl label={name} appearance={{ ...action, variant: selected ? 'subtle' : 'ghost', tone: 'content' }}
              ref={row && drag?.placement({ listId: byList ? scope : undefined, boardId: row.id }, selected ? undefined : () => select(row.id))}
              aria-pressed={selected} onClick={() => select(row?.id ?? 'all')} />
            {selected && row && boardActions.length > 0 && <ActionMenu appearance={action}
              label={b('boardSettings') + ' · ' + name} items={boardActions}
              trigger={<MoreButton aria-label={b('boardSettings') + ' · ' + name} />} />}
          </div>
        })}
      </div>
      {boards.hasNextPage && <ButtonControl label={b('more')} appearance={action}
        disabled={boards.isFetching} onClick={() => void boards.fetchNextPage()} />}
      {id && setup.controls}
      {canCreate && <ButtonControl label={b('newBoard')} appearance={action} leading={<IconPlus />}
        onClick={() => { key.current = undefined; save.reset(); create('') }} />}
    </div>}
    {editor.content}
    {removing && <MessageDialog open dark={dark} tone="warning" title={b('confirmDeleteBoard')}
      description={b('boardToBacklog')} cancelLabel={t('cancel')} onClose={() => { if (!remove.isPending) askRemove(undefined) }}
      confirm={{ label: b('deleteBoard'), onClick: () => {
        if (!remove.isPending) remove.mutate(removing, { onError: () => askRemove(undefined) })
      } }} />}
    {remove.isError && <Alert dark={dark} tone="error" title={problem(remove.error)} />}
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
    {aggregate ? <Board {...props} schema={schema} item={task} options={options} fixedGroup="status"
      quickEntry={props.initial ? preset => <div className="mb-2 min-w-0"><TaskQuickEntry compact dark={dark}
        csrfToken={csrfToken} crmObject={crmObject} initial={{ ...props.initial, ...preset }} /></div> : undefined}
      criteria={{ filter: { field: 'listId', op: 'eq', value: scope } }} /> :
      <TasksByColumn key={id ?? 'all'} {...props} schema={schema} setup={setup} options={options} id={id} />}
  </FieldSet>
}

function TasksByColumn(props: Props & { id?: string; setup?: ReturnType<typeof useBoardColumns>; grouping?: string }) {
  const drag = useContext(TaskDragContext)
  const { dark, csrfToken, catalog, schema, id, scope, initial, open, options, updateSettings } = props
  const { t, b, i18n, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const [expanded, expand] = useWorkspaceState('tasks.backlog.' + scope, z.boolean(), false)
  const { setup, grouping } = props
  const byAssignee = grouping === 'assignee'
  const byDeadline = grouping === 'deadline'
  const { timeZone } = useContext(PreferencesContext)
  const stages = grouping ? [] : setup?.custom ? [...setup.choices.values()] :
    lanes(schema.fields.status, b, options?.laneOrder).filter(stage => stage.value !== null)
  const backlog = !!id
  const selected = options?.extra ?? [scheduleKey(schema) ?? 'deadline']
  const related = useRelatedFields(schema, selected)
  const available = new Set(listFields(related.schema))
  const extra = displayKeys(related.schema, selected).filter(key => key !== schema.titleField && key !== 'status' && available.has(key))
  // The backlog belongs to the list, but its records have no board.
  const freeSchema = taskFieldSchema(related.schema, taskFieldContext(scope))
  const projection = grouping ? [...taskGroupingProjection(schema, grouping), ...extra] : extra
  const tasks = useTaskBoardPages({ ...props, schema: related.schema }, id, !related.loading && !setup?.loading,
    grouping ?? (setup?.custom ? 'stage' : 'status'), projection)
  const free = useTaskBoardPages({ ...props, schema: freeSchema }, 'none', backlog && expanded && !related.loading, 'board', extra)
  const assigned = tasks.current?.items ?? []
  const unassigned = free.current?.items ?? []
  const item = catalog.find(entry => entry.object === 'Task')
  // The scoped query already identifies membership. A task may occur on both
  // pages during a concurrent move. Prefer the selected board in that case.
  const records = new Map([...unassigned, ...assigned].map(row => [row.id, row]))
  const rows = [...records.values()]
  const summary = grouping ? taskSummaryLanes({ schema, group: grouping, scope, rows, timeZone, b, columns: tasks.current?.columns,
    locale: i18n.locale, weekStart: props.weekStart, order: options?.laneOrder }) : undefined
  const move = setup?.custom ? setup.move : byDeadline || summary && summary.length > maxBoardLanes ? undefined : (from: number, to: number) => {
    const laneOrder = summary ? summary.map(column => column.id) : stages.map(stage => stage.value)
    laneOrder.splice(to, 0, ...laneOrder.splice(from, 1))
    updateSettings({ groupBy: grouping ?? 'status', laneOrder })
  }
  const pages = []
  for (let i = 0; i < rows.length; i += 200) pages.push({ items: rows.slice(i, i + 200) })
  const readOnly = !!grouping && !byAssignee && !byDeadline
  const { rights, grants } = usePageRights(!readOnly && item?.actions.includes('update') ? schema : undefined, pages, csrfToken)
  const unassignedIDs = new Set(unassigned.map(row => row.id))
  for (const row of assigned) unassignedIDs.delete(row.id)
  function canWrite(row: RecordRow, field: string, sourceGrant?: TaskGrant) {
    const grant = records.has(row.id) ? grants.get(row.id) : sourceGrant
    if (field === 'assigneeId') return canReassignTask(schema, row, grant)
    if (field === 'boardId') return !!grant?.actions.includes('relate') && canPlanTaskField(schema, row, grant, 'board')
    return canPlanTaskField(schema, row, grant, field)
  }
  const [waiting, wait] = useState<{
    row: RecordRow; column: string; index: number; offset: number; revision: string; acl?: number
  }>()
  function dropChanges(row: RecordRow, lane: BoardColumn<RecordRow>, index: number, sourceGrant?: TaskGrant) {
    const current = records.get(row.id)
    if (current && current.version !== row.version) throw new RecordRequestError(409)
    if (byDeadline) {
      if (!canWrite(current ?? row, 'deadline', sourceGrant)) throw new RecordRequestError(403)
      const deadline = deadlineForDay(lane.id, timeZone, row.values.deadline)
      return [{ id: row.id, version: row.version, values: { deadline } }]
    }
    if (byAssignee) {
      // These are projections of the list. Reassignment must never rank a
      // card, change its stage or transfer it to a different board.
      if (!canWrite(current ?? row, 'assigneeId', sourceGrant)) throw new RecordRequestError(403)
      return [{ id: row.id, version: row.version, values: { assigneeId: lane.id === 'unassigned' ? null : lane.id } }]
    }
    const unassign = lane.id === 'none'
    const values: RecordValues = {}
    if (id && unassignedIDs.has(row.id) !== unassign) values.boardId = unassign ? null : id
    if (!lane.fixed && lane.id !== row.values[setup?.custom ? 'stageId' : 'status']) {
      if (!stages.some(stage => stage.value === lane.id && stage.active)) throw new RecordRequestError(400)
      values[setup?.custom ? 'stageId' : 'status'] = lane.id
    }
    if (Object.keys(values).some(key => !canWrite(row, key))) throw new RecordRequestError(403)
    const source = unassign ? free : tasks
    const column = source.columns.get(lane.id)
    const next = source.pages.get(lane.id)
    const order = taskOrder(schema, records, grants, false, !!next)
    const atEdge = index === lane.records.length - Number(lane.records.some(item => item.id === row.id))
    const ranked = next && atEdge && order.canMove(row) ? 'orderMore' : order.change(row, lane.records, index)
    // A boundary is not the end of the order. Wait for the next neighbour
    // before proposing a position, even when the status also changes.
    if (ranked === 'orderMore' && next && column?.nextOffset !== undefined) {
      if (next.error) return []
      wait({ row, column: lane.id, index, offset: column.nextOffset, revision: column.revision, acl: source.current?.acl })
      if (!next.pending) void next.load()
      return []
    }
    if (typeof ranked === 'string' && (ranked !== 'orderUnavailable' || !Object.keys(values).length)) {
      throw new RecordRequestError(400, ranked)
    }
    const changes = typeof ranked === 'string' ? [] : ranked
    const moving = changes.find(change => change.id === row.id)
    if (moving) Object.assign(moving.values, values)
    else if (Object.keys(values).length) changes.push({ id: row.id, version: row.version, values })
    return changes
  }
  const transfer = useTaskTransition({ schema, dark, csrfToken, open,
    allowed(change, source) {
      const row = records.get(change.id) ?? (source.sourceGrant && source.row.id === change.id ? source.row : undefined)
      if (!row || row.version !== change.version) return false
      if (typeof change.values.stageId === 'string') {
        const stage = setup?.choices.get(change.values.stageId)
        if (!stage || stage.outcome !== source.status) return false
      }
      return (row.id !== source.row.id || !source.status || allowsTaskStatus(schema, row, source.status, !!change.values.stageId)) &&
        Object.keys(change.values).every(key => canWrite(row, key, source.sourceGrant))
    },
  })
  function drop(row: RecordRow, lane: BoardColumn<RecordRow>, index: number, sourceGrant?: TaskGrant) {
    try {
      const changes = dropChanges(row, lane, index, sourceGrant)
      const values = changes.find(change => change.id === row.id)?.values
      const status = typeof values?.stageId === 'string' ? setup?.choices.get(values.stageId)?.outcome : values?.status
      transfer.submit({ row, changes, sourceGrant, status: typeof status === 'string' ? status : undefined })
    } catch (error) {
      transfer.reject({ row, changes: [] }, error)
    }
  }
  const busy = !!waiting || transfer.busy || !!setup?.busy || tasks.result.isError
  function stagePreset(stage?: Lane) {
    if (!initial || !item?.actions.includes('create') || stage && id && !editableTaskField(schema, 'board', true)) return
    if (stage && setup?.custom && !editableTaskField(schema, 'stage', true)) return
    const preset = stage && setup?.custom ? { stageId: stage.value } :
      stage ? boardPreset(schema, 'status', stage, undefined, options?.createInOptions) : {}
    if (preset) return { ...preset, ...id && { boardId: stage ? id : null } }
  }
  // Both entry points must carry the same stage and placement. An explicit
  // null board keeps a new backlog task out of the list's default board.
  function entry(label: string, preset: RecordValues | undefined, menu: ReactNode) {
    const values = initial && preset
    return {
      quickEntry: values && <div className="mb-2 min-w-0"><TaskQuickEntry compact dark={dark} csrfToken={csrfToken}
        crmObject={scope.startsWith('crm-') ? scope.slice(4) : undefined} initial={{ ...initial, ...values }} /></div>,
      summary: <span className="inline-flex items-center gap-1">
        {values && props.createInLane && <CreateInColumn dark={dark} label={label} preset={values} create={props.createInLane} />}
        {menu}
      </span>,
    }
  }
  const byColumn = new Map<string, RecordRow[]>()
  const stageIds = new Set(stages.map(stage => stage.value))
  const firstByStatus = new Map<unknown, string>()
  for (const stage of setup?.choices.values() ?? []) {
    if (stage.outcome && !firstByStatus.has(stage.outcome)) firstByStatus.set(stage.outcome, stage.value)
  }
  for (const row of summary ? [] : rows) {
    // Existing tasks keep their status when the board is customized. An
    // explicit stage always wins, including two columns with the same outcome.
    const status = row.ruleStates?.status?.visible !== false ? row.values.status : undefined
    const key = !setup?.custom ? status : row.ruleStates?.stage?.visible === false ? undefined :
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
      ...entry(label, expanded ? stagePreset() : undefined,
        <ButtonControl iconOnly appearance={action} label={label} leading={<IconChevronLeft />} onClick={() => expand(false)} />),
    })
  }
  if (byColumn.has('unplaced') || tasks.columns.has('unplaced')) columns.push({
    id: 'unplaced', label: b('unplaced'), heading: b('unplaced'), fixed: true, records: byColumn.get('unplaced') ?? [],
  })
  const start = columns.length
  if (summary) summary.forEach((lane, index) => {
    columns.push({
      id: lane.id, label: lane.label, heading: lane.label, ...laneAppearance(lane), records: lane.records,
      ...entry(lane.label, lane.initial,
        <ColumnMenu dark={dark} label={lane.label} commands={[]} index={index} length={summary.length} move={move} />),
    })
  })
  stages.forEach((stage, index) => {
    if (stage.value === null) return
    const occupied = tasks.columns.get(stage.value)?.occupied ?? !!byColumn.get(stage.value)?.some(row => row.values.stageId === stage.value)
    columns.push({
      id: stage.value, label: stage.label, heading: stage.label,
      ...laneAppearance(stage),
      records: byColumn.get(stage.value) ?? [],
      ...entry(stage.label, stagePreset(stage),
        <ColumnMenu dark={dark} label={stage.label} commands={busy || !setup ? [] : setup.menu(index, occupied)}
          index={index} length={stages.length} move={busy ? undefined : move} />),
    })
  })
  for (const lane of columns) {
    const source = lane.id === 'none' ? free : tasks
    const page = source.pages.get(lane.id)
    lane.total = source.columns.get(lane.id)?.total ?? (lane.id === 'none' ? source.current?.total : undefined)
    if (page && !page.pending && !page.error && !busy && !source.result.isError) lane.onEndReached = page.load
    if (page?.error && !page.pending) lane.footer = <LoadError inline error={page.error} dark={dark} reload={page.load} />
    if (lane.id === 'none' && expanded) {
      if (free.result.isError) lane.footer = <LoadError inline error={free.result.error} dark={dark} reload={() => void free.result.refetch()} />
      else if (free.result.isPending) lane.footer = <ShellLoading>{t('loading')}</ShellLoading>
    }
  }
  useEffect(() => {
    if (!waiting) return
    const { column, index, row, offset, revision, acl } = waiting
    const source = column === 'none' ? free : tasks
    const next = source.pages.get(column)
    if (next?.pending || rights.some(page => page.isPending)) return
    const lane = columns.find(lane => lane.id === column)
    const current = source.columns.get(column)
    wait(undefined)
    if (next?.error || source.result.isError) return
    if (!lane || source.current?.acl !== acl || current?.revision !== revision || records.get(row.id)?.version !== row.version ||
      (current.nextOffset ?? current.total) <= offset) {
      transfer.reject({ row, changes: [] }, new RecordRequestError(409))
      return
    }
    drop(row, lane, index)
  })
  if (setup?.query.isError) return <LoadError error={setup.query.error} dark={dark} reload={() => void setup.query.refetch()} />
  const failure = tasks.result.isError && <LoadError inline error={tasks.result.error} dark={dark} reload={() => void tasks.result.refetch()} />
  if (failure && !tasks.current) return failure
  if (setup?.loading || !tasks.current) return <ShellLoading>{t('loading')}</ShellLoading>
  if (drag && !busy) for (const lane of columns) {
    if (id && lane.id !== 'unplaced') {
      lane.dropRef = drag.placement({
        listId: taskFieldContext(scope).listId, boardId: lane.id === 'none' ? null : id,
        stageId: setup?.custom && !lane.fixed ? lane.id : undefined,
      })
    } else if ((byAssignee || byDeadline) && lane.id !== 'unavailable') {
      lane.dropRef = drag.grouping(byDeadline ? 'week' : 'assignee', undefined, ({ row, grant }) => {
        if (!lane.records.some(item => item.id === row.id && item.version === row.version)) {
          drop(row, lane, 0, grant)
        }
      })
    }
  }
  function field(row: RecordRow, key: string) {
    const model = unassignedIDs.has(row.id) ? freeSchema : related.schema
    return model.fields[key] && row.ruleStates?.[key]?.visible !== false
      ? display(model.fields[key], displayValues(row, key, model.fields[key]), key) : ''
  }
  const name = (row: RecordRow) => field(row, 'name') || t('record')
  return <>
    {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
    {failure}
    {transfer.feedback}
    {rights.some(page => page.isError) && <LoadError dark={dark} error={rights.find(page => page.isError)?.error}
      reload={() => { for (const page of rights) if (page.isError) void page.refetch() }} />}
    <div className="flex min-h-0 flex-1 flex-col items-start">
      <RecordBoard<RecordRow> columns={columns} label={b('board')} emptyLabel={t('empty')} readOnly={readOnly}
        columnWidth={props.kanbanWidth ?? 300} pending={busy} rowId={row => row.id} moveLabel={row => t('move') + ' · ' + name(row)}
        canMove={row => !transfer.pending.has(row.id) && (byDeadline ? canWrite(row, 'deadline') : byAssignee ? canWrite(row, 'assigneeId') :
          [...(backlog ? ['boardId'] : []), setup?.custom ? 'stageId' : 'status', 'position'].some(key => canWrite(row, key)))}
        onMoveColumn={move && ((from, to) => move(from - start, to - start))}
        onMove={(row, lane, index) => {
          if (grouping && (lane.id === 'unavailable' || lane.records.includes(row))) return
          if (!readOnly) drop(row, lane, index)
        }}>
        {row => <RecordCard title={name(row)} onOpen={() => open(row.id)}
          summary={field(row, 'status')} footer={extra.map(key => field(row, key)).filter(Boolean).join(' · ')} />}
      </RecordBoard>
    </div>
  </>
}
