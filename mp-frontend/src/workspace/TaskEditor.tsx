import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { getRecord, RecordRequestError, recordRow, request, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { RecordInput } from './RecordInput'
import { TaskPlanReview, taskField, taskIssueText, type TaskPreview } from './TaskPlanReview'
import { QuickTaskButton, QuickTaskForm } from './TaskQuickForm'
import { quiet, schemaQuery, useCapabilities, useLabels, useSubject, type Screen } from './runtime'
import type { FieldInfo } from './schema'
import {
  editableTaskField, planTaskChange, privateAssignees, TaskBranchLimit, taskDraft, taskName,
  taskPlan, taskSections, type TaskEdit, type TaskObject,
} from './task-model'

type Base = Pick<Screen, 'dark' | 'csrfToken'>
type Props = Base & { edit: TaskEdit; close: () => void }
type NewItem = { object: TaskObject; initial?: RecordValues }
export function useTaskEditor({ dark, csrfToken }: Base) {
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
    show, active: !!edit, busy: create.isPending,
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
      {edit && <TaskEditor edit={edit} dark={dark} csrfToken={csrfToken} close={() => show(undefined)} />}
    </>,
  }
}

export function TaskQuickEntry({ initial, ...base }: Base & { initial: RecordValues }) {
  const editor = useTaskEditor(base)
  return <>
    {!editor.active && <QuickTaskButton dark={base.dark} busy={editor.busy}
      open={() => editor.create({ object: 'Task', initial })} />}
    {editor.content}
  </>
}

function TaskEditor({ edit, dark, csrfToken, close }: Props) {
  const { t, i18n, problem } = useLabels(dark)
  const subject = useSubject()
  const schema = useQuery({ ...schemaQuery(subject, edit.object, i18n.locale), refetchOnWindowFocus: false })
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
  if (schema.isError || !schema.data) return <Modal title={title} open onClose={cancel}>
    <div className="grid gap-2 p-3">
      {schema.isError ? <><Alert dark={dark} tone="error" title={problem(schema.error)} />
        <ButtonControl label={t('retry')} appearance={dialogSecondary(dark)} onClick={() => void schema.refetch()} /></> : <ShellLoading>{t('loading')}</ShellLoading>}
      {discard.isError && <Alert dark={dark} tone="error" title={problem(discard.error)} />}
      <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={cancel} disabled={discard.isPending} />
    </div>
  </Modal>
  return <EditorForm edit={edit} dark={dark} csrfToken={csrfToken} close={close} schema={schema.data} />
}

