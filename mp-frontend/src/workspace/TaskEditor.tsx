import { useLingui } from '@lingui/react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { getRecordFields, RecordRequestError, recordRow, request, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { missingInput, TransitionDialog } from './TransitionDialog'
import { missingFields } from './pipeline'
import { RecordInput } from './RecordInput'
import { CrmField } from '../ui/CrmField'
import { SelectControl } from '../ui/ChoiceControls'
import { canReassignTask } from './task-summary'
import { proposedTaskPlacement } from './task-fields'
import { allowsTaskStatus } from './task-completion'
import { stageOutcome, useTaskStages, useTaskColumnRules } from './task-stages'
import { useDraftSave } from './useDraftSave'
import { useTaskRebooking } from './TaskRebooking'
import { TaskBookingConflict, TaskPlanReview, taskField, taskIssueText, type TaskPreview } from './TaskPlanReview'
import { TaskTransitionAlert } from './TaskTransitionAlert'
import { EntryFrame } from '../ui/EntryFrame'
import { QuickTaskForm } from './TaskQuickForm'
import { withPresetReminder } from './card-schedule'
import { quiet, schemaQuery, useCapabilities, useLabels, useSubject, type Screen } from './runtime'
import type { FieldInfo, Schema } from './schema'
import {
  busyBookingTask, canPlanTaskField, compatibleStage, editableTaskField, keepTaskInBacklog, listAssignees,
  planTaskChange, taskBranch, TaskBranchLimit, taskDraft, taskName, refreshTaskViews, taskPlan, taskSections, useTaskCommandKey,
  type TaskChange, type TaskDraft, type TaskEdit, type TaskObject,
} from './task-model'

type Base = Pick<Screen, 'dark' | 'csrfToken'>
type Props = Base & { edit: TaskEdit; close: () => void; fields?: readonly string[] }
type NewItem = { object: TaskObject; initial?: RecordValues }
export function useTaskEditor({ dark, csrfToken, fields }: Base & { fields?: readonly string[] }) {
  const { t, problem, input } = useLabels(dark)
  const [edit, show] = useState<TaskEdit>()
  const key = useRef<string>(undefined)
  const create = useMutation({
    ...quiet,
    mutationFn: async ({ object }: NewItem) => taskDraft.parse(await request('records/' + object + '/drafts',
      { method: 'POST', csrfToken, idempotencyKey: key.current ??= crypto.randomUUID() })),
    onSuccess(draft, { object, initial }) {
      key.current = undefined
      show({ object, mode: object === 'Task' ? 'quick' : object, draft, initial })
    },
  })
  return {
    show, busy: create.isPending,
    create: (item: NewItem) => {
      if (create.isPending) return
      key.current = undefined
      create.mutate(item)
    },
    content: <>
      {create.isError && <div className="flex items-center gap-1">
        <Alert dark={dark} tone="error" title={problem(create.error)} />
        <ButtonControl label={t('retry')} appearance={input} onClick={() => create.mutate(create.variables)} />
      </div>}
      {edit && <TaskEditor edit={edit} fields={fields} dark={dark} csrfToken={csrfToken} close={() => show(undefined)} />}
    </>,
  }
}

type QuickEntry = {
  required?: string[]
  stage?: RecordRow
  initial: RecordValues; compact?: boolean; onCreated?: (row: RecordRow) => void
  taskContext?: { object: string; id: string }; parentTitle?: string; onClose?: () => void
}
type InlineEdit = QuickEntry & { object: 'Task'; mode: 'quick'; row?: never; draft?: never; inline: true }

export function TaskQuickEntry({ dark, csrfToken, ...entry }: Base & QuickEntry) {
  const { i18n } = useLabels(dark)
  const subject = useSubject()
  const schema = useQuery({ ...schemaQuery(subject, 'Task', i18n.locale), staleTime: Infinity })
  const [generation, reset] = useState(0)
  if (!schema.data || !editableTaskField(schema.data, 'name', true)) return null
  if (entry.initial.parentTaskId && (!editableTaskField(schema.data, 'parentTask', true) ||
    entry.initial.listId && !editableTaskField(schema.data, 'list', true))) return null
  const form = <EditorForm key={generation} dark={dark} csrfToken={csrfToken} schema={schema.data}
    edit={{ ...entry, object: 'Task', mode: 'quick', inline: true }} close={() => {
      reset(n => n + 1)
      entry.onClose?.()
    }} />
  return <EntryFrame data-quick-entry="" className="rounded-b-lg">{form}</EntryFrame>
}

