import { z } from 'zod'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Conditions } from './BuilderConditions'
import { usePipelineLabels } from './pipeline-labels'
import { label, type Schema } from './schema'

export function Multiple({ dark, label, value = [], names, change, limit, placeholder }: {
  dark: boolean; label: string; value?: string[]; names: Record<string, string>; change: (next?: string[]) => void
  limit: number; placeholder?: string
}) {
  const { t } = usePipelineLabels(dark)
  const keys = new Set([...Object.keys(names), ...value])
  return <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} items={[...keys]} itemLabels={names} value={value}
      width="full" placeholder={placeholder} removeLabel={t('remove')} emptyLabel={t('none')}
      onValueChange={items => { if (items.length <= limit) change(items.length ? items : undefined) }} />}
  </CrmField>
}

const fields = z.string().array().optional()
const conditions = z.array(z.record(z.string(), z.json())).optional()
export const columnRules = z.object({ required: fields, exitRequired: fields, entry: conditions, exit: conditions, disabledTargets: z.string().array().optional() })
export type ColumnRules = z.infer<typeof columnRules>

export function canConfigureColumns(schema: Schema) {
  const policy = schema.kanban
  return !!policy?.manage && !!(policy.entryConditions || policy.exitConditions || policy.entryRequired || policy.exitRequired || policy.transitions)
}

export function ColumnConditions({ dark, csrfToken, schema, value, change, names }: {
  dark: boolean; csrfToken: string; schema?: Schema; names?: Record<string, string>; value: ColumnRules; change: (value: ColumnRules) => void
}) {
  const { t } = usePipelineLabels(dark)
  const policy = schema?.kanban
  const available = names ?? Object.fromEntries(Object.entries(schema?.fields ?? {}).filter(([, field]) =>
    field.update && field.type !== 'result').map(([key, field]) => [key, label(key, field)]))
  return <>{(['required', 'exitRequired'] as const).map(key =>
    (key === 'required' ? policy?.entryRequired ?? !!names : policy?.exitRequired) &&
    <Multiple key={key} dark={dark} label={t(key === 'required' ? 'entryRequired' : key)} names={available} limit={200}
      value={value[key]} change={items => change({ ...value, [key]: items })} />)}
    {(['entry', 'exit'] as const).map(key =>
    (key === 'entry' ? policy?.entryConditions ?? true : policy?.exitConditions) &&
    <Conditions dark={dark} schema={schema} csrfToken={csrfToken} key={key} label={t(key)} value={value[key]}
      change={conditions => change({ ...value, [key]: conditions })} />)}</>
}
