import { IconSettings, IconPlus, IconTrash } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { recordRow, request, RecordRequestError, type RecordRow } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import type { ActionMenuEntry } from '../ui/ActionMenu'
import { ColorIconField } from '../ui/ColorIconField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { SettingsDialog } from '../ui/SettingsDialog'
import { insertColumnCommands, useBoardLabels } from './Boards'
import type { ColumnSide } from './board-model'
import { canEditColumnRules, ColumnConditions, columnRules, type ColumnRules } from './ColumnRules'
import { ColumnTransitions, toggleTarget } from './ColumnTransitions'
import { Choice, TextEntry } from './BuilderFields'
import { quiet, schemaQuery, useSubject, type Screen } from './runtime'
import { options, type CatalogItem } from './schema'
import { editableTaskField, useTaskCommandKey, type TaskChange } from './task-model'
import { insertionRanks, taskOrder } from './task-order'
import { usePageRights } from './page-rights'
import { taskFieldContext, taskFieldSchema } from './task-fields'
import { stageOutcome, useTaskStages } from './task-stages'

type Insertion = {
  boardId: string; position: number; neighbors: TaskChange[]; board?: RecordRow; inserted?: (key: string) => void
}
type Draft = {
  row?: RecordRow; name: string; outcome: string; key: string; occupied?: boolean
  color?: string; insertion?: Insertion; rules?: ColumnRules
}
type Operation = { edit: Draft } | { remove: RecordRow } | { from: number; to: number } |
  { row: RecordRow; disabledTargets: string[] }

const path = 'records/TaskStage'

function useTaskColumnRules(schema: Screen['schema'], current?: string, stage?: RecordRow) {
  const subject = useSubject()
  return useQuery({
    ...quiet, enabled: !!stage, queryKey: ['crm', 'taskStages', subject, current, stage?.id, stage?.version, schema.kanban],
    queryFn: async ({ signal }) => {
      if (!stage) throw new RecordRequestError(409)
      const row = recordRow.extend({ columnRules }).parse(await request(path + '/' + stage.id, { method: 'GET' }, signal))
      if (row.id !== stage.id || row.version !== stage.version) throw new RecordRequestError(409)
      return row.columnRules
    },
  })
}

// Mount only inside an open column menu. A whole board must not cause
// an extra request for every stage, including the personally hidden ones.
function TaskTransitions({ dark, schema, current, row, choices, save }: Pick<Screen, 'dark' | 'schema'> & {
  current?: string; row: RecordRow; choices: ReadonlyMap<string, { label: string }>; save: (targets: string[]) => void
}) {
  const { problem } = useBoardLabels(dark)
  const rules = useTaskColumnRules(schema, current, row)
  if (rules.isError) return <Alert dark={dark} tone="error" title={problem(rules.error)} />
  if (!rules.data) return null
  const blocked = rules.data.disabledTargets ?? []
  const destinations = [...choices].filter(([key]) => key !== row.id).map(([key, { label }]) =>
    ({ key, label, allowed: !blocked.includes(key) }))
  return <ColumnTransitions dark={dark} destinations={destinations}
    change={(target, allowed) => save(toggleTarget(blocked.filter(key => choices.has(key)), target, allowed))} />
}

