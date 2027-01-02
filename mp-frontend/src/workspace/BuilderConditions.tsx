import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import type { Settings } from './builder-model'
import { Filter, FilterTags } from './Filter'
import { terms } from './filter-model'
import { usePipelineLabels } from './pipeline-labels'
import type { Schema } from './schema'

export function Conditions({ dark, schema, sourceSchema, taskColumn, csrfToken, label, value = [], change, tagEditingOnly }: {
  tagEditingOnly?: boolean
  taskColumn?: { listId?: string }
  dark: boolean; schema?: Schema; sourceSchema?: Schema; csrfToken: string
  label: string; value: Settings[] | undefined; change: (value: Settings[] | undefined) => void
}) {
  const { t, action } = usePipelineLabels(dark)
  const [index, edit] = useState<number>()
  function apply(position: number, condition?: object) {
    const next = value.slice()
    if (condition) next[position] = z.record(z.string(), z.json()).parse(condition)
    else next.splice(position, 1)
    change(next.length ? next : undefined)
    edit(undefined)
  }
  return <section className="grid min-w-0 gap-1">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">{label}</h3>
      <ButtonControl label={t('addCondition')} appearance={action} leading={<IconPlus />}
        disabled={!schema || value.length >= 100} onClick={() => edit(value.length)} />
    </div>
    {value.map((rule, i) => <div key={i} className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        {schema ? <FilterTags taskRelations={!!taskColumn} dark={dark} schema={schema} sourceSchema={sourceSchema} value={rule} active={[]} favorites={[]}
          edit={() => edit(i)} change={({ filter }) => apply(i, filter)} /> : <span>{label} · {i + 1}</span>}
      </div>
      {!tagEditingOnly && <ButtonControl label={t('editCondition')} appearance={action} disabled={!schema} onClick={() => edit(i)} />}
      {(!schema || terms(rule).length > 1) && <ButtonControl label={t('remove')} appearance={{ ...action, tone: 'danger' }} iconOnly
        leading={<IconTrash />} onClick={() => apply(i)} />}
    </div>)}
    {index !== undefined && schema && <Filter taskColumn={taskColumn} dark={dark} schema={schema} sourceSchema={sourceSchema} csrfToken={csrfToken} value={value[index]}
      onClose={() => edit(undefined)} onApply={condition => apply(index, condition)} />}
  </section>
}
