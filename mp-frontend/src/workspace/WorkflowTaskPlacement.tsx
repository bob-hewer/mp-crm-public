import { SelectControl } from '../ui/ChoiceControls'
import { Choice } from './BuilderFields'
import { options as fieldOptions, type FieldInfo } from './schema'
import { BindingField, useWorkflowLabels } from './WorkflowFields'
import { WorkflowTargets } from './WorkflowTargets'
import { taskBoardFilter, type Binding, type Command } from './workflow-model'

export const taskPlacementFields = ['boardId', 'listId', 'taskTypeId', 'status']

type Values = NonNullable<Command['values']>

export function WorkflowTaskPlacement({ dark, csrfToken, fields, values, change }: {
  dark: boolean; csrfToken: string; fields: Record<string, FieldInfo>; values: Values; change: (values: Values) => void
}) {
  const { w, i18n } = useWorkflowLabels(dark)
  const board = values.boardId
  const backlog = board && 'json' in board && board.json === 'null'
  const filter = taskBoardFilter(backlog ? null : board && 'literal' in board && board.literal || undefined)
  const status = values.status
  function set(key: string, value?: Binding) {
    const next = { ...values }
    if (!value || 'literal' in value && !value.literal) delete next[key]
    else next[key] = value
    change(next)
  }
  function target(attr: string, object: string, label: string) {
    const value = values[attr]
    return <BindingField dark={dark} label={label} kind="uuid" value={value} change={next => set(attr, next)}
      literal={control => <WorkflowTargets control={control} dark={dark} csrfToken={csrfToken} object={object}
        filter={attr === 'boardId' ? undefined : filter} disabled={false} multiple={false}
        value={value && 'literal' in value ? value.literal : undefined} change={([id]) => set(attr, id ? { literal: id } : undefined)} />} />
  }
  const stages = fields.status ? fieldOptions(fields.status).filter(option => option.active) : []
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
    {fields.status && <BindingField dark={dark} label={w('targetStage')} kind="text" value={status} change={next => set('status', next)}
      literal={control => <SelectControl {...control} items={stages.map(option => option.key)}
        itemLabels={Object.fromEntries(stages.map(option => [option.key, i18n._('tasks.' + option.key)]))}
        value={status && 'literal' in status ? status.literal : null} emptyLabel={w('defaultStage')}
        onValueChange={key => set('status', key ? { literal: key } : undefined)} />} />}
  </>
}
