import { z } from 'zod'
import { Conditions } from './BuilderConditions'
import { ColumnProcesses } from './ColumnProcesses'
import { columnAutomations } from './workflow-model'
import { usePipelineLabels } from './pipeline-labels'
import type { Schema } from './schema'

const conditions = z.array(z.record(z.string(), z.json())).optional()
export const columnRules = z.object({
  entry: conditions, exit: conditions, entryAutomations: columnAutomations, exitAutomations: columnAutomations, disabledTargets: z.string().array().optional(),
})
export type ColumnRules = z.infer<typeof columnRules>

export function canConfigureColumns(schema: Schema) {
  const policy = schema.kanban
  return !!policy?.manage && !!(policy.entryConditions || policy.exitConditions || policy.entryAutomations || policy.exitAutomations || policy.transitions)
}

export function ColumnConditions({ dark, csrfToken, schema, taskList, value, change }: {
  dark: boolean; csrfToken: string; schema?: Schema; taskList?: string; value: ColumnRules; change: (value: ColumnRules) => void
}) {
  const { t } = usePipelineLabels(dark)
  const policy = schema?.kanban
  return <>{(['entry', 'exit'] as const).map(key =>
    (key === 'entry' ? policy?.entryConditions ?? true : policy?.exitConditions) &&
    <Conditions dark={dark} schema={schema} csrfToken={csrfToken} key={key} label={t(key)} value={value[key]}
      taskColumn={schema?.object === 'Task' ? { listId: taskList } : undefined}
      change={conditions => change({ ...value, [key]: conditions })} />)}
    {schema && (policy?.entryAutomations || policy?.exitAutomations) && <ColumnProcesses dark={dark} object={schema.object}
      entry={!!policy.entryAutomations} exit={!!policy.exitAutomations} value={value} change={change} />}
  </>
}
