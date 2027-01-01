import { IconChevronLeft, IconChevronRight, IconPlus, IconSettings, IconTrash } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { z } from 'zod'
import {
  getRecordFields, RecordRequestError, recordRow, request, type RecordRow, type RecordValues,
} from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import type { LiveQuery } from '../record-live'
import { colorAccent } from '../ui/catalog-colors'
import { FieldSet } from '../ui/field-presentation'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ActionMenu, type Command } from '../ui/ActionMenu'
import { MoreButton } from '../ui/MoreButton'
import { Modal } from '../ui/Modal'
import { BoardColorDot, RecordBoard, type BoardColumn } from '../ui/records/RecordBoard'
import { BoardCard } from './BoardCard'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { Board, BoardVisibleFields, ColumnMenu, LoadError, useBoardLabels, useBoardTotal } from './Boards'
import { useFieldDisplay } from './field-display'
import { PreferencesContext } from './preferences'
import { quiet, schemaQuery, useCapabilities, useSubject, type Screen } from './runtime'
import { label, scheduleKey, type CatalogItem } from './schema'
import { displayProjection, displayValues } from './display-path'
import { useRelatedFields } from './useRelationColumns'
import { taskFieldContext, taskFieldSchema } from './task-fields'
import { TaskQuickEntry, useTaskEditor } from './TaskEditor'
import { TaskBoardLimits } from './TaskBoardLimits'
import { useBoardColumns } from './TaskBoardColumns'
import type { WeekStart } from './task-lists'
import { automaticSlot, boardCardFields, boardFields, boardPreset, boardSort, boardTerms, insertedLane, lanes, type ColumnSide, type Criteria, type Lane } from './board-model'
import { combineFilter } from './filter-model'
import { maxBoardLanes, useRecordImage, type ViewSettings } from './record-view-settings'
import { useFieldTransitions } from './ColumnTransitions'
import { allowsQuickEntry, BoardSettings, hiddenLanes, reorderedLanes } from './BoardSettings'
import { colorPlan, type ColorView } from './record-colors'
import { laneAppearance } from './RecordColors'
import { canPlanTaskField, editableTaskField, taskScopes, taskSections, type TaskGrant } from './task-model'
import { canReassignTask, deadlineForDay, taskGroupingProjection, taskGroupings, taskSummaryLanes } from './task-summary'
import { TaskDragContext } from './task-drag'
import { taskOrder } from './task-order'
import { allowsTaskStatus } from './task-completion'
import { useListBoards } from './useListBoards'
import { useTaskBoardPages } from './useTaskBoardPages'
import { targetRow } from './pipeline'
import { useTaskTransition } from './task-transition'
import { useBoardRights } from './page-rights'
import { boardMove, moveTimeoutMs, projectMove } from './board-move'
import { useWorkspaceState } from './workspace-state'

type Props = Screen & {
  criteria: Criteria
  settingsOpen: boolean
  viewFilter?: ReactNode
  filterBlock?: ReactNode
  selectedBoard?: string
  onCloseSettings: () => void
  colorViews?: ColorView[]
  displayError?: unknown
  groupingControl?: ReactNode
  fixedGroup?: 'assignee' | 'deadline'
  onSelection: (selection?: { id?: string; aggregate: boolean; custom?: boolean }) => void
  boardSettings: (id?: string) => ViewSettings | undefined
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

function quickEntry({ initial, dark, csrfToken }: Props, preset?: RecordValues, required?: string[], stage?: RecordRow) {
  if (!initial || !preset) return
  // Aggregate columns can change places without changing their render index.
  // Reset the editor when its destination changes, including an explicit null in the backlog.
  return <TaskQuickEntry key={JSON.stringify(preset)} compact dark={dark} csrfToken={csrfToken}
    initial={{ ...initial, ...preset }} required={required} stage={stage} />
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
    ...options?.groupBy && options.groupBy !== group && { laneOrder: [], hidden: [], createInOptions: [], quickEntryHidden: [] } }
  const task = props.catalog.find(row => row.object === 'Task')
  const groupingControl = !props.fixedGroup && <Choice dark={dark} label={b('taskGroup')} items={groups} value={group}
    display={key => key === 'start' ? b('weekday') : key === 'status' ? b('taskState') : label(key, schema.fields[key])}
    change={groupBy => updateSettings({ groupBy, laneOrder: [], hidden: [], createInOptions: [], quickEntryHidden: [] })} />
  return <FieldSet usage="admin" locale={i18n.locale}>
    {props.filterBlock ?? (aggregate ? <Board {...props} groupingControl={groupingControl} item={task} options={settings}
      decoration={colorPlan(schema, props.colorViews ?? [], settings.boardColors)} fixedGroup="status"
      quickEntry={props.initial ? (preset, required) => quickEntry(props, preset, required) : undefined} /> :
      <TasksByColumn key={group} {...props} groupingControl={groupingControl} options={settings} grouping={group === 'status' ? undefined : group} />)}
  </FieldSet>
}

