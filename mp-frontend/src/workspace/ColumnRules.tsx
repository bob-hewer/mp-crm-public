import { z } from 'zod'
import { Conditions } from './BuilderConditions'
import { ColumnProcesses, Multiple } from './ColumnProcesses'
import { columnAutomations } from './workflow-model'
import { usePipelineLabels } from './pipeline-labels'
import { label, type Schema } from './schema'

const fields = z.string().array().optional()
const conditions = z.array(z.record(z.string(), z.json())).optional()
export const columnRules = z.object({
  required: fields, exitRequired: fields,
  entry: conditions, exit: conditions, entryAutomations: columnAutomations, exitAutomations: columnAutomations, disabledTargets: z.string().array().optional(),
})
export type ColumnRules = z.infer<typeof columnRules>

export function canConfigureColumns(schema: Schema) {
  return canEditColumnRules(schema) || !!(schema.kanban?.manage && schema.kanban.transitions)
}

export function canEditColumnRules(schema: Schema) {
  const policy = schema.kanban
  return !!policy?.manage && !!(policy.entryRequired || policy.exitRequired ||
    policy.entryConditions || policy.exitConditions || policy.entryAutomations || policy.exitAutomations)
}

export function ColumnConditions({ dark, csrfToken, schema, taskList, value, change, names }: {
  dark: boolean; csrfToken: string; schema?: Schema; taskList?: string; names?: Record<string, string>; value: ColumnRules; change: (value: ColumnRules) => void
}) {
  const { t } = usePipelineLabels(dark)
  const policy = schema?.kanban
  const available = names ?? Object.fromEntries(Object.entries(schema?.fields ?? {}).filter(([, field]) =>
    field.update && field.type !== 'result').map(([key, field]) => [key, label(key, field)]))
  return <>{(['required', 'exitRequired'] as const).map(key =>
    (key === 'required' ? policy?.entryRequired ?? (!!schema && !!names) : policy?.exitRequired) &&
    <Multiple key={key} dark={dark} label={t(key === 'required' ? 'entryRequired' : key)} names={available} limit={200}
      value={value[key]} change={items => change({ ...value, [key]: items })} />)}
    {(['entry', 'exit'] as const).map(key =>
    (key === 'entry' ? policy?.entryConditions ?? true : policy?.exitConditions) &&
    <Conditions dark={dark} schema={schema} csrfToken={csrfToken} key={key} label={t(key)} value={value[key]}
      taskColumn={schema?.object === 'Task' ? { listId: taskList } : undefined}
      change={conditions => change({ ...value, [key]: conditions })} />)}
    {schema && (policy?.entryAutomations || policy?.exitAutomations) && <ColumnProcesses dark={dark} object={schema.object}
      entry={!!policy.entryAutomations} exit={!!policy.exitAutomations} value={value} change={change} />}
  </>
}