export function useBoardColumns({ schema, dark, csrfToken, catalog, id, scope, writableBoard }: Screen & {
  catalog: CatalogItem[]; id?: string; scope: string; writableBoard?: RecordRow
}) {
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
  const { grants, rights } = usePageRights(canEdit ? model.data : undefined, pages, csrfToken)
  const records = new Map(rows.map(row => [row.id, row]))
  const order = taskOrder(model.data, records, grants, false, false)
  const [draft, setDraft] = useState<Draft>()
  const [removing, ask] = useState<RecordRow>()
  const statuses = options(schema.fields.status)
  const outcomes = ['open', 'completed', 'cancelled']
  const choices = new Map(rows.map(row => [row.id, {
    value: row.id, active: true,
    label: typeof row.values.name === 'string' && row.ruleStates?.name?.visible !== false ? row.values.name : b('columnUnavailable'),
    outcome: stageOutcome(row),
    color: row.ruleStates?.color?.visible !== false && typeof row.values.color === 'string' ? row.values.color :
      row.ruleStates?.outcome?.visible !== false ? statuses.find(status => status.key === row.values.outcome)?.color : undefined,
  }]))
  const context = taskFieldContext(scope, id)
  const configure = canEditColumnRules(schema)
  const keyFor = useTaskCommandKey()
  const stage = draft?.row
  const rules = useTaskColumnRules(schema, current, configure ? stage : undefined)
  const ready = !configure || !stage || rules.isSuccess
  const change = useMutation({
    ...quiet,
    mutationFn: async (operation: Operation) => {
      if ('remove' in operation) {
        const { id, version } = operation.remove
        await request(path + '/' + id + '?version=' + version, { method: 'DELETE', csrfToken })
      } else if ('disabledTargets' in operation) {
        const { row, disabledTargets } = operation
        const body = { version: row.version, values: {}, columnRules: { disabledTargets } }
        const saved = recordRow.parse(await request(path + '/' + row.id, {
          method: 'PATCH', csrfToken, idempotencyKey: keyFor({ id: row.id, body }), body,
        }))
        if (saved.id !== row.id || saved.version <= row.version) throw new RecordRequestError(409)
      } else if ('edit' in operation) {
        const { row, name, outcome, color, key, insertion, rules: edited } = operation.edit
        // Omission preserves inaccessible rules. An explicit empty list clears a rule.
        const changed = (field: keyof ColumnRules) => JSON.stringify(edited?.[field] ?? []) !== JSON.stringify(rules.data?.[field] ?? [])
        const patch = configure && edited ? {
          ...schema.kanban?.entryRequired && changed('required') && { required: edited.required ?? [] },
          ...schema.kanban?.exitRequired && changed('exitRequired') && { exitRequired: edited.exitRequired ?? [] },
          ...schema.kanban?.entryConditions && changed('entry') && { entry: edited.entry ?? [] },
          ...schema.kanban?.exitConditions && changed('exit') && { exit: edited.exit ?? [] },
          ...schema.kanban?.entryAutomations && changed('entryAutomations') && { entryAutomations: edited.entryAutomations ?? [] },
          ...schema.kanban?.exitAutomations && changed('exitAutomations') && { exitAutomations: edited.exitAutomations ?? [] },
        } : undefined
        const columnRules = patch && Object.keys(patch).length ? patch : undefined
        const values = { name: name.trim(), ...(!row || stageOutcome(row) !== outcome) && { outcome },
          ...color && color !== row?.values.color && { color } }
        if (row) await request(path + '/' + row.id, {
          method: 'PATCH', csrfToken, body: { version: row.version, values, columnRules }, idempotencyKey: key,
        })
        else {
          if (!insertion || insertion.boardId !== current) throw new RecordRequestError(409)
          const { position, board, neighbors } = insertion
          // The board connects the neighbors to the new stage. An empty
          // patch checks its version without modifying the board itself.
          const related = board && [
            { object: 'TaskBoard', id: board.id, version: board.version, values: {} },
            ...neighbors.map(change => ({ object: 'TaskStage', ...change })),
          ]
          const saved = recordRow.parse(await request(path, { method: 'POST', csrfToken, idempotencyKey: key,
            body: { values: { ...values, position, boardId: current }, related, columnRules } }))
          insertion.inserted?.(saved.id)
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
  const canCreate = current && grant?.includes('create') && grant.includes('relate') && model.data && query.isSuccess &&
    ['name', 'board', 'outcome', 'position'].every(name => editableTaskField(model.data!, name, true))
  const rank = insertionRanks(rows, records, order.canMove)
  function placement(index: number): Insertion | undefined {
    const next = canCreate ? rank(index) : undefined
    // A connected record command accepts 127 related nodes including the
    // board. Inserting into an existing gap needs no board update grant.
    if (!current || !next || typeof next === 'string' || next.neighbors.length > 126 || next.neighbors.length && !writableBoard) return
    return { ...next, boardId: current, board: next.neighbors.length ? writableBoard : undefined }
  }
  function start(insertion: Insertion) {
    change.reset()
    setDraft({ name: '', outcome: 'open', key: crypto.randomUUID(), insertion })
  }
  const append = placement(rows.length)
  const createLabel = custom ? b('addColumn') : b('customColumns')
  const busy = change.isPending
  function menu(index: number, occupied: boolean, inserted?: (side: ColumnSide, key: string) => void) {
    const items: ActionMenuEntry[] = []
    const row = rows[index]
    if (!row) {
      if (append) items.push({ id: 'add', label: createLabel, icon: <IconPlus size={16} />, onClick: () => start(append) })
      return items
    }
    const rights = grants.get(row.id)
    if (rights?.version === row.version && rights.actions.includes('update') && model.data && ['name', 'outcome'].every(key =>
      editableTaskField(model.data!, key, false) && row.ruleStates?.[key]?.visible !== false && row.ruleStates?.[key]?.editable !== false)) {
      items.push({ id: 'edit', label: b('columnSettings'), icon: <IconSettings size={16} />, onClick: () => {
        change.reset()
        setDraft({ row, occupied, name: String(row.values.name ?? ''), outcome: row.values.outcome === 'in_progress' ? 'open' :
          String(row.values.outcome ?? 'open'), key: crypto.randomUUID() })
      } })
    }
    if (canCreate) {
      const positions = { left: placement(index), right: placement(index + 1) }
      items.push(...insertColumnCommands(b, side => {
        const next = positions[side]
        if (next) start({ ...next, inserted: key => inserted?.(side, key) })
      }, side => !!positions[side]))
    }
    if (rights?.version === row.version && rights.actions.includes('delete')) items.push({
      id: 'delete', label: b('deleteColumn'), tone: 'danger', icon: <IconTrash size={16} />, disabled: occupied,
      onClick: () => { change.reset(); ask(row) },
    })
    if (rights?.version === row.version && rights.actions.includes('update') && schema.kanban?.manage &&
      schema.kanban.transitions && choices.size > 1) items.push({
      id: 'transitions', content: <TaskTransitions dark={dark} schema={schema} current={current} row={row} choices={choices}
        save={disabledTargets => change.mutate({ row, disabledTargets })} />,
    })
    return items
  }
  const error = change.error ?? rules.error ?? model.error ?? rights.find(page => page.isError)?.error
  const title = draft?.row ? b('columnSettings') : createLabel
  const colorAllowed = model.data && editableTaskField(model.data, 'color', !draft?.row) &&
    draft?.row?.ruleStates?.color?.visible !== false && draft?.row?.ruleStates?.color?.editable !== false
  const message = error && <Alert dark={dark} tone="error" title={error instanceof RecordRequestError &&
    error.issues.some(issue => issue.code === 'task_stage') ? b('columnInUse') : problem(error)} />
  const dirty = !!draft && (draft.name !== (stage?.values.name ?? '') || draft.outcome !== (stage ? stageOutcome(stage) : 'open') ||
    !!draft.rules || !!draft.color)
  const disabled = !ready || busy || !draft?.name.trim()
  function save() {
    if (draft && !disabled) change.mutate({ edit: draft })
  }
  const controls = <>
    {append && <ButtonControl label={createLabel} appearance={action} leading={<IconPlus />} disabled={busy} onClick={() => start(append)} />}
    {!draft && message}
    {draft && <SettingsDialog title={title} dark={dark} onClose={() => setDraft(undefined)} dirty={dirty} busy={busy}
      onSubmit={save} onSave={save} saveDisabled={disabled} actions={<>
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={busy} onClick={() => setDraft(undefined)} />
        <ButtonControl label={t('apply')} appearance={primary} type="submit" disabled={disabled} />
      </>}>
        {!custom && <p className="text-sm text-muted">{b('firstColumn')}</p>}
        <div className="flex items-end gap-2">
          {colorAllowed && <ColorIconField only="color" marker="dot" label={b('columnColor')} dark={dark} disabled={busy}
            color={draft.color ?? (draft.row && choices.get(draft.row.id)?.color)}
            onChange={({ color }) => setDraft({ ...draft, color, key: crypto.randomUUID() })} />}
          <TextEntry dark={dark} label={b('columnName')} value={draft.name} disabled={busy}
            change={name => setDraft({ ...draft, name, key: crypto.randomUUID() })} />
        </div>
        <Choice dark={dark} label={b('taskAction')} value={draft.outcome} disabled={busy || draft.occupied}
          items={outcomes} display={key => i18n._('tasks.stage.' + key)}
          change={outcome => setDraft({ ...draft, outcome, key: crypto.randomUUID() })} />
        {draft.occupied && <p className="text-sm text-muted">{b('columnInUse')}</p>}
        {configure && ready && <ColumnConditions schema={taskFieldSchema(schema, context)} taskList={context.listId}
          dark={dark} csrfToken={csrfToken} value={draft.rules ?? rules.data ?? {}}
          change={rules => { if (!busy) setDraft({ ...draft, rules, key: crypto.randomUUID() }) }} />}
        {message}
    </SettingsDialog>}
    {removing && <MessageDialog open dark={dark} tone="error" title={b('confirmDeleteColumn')}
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