function editorProjection(schema: Schema, edit: TaskEdit, fields: readonly string[]) {
  const keys = new Set(['name', ...taskSections[edit.mode].filter(name => editableTaskField(schema, name, false))])
  if (edit.mode === 'complete') keys.add('status')
  if (edit.mode === 'move') {
    keys.add('status')
    keys.add('parentTask')
  }
  if (keys.has('assignee')) keys.add('list')
  if (keys.has('board')) keys.add('taskType')
  const required = [...keys].filter(name => schema.fields[name] && edit.row?.ruleStates?.[name]?.visible !== false)
  // A nullable value can be absent even in a complete projection.
  return required.some(name => !fields.includes(name)) ? required : []
}

function TaskEditor({ edit, dark, csrfToken, close, fields }: Props) {
  const { t, i18n, problem } = useLabels(dark)
  const subject = useSubject()
  const schema = useQuery({ ...schemaQuery(subject, edit.object, i18n.locale), refetchOnWindowFocus: false })
  const row = edit.row
  const required = fields && row && edit.object === 'Task' && schema.data
    ? editorProjection(schema.data, edit, fields) : []
  const details = useQuery({
    ...quiet, enabled: required.length > 0, refetchOnWindowFocus: false,
    queryKey: ['crm', 'task-editor', subject, schema.data?.revision, row?.id, row?.version, required],
    queryFn: async ({ signal }) => {
      const current = await getRecordFields('Task', row!.id, required, csrfToken, signal)
      if (current.version !== row!.version) throw new RecordRequestError(409)
      return current
    },
  })
  const discard = useMutation({
    ...quiet,
    mutationFn: async () => {
      if (edit.draft) await request('records/' + edit.object + '/drafts/' + edit.draft.id + '?revision=' + edit.draft.revision,
        { method: 'DELETE', csrfToken })
    },
    onSuccess: close,
  })
  const cancel = () => { if (!discard.isPending) discard.mutate() }
  const title = i18n._('tasks.' + edit.mode)
  if (edit.mode === 'quick' && !schema.data && !schema.isError) return <ShellLoading>{t('loading')}</ShellLoading>
  const load = schema.isError ? schema : details
  if (edit.submitOnDrop && !load.isError && (!schema.data || required.length && !details.data)) return null
  if (load.isError || !schema.data || required.length > 0 && !details.data) return <Modal title={title} open onClose={cancel}>
    <div className="grid gap-2 p-3">
      {load.isError ? <><Alert dark={dark} tone="error" title={problem(load.error)} />
        <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void load.refetch()} /></> : <ShellLoading>{t('loading')}</ShellLoading>}
      {discard.isError && <Alert dark={dark} tone="error" title={problem(discard.error)} />}
      <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={cancel} disabled={discard.isPending} />
    </div>
  </Modal>
  const ready = edit.row && details.data ? { ...edit, row: details.data } : edit
  if (ready.mode === 'dependencies' && ready.row) {
    return <Dependencies dark={dark} csrfToken={csrfToken} close={close} schema={schema.data} row={ready.row} />
  }
  return <EditorForm edit={ready} dark={dark} csrfToken={csrfToken} close={close} schema={schema.data} />
}

function Dependencies(props: Screen & { row: RecordRow; close: () => void }) {
  const { dark, csrfToken, schema, close, row } = props
  const { t, i18n, problem } = useLabels(dark)
  // Re-read both endpoints through their pages. The dialog also waits for
  // the new source version, sharing that decision with the refreshed list.
  const client = useQueryClient()
  const refresh = useMutation({ mutationFn: (version: number) => refreshTaskViews(client, true).then(() => version),
    networkMode: 'always', retry: false })
  const rights = useCapabilities(props, [row.id], false, refresh.data ?? row.version)
  useEffect(() => {
    if (refresh.isSuccess && rights.isSuccess) close()
  }, [refresh.isSuccess, rights.isSuccess, close])
  const allowed = canPlanTaskField(schema, row, rights.data?.find(item => item.id === row.id), 'predecessors')
  const pending = useRef(false)
  const committed = useRef(false)
  const leaving = useRef(false)
  const text = (name: string) => i18n._('tasks.' + name)
  function leave() {
    if (committed.current) return
    if (pending.current) leaving.current = true
    else close()
  }
  return <Modal title={text('dependencies')} open onClose={leave}>
    <div className="grid w-xl max-w-full gap-3 p-3">
      <h2 className="font-semibold">{text('dependencies')} · {taskName(row)}</h2>
      {refresh.isError || rights.isError ? <>
        <Alert dark={dark} tone="warning" title={problem(refresh.error ?? rights.error)} />
        <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)}
          onClick={() => refresh.isError ? refresh.mutate(refresh.variables) : void rights.refetch()} />
      </> : !refresh.isIdle || rights.isPending ? <ShellLoading>{t('loading')}</ShellLoading> : !allowed ?
        <Alert dark={dark} tone="warning" title={t('denied')} /> :
        <FieldSet usage="card" layout="tile" locale={i18n.locale}>
          <RecordFields object="Task" csrfToken={csrfToken} snapshot={row} error={t('error')} conflict={t('conflict')}
            problem={problem} onFailure={() => { leaving.current = false }}
            onPendingChange={status => {
              pending.current = !!status
              if (!status && leaving.current && !committed.current) close()
            }}>
            <RecordInput dark={dark} csrfToken={csrfToken} name="predecessors" mode="saved" cardSchema={schema}
              onTaskLinksCommitted={version => {
                committed.current = true
                refresh.mutate(version)
              }}
              canRelate writable field={taskField('predecessors', schema.fields.predecessors, text)} row={{ ...row, object: 'Task' }} />
          </RecordFields>
        </FieldSet>}
      {refresh.isIdle && <div className="flex justify-end">
        <ButtonControl label={t('close')} appearance={dialogSecondary(dark)} onClick={leave} />
      </div>}
    </div>
  </Modal>
}

