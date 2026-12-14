import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import type { Settings } from './builder-model'
import { Filter } from './Filter'
import { usePipelineLabels } from './pipeline-labels'
import type { Schema } from './schema'

export function Conditions({ dark, schema, csrfToken, label, value = [], change }: {
  dark: boolean; schema?: Schema; csrfToken: string
  label: string; value: Settings[] | undefined; change: (value: Settings[] | undefined) => void
}) {
  const { t, action } = usePipelineLabels(dark)
  const [index, edit] = useState<number>()
  return <section className="grid min-w-0 gap-1">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">{label}</h3>
      <ButtonControl label={t('addCondition')} appearance={action} leading={<IconPlus />}
        disabled={!schema || value.length >= 100} onClick={() => edit(value.length)} />
    </div>
    {value.map((rule, i) => <div key={i} className="flex items-center gap-2">
      <code className="min-w-0 flex-1 wrap-anywhere text-xs">{JSON.stringify(rule)}</code>
      <ButtonControl label={t('editCondition')} appearance={action} disabled={!schema} onClick={() => edit(i)} />
      <ButtonControl label={t('remove')} appearance={action} iconOnly leading={<IconTrash />}
        onClick={() => change(value.length === 1 ? undefined : value.filter((_, n) => n !== i))} />
    </div>)}
    {index !== undefined && schema && <Filter dark={dark} schema={schema} csrfToken={csrfToken} value={value[index]}
      onClose={() => edit(undefined)} onApply={condition => {
        const next = value.slice()
        if (condition) next[index] = z.record(z.string(), z.json()).parse(condition)
        else next.splice(index, 1)
        change(next.length ? next : undefined)
        edit(undefined)
      }} />}
  </section>
}