function EditorForm(props: Props & Screen) {
  const { dark, csrfToken, schema, close, edit } = props
  const { t, i18n, primary, problem } = useLabels(dark)
  const text = (name: string) => i18n._('tasks.' + name)
  const title = text(edit.mode)
  const client = useQueryClient()
  const subject = useSubject()
  const [draft, updateDraft] = useState(edit.draft)
  const [creatingTag, setCreatingTag] = useState(false)
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const [edits, setEdits] = useState<RecordValues>(() => {
    if (edit.mode === 'complete') return { status: 'completed' }
    if (edit.mode === 'reopen') return { status: 'open' }
    const values: RecordValues = {}
    for (const [key, value] of Object.entries(edit.initial ?? {})) {
      const field = Object.keys(schema.fields).find(name => schema.fields[name].attributes.some(attr => attr.key === key))
      if (field && editableTaskField(schema, field, true)) values[key] = value
    }
    return values
  })
  const [preview, review] = useState<TaskPreview>()
  const [confirm, ask] = useState(false)
  const source = draft ?? edit.row!
  const rights = useCapabilities(props, edit.row ? [edit.row.id] : [], false, edit.row?.version)
  const grants = rights.data?.find(row => row.id === edit.row?.id && row.version === edit.row?.version)?.actions
  const statusChange = edit.mode === 'complete' || edit.mode === 'reopen'
  const authorized = !!draft || !!grants?.includes('update') && (!statusChange || editableTaskField(schema, 'status', false))
  const defaults = draft?.preview?.find(record => record.object === edit.object && record.id === draft.id)?.values
  const values = { ...defaults, ...source.values, ...edits }
  const listId = typeof values.listId === 'string' ? values.listId : undefined
  const typeId = typeof values.taskTypeId === 'string' ? values.taskTypeId : undefined
  const assigning = edit.object === 'Task' && ['quick', 'move', 'organize'].includes(edit.mode)
  const list = useQuery({
    ...quiet, enabled: assigning && !!listId, queryKey: ['crm', 'task-list', subject, listId],
    queryFn: ({ signal }) => getRecord('TaskList', listId!, {}, signal),
  })
  const type = useQuery({
    ...quiet, enabled: assigning && !!typeId, queryKey: ['crm', 'task-type', subject, typeId],
    queryFn: ({ signal }) => getRecord('TaskType', typeId!, {}, signal),
  })
  const byList = list.data?.values.boardId
  const byType = type.data?.values.boardId
  const boardId = typeof byList === 'string' ? byList : typeof byType === 'string' ? byType : undefined
  const inconsistent = !!byList && !!byType && byList !== byType
  const fixedBoard = !!boardId && editableTaskField(schema, 'board', !!draft)
  const commands = { ...edits }
  if (edit.mode === 'quick' && typeof commands.name === 'string') commands.name = commands.name.trim()
  if (fixedBoard && boardId !== source.values.boardId) commands.boardId = boardId
  else if (fixedBoard) delete commands.boardId
  const inputs = taskSections[edit.mode].filter(name => editableTaskField(schema, name, !!draft))
  const visible = { ...source, object: edit.object, values: { ...values } }
  if (fixedBoard) {
    visible.values.boardId = boardId
    visible.values.boardName = (byList ? list : type).data?.values.boardName ?? null
  }
  if (list.data && edit.initial?.listId === listId) visible.values.listName = list.data.values.name
  const root = 'records/' + edit.object
  const draftPath = root + '/drafts/' + source.id
  const requestKey = useRef<{ body: string; key: string }>(undefined)
  function key(body: object) {
    const encoded = JSON.stringify(body)
    if (requestKey.current?.body !== encoded) requestKey.current = { body: encoded, key: crypto.randomUUID() }
    return requestKey.current.key
  }
  const save = useMutation({
    ...quiet,
    mutationFn: async (operation: 'discard' | 'submit' | 'apply') => {
      if (operation === 'discard') {
        if (draft) await request(draftPath + '?revision=' + draft.revision, { method: 'DELETE', csrfToken })
        return
      }
      if (!authorized) throw new RecordRequestError(403)
      if (draft) {
        let accepted = draft
        if (Object.keys(commands).length) {
          const body = { revision: draft.revision, values: commands }
          accepted = taskDraft.parse(await request(draftPath, { method: 'PATCH', csrfToken, body }))
          if (accepted.id !== draft.id) throw new RecordRequestError(409)
        }
        try {
          recordRow.parse(await request(draftPath + '/save', {
            method: 'POST', csrfToken, body: { revision: accepted.revision },
          }))
        } catch (reason) {
          // Retain the accepted revision for repair or retry. A successful
          // save closes the form without refetching candidates for a deleted draft.
          updateDraft(accepted)
          setEdits({})
          throw reason
        }
      } else if (edit.row && edit.object === 'Task') {
        if (operation === 'apply') {
          if (!preview) throw new RecordRequestError(409)
          await taskPlan(preview.changes, csrfToken, preview.key)
        } else {
          const changes = await planTaskChange(edit.row, commands, csrfToken)
          const rows = await taskPlan(changes, csrfToken)
          review({ changes, rows, key: crypto.randomUUID() })
          return
        }
      } else if (edit.row) {
        const body = { version: edit.row.version, values: commands }
        recordRow.parse(await request(root + '/' + edit.row.id, { method: 'PATCH', csrfToken, body, idempotencyKey: key(body) }))
      }
      return true
    },
    onSuccess(saved, operation) {
      if (saved) {
        for (const name of ['task-workspace', 'task-lists', 'task-list', 'task-type', 'task-catalog', 'tasks', 'rights']) {
          void client.invalidateQueries({ queryKey: ['crm', name] })
        }
      }
      if (saved || operation === 'discard') close()
    },
  })
  const busy = save.isPending || creatingTag
  const cancel = () => {
    if (busy) return
    if (Object.keys(edits).length || draft && draft.revision > 1 || preview) ask(true)
    else save.mutate('discard')
  }
  const error = save.error ?? rights.error ?? list.error ?? type.error
  const problems = error instanceof RecordRequestError ? error.issues : draft?.issues ?? []
  const issueText = taskIssueText(problems, i18n)
  const invalidInput = Object.values(invalid).some(Boolean)
  const disabled = busy || !authorized || invalidInput || list.isFetching || type.isFetching || inconsistent ||
    (!draft && !Object.keys(commands).length) || (!!draft && !String(values.name ?? '').trim())
  function localize(name: string, field: FieldInfo): FieldInfo {
    if (name === schema.tagField) return { ...field, update: draft ? field.create : field.update }
    const link = !field.relation || !!draft || !!grants?.includes('relate') || name === 'assignee' && !!grants?.includes('assign')
    return { ...taskField(name, field, text), update: link && !(name === 'board' && fixedBoard) }
  }
  const confirmation = confirm && <MessageDialog open dark={dark} tone="warning" title={t(draft ? 'discardCheck' : 'unsaved')}
    onClose={() => ask(false)} cancelLabel={text('keep')}
    confirm={{ label: t(draft ? 'discard' : 'leave'), onClick: () => { ask(false); save.mutate('discard') } }} />
  if (edit.mode === 'quick' && !edit.initial?.parentTaskId && draft) {
    const available = (name: string) => editableTaskField(schema, name, true) && source.ruleStates?.[name]?.visible !== false &&
      source.ruleStates?.[name]?.editable !== false
    const change = (patch: RecordValues) => {
      save.reset()
      const next = { ...visible.values, ...patch }
      if (typeof next.start === 'string') {
        const start = Date.parse(next.start)
        if (typeof patch.duration === 'number' && !('end' in patch) && available('end')) {
          const end = new Date(start + patch.duration * 1000)
          if (Number.isFinite(end.getTime())) patch = { ...patch, end: end.toISOString() }
        } else if (('start' in patch || 'end' in patch) && typeof next.end === 'string' && available('duration')) {
          const seconds = (Date.parse(next.end) - start) / 1000
          if (Number.isInteger(seconds) && seconds >= 0) patch = { ...patch, duration: seconds }
        }
      }
      setEdits(old => ({ ...old, ...patch }))
    }
    return <FieldSet usage="admin" layout="tile" locale={i18n.locale}>
      <QuickTaskForm dark={dark} values={visible.values} busy={busy} disabled={disabled}
        blocked={confirm || !!error || inconsistent || invalidInput} change={change}
        submit={() => save.mutate('submit')} cancel={cancel} discard={() => save.mutate('discard')}
        available={available}
        priority={schema.fields.priority && localize('priority', schema.fields.priority)}
        render={(name, compact) => <RecordInput dark={dark} csrfToken={csrfToken} name={name} mode="admin"
          cardTags={name === schema.tagField && 'compact'} hideLabel={compact} publishing={setCreatingTag}
          field={localize(name, schema.fields[name])} row={visible} revision={draft.revision}
          candidateIds={name === 'assignee' ? privateAssignees(list.data) : undefined}
          onInvalid={(key, message) => setInvalid(old => ({ ...old, [key]: message }))} onChange={change} />}>
        {inconsistent && <Alert dark={dark} tone="error" title={text('task_destination')} />}
        {!!error && <Alert dark={dark} tone="error" title={problem(error)} description={issueText} />}
      </QuickTaskForm>
      {confirmation}
    </FieldSet>
  }
  return <FieldSet usage="admin" layout="tile" locale={i18n.locale}>
    <Modal title={title} open onClose={cancel}>
      <div className="grid w-xl max-w-full grid-cols-1 gap-3 p-3" inert={save.isPending}>
        <h2 className="font-semibold">{title}{edit.row && ' · ' + taskName(edit.row)}</h2>
        {rights.isFetching ? <ShellLoading>{t('loading')}</ShellLoading> : !authorized ?
          <Alert dark={dark} tone="warning" title={t('denied')} /> : preview ?
          <TaskPlanReview schema={schema} preview={preview} source={id => source.id === id ? source.values : undefined} /> :
          <div className="grid min-w-0 grid-cols-1 gap-2 sm:grid-cols-2">
            {inputs.map(name => <div key={name} className={name === schema.tagField ||
              ['name', 'description', 'outcome', 'members', 'predecessors'].includes(name) ? 'sm:col-span-2' : undefined}>
              <RecordInput dark={dark} csrfToken={csrfToken} name={name} mode="admin"
                cardTags={name === schema.tagField} hideLabel={name === schema.tagField} publishing={setCreatingTag}
                field={localize(name, schema.fields[name])} row={visible} revision={draft?.revision}
                candidateIds={name === 'assignee' ? privateAssignees(list.data) : undefined}
                onInvalid={(key, message) => setInvalid(old => ({ ...old, [key]: message }))}
                onChange={values => { save.reset(); setEdits(old => ({ ...old, ...values })) }} />
            </div>)}
          </div>}
        {inconsistent && <Alert dark={dark} tone="error" title={text('task_destination')} />}
        {!!error && <Alert dark={dark} tone="error"
          title={error instanceof TaskBranchLimit ? text('tooMany') : problem(error)} description={issueText} />}
        <div className="sticky bottom-0 flex flex-wrap justify-end gap-2 border-t border-divider bg-surface py-2">
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} disabled={busy} onClick={cancel} />
          {preview && <ButtonControl appearance={dialogSecondary(dark)} label={text('revise')} onClick={() => { save.reset(); review(undefined) }} />}
          <ButtonControl appearance={{ ...primary, size: 'md' }} disabled={disabled}
            label={draft ? text('create') : edit.object !== 'Task' ? text('save') : preview ? text('confirm') : text('preview')}
            onClick={() => save.mutate(preview ? 'apply' : 'submit')} />
        </div>
        {confirmation}
      </div>
    </Modal>
  </FieldSet>
}