function ListBoards(props: Props) {
  const drag = useContext(TaskDragContext)
  const { scope, dark, csrfToken, catalog } = props
  const { t, b, i18n, action, primary, problem } = useBoardLabels(dark)
  const subject = useSubject()
  const item = catalog.find(entry => entry.object === 'TaskBoard')
  const readable = !!item?.actions.includes('read') && !!props.schema.fields.board
  const client = useQueryClient()
  const [picked, select] = useWorkspaceState('tasks.board.' + scope, z.union([z.guid(), z.enum(['first', 'all'])]), 'first')
  const { byList, owner, list, boards, boardsKey, visible, selected, failed } = useListBoards(scope, readable, csrfToken)
  const remembered = z.guid().safeParse(picked).success
  const exact = visible.find(row => row.id === picked)
  const findPage = remembered && !exact && boards.hasNextPage
  useEffect(() => {
    if (findPage && !boards.isFetching && !boards.isError) void boards.fetchNextPage()
  }, [findPage, boards.isFetching, boards.isError, boards.fetchNextPage])
  const active = readable && !findPage ? exact ?? (picked !== 'all' ? visible[0] : undefined) : undefined
  const id = active?.id
  const descriptor = useQuery({ ...schemaQuery(subject, 'TaskBoard', i18n.locale),
    enabled: !!active && !!item?.actions.some(action => action === 'delete' || action === 'update' &&
      (props.settingsOpen || catalog.some(entry => entry.object === 'TaskStage' && entry.actions.includes('create')))) })
  const rights = useCapabilities(descriptor.data && { schema: descriptor.data, dark, csrfToken },
    active ? [active.id] : [], false, active?.version)
  const grant = rights.data?.find(entry => entry.id === id && entry.version === active?.version)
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
      await Promise.all(['task-catalog', 'task-list', 'task-workspace', 'taskStages', 'tasks', 'trash-overview']
        .map(name => client.invalidateQueries({ queryKey: ['crm', name] })))
    },
  })
  const setup = useBoardColumns({ ...props, id, writableBoard: grant?.actions.includes('update') ? active : undefined })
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
      select(row.id)
      create(undefined)
    },
  })
  // Only an exact list predicate can use the shared manual card order.
  const aggregate = byList && picked === 'all' && !id && boardFields(props.schema).includes('status') &&
    props.schema.fields.list?.attributes.some(attr => attr.key === 'listId' && attr.operators?.includes('eq'))
  const { onSelection } = props
  useEffect(() => {
    onSelection({ id, aggregate: !!aggregate, custom: setup.custom })
    return () => onSelection()
  }, [id, aggregate, setup.custom, onSelection])
  const canCreate = readable && !!boards.data && item?.actions.includes('create')
  const boardActions: Command[] = []
  if (active && item?.actions.includes('update')) boardActions.push({ id: 'edit', label: b('boardSettings'),
    icon: <IconSettings />, disabled: settings.isPending, onClick: () => settings.mutate(active.id) })
  if (active && (visible.length > 1 || boards.hasNextPage) && grant?.actions.includes('delete')) {
    boardActions.push({ id: 'delete', label: b('deleteBoard'), icon: <IconTrash />, tone: 'danger',
      onClick: () => { remove.reset(); askRemove(active) } })
  }
  if (readable && failed) return <LoadError view dark={dark} error={failed.error} busy={failed.isFetching} reload={() => void failed.refetch()} />
  if (selected.isFetching && !visible.some(row => row.id === picked)) return <ShellLoading>{t('loading')}</ShellLoading>
  if (readable && (byList && !list.data || !boards.data || findPage)) {
    return <ShellLoading foreground>{t('loading')}</ShellLoading>
  }
  const personal = props.boardSettings(id)
  const groupBy = setup.custom ? 'stage' : 'status'
  const options = { ...props.options, ...personal, groupBy, boardPipeline: undefined,
    ...id && { boardOrder: personal?.boardOrder ?? 'manual' as const },
    ...(personal?.groupBy ?? props.options?.groupBy ?? 'status') !== groupBy &&
      { laneOrder: [], hidden: [], createInOptions: [], quickEntryHidden: [] } }
  const task = catalog.find(row => row.object === 'Task')
  const schema = taskFieldSchema(props.schema, taskFieldContext(scope, id))
  return <FieldSet usage="admin" locale={i18n.locale}>
    {!!readable && (canCreate || id || visible.length > 0) && <div className="mb-2 flex min-w-0 items-center gap-2 overflow-x-auto">
      <div role="group" aria-label={b('taskBoard')} className="flex shrink-0 items-center gap-1">
        {[undefined, ...visible].map(row => {
          const selected = row?.id === id
          const name = row ? String(row.values.name ?? t('record')) : b('allBoards')
          return <div key={row?.id ?? 'all'} className="flex shrink-0 items-center"
            ref={selected ? element => {
              const strip = element?.parentElement?.parentElement
              if (!element || !strip) return
              const reveal = () => {
                const rect = element.getBoundingClientRect()
                const bounds = strip.getBoundingClientRect()
                if (rect.left < bounds.left) strip.scrollLeft += rect.left - bounds.left
                else if (rect.right > bounds.right) strip.scrollLeft += rect.right - bounds.right
              }
              const observer = new ResizeObserver(reveal)
              observer.observe(strip)
              reveal()
              return () => observer.disconnect()
            } : undefined}>
            <ButtonControl label={name} appearance={{ ...action, variant: selected ? 'subtle' : 'ghost', tone: 'content' }}
              ref={row && drag?.placement({ listId: byList ? scope : undefined, boardId: row.id }, selected ? undefined : () => select(row.id))}
              aria-pressed={selected} onClick={() => select(row?.id ?? 'all')} />
            {selected && row && boardActions.length > 0 && <ActionMenu appearance={action}
              label={b('boardSettings') + ' · ' + name} items={boardActions}
              ellipsis trigger={<MoreButton aria-label={b('boardSettings') + ' · ' + name} />} />}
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
    {removing && <MessageDialog open dark={dark} tone="error" title={b('confirmDeleteBoard')}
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
    {/* The board picker updates before its owner receives onSelection.
        Never read a new board with the previous board's filter. */}
    {id !== props.selectedBoard ? <ShellLoading>{t('loading')}</ShellLoading> : props.filterBlock ?? (aggregate ? <Board {...props} schema={schema} item={task} options={options}
      decoration={colorPlan(schema, props.colorViews ?? [], options.boardColors)} fixedGroup="status"
      quickEntry={props.initial ? (preset, required) => quickEntry(props, preset, required) : undefined}
      criteria={{ ...props.criteria, filter: combineFilter(props.criteria.filter, [], { field: 'listId', op: 'eq', value: scope }) }} /> :
      <TasksByColumn key={id ?? 'all'} {...props} schema={schema} setup={setup} options={options} id={id}
        boardSource={id && item?.actions.includes('update') && grant?.actions.includes('update') && descriptor.data &&
          <TaskBoardLimits id={id} schema={descriptor.data} dark={dark} csrfToken={csrfToken}
            grant={grant} close={props.onCloseSettings} />} />)}
  </FieldSet>
}

// Keep the canonical stage sequence for status fallbacks and source
// commands. Only the displayed columns use the saved order.
function orderedStages<T extends Lane>(source: T[], order: ViewSettings['laneOrder']) {
  const remaining = new Map(source.map(stage => [stage.value, stage]))
  const result: T[] = []
  for (const key of order ?? []) {
    const stage = remaining.get(key)
    if (stage) result.push(stage)
    remaining.delete(key)
  }
  return [...result, ...remaining.values()]
}

function TasksByColumn(props: Props & { id?: string; boardSource?: ReactNode; setup?: ReturnType<typeof useBoardColumns>; grouping?: string }) {
  const drag = useContext(TaskDragContext)
  const { dark, csrfToken, catalog, schema, id, scope, initial, open, options, updateSettings } = props
  const { t, b, i18n, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const [expanded, expand] = useWorkspaceState('tasks.backlog.' + scope, z.boolean(), false)
  const { setup, grouping } = props
  const byAssignee = grouping === 'assignee'
  const byDeadline = grouping === 'deadline'
  const { timeZone } = useContext(PreferencesContext)
  const sourceStages = setup?.custom ? [...setup.choices.values()] : []
  const stages = grouping ? [] : setup?.custom ? orderedStages(sourceStages, options?.laneOrder) :
    lanes(schema.fields.status, b, options?.laneOrder).filter(stage => stage.value !== null)
  const backlog = !!id
  const selected = options?.extra ?? [scheduleKey(schema) ?? 'deadline']
  const related = useRelatedFields(schema, selected)
  const image = useRecordImage(schema, true)
  const groupBy = grouping ?? (setup?.custom ? 'stage' : 'status')
  const routes = useFieldTransitions(props, setup?.loading ? '' : groupBy)
  const { shown: extra, projection: cardFields } = boardCardFields(related.schema, groupBy, selected)
  // The backlog belongs to the list, but its records have no board.
  const freeSchema = taskFieldSchema(related.schema, taskFieldContext(scope))
  const stageColor = setup?.custom && options?.boardColors?.mode === 'field' && options.boardColors.field === 'stage'
  const decoration = colorPlan(schema, props.colorViews ?? [], stageColor ? undefined : options?.boardColors)
  const automatic = !!id && options?.boardOrder === 'automatic'
  const sort = automatic ? props.order ?? [] : undefined
  const terms = boardTerms(schema, sort)
  // A board-specific sort field may be outside the list backlog's scope.
  const freeSort = automatic ? boardSort(freeSchema, sort, undefined) ?? [] : undefined
  const projection = [...grouping ? taskGroupingProjection(schema, grouping) : [], ...cardFields,
    ...decoration.fields, ...terms.map(term => term.key)]
  const total = useBoardTotal(schema, options?.boardTotal, dark)
  const freeTotal = useBoardTotal(freeSchema, options?.boardTotal, dark)
  if (total?.column) projection.push(total.column)
  const ready = !related.loading && !image.pending
  const tasks = useTaskBoardPages({ ...props, schema: related.schema }, id, ready && !setup?.loading,
    groupBy, projection, total?.measure, image.available, sort)
  const assigned = tasks.current?.items ?? []
  const summary = grouping ? taskSummaryLanes({ schema, group: grouping, scope, rows: assigned, timeZone, b, columns: tasks.current?.columns,
    locale: i18n.locale, weekStart: props.weekStart, order: options?.laneOrder }) : undefined
  const groups = summary ? summary.map(lane => ({ ...lane, value: lane.id })) : stages
  const all = backlog ? [{ value: 'none', label: b('backlog'), fixed: true }, ...groups] : groups
  const hidden = hiddenLanes(all, groupBy, options)
  const free = useTaskBoardPages({ ...props, schema: freeSchema }, 'none', backlog && ready && !hidden.has('none'),
    'board', projection, freeTotal?.measure, image.available, freeSort, { collapsed: !expanded })
  const unassigned = free.current?.items ?? []
  const item = catalog.find(entry => entry.object === 'Task')
  // The scoped query already identifies membership. A task may occur on both
  // pages during a concurrent move. Prefer the selected board in that case.
  const records = new Map([...unassigned, ...assigned].map(row => [row.id, row]))
  const rows = [...records.values()]
  const fixedOrder = byDeadline || all.length > maxBoardLanes
  const sourceOrder = setup?.custom && !options?.laneOrder?.length && !hidden.size
  const move = sourceOrder ? setup.move : fixedOrder ? undefined : (from: number, to: number) => {
    updateSettings({ groupBy, laneOrder: reorderedLanes(groups, hidden, from, to) })
  }
  const readOnly = !!grouping && !byAssignee && !byDeadline
  const { rights, grants, access } = useBoardRights(item?.actions.includes('update') ? schema : undefined, rows, csrfToken,
    tasks.current?.acl, free.current?.acl)
  const unassignedIDs = new Set(unassigned.map(row => row.id))
  const boardAccess = JSON.stringify([tasks.current?.acl, free.current?.acl])
  for (const row of assigned) unassignedIDs.delete(row.id)
  function canWrite(row: RecordRow, field: string, sourceGrant?: TaskGrant) {
    const grant = records.has(row.id) ? grants.get(row.id) : sourceGrant
    if (field === 'assigneeId') return canReassignTask(schema, row, grant)
    if (field === 'boardId') return !!grant?.actions.includes('relate') && canPlanTaskField(schema, row, grant, 'board')
    return canPlanTaskField(schema, row, grant, field)
  }
  const canRank = taskOrder(schema, records, grants, false, false).canMove
  const retainedOrder = boardTerms(schema, [{ field: 'position' }])
  const [waiting, wait] = useState<{
    row: RecordRow; column: string; index: number; offset: number; revision: string; access: string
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
    if (automatic || !canRank(row)) return Object.keys(values).length ? [{ id: row.id, version: row.version, values }] : []
    const source = unassign ? free : tasks
    const column = source.columns.get(lane.id)
    const next = source.pages.get(lane.id)
    const order = taskOrder(schema, records, grants, false, !!next)
    const atEdge = index === lane.records.length - Number(lane.records.some(item => item.id === row.id))
    const ranked = next && atEdge ? 'orderMore' : order.change(row, lane.records, index)
    // A boundary is not the end of the order. Wait for the next neighbour
    // before proposing a position, even when the status also changes.
    if (ranked === 'orderMore' && next && column?.nextOffset !== undefined) {
      if (next.error) return []
      wait({ row, column: lane.id, index, offset: column.nextOffset, revision: column.revision, access: boardAccess })
      if (!next.pending) void next.load()
      return []
    }
    if (typeof ranked === 'string') throw new RecordRequestError(400, ranked)
    const moving = ranked.find(change => change.id === row.id)
    if (moving) Object.assign(moving.values, values)
    else if (Object.keys(values).length) ranked.push({ id: row.id, version: row.version, values })
    return ranked
  }
  const transfer = useTaskTransition({ schema, dark, csrfToken, open, fromBoard: true,
    allowed(change, source) {
      const row = records.get(change.id) ?? (source.sourceGrant && source.row.id === change.id ? source.row : undefined)
      if (!row || row.version !== change.version) return false
      if (typeof change.values.stageId === 'string') {
        const stage = setup?.choices.get(change.values.stageId)
        if (!stage || stage.outcome !== source.status) return false
      }
      return (row.id !== source.row.id || !source.status || allowsTaskStatus(schema, row, source.status, !!change.values.stageId)) &&
        Object.keys(change.values).every(key => canWrite(row.id === source.row.id ? targetRow(row, source.inputs) : row, key, source.sourceGrant))
    },
  })
  function drop(row: RecordRow, lane: BoardColumn<RecordRow>, index: number, sourceGrant?: TaskGrant) {
    try {
      const changes = dropChanges(row, lane, index, sourceGrant)
      const values = changes.find(change => change.id === row.id)?.values
      const status = typeof values?.stageId === 'string' ? setup?.choices.get(values.stageId)?.outcome : values?.status
      transfer.submit({ row, changes, sourceGrant, status: typeof status === 'string' ? status : undefined,
        placement: boardMove(columns, row, lane.id, index, boardAccess) })
    } catch (error) {
      transfer.reject({ row, changes: [] }, error)
    }
  }
  const busy = !!waiting || transfer.busy || !!setup?.busy || tasks.result.isError
  function stagePreset(stage?: Lane) {
    if (!initial || !item?.actions.includes('create') || stage && id && !editableTaskField(schema, 'board', true)) return
    if (stage && setup?.custom && !editableTaskField(schema, 'stage', true)) return
    const preset = stage && setup?.custom ? { stageId: stage.value } :
      stage ? boardPreset(schema, 'status', stage) : {}
    if (preset) return { ...preset, ...id && { boardId: stage ? id : null } }
  }
  function entry(key: string, preset?: RecordValues) {
    if (!allowsQuickEntry(options, key)) return
    if (options?.createInOptions?.length && !options.createInOptions.includes(key)) return
    const stage = setup?.custom ? setup.choices.get(key)?.row : undefined
    return quickEntry(props, preset, routes.required(key), stage)
  }
  const byColumn = new Map<string, RecordRow[]>()
  const colors = new Map<string, string | undefined>()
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
    if (stageColor) colors.set(row.id, colorAccent(setup?.choices.get(lane)?.color))
    const rows = byColumn.get(lane) ?? []
    rows.push(row)
    byColumn.set(lane, rows)
  }
  const columns: BoardColumn<RecordRow>[] = []
  if (backlog && !hidden.has('none')) {
    const label = b('backlog')
    const count = free.result.isError ? undefined : free.current?.total
    columns.push({
      id: 'none', label, heading: label, fixed: true, records: byColumn.get('none') ?? [],
      collapsed: !expanded && <button type="button" className="flex w-full cursor-pointer flex-col items-center gap-2 rounded-lg py-3 hover:bg-surface"
        aria-label={label} aria-description={count?.toString()} aria-expanded={false} onClick={() => expand(true)}>
        <IconChevronRight aria-hidden size={18} /><BoardColorDot />
        <span className="[writing-mode:vertical-rl]">{label}</span>
        {count !== undefined && <span className="text-sm tabular-nums text-muted [writing-mode:vertical-rl]">{count}</span>}
      </button>,
      quickEntry: expanded && entry('none', stagePreset()),
      actions: <ButtonControl iconOnly appearance={{ ...action, size: 'sm' }} className="heading-action"
        label={label} leading={<IconChevronLeft />} onClick={() => expand(false)} />,
    })
  }
  if (byColumn.has('unplaced') || tasks.columns.has('unplaced')) columns.push({
    id: 'unplaced', label: b('unplaced'), heading: b('unplaced'), fixed: true, records: byColumn.get('unplaced') ?? [],
  })
  const start = columns.length
  if (summary) summary.forEach(lane => {
    if (hidden.has(lane.id)) return
    columns.push({
      id: lane.id, label: lane.label, heading: lane.label, ...laneAppearance(lane), records: lane.records,
      actions: lane.value !== null && lane.active && !busy && <ColumnMenu dark={dark} label={lane.label} commands={routes.menu(lane.value)} />,
      quickEntry: entry(lane.id, lane.initial),
    })
  })
  stages.forEach((stage, index) => {
    if (stage.value === null || hidden.has(stage.value)) return
    const occupied = tasks.columns.get(stage.value)?.occupied ?? !!byColumn.get(stage.value)?.some(row => row.values.stageId === stage.value)
    const sourceIndex = setup?.custom ? sourceStages.findIndex(item => item.value === stage.value) : index
    function inserted(side: ColumnSide, key: string) {
      if (!options?.laneOrder?.length || stage.value === null) return
      updateSettings({ groupBy, laneOrder: insertedLane(stages.map(lane => lane.value), stage.value, side, key) })
    }
    columns.push({
      id: stage.value, label: stage.label, heading: stage.label,
      ...laneAppearance(stage),
      records: byColumn.get(stage.value) ?? [],
      quickEntry: entry(stage.value, stagePreset(stage)),
      actions: <ColumnMenu dark={dark} label={stage.label} commands={busy ? [] :
        [...setup?.menu(sourceIndex, occupied, inserted) ?? [], ...routes.menu(stage.value)]} />,
    })
  })
  for (const lane of columns) {
    const source = lane.id === 'none' ? free : tasks
    const page = source.pages.get(lane.id)
    const header = source.columns.get(lane.id)
    lane.total = header?.total ?? (lane.id === 'none' ? source.current?.total : undefined)
    if (source.current && !source.result.isError) {
      const metric = lane.id === 'none' ? freeTotal : total
      lane.aggregate = metric?.format(lane.total ?? 0, header?.aggregate)
    }
    if (page && !page.pending && !page.error && !busy && !source.result.isError) lane.onEndReached = page.load
    if (page?.error && !page.pending) lane.footer = <LoadError inline error={page.error} dark={dark} reload={page.load} />
    if (lane.id === 'none' && expanded) {
      if (free.result.isError) lane.footer = <LoadError inline error={free.result.error} dark={dark} reload={() => void free.result.refetch()} />
      else if (free.result.isPending) lane.footer = <ShellLoading>{t('loading')}</ShellLoading>
    }
  }
  useEffect(() => {
    if (!waiting) return
    // A page or its grants may never arrive. A late read must not start a move.
    const timer = setTimeout(() => {
      wait(undefined)
      transfer.reject({ row: waiting.row, changes: [] }, new DOMException('Board move timed out', 'TimeoutError'))
    }, moveTimeoutMs)
    return () => clearTimeout(timer)
  }, [waiting])
  useEffect(() => {
    if (!waiting) return
    const { column, index, row, offset, revision, access } = waiting
    const source = column === 'none' ? free : tasks
    const next = source.pages.get(column)
    if (next?.pending || rights.some(page => page.isPending)) return
    const lane = columns.find(lane => lane.id === column)
    const current = source.columns.get(column)
    wait(undefined)
    if (next?.error || source.result.isError) return
    if (!lane || boardAccess !== access || current?.revision !== revision || records.get(row.id)?.version !== row.version ||
      (current.nextOffset ?? current.total) <= offset) {
      transfer.reject({ row, changes: [] }, new RecordRequestError(409))
      return
    }
    drop(row, lane, index)
  })
  const creation = summary ? summary.filter(lane => lane.initial && initial).map(lane => lane.id) :
    [...backlog && stagePreset() ? ['none'] : [], ...stages.flatMap(stage => stage.value && stagePreset(stage) ? [stage.value] : [])]
  const settings = props.settingsOpen && <BoardSettings viewFilter={props.viewFilter} dark={dark} schema={schema} options={options ?? {}}
    source={props.boardSource} groupBy={groupBy} groups={all} fixedOrder={fixedOrder} grouping={props.groupingControl} order={!!id}
    quickEntry={!!initial} creation={creation.length <= 1000 ? creation : []} stage={setup?.custom ? label('stage', schema.fields.stage) : undefined}
    colorViews={props.colorViews} displayError={props.displayError}
    close={props.onCloseSettings} updateSettings={updateSettings}
    fields={<BoardVisibleFields inMenu={false} dark={dark} schema={related.schema} groupBy={groupBy}
      extra={selected} change={extra => updateSettings({ extra })} />} />
  if (setup?.query.isError) return <LoadError view error={setup.query.error} dark={dark} busy={setup.query.isFetching}
    reload={() => void setup.query.refetch()} />
  const reload = () => void tasks.result.refetch()
  if (tasks.result.isError && !tasks.current) {
    // Assignee names come from the task page itself, unlike stages and calendar headings.
    const headers = setup?.loading || byAssignee ? undefined :
      { columnWidth: props.kanbanWidth, columns: columns.filter(column => !column.collapsed) }
    return <>{settings}
      <LoadError view error={tasks.result.error} dark={dark} busy={tasks.result.isFetching} reload={reload} board={headers} />
    </>
  }
  if (setup?.loading || !tasks.current) return <>{settings}<ShellLoading foreground>{t('loading')}</ShellLoading></>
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
  // A failed refresh can still leave the pre-write page on screen.
  const target = transfer.proposed ?? (tasks.result.isError || free.result.isError ? transfer.confirmed : undefined)
  const placement = waiting ? boardMove(columns, waiting.row, waiting.column, waiting.index, waiting.access) : target?.placement
  const moving = placement && records.get(placement.row.id)
  const values = moving && target?.changes.find(change => change.id === moving.id)?.values
  const preview = moving && values ? { ...moving, values: { ...moving.values, ...values } } : undefined
  const shown = projectMove(columns, placement, preview, boardAccess)
  if (stageColor && placement && shown !== columns) colors.set(placement.row.id, colorAccent(setup?.choices.get(placement.column)?.color))
  return <>
    {settings}
    {routes.dialog}
    {related.failed && <Alert dark={dark} tone="warning" title={t('relationColumnsUnavailable')} onClick={related.retry} />}
    {tasks.result.isError && <LoadError error={tasks.result.error} dark={dark} reload={reload} />}
    {transfer.feedback}
    {rights.some(page => page.isError) && <LoadError dark={dark} error={rights.find(page => page.isError)?.error}
      reload={() => { for (const page of rights) if (page.isError) void page.refetch() }} />}
    <div className="flex min-h-0 flex-1 flex-col items-start">
      <RecordBoard<RecordRow> columns={shown}
        label={b('board')} emptyLabel={t('empty')} readOnly={readOnly}
        columnWidth={props.kanbanWidth} pending={busy} rowId={row => row.id} moveLabel={row => t('move') + ' · ' + name(row)}
        canMove={row => placement?.row.id !== row.id && !transfer.pending.has(row.id) && (byDeadline ? canWrite(row, 'deadline') : byAssignee ? canWrite(row, 'assigneeId') :
          [...(backlog ? ['boardId'] : []), setup?.custom ? 'stageId' : 'status', ...automatic ? [] : ['position']]
            .some(key => canWrite(row, key)))}
        canDrop={(row, lane) => {
          if (grouping) return lane.id !== 'unavailable' && !lane.records.includes(row)
          if (lane.records.includes(row)) return !automatic && canRank(row)
          if (lane.id === 'unplaced') return false
          if (id && unassignedIDs.has(row.id) !== (lane.id === 'none') && !canWrite(row, 'boardId')) return false
          const field = setup?.custom ? 'stageId' : 'status'
          if (lane.fixed || lane.id === row.values[field]) return true
          if (!canWrite(row, field) || !stages.some(stage => stage.value === lane.id && stage.active)) return false
          const status = setup?.custom ? setup.choices.get(lane.id)?.outcome : lane.id
          return (setup?.custom || routes.allowed(row.values.status, lane.id)) &&
            (!status || allowsTaskStatus(schema, row, status, !!setup?.custom))
        }}
        automaticIndex={(row, lane) => {
          if (grouping) return
          // Changing a stage is independent of the permission to assign positions.
          if (!automatic) return canRank(row) ? undefined : automaticSlot(retainedOrder, row, lane.records)
          const next = stages.find(stage => stage.value === lane.id)
          const status = next && (setup?.custom ? setup.choices.get(lane.id)?.outcome : lane.id)
          const values = { ...row.values, ...status && { status: status === 'open' && row.values.status === 'in_progress' ? 'in_progress' : status } }
          return automaticSlot(lane.id === 'none' ? boardTerms(freeSchema, freeSort) : terms, { ...row, values }, lane.records)
        }}
        onMoveColumn={move && ((from, to) => move(from - start, to - start))}
        onMove={(row, lane, index) => {
          if (grouping && (lane.id === 'unavailable' || lane.records.includes(row))) return
          if (!readOnly) drop(row, lane, index)
        }}>
        {row => <BoardCard title={name(row)} onOpen={() => open(row.id)} row={row}
          color={stageColor ? colors.get(row.id) : decoration.color(row)}
          dark={dark} csrfToken={csrfToken} access={access(row)}
          saved={() => void (unassignedIDs.has(row.id) ? free : tasks).result.refetch()}
          schema={unassignedIDs.has(row.id) ? freeSchema : related.schema} fields={extra} image={image.available} />}
      </RecordBoard>
    </div>
  </>
}
