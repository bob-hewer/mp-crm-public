import { IconEdit, IconPlus, IconTrash } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { recordRow, request, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import type { Command } from '../ui/ActionMenu'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { useBoardLabels } from './Boards'
import { Choice, TextEntry } from './BuilderFields'
import { quiet, schemaQuery, useSubject, type Screen } from './runtime'
import { options, type CatalogItem } from './schema'
import { editableTaskField } from './task-model'
import { taskOrder } from './task-order'
import { useTaskRights } from './task-rights'
import { useTaskStages } from './task-stages'

type Draft = { row?: RecordRow; name: string; outcome: string; key: string; occupied?: boolean }
type Operation = { edit: Draft } | { remove: RecordRow } | { from: number; to: number }

export function useBoardColumns({ schema, dark, csrfToken, catalog, id }: Screen & { catalog: CatalogItem[]; id?: string }) {
  const { t, b, i18n, primary, action, problem } = useBoardLabels(dark)
  const subject = useSubject()
  const client = useQueryClient()
  const grant = catalog.find(item => item.object === 'TaskStage')?.actions
  const current = grant?.includes('read') && schema.fields.stage ? id : undefined
  const query = useTaskStages(current, csrfToken)
  const rows = query.data ?? []
  const custom = !!rows.length
  const canEdit = current && grant?.some(key => ['create', 'update', 'delete'].includes(key))
  const model = useQuery({ ...schemaQuery(subject, 'TaskStage', i18n.locale), enabled: !!canEdit })
  const pages = []
  for (let i = 0; i < rows.length; i += 200) pages.push({ items: rows.slice(i, i + 200) })
  const { grants, rights } = useTaskRights(canEdit ? model.data : undefined, pages, csrfToken)
  const order = taskOrder(model.data, new Map(rows.map(row => [row.id, row])), grants, false, false)
  const [draft, setDraft] = useState<Draft>()
  const [removing, ask] = useState<RecordRow>()
  const statuses = options(schema.fields.status)
  const outcomes = ['open', 'completed', 'cancelled']
  const choices = new Map(rows.map(row => [row.id, {
    value: row.id, active: true,
    label: typeof row.values.name === 'string' && row.ruleStates?.name?.visible !== false ? row.values.name : b('columnUnavailable'),
    outcome: row.ruleStates?.outcome?.visible !== false ? row.values.outcome ?? 'open' : undefined,
    color: row.ruleStates?.outcome?.visible !== false ? statuses.find(status => status.key === row.values.outcome)?.color : undefined,
  }]))
  const path = 'records/TaskStage'
  const change = useMutation({
    ...quiet,
    mutationFn: async (operation: Operation) => {
      if ('remove' in operation) {
        const { id, version } = operation.remove
        await request(path + '/' + id + '?version=' + version, { method: 'DELETE', csrfToken })
      } else if ('edit' in operation) {
        const { row, name, outcome, key } = operation.edit
        const values = { name: name.trim(), ...(!row || row.values.outcome !== outcome) && { outcome } }
        if (row) await request(path + '/' + row.id, {
          method: 'PATCH', csrfToken, body: { version: row.version, values }, idempotencyKey: key,
        })
        else {
          const position = Math.min(2147483647, Number(rows.at(-1)?.values.position ?? 0) + 1024)
          await request(path, { method: 'POST', csrfToken, idempotencyKey: key,
            body: { values: { ...values, position, boardId: current } } })
        }
      } else {
        const changes = order.change(rows[operation.from], rows, operation.to)
        if (typeof changes === 'string') throw new RecordRequestError(400, changes)
        // A sparse rank usually needs only the dragged column. If a tight
        // group has to be re-spaced, write its neighbors before the source.
        const id = rows[operation.from].id
        changes.sort((a, b) => Number(a.id === id) - Number(b.id === id))
        for (const change of changes) {
          const saved = recordRow.parse(await request(path + '/' + change.id, { method: 'PATCH', csrfToken,
            idempotencyKey: crypto.randomUUID(), body: { version: change.version, values: change.values } }))
          if (saved.id !== change.id || saved.version <= change.version) throw new RecordRequestError(409)
        }
      }
    },
    onSuccess() {
      setDraft(undefined)
      ask(undefined)
    },
    onSettled: async () => {
      await Promise.all(['taskStages', 'task-workspace', 'workflowTargets', 'workflowTarget'].map(key =>
        client.invalidateQueries({ queryKey: ['crm', key] })))
    },
  })
  const canCreate = current && grant?.includes('create') && model.data && query.isSuccess &&
    ['name', 'board', 'outcome', 'position'].every(name => editableTaskField(model.data!, name, true))
  const start = () => {
    change.reset()
    setDraft({ name: '', outcome: 'open', key: crypto.randomUUID() })
  }
  const createLabel = custom ? b('addColumn') : b('customColumns')
  const busy = change.isPending
  function menu(index: number, occupied: boolean) {
    const items: Command[] = []
    if (canCreate) items.push({ id: 'add', label: createLabel, icon: <IconPlus size={16} />, onClick: start })
    const row = rows[index]
    if (!row) return items
    const rights = grants.get(row.id)
    if (rights?.version !== row.version) return items
    if (rights.actions.includes('update') && model.data && ['name', 'outcome'].every(key =>
      editableTaskField(model.data!, key, false) && row.ruleStates?.[key]?.visible !== false && row.ruleStates?.[key]?.editable !== false)) {
      items.push({ id: 'edit', label: b('editColumn'), icon: <IconEdit size={16} />, onClick: () => {
        change.reset()
        setDraft({ row, occupied, name: String(row.values.name ?? ''), outcome: row.values.outcome === 'in_progress' ? 'open' :
          String(row.values.outcome ?? 'open'), key: crypto.randomUUID() })
      } })
    }
    if (rights.actions.includes('delete')) items.push({
      id: 'delete', label: b('deleteColumn'), tone: 'danger', icon: <IconTrash size={16} />, disabled: occupied,
      onClick: () => { change.reset(); ask(row) },
    })
    return items
  }
  const error = change.error ?? model.error ?? rights.find(page => page.isError)?.error
  const title = draft?.row ? b('editColumn') : createLabel
  const message = error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError &&
    error.issues.some(issue => issue.code === 'task_stage') ? b('columnInUse') : problem(error)} />
  const controls = <>
    {canCreate && <ButtonControl label={createLabel} appearance={action} leading={<IconPlus />} disabled={busy} onClick={start} />}
    {!draft && message}
    {draft && <Modal title={title} open onClose={() => { if (!busy) setDraft(undefined) }}>
      <form className="grid w-96 max-w-full gap-3 p-3" onSubmit={event => {
        event.preventDefault()
        if (!busy && draft.name.trim()) change.mutate({ edit: draft })
      }}>
        <h2 className="font-semibold">{title}</h2>
        {!custom && <p className="text-sm text-muted">{b('firstColumn')}</p>}
        <TextEntry dark={dark} label={b('columnName')} value={draft.name} disabled={busy}
          change={name => setDraft({ ...draft, name, key: crypto.randomUUID() })} />
        <Choice dark={dark} label={i18n._('tasks.field.stageOutcome')} value={draft.outcome} disabled={busy || draft.occupied}
          items={outcomes} display={key => i18n._('tasks.stage.' + key)}
          change={outcome => setDraft({ ...draft, outcome, key: crypto.randomUUID() })} />
        {draft.occupied && <p className="text-sm text-muted">{b('columnInUse')}</p>}
        {message}
        <footer className="flex justify-end gap-2">
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => setDraft(undefined)} />
          <ButtonControl label={t('apply')} appearance={primary} type="submit" disabled={busy || !draft.name.trim()} />
        </footer>
      </form>
    </Modal>}
    {removing && <MessageDialog open dark={dark} tone="warning" title={b('confirmDeleteColumn')}
      description={rows.length === 1 ? b('lastColumn') : choices.get(removing.id)?.label}
      onClose={() => { if (!busy) ask(undefined) }} cancelLabel={t('cancel')}
      confirm={{ label: b('deleteColumn'), onClick: () => {
        if (!busy) change.mutate({ remove: removing }, { onError: () => ask(undefined) })
      } }} />}
  </>
  return {
    query, loading: current && query.isPending, custom, busy, controls, menu, choices,
    move: rows.some(order.canMove) ? (from: number, to: number) => change.mutate({ from, to }) : undefined,
  }
}
