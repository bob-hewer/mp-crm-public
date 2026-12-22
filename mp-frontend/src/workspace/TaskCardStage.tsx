import { z } from 'zod'
import type { RecordProjection, RecordValues } from '../records'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { useFieldDraft, useFieldSession, useRecordEditor } from '../ui/field-edit'
import { useFieldContent } from '../ui/field-presentation'
import { type Screen, useLabels } from './runtime'
import { fieldVisible } from './schema'
import { editableTaskField } from './task-model'
import { useTaskTransition } from './task-transition'
import { allowsTaskStatus } from './task-completion'
import { stageOutcome, useTaskStages } from './task-stages'

type Props = Screen & {
  caption?: string
  row: RecordProjection
  writable: boolean
  disabled?: boolean
  draft: boolean
  onChange?: (values: RecordValues) => void
}

function columnName(value: unknown) {
  return typeof value === 'string' && !z.regexes.guid.test(value) ? value : undefined
}

type ChoiceProps = {
  stageId?: string; choose: (stageId: string) => void
  control: FieldControl; labels: Record<string, string>; placeholder?: string; empty: string
}

function DraftStageChoice({ row, ...props }: ChoiceProps & { row: RecordProjection }) {
  const [stageId, change] = useFieldDraft(props.stageId, undefined,
    saved => typeof saved.values.stageId === 'string' ? saved.values.stageId : undefined, undefined, {
      field: 'stage', local: { row, onChange: next => { if (next) props.choose(next) } },
    })
  return <StageChoice {...props} stageId={stageId} choose={change} />
}

function StageChoice({ control, stageId, choose, labels, placeholder, empty }: ChoiceProps) {
  const session = useFieldSession()
  // Keep the readable relation label while columns load, without turning a
  // missing or inaccessible column into an option on the selected board.
  const value = stageId && Object.hasOwn(labels, stageId) ? stageId : null
  useFieldContent({ filled: !!value || !!placeholder })
  return <SelectControl {...control} items={Object.keys(labels)} itemLabels={labels} value={value}
    placeholder={placeholder} emptyLabel={empty} onValueChange={next => {
      if (control.disabled || !next || !Object.hasOwn(labels, next) || next === stageId) return
      choose(next)
      session?.finish(true)
    }} />
}

export function TaskCardStage({ schema, row, caption, dark, csrfToken, writable, disabled, draft, onChange }: Props) {
  const { i18n, t, problem } = useLabels(dark)
  const editor = useRecordEditor()
  const field = schema.fields.stage
  const rules = row.ruleStates?.stage
  const visible = field && fieldVisible(field, draft ? 'create' : 'compact') && rules?.visible !== false
  const boardId = row.ruleStates?.board?.visible !== false && typeof row.values.boardId === 'string' ? row.values.boardId : undefined
  const editable = visible && writable && rules?.editable !== false && editableTaskField(schema, 'stage', draft) &&
    (draft ? !!onChange : !!editor && fieldVisible(field, 'inlineEditable'))
  const columns = useTaskStages(editable ? boardId : undefined, csrfToken)
  const stages = (columns.data ?? []).filter(column => !column.values.boardId || column.values.boardId === boardId)
  const status = row.values.status === 'in_progress' ? 'open' : row.values.status
  const selected = typeof row.values.stageId === 'string' ? row.values.stageId :
    !draft && row.values.stageId === null && row.ruleStates?.status?.visible !== false && typeof status === 'string'
      ? stages.find(stage => stageOutcome(stage) === status)?.id : undefined
  function permitted(column: typeof stages[number]) {
    const target = stageOutcome(column)
    return draft || column.id === selected || !target || allowsTaskStatus(schema, row, target, true)
  }
  const transition = useTaskTransition({
    dark, schema, csrfToken, track: editor?.track, conflict: editor?.failure,
    allowed: (change, target) => !!editable && !editor?.paused && change.id === editor?.snapshot?.id &&
      change.version === editor.snapshot.version && (!('outcome' in change.values) ||
        editableTaskField(schema, 'outcome', false) && (target.inputs?.includes('outcome') || row.ruleStates?.outcome?.editable !== false &&
        row.ruleStates?.outcome?.visible !== false)) &&
      stages.some(column => column.id === change.values.stageId && stageOutcome(column) === target.status && permitted(column)),
    saved: saved => {
      editor?.save.observeVersion(saved.version)
      editor?.diagnostics(saved)
    },
  })
  if (!visible) return null
  const labels: Record<string, string> = {}
  for (const column of stages) {
    if (!permitted(column)) continue
    const name = column.ruleStates?.name?.visible === false ? undefined : columnName(column.values.name)
    labels[column.id] = name || i18n._('board.columnUnavailable')
  }
  function choose(stageId: string) {
    if (draft) return onChange?.({ stageId })
    const task = editor?.snapshot
    const target = stages.find(column => column.id === stageId)
    if (!task || !target) return
    transition.submit({ row: task, status: stageOutcome(target),
      changes: [{ id: task.id, version: task.version, values: { stageId } }] })
  }
  // Keep the selection until the live card catches up with the committed version.
  const change = transition.proposed ?? transition.confirmed
  const next = change?.row.id === row.id && change.row.version === editor?.snapshot?.version && change.row.values.boardId === boardId
    ? change.changes.find(item => item.id === row.id)?.values.stageId : undefined
  const shown = typeof next === 'string' && Object.hasOwn(labels, next) ? next : selected
  const locked = transition.busy || transition.pending.has(row.id) || !editable || disabled || editor?.paused || !boardId || !columns.isSuccess || !Object.keys(labels).length
  return <>
    <CrmField dark={dark} label={caption ?? i18n._('tasks.cardStage')} fieldType="enum" disabled={locked}
      required={rules?.required} issue={columns.isError ? problem(columns.error) : undefined}>
      {control => {
        const choice = { control, choose, labels, stageId: shown, empty: t('empty'),
          placeholder: boardId ? columnName(row.values.stageName) : undefined }
        return draft ? <DraftStageChoice {...choice} row={row} /> : <StageChoice {...choice} />
      }}
    </CrmField>
    {transition.feedback}
  </>
}
