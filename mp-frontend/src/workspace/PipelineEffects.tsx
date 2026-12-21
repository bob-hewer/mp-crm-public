import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useRef, useState } from 'react'
import { z } from 'zod'
import type { RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { TextareaControl } from '../ui/ValueControls'
import { Choice } from './BuilderFields'
import { RecordScalar, scalarTypes } from './RecordScalar'
import type { PipelineProps } from './PipelineSettings'
import { userFields, type Effect, type Graph } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'
import type { FieldInfo, Schema } from './schema'

export type DraftEffect = { id: string; effect: Effect; issue?: string }

type Props = PipelineProps & {
  graph: Graph
  schema?: Schema
  names: Record<string, string>
  effects: DraftEffect[]
  change: (next: DraftEffect[]) => void
}

export function PipelineEffects({ dark, object, csrfToken, definition, graph, schema, names, effects, change }: Props) {
  const { t, action } = usePipelineLabels(dark)
  const users = userFields(definition)
  const fields = Object.keys(names).filter(key => key !== graph.field && key !== graph.selector && schema?.fields[key]?.update !== false &&
    definition.fields?.[key]?.settings?.editability !== 'read_only')
  const available = fields.filter(key => effects.every(draft => draft.effect.field !== key))
  return <section className="grid gap-2">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">{t('effects')}</h3>
      <ButtonControl label={t('addEffect')} appearance={action} leading={<IconPlus />}
        disabled={!available.length || effects.length >= 30}
        onClick={() => change([...effects, { id: crypto.randomUUID(), effect: { field: '', kind: 'set' } }])} />
    </div>
    {effects.map(({ id, effect, issue }, index) => {
      const field = schema?.fields[effect.field]
      const kinds: Effect['kind'][] = ['set', 'clear']
      if (definition.fields?.[effect.field]?.type === 'datetime') kinds.push('now')
      if (users.includes(effect.field)) kinds.push('actor')
      if (!kinds.includes(effect.kind)) kinds.push(effect.kind)
      const update = (next: Effect, error?: string) =>
        change(effects.map((item, i) => index === i ? { id, effect: next, issue: error } : item))
      const set = (value: Effect['value'], error?: string) => update({ ...effect, value }, error)
      return <div key={id} className="grid gap-2 rounded-lg border border-divider p-2">
        <div className="flex items-end gap-2">
          <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-2">
            <Choice dark={dark} label={t('target')} value={effect.field} display={key => names[key] ?? key}
              items={effect.field ? [effect.field, ...available] : available}
              change={key => { if (key !== effect.field) update({ field: key, kind: 'set' }) }} />
            <Choice dark={dark} label={t('action')} value={effect.kind} items={kinds} disabled={!effect.field}
              display={kind => t(kind as Effect['kind'])} change={kind => {
                const selected = kinds.find(item => item === kind)
                if (selected && selected !== effect.kind) update({ field: effect.field, kind: selected })
              }} />
          </div>
          <ButtonControl appearance={{ ...action, tone: 'danger' }} label={t('remove')} iconOnly leading={<IconTrash />}
            onClick={() => change(effects.filter(item => item.id !== id))} />
        </div>
        {effect.kind === 'set' && effect.field && <EffectValue key={effect.field} dark={dark} object={object} csrfToken={csrfToken}
          effect={effect} field={field} issue={issue} set={set} />}
      </div>
    })}
  </section>
}

function EffectValue({ effect, field, dark, object, csrfToken, set, issue }: Pick<Props, 'dark' | 'csrfToken' | 'object'> & {
  effect: Effect; field?: FieldInfo; issue?: string; set: (value: Effect['value'], error?: string) => void
}) {
  const { t } = usePipelineLabels(dark)
  const [json, edit] = useState(() => JSON.stringify(effect.value) ?? '')
  const error = useRef<string | undefined>(undefined)
  const kind = field?.component ?? field?.type
  if (field && kind && scalarTypes.has(kind) && field.attributes.some(attr => attr.role === 'value')) {
    const compound = field.attributes.length > 1
    const values: RecordValues = {}
    const value = effect.value
    for (const attr of field.attributes) {
      values[attr.key] = compound && value && !Array.isArray(value) && typeof value === 'object'
        ? value[attr.role] ?? null : value ?? null
    }
    const row = { object, id: '', values }
    return <CrmField dark={dark} standalone widthUnits="full" fieldType={kind} label={t('value')} issue={issue} required>
      {control => <RecordScalar control={control} field={field} name={effect.field} mode="admin" row={row}
        csrfToken={csrfToken} dark={dark} onInvalid={(_, issue) => { error.current = issue }} onChange={next => {
          const value = compound ? Object.fromEntries(field.attributes.map(attr => [attr.role, next[attr.key]]))
            : next[field.attributes[0].key]
          set(value, error.current ?? (Object.values(next).every(item => item == null) ? t('badValue') : undefined))
        }} />}
    </CrmField>
  }
  // Compound/custom field types use the exact effect wire value, including
  // attribute role keys. A malformed draft never enters the shared definition.
  return <CrmField dark={dark} standalone widthUnits="full" fieldType="long_text" label={t('json')} issue={issue} required>
    {control => <TextareaControl {...control} autoRows={5} value={json} onValueChange={text => {
      edit(text)
      let value
      try {
        value = z.json().parse(JSON.parse(text))
      } catch {
        value = undefined
      }
      set(value, value == null ? t('badValue') : undefined)
    }} />}
  </CrmField>
}
