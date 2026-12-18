import { z } from 'zod'
import type { RecordProjection, RecordValues } from '../records'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField, type FieldControl } from '../ui/CrmField'
import { useFieldDraft, useFieldSession, useRecordEditor } from '../ui/field-edit'
import { useFieldContent } from '../ui/field-presentation'
import { type Screen, useLabels } from './runtime'
import { fieldVisible } from './schema'
import { editableTaskField } from './task-model'
import { useTaskStages } from './task-stages'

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

function readStage(row: RecordProjection) {
  return typeof row.values.stageId === 'string' ? row.values.stageId : null
}

function StageChoice({ control, row, draft, onChange, labels, current, empty }: Pick<Props, 'row' | 'draft' | 'onChange'> & {
  control: FieldControl; labels: Record<string, string>; current?: string; empty: string
}) {
  const session = useFieldSession()
  const [stageId, change] = useFieldDraft(() => readStage(row), stageId => ({ stageId }), readStage, undefined, {
    field: 'stage', local: draft ? { row, onChange: stageId => onChange?.({ stageId }) } : undefined,
  })
  // Keep the readable relation label while columns load, without turning a
  // missing or inaccessible column into an option on the selected board.
  const value = stageId && Object.hasOwn(labels, stageId) ? stageId : null
  const placeholder = stageId === readStage(row) ? current : undefined
  useFieldContent({ filled: !!value || !!placeholder })
  return <SelectControl {...control} items={Object.keys(labels)} itemLabels={labels} value={value}
    placeholder={placeholder} emptyLabel={empty} onValueChange={next => {
      if (control.disabled || !next || !Object.hasOwn(labels, next) || next === stageId) return
      change(next)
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
  if (!visible) return null
  const labels: Record<string, string> = {}
  for (const column of columns.data ?? []) {
    if (column.values.boardId && column.values.boardId !== boardId) continue
    const name = column.ruleStates?.name?.visible === false ? undefined : columnName(column.values.name)
    labels[column.id] = name || i18n._('board.columnUnavailable')
  }
  const locked = !editable || disabled || editor?.paused || !boardId || !columns.isSuccess || !Object.keys(labels).length
  return <CrmField dark={dark} label={caption ?? i18n._('tasks.cardStage')} fieldType="enum" disabled={locked}
      required={rules?.required} issue={columns.isError ? problem(columns.error) : undefined}>
      {control => <StageChoice {...{ control, row, draft, onChange, labels }} empty={t('empty')}
        current={boardId ? columnName(row.values.stageName) : undefined} />}
    </CrmField>
}