function useTaskReference(object: 'TaskList' | 'TaskType' | 'TaskBoard', id: string | undefined, names: string[], csrfToken: string) {
  const { i18n } = useLingui()
  const subject = useSubject()
  const enabled = !!id && names.length > 0
  const schema = useQuery({ ...schemaQuery(subject, object, i18n.locale), enabled, staleTime: Infinity })
  const fields = names.filter(name => schema.data?.fields[name])
  const result = useQuery({
    ...quiet, enabled: enabled && fields.length > 0,
    queryKey: object === 'TaskBoard' ? ['crm', 'task-catalog', subject, object, id, 'name'] :
      ['crm', object === 'TaskList' ? 'task-list' : 'task-type', subject, id, fields],
    queryFn: ({ signal }) => getRecordFields(object, id!, fields, csrfToken, signal),
  })
  return { data: result.data, isFetching: enabled && (schema.isFetching || result.isFetching),
    error: enabled ? schema.error ?? result.error : null }
}

function EditorForm(props: Screen & { edit: TaskEdit | InlineEdit; close: () => void }) {
  const { dark, csrfToken, schema, close, edit } = props
  const { t, i18n, primary, problem } = useLabels(dark)
  const text = (name: string) => i18n._('tasks.' + name)
  const title = text(edit.mode)
  const client = useQueryClient()
  const [draft, updateDraft] = useState(edit.draft)
  const [creatingTag, setCreatingTag] = useState(false)
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const [input, setEdits] = useState<RecordValues>(() => {
    if (edit.mode === 'move') return edit.initial ?? {}
    if (edit.mode === 'complete') return { status: 'completed' }
    const values: RecordValues = {}
    for (const [key, value] of Object.entries(edit.initial ?? {})) {
      const field = Object.keys(schema.fields).find(name => schema.fields[name].attributes.some(attr => attr.key === key))
      if (field && editableTaskField(schema, field, true)) values[key] = value
    }
    return values
  })
  const [preview, review] = useState<TaskPreview>()
  const [confirm, ask] = useState(false)
  const inline = 'inline' in edit
  const taskContext = inline ? edit.taskContext : undefined
  const source = draft ?? edit.row
  const rights = useCapabilities(props, edit.row ? [edit.row.id] : [], false, edit.row?.version)
  const grant = rights.data?.find(row => row.id === edit.row?.id && row.version === edit.row?.version)
  const grants = grant?.actions
  const moving = edit.mode === 'move' && edit.row
  const transfer = moving && 'listId' in input && input.listId !== moving.values.listId
  const edits = { ...input }
  // A new list cannot inherit the old parent. The preview explicitly asks
  // for confirmation before detaching, including when a new parent was chosen.
  const detach = transfer && typeof moving.values.parentTaskId === 'string'
  if (detach && !('parentTaskId' in edits)) edits.parentTaskId = null
  if (transfer && moving.values.boardId && !('boardId' in edits)) edits.boardId = null
  const [requestedOutcome, requestOutcome] = useState(false)
  const mayEdit = inline || !!draft || !!grants?.includes('update') &&
    (edit.mode !== 'changeDeadline' || !!edit.row && canPlanTaskField(schema, edit.row, grant, 'deadline')) &&
    (edit.mode !== 'changeAssignee' || !!edit.row && canReassignTask(schema, edit.row, grant)) &&
    (!moving || !!grants.includes('relate') && Object.keys(edits).every(key => canPlanTaskField(schema, moving, grant, key)))
  function draftDefaults(current?: TaskDraft) {
    return current?.preview?.find(record => record.object === edit.object && record.id === current.id)?.values
  }
  function quickEdits(patch: RecordValues, current?: TaskDraft) {
    if (!inline || !(edit.initial.start || edit.initial.end || edit.initial.deadline)) return patch
    const values = { ...draftDefaults(current), ...current?.values }
    return withPresetReminder(schema, { values, ruleStates: current?.ruleStates }, patch)
  }
  const values = { ...draftDefaults(draft), ...source?.values, ...quickEdits(edits, draft) }
  const taskPlacement = edit.object === 'Task' && source ? proposedTaskPlacement(edits, source.values, taskContext) : undefined
  const listId = typeof values.listId === 'string' ? values.listId : undefined
  const typeId = typeof values.taskTypeId === 'string' ? values.taskTypeId : undefined
  const assigning = edit.object === 'Task' && ['quick', 'move', 'organize'].includes(edit.mode) && (!inline || !!draft)
  const full = !inline || !edit.compact
  const canChooseBoard = assigning && (full || !edit.initial?.boardId) && editableTaskField(schema, 'board', !!draft) &&
    source?.ruleStates?.board?.visible !== false && source?.ruleStates?.board?.editable !== false &&
    (!!draft || !!grants?.includes('relate'))
  const assignee = !inline && (assigning || edit.mode === 'changeAssignee') && edit.mode !== 'move' && editableTaskField(schema, 'assignee', !!draft)
  const list = useTaskReference('TaskList', assigning || assignee ? listId : undefined, [
    ...(!inline && edit.initial?.listId === listId ? ['name'] : []),
    ...(assignee ? ['private', 'sharingEnabled', 'owner', 'createdBy', 'members'] : []),
  ], csrfToken)
  const subject = useSubject()
  const eligible = listAssignees(list.data, subject)
  const [childStages, setChildStages] = useState<Record<string, string | null>>({})
  const branch = useQuery({
    ...quiet, enabled: !!transfer && mayEdit && !preview, refetchOnWindowFocus: false,
    queryKey: ['crm', 'task-editor', subject, schema.revision, edit.row?.id, edit.row?.version, 'branch'],
    queryFn: ({ signal }) => taskBranch(edit.row!, csrfToken, signal,
      ['name', 'status', 'list', 'board', 'stage', 'taskType'].filter(name => schema.fields[name])),
  })
  const type = useTaskReference('TaskType', canChooseBoard ? typeId : undefined, ['board'], csrfToken)
  const byType = type.data?.values.boardId
  const boardId = typeof byType === 'string' ? byType : undefined
  const fixedBoard = !!boardId && canChooseBoard
  const commands = { ...edits }
  if (edit.mode === 'quick' && typeof commands.name === 'string') commands.name = commands.name.trim()
  if (fixedBoard && boardId !== source?.values.boardId) commands.boardId = boardId
  else if (fixedBoard) delete commands.boardId
  const destination = fixedBoard ? boardId : typeof values.boardId === 'string' ? values.boardId : undefined
  const board = useTaskReference('TaskBoard', moving && destination && edit.initial?.boardId === destination
    ? destination : undefined, ['name'], csrfToken)
  const stageEditable = edit.object === 'Task' && (inline || ['move', 'organize', 'quick'].includes(edit.mode)) &&
    editableTaskField(schema, 'stage', inline || !!draft) && source?.ruleStates?.stage?.visible !== false &&
    source?.ruleStates?.stage?.editable !== false && (inline || !!draft || !!grants?.includes('relate'))
  // The board supplies the destination for compact entries. Only the full
  // editor can change that destination and needs a subscription to its stages.
  const stages = useTaskStages(stageEditable && full ? destination : undefined, csrfToken)
  const columns = stages.data ?? []
  const inferred = moving && destination !== moving.values.boardId && !input.stageId ? compatibleStage(moving, columns) : undefined
  const stage = inferred ?? columns.find(item => item.id === values.stageId)
  if (inferred) commands.stageId = inferred.id
  const needsStage = !!columns.length && !stage && (!!draft || inline || destination !== source?.values.boardId)
  if (stage) delete commands.status
  else if (!destination || stages.isSuccess) delete commands.stageId
  const targetStatus = typeof commands.status === 'string' ? commands.status :
    commands.stageId ? stageOutcome(stage) : undefined
  const statusChange = edit.object === 'Task' && !!edit.row && !!targetStatus
  // The hint refers to the current board and type. A different destination
  // must first validate its own requirements against the entire plan.
  const requireOutcome = statusChange && targetStatus === 'completed' && (requestedOutcome || edit.requireOutcome ||
    !('boardId' in commands || 'taskTypeId' in commands) && source?.ruleStates?.status?.requiresOutcome)
  const authorized = mayEdit &&
    (!statusChange || !!edit.row && !!targetStatus && allowsTaskStatus(schema, edit.row, targetStatus, !!commands.stageId) &&
      (!('status' in commands) || canPlanTaskField(schema, edit.row, grant, 'status'))) &&
    (!requireOutcome || !!edit.row && canPlanTaskField(schema, edit.row, grant, 'outcome'))
  const invalidDestination = moving && fixedBoard && input.boardId && input.boardId !== boardId ? 'task_destination' :
    moving && input.stageId && !stage && !stages.isLoading ? 'task_stage' : undefined
  const plan = edit.row && edit.object === 'Task'
    ? planTaskChange(edit.row, commands, transfer ? branch.data : undefined, columns, childStages) : undefined
  const fields = [...taskSections[edit.mode]]
  if (requireOutcome && !fields.includes('outcome')) fields.push('outcome')
  const inputs = fields.filter(name => editableTaskField(schema, name, !!draft) &&
    (name !== 'stage' || !!columns.length) && (name !== 'status' || !columns.length))
  const visible = source && { ...source, object: edit.object, values: { ...values } }
  if (fixedBoard && visible) {
    visible.values.boardId = boardId
    visible.values.boardName = type.data?.values.boardName ?? null
  }
  // The saved display name and navigation grant belong to the old target.
  // Keeping them after a move turns a cleared board into a locked placeholder.
  if (visible && source) {
    for (const field of ['list', 'board', 'taskType', 'parentTask'] as const) {
      const key = field + 'Id'
      if (visible.values[key] === source.values[key]) continue
      if ('relationAccess' in visible && visible.relationAccess?.[field]) {
        visible.relationAccess = { ...visible.relationAccess }
        delete visible.relationAccess[field]
      }
      if (field !== 'board' || !fixedBoard) visible.values[field + 'Name'] = null
    }
  }
  if (visible && list.data && edit.initial?.listId === listId) visible.values.listName = list.data.values.name
  if (visible && board.data && board.data.id === destination) visible.values.boardName = board.data.values.name
  const root = 'records/' + edit.object
  const key = useTaskCommandKey()
  // Focusing the row is local. The first edit and any controls that need
  // candidate permissions share one server draft, including a fast cancel.
  const opening = useRef<Promise<TaskDraft> | undefined>(undefined)
  const prepare = useMutation({
    ...quiet,
    mutationFn: async () => taskDraft.parse(await request(root + '/drafts',
      { method: 'POST', csrfToken, idempotencyKey: key({}) })),
    onSuccess: draft => updateDraft(draft),
    onError: () => setAsking(false),
  })
  function ensureDraft() {
    if (draft) return
    if (!opening.current) {
      opening.current = prepare.mutateAsync()
      opening.current.catch(() => { opening.current = undefined })
    }
  }
  const rebooking = useTaskRebooking(dark, csrfToken)
  const permitted = useRef(authorized)
  useLayoutEffect(() => { permitted.current = authorized && !rights.isFetching })
  const attempted = useRef<TaskChange[]>([])
  const [requested, setRequested] = useState<string[]>([])
  const [asking, setAsking] = useState(false)
  function dismissPrompt() {
    setAsking(false)
    setRequested([])
    save.reset()
    if (hint.isEnabled) void hint.refetch()
  }
  const compact = inline && edit.compact
  // Reuse the authorized column editor projection only after input starts.
  // A hidden rule or a slow response must not block server-side validation.
  const hint = useTaskColumnRules(schema, destination, compact && schema.kanban?.manage && schema.kanban.entryRequired &&
    (draft || input.name) ? edit.stage : undefined)
  function askForFields(keys: string[]) {
    // Only boards have column hints, but any quick entry can require
    // additional inputs after the server evaluates the draft.
    if (!inline || !keys.length) return false
    setRequested(old => [...new Set([...old, ...keys])])
    setAsking(true)
    return true
  }
  function draftMissing(current: TaskDraft) {
    const issue = new RecordRequestError(422, undefined, current.issues)
    return missingFields(issue, 'Task', current.id)
  }
  const writing = useRef(false)
  const saveDraft = useDraftSave(csrfToken, edit.object)
  const save = useMutation({
    ...quiet,
    mutationFn: async (operation: 'discard' | 'submit' | 'apply' | { backlog: string }) => {
      if (operation === 'discard') {
        const current = draft ?? await opening.current?.catch(() => undefined)
        if (current) await request(root + '/drafts/' + current.id + '?revision=' + current.revision, { method: 'DELETE', csrfToken })
        return
      }
      if (!authorized) throw new RecordRequestError(403)
      if (draft || inline) {
        if (!draft) ensureDraft()
        const current = draft ?? await opening.current!
        const draftPath = root + '/drafts/' + current.id
        let accepted = current
        try {
          if (Object.keys(commands).length) {
            // Enter may have started the save before draft defaults and permissions arrived.
            const body = { revision: current.revision, values: quickEdits(commands, current) }
            accepted = taskDraft.parse(await request(draftPath, { method: 'PATCH', csrfToken, body }))
            if (accepted.id !== current.id) throw new RecordRequestError(409)
          }
        } catch (reason) {
          if (askForFields(missingFields(reason, 'Task', current.id))) return
          throw reason
        }
        // Draft validation may already know every missing input. Do not
        // consume the draft or wait for an additional failed create request.
        if (askForFields(draftMissing(accepted))) {
          updateDraft(accepted)
          setEdits({})
          return
        }
        try {
          return await saveDraft(current.id, accepted.revision, taskContext, typeof operation === 'object')
        } catch (reason) {
          // Retain the accepted revision for repair or retry. A successful
          // save closes the form without refetching candidates for a deleted draft.
          updateDraft(accepted)
          setEdits({})
          if (askForFields(missingFields(reason, 'Task', current.id))) return
          throw reason
        }
      } else if (edit.row && edit.object === 'Task') {
        if (operation === 'apply') {
          if (!preview) throw new RecordRequestError(409)
          await taskPlan(preview.changes, csrfToken, preview.key)
        } else {
          if (!plan || transfer && !branch.data) throw new RecordRequestError(409)
          const changes = typeof operation === 'object' ? keepTaskInBacklog(attempted.current, operation.backlog)
            : plan.changes
          attempted.current = changes
          const checked = await rebooking.preview(changes)
          if (!checked) return
          if (!permitted.current) throw new RecordRequestError(409)
          if (detach) {
            review(checked)
            return
          }
          attempted.current = checked.changes
          try {
            await taskPlan(checked.changes, csrfToken, checked.key)
          } catch (error) {
            // A lost response may conceal a successful write. Retry the same key.
            if (!(error instanceof RecordRequestError) || error.status >= 500) review(checked)
            throw error
          }
        }
      } else if (edit.row) {
        const body = { version: edit.row.version, values: commands }
        recordRow.parse(await request(root + '/' + edit.row.id, { method: 'PATCH', csrfToken, body, idempotencyKey: key(body) }))
      }
      return true
    },
    onError(error, operation) {
      if (operation === 'discard' || !(error instanceof RecordRequestError)) return
      if (statusChange && (error.status === 400 || error.status === 422)) {
        if (targetStatus === 'completed' && error.issues.some(issue => issue.code === 'task_outcome')) requestOutcome(true)
        // A blocker can appear after preview without changing this row.
        // Retain the entered result and review the command again on retry.
        review(undefined)
        return
      }
      if ((!moving && !statusChange) || ![403, 404, 409].includes(error.status)) return
      // Never resubmit a rejected snapshot. Require a fresh review of
      // the authorized tasks and their versions.
      review(undefined)
      for (const key of ['task-workspace', 'task-editor', 'taskStages', 'rights']) {
        void client.invalidateQueries({ queryKey: ['crm', key] })
      }
    },
    onSuccess(saved, operation) {
      if (saved) {
        if (inline && typeof saved === 'object') edit.onCreated?.(saved)
        void refreshTaskViews(client)
        for (const name of ['task-lists', 'task-list', 'task-type', 'task-catalog']) {
          void client.invalidateQueries({ queryKey: ['crm', name] })
        }
      }
      if (saved || operation === 'discard') close()
    },
    onSettled() { writing.current = false; setDropped(false) },
  })
  // Enter, pointer activation or leaving the form can arrive before React
  // renders isPending. Only one operation may consume this draft revision.
  function writeDraft(operation: 'apply' | 'submit' | 'discard' | { backlog: string }) {
    if (writing.current) return
    if (compact && operation === 'submit' && !asking) {
      // A conditional requirement belongs to the exact preview that
      // produced it. Re-evaluate edited drafts on the server after cancel.
      const preview = draft && draft.revision > 1 && Object.keys(commands).length ? undefined : draft
      const known = [...edit.required ?? [], ...hint.isError ? [] : hint.data?.required ?? [],
        ...preview ? draftMissing(preview) : [],
        ...Object.keys(schema.fields).filter(name => editableTaskField(schema, name, true) &&
          (preview?.ruleStates?.[name]?.required ?? schema.fields[name].settings?.required === true))]
      if (askForFields(known.filter(name => missingInput(schema.fields[name], name, values)))) {
        ensureDraft()
        return
      }
    }
    writing.current = true
    save.mutate(operation)
  }
  const busy = save.isPending || creatingTag
  const cancel = () => {
    if (busy) return
    if (Object.keys(edits).length || draft && draft.revision > 1 || preview) ask(true)
    else save.mutate('discard')
  }
  const error = save.error ?? prepare.error ?? rights.error ?? list.error ?? type.error ?? board.error ?? stages.error ??
    (transfer ? branch.error : null)
  const problems = error instanceof RecordRequestError ? error.issues : draft?.issues ?? []
  const issueText = taskIssueText(problems, i18n)
  const invalidInput = Object.values(invalid).some(Boolean)
  const disabled = busy || !!requireOutcome && !String(values.outcome ?? '').trim() || !authorized || invalidInput || list.isFetching || type.isFetching || !!list.error || !!type.error ||
    stages.isLoading || stages.isError || needsStage || board.isFetching || !!board.error || !!invalidDestination ||
    !!transfer && (!branch.isSuccess || branch.isFetching || plan?.choices.some(child =>
      !columns.some(column => column.id === childStages[child.id]))) ||
    (!draft && !Object.keys(commands).length) || ((!!draft || inline) && !String(values.name ?? '').trim())
  // A concrete drop already supplies the user's intent. Wait for the same
  // permissions and destination checks as a manual save, then consume it once.
  const [dropped, setDropped] = useState('submitOnDrop' in edit && edit.submitOnDrop)
  const loadingDrop = rights.isFetching || list.isFetching || type.isFetching || board.isFetching ||
    stages.isFetching || transfer && branch.isFetching
  const automatic = dropped && !error && !detach && !plan?.choices.length && !requireOutcome &&
    (loadingDrop || !disabled || save.isPending) && !save.isSuccess
  useEffect(() => {
    if (!dropped || loadingDrop || writing.current) return
    if (!automatic || disabled) { setDropped(false); return }
    writeDraft('submit')
  })
  const occupied = busyBookingTask(save.error)
  const bookingConflict = occupied && <TaskBookingConflict inline dark={dark} disabled={disabled}
    keep={() => writeDraft({ backlog: occupied })} />
  function localize(name: string, field: FieldInfo): FieldInfo {
    if (name === schema.tagField) return { ...field, update: draft ? field.create : field.update }
    const link = !field.relation || !!draft || !!grants?.includes('relate') || name === 'assignee' && !!grants?.includes('assign')
    return { ...taskField(name, field, text), update: link && !(name === 'board' && fixedBoard) }
  }
  function change(patch: RecordValues) {
    save.reset()
    if (inline) ensureDraft()
    if ('listId' in patch || 'boardId' in patch) setChildStages({})
    const destinationChanged = ['listId', 'boardId', 'taskTypeId', 'stageId', 'status'].some(key => key in patch && patch[key] !== values[key])
    if (destinationChanged) {
      requestOutcome(false)
      setInvalid(old => ({ ...old, outcome: undefined }))
    }
    setEdits(old => {
      const next = { ...old, ...patch }
      if (edit.object !== 'Task') return next
      if (destinationChanged) delete next.outcome
      // Changing lists leaves the previous board unless the task type pins
      // it. The user can then choose a board in the destination explicitly.
      if (moving && 'listId' in patch && patch.listId !== values.listId) {
        delete next.parentTaskId
        delete next.boardId
        delete next.stageId
      } else if ('listId' in patch && patch.listId !== values.listId && canChooseBoard && !fixedBoard && values.boardId) {
        if (source?.values.boardId) next.boardId = null
        else delete next.boardId
        delete next.stageId
      }
      if ('boardId' in patch && patch.boardId !== values.boardId) delete next.stageId
      return next
    })
  }
  const columnPicker = (child?: RecordRow) => <CrmField dark={dark}
    label={text('field.stage') + (child ? ' · ' + taskName(child) : '')} widthUnits="full"
    standalone fieldType="enum" required={!!child || needsStage}>
    {control => <SelectControl {...control} items={columns.map(column => column.id)} value={(child ? childStages[child.id] : stage?.id) ?? null}
      itemLabels={Object.fromEntries(columns.map(item => [item.id,
        item.ruleStates?.name?.visible !== false && typeof item.values.name === 'string'
          ? item.values.name : i18n._('board.columnUnavailable')]))}
      emptyLabel={t('empty')} placeholder={i18n._('flow.choose')} onValueChange={stageId => {
        if (child) {
          save.reset()
          setChildStages(old => ({ ...old, [child.id]: stageId }))
        } else change({ stageId })
      }} />}
  </CrmField>
  const columnChoice = !!columns.length && columnPicker()
  const confirmation = confirm && <MessageDialog open dark={dark} tone={draft ? 'error' : 'warning'} title={t(draft ? 'discardCheck' : 'unsaved')}
    onClose={() => ask(false)} cancelLabel={text('keep')}
    confirm={{ label: t(draft ? 'discard' : 'leave'), onClick: () => { ask(false); save.mutate('discard') } }} />
  if (inline) {
    const available = (name: string) => (name !== 'stage' || !!columns.length) &&
      !((edit.initial.parentTaskId || edit.taskContext) && (name === 'list' || name === 'parentTask')) &&
      editableTaskField(schema, name, true) && source?.ruleStates?.[name]?.visible !== false &&
      source?.ruleStates?.[name]?.editable !== false
    const prompt = asking && !!visible && !!draft
    const denied = requested.some(name => !available(name))
    return <FieldSet usage="admin" layout="tile" locale={i18n.locale}>
      {asking && !draft && <Modal open title={title} onClose={dismissPrompt}>
        <ShellLoading>{t('loading')}</ShellLoading>
      </Modal>}
      {prompt && <TransitionDialog dark={dark} schema={schema} csrfToken={csrfToken} title={title}
        row={visible} required={requested} draftRevision={draft.revision} pending={busy} denied={denied}
        fieldFor={name => localize(name, schema.fields[name])} confirmLabel={text('save')}
        error={error} clear={save.reset} close={dismissPrompt}
        onDraftChange={change} submit={() => writeDraft('submit')} />}
      <QuickTaskForm schema={schema} ruleStates={source?.ruleStates} reviewing={asking} dark={dark} values={visible?.values ?? values} busy={busy} disabled={disabled}
        compact={edit.compact} parentTitle={edit.parentTitle} change={change} prepare={ensureDraft} ready={!!draft} available={available}
        submit={() => writeDraft('submit')} discard={() => {
          if (!draft && !opening.current) close()
          else writeDraft('discard')
        }}
        priority={schema.fields.priority && localize('priority', schema.fields.priority)}
        stage={columnChoice}
        tags={visible && draft && available('tags') && <RecordInput dark={dark} csrfToken={csrfToken} name="tags" mode="admin"
          cardTags="compact" hideLabel publishing={setCreatingTag} field={localize('tags', schema.fields.tags)}
          row={visible} revision={draft.revision} taskPlacement={taskPlacement}
          onInvalid={(key, message) => setInvalid(old => ({ ...old, [key]: message }))} onChange={change} />}>
        {bookingConflict || !prompt && !!error && <Alert inline={edit.compact} dark={dark} tone="error" title={problem(error)} description={issueText} />}
      </QuickTaskForm>
    </FieldSet>
  }
  if (automatic) return rebooking.dialog
  if (!visible || !source) return null
  return <FieldSet usage="admin" layout="tile" locale={i18n.locale}>
    {rebooking.dialog}
    <Modal initialFocus={edit.mode === 'move' ? "dialog" : undefined} title={title} open onClose={cancel}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3" inert={save.isPending}>
        <h2 className="font-semibold">{title}{edit.row && ' · ' + taskName(edit.row)}</h2>
        {rights.isFetching ? <ShellLoading>{t('loading')}</ShellLoading> : rights.isError ?
          <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void rights.refetch()} /> : !authorized ?
          <Alert dark={dark} tone="warning" title={t('denied')} /> : preview ?
          <>
            {detach && <Alert dark={dark} tone="warning" title={text('detachParent')} />}
            <TaskPlanReview schema={schema} preview={preview} source={id => source.id === id ? source.values : branch.data?.children.get(id)?.values} />
          </> :
          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
            {inputs.map(name => <div key={name} className={name === schema.tagField ||
              ['name', 'description', 'outcome', 'members', 'predecessors'].includes(name) ? 'sm:col-span-2' : undefined}>
              {name === 'stage' ? columnChoice : <RecordInput dark={dark} csrfToken={csrfToken} name={name}
                mode={requireOutcome && name === 'outcome' ? 'transition' : 'admin'}
                cardTags={name === schema.tagField} hideLabel={name === schema.tagField} publishing={setCreatingTag}
                field={localize(name, schema.fields[name])} row={visible} revision={draft?.revision} taskPlacement={taskPlacement}
                candidateIds={name === 'assignee' ? eligible : undefined}
                onInvalid={(key, message) => setInvalid(old => ({ ...old, [key]: message }))}
                onChange={change} />}
            </div>)}
            {plan?.choices.map(child => <div key={child.id}>{columnPicker(child)}</div>)}
          </div>}
        {invalidDestination && <Alert dark={dark} tone="error" title={text(invalidDestination)} />}
        {bookingConflict || !!error && (edit.row && edit.object === 'Task' &&
          (targetStatus === 'completed' || targetStatus === 'cancelled' || targetStatus === 'in_progress') ?
          <TaskTransitionAlert inline id={edit.row.id} status={targetStatus} error={error} dark={dark} csrfToken={csrfToken} /> :
          <Alert dark={dark} tone="error" title={error instanceof TaskBranchLimit ? text('tooMany') : problem(error)} description={issueText} />)}
        <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-divider bg-surface py-2">
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} disabled={busy} onClick={cancel} />
          {preview && <ButtonControl appearance={dialogSecondary(dark)} label={text('revise')} onClick={() => { save.reset(); review(undefined) }} />}
          <ButtonControl appearance={{ ...primary, size: 'md' }} disabled={disabled}
            label={draft ? text('create') : preview ? detach ? text('detachMove') : t('retry') : detach ? text('preview') : text('save')}
            onClick={() => writeDraft(preview ? 'apply' : 'submit')} />
        </div>
        {confirmation}
      </div>
    </Modal>
  </FieldSet>
}
