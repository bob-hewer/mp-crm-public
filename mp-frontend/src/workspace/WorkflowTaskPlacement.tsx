import { useState } from 'react'
import { SelectControl } from '../ui/ChoiceControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { options as fieldOptions, type FieldInfo } from './schema'
import { useTaskStages } from './task-stages'
import { BindingField, useWorkflowLabels } from './WorkflowFields'
import { WorkflowTargets } from './WorkflowTargets'
import { taskBoardFilter, type Binding, type Command } from './workflow-model'

export const taskPlacementFields = ['boardId', 'listId', 'taskTypeId', 'status', 'stageId']

type Values = NonNullable<Command['values']>

export function WorkflowTaskPlacement({ dark, csrfToken, fields, values, change }: {
  dark: boolean; csrfToken: string; fields: Record<string, FieldInfo>; values: Values; change: (values: Values) => void
}) {
  const { w, problem, t } = useWorkflowLabels(dark)
  const board = values.boardId
  const backlog = board && 'json' in board && board.json === 'null'
  const boardId = board && 'literal' in board && board.literal || undefined
  const filter = taskBoardFilter(backlog ? null : boardId)
  const columns = useTaskStages(fields.stageId ? boardId : undefined, csrfToken)
  const [custom, preferCustom] = useState(false)
  const fixed = !!boardId && !!fields.stageId
  const dynamic = !!fields.stageId && !backlog && !boardId
  const useColumn = fixed ? !!columns.data?.length : dynamic && (!!values.stageId || !values.status && custom)
  function set(key: string, value?: Binding) {
    const next = { ...values }
    if (key === 'boardId') {
      preferCustom(false)
      if (value && 'json' in value && value.json === 'null') delete next.stageId
      for (const name of ['stageId', 'status', 'listId', 'taskTypeId']) {
        const dependent = next[name]
        if (dependent && 'literal' in dependent) delete next[name]
      }
    }
    if (key === 'status') delete next.stageId
    if (key === 'stageId') delete next.status
    if (!value || 'literal' in value && !value.literal) delete next[key]
    else next[key] = value
    change(next)
  }
  function target(attr: string, object: string, label: string) {
    const value = values[attr]
    return <BindingField dark={dark} label={label} kind="uuid" value={value} change={next => set(attr, next)}
      literal={control => <WorkflowTargets control={control} dark={dark} csrfToken={csrfToken} object={object}
        filter={attr === 'listId' || attr === 'taskTypeId' ? filter : undefined} disabled={false} multiple={false}
        value={value && 'literal' in value ? value.literal : undefined} change={([id]) => set(attr, id ? { literal: id } : undefined)} />} />
  }
  const stages = useColumn ? (columns.data ?? []).map(row => ({
    key: row.id, label: row.ruleStates?.name?.visible !== false && typeof row.values.name === 'string'
      ? row.values.name : w('valueUnavailable'),
  })) : fields.status ? fieldOptions(fields.status).filter(option => option.active) : []
  const stageKey = useColumn ? 'stageId' : 'status'
  const selected = values[stageKey]
  const current = selected && 'literal' in selected && selected.literal
  const labels = new Map(stages.map(stage => [stage.key, stage.label]))
  if (current && !labels.has(current)) labels.set(current, w('valueUnavailable'))
  return <>
    {fields.boardId && <>
      <Choice dark={dark} label={w('targetBoard')} items={['keepBoard', 'taskBoard', 'backlog']} display={w}
        value={backlog ? 'backlog' : board ? 'taskBoard' : 'keepBoard'}
        change={mode => {
          if (mode === 'taskBoard') change({ ...values, boardId: { literal: '' } })
          else set('boardId', mode === 'backlog' ? { json: 'null' } : undefined)
        }} />
      {board && !backlog && target('boardId', 'TaskBoard', w('taskBoard'))}
    </>}
    {fields.listId && target('listId', 'TaskList', w('targetList'))}
    {fields.taskTypeId && target('taskTypeId', 'TaskType', w('taskMoveType'))}
    {dynamic && fields.status && <Choice dark={dark} label={w('valueStageMode')} items={['valueDefaultStatus', 'valueBoardColumn']}
      display={w} value={useColumn ? 'valueBoardColumn' : 'valueDefaultStatus'} change={mode => {
        preferCustom(mode === 'valueBoardColumn')
        set(stageKey)
      }} />}
    {fixed && columns.isError ? <Alert dark={dark} tone="error" title={problem(columns.error)} /> :
      fixed && columns.isPending ? <span className="text-sm text-muted">{t('loading')}</span> :
      useColumn && dynamic ? target('stageId', 'TaskStage', w('valueBoardColumn')) :
      fields[stageKey] && <BindingField key={stageKey} dark={dark} label={w('targetStage')} kind={useColumn ? 'uuid' : 'text'}
        value={selected} change={next => set(stageKey, next)}
        literal={control => <SelectControl {...control} items={['$none', ...stages.map(option => option.key)]}
          itemLabels={{ ...Object.fromEntries(labels), $none: w('defaultStage') }}
          value={current || '$none'} emptyLabel={w('defaultStage')}
          onValueChange={key => set(stageKey, key && key !== '$none' ? { literal: key } : undefined)} />} />}
  </>
}
