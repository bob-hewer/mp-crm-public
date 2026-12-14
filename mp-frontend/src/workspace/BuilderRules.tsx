import { IconArrowDown, IconArrowUp, IconPlus, IconTrash } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Conditions } from './BuilderConditions'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { optionRecord, sharedCatalogs } from './BuilderOptions'
import { declaredMembers } from './BuilderParameters'
import {
  objectValue, setting, withSetting, type Definition, type FieldSummary, type ObjectSummary, type Settings,
} from './builder-model'
import { quiet, useSubject } from './runtime'
import { recordSchema } from './schema'

type Context = { dark: boolean; csrfToken: string; object: string }
type Props = Context & {
  field: FieldSummary; settings: Settings; update: (next: Settings) => void; targets?: string[]
  objects: ObjectSummary[]; draft: Definition
}

const conditions = z.record(z.string(), z.json()).array()
const optionRules = z.object({
  input: z.enum(['current', 'persisted']).optional(), conditions, optionKeys: z.string().array(),
}).array()

function Predicate({ object, dark, csrfToken, label, value, change }: Context & {
  label: string; value?: Settings[string]; change: (next?: Settings[]) => void
}) {
  const subject = useSubject()
  const { action, t, problem } = useBuilderLabels(dark)
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'schema', subject, object],
    queryFn: async ({ signal }) => recordSchema.parse(await request('records/' + object + '/schema', { method: 'GET' }, signal)),
  })
  return <>
    <Conditions dark={dark} csrfToken={csrfToken} schema={result.data} label={label}
      value={conditions.optional().parse(value)} change={change} />
    {result.isError && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={problem(result.error)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void result.refetch()} />
    </div>}
  </>
}

export function BuilderRules(props: Props) {
  const { dark, csrfToken, object, targets = [], settings, update, field } = props
  const { b, action } = useBuilderLabels(dark)
  const [expanded, show] = useState(false)
  const members = setting(field, 'rules')?.editable ? declaredMembers(field, 'rules') : {}
  const filters = setting(field, 'filters')?.editable && targets.length > 0
  const options = setting(field, 'optionRules')?.editable
  if (!filters && !options && !Object.keys(members).length) return null
  const context = { dark, csrfToken, object }
  const rules = objectValue(settings.rules)
  const validation = objectValue(rules.validation)
  const related = typeof validation.relatedObject === 'string' ? validation.relatedObject : undefined
  const write = (key: string, value: Settings) => update(withSetting(settings, key, Object.keys(value).length ? value : undefined))
  const rule = (key: string, value?: Settings[string]) => write('rules', withSetting(rules, key, value))
  const validate = (key: string, value?: Settings[string]) => {
    const next = withSetting(validation, key, value)
    if (!next.relatedObject) delete next.onEnter
    rule('validation', Object.keys(next).length ? next : undefined)
  }
  return <section className="grid min-w-0 gap-4">
    <div><ButtonControl label={b('fieldRules')} appearance={action} onClick={() => show(!expanded)} /></div>
    {expanded && <>
      {['visible', 'required', 'editable'].filter(key => Object.hasOwn(members, key)).map(key =>
        <Predicate {...context} key={key} label={b('rules.' + key)} value={rules[key]} change={value => rule(key, value)} />)}
      {Object.hasOwn(members, 'validation') && <>
        {targets.length > 0 && <Choice dark={dark} label={b('relatedObject')} items={['$owner', ...targets]}
          value={related ?? '$owner'} display={key => key === '$owner' ? b('currentRecord') : key}
          change={key => validate('relatedObject', key === '$owner' ? undefined : key)} />}
        <Predicate {...context} object={related ?? object} label={b('invalidWhen')} value={validation.invalidWhen}
          change={value => validate('invalidWhen', value)} />
        {related && <Predicate {...context} label={b('onEnter')} value={validation.onEnter} change={value => validate('onEnter', value)} />}
        {rules.validation && <div className="flex items-end gap-2">
          <TextEntry dark={dark} label={b('validationMessage')} value={String(validation.message ?? '')}
            change={v => validate('message', v)} issue={!validation.invalidWhen || !String(validation.message ?? '').trim() ||
              Array.from(String(validation.message)).length > 512 ? b('incompleteValidation') : undefined} />
          <ButtonControl label={b('removeValidation')} appearance={action} leading={<IconTrash />} onClick={() => rule('validation')} />
        </div>}
      </>}
      {filters && targets.map(target => <Predicate {...context} key={target} object={target}
        label={b('candidateFilters') + ' · ' + target} value={objectValue(settings.filters)[target]}
        change={next => write('filters', withSetting(objectValue(settings.filters), target, next))} />)}
      {options && <Options {...props} />}
    </>}
  </section>
}

function Options({ dark, object, objects, settings, update, csrfToken, draft }: Props) {
  const { b, action } = useBuilderLabels(dark)
  const source = objectValue(settings.optionSource)
  const items = typeof source.catalogId === 'string' ? sharedCatalogs(objects, object, draft).values[source.catalogId] : settings.options
  const labels = Object.fromEntries((Array.isArray(items) ? items : []).flatMap(item => {
    const option = optionRecord(item)
    return option?.active ? [[option.key, option.label]] : []
  }))
  const rows = optionRules.parse(settings.optionRules ?? [])
  const save = (next: typeof rows) => update(withSetting(settings, 'optionRules', next.length ? next : undefined))
  function move(i: number, position: number) {
    const next = rows.slice()
    next.splice(position, 0, ...next.splice(i, 1))
    save(next)
  }
  return <>
    <p className="text-sm text-muted">{b('optionRulesHint')}</p>
    {rows.map((row, i) => {
      const edit = (patch: Partial<typeof row>) => save(rows.map((item, index) => i === index ? { ...row, ...patch } : item))
      const id = ' · ' + (i + 1)
      return <section key={i} className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="me-auto font-semibold">{b('optionRule') + id}</h3>
          <ButtonControl label={b('moveUp') + id} appearance={action} iconOnly leading={<IconArrowUp />}
            disabled={!i} onClick={() => move(i, i - 1)} />
          <ButtonControl label={b('moveDown') + id} appearance={action} iconOnly leading={<IconArrowDown />}
            disabled={i === rows.length - 1} onClick={() => move(i, i + 1)} />
          <ButtonControl label={b('removeValue') + id} appearance={action} iconOnly leading={<IconTrash />}
            onClick={() => save(rows.filter((_, n) => n !== i))} />
        </div>
        <Choice dark={dark} label={b('ruleInput')} value={row.input ?? 'current'} items={['current', 'persisted']}
          display={key => b('input.' + key)} change={v => edit({ input: v === 'persisted' ? 'persisted' : 'current' })} />
        <Predicate dark={dark} object={object} csrfToken={csrfToken} label={b('applyWhen')} value={row.conditions}
          change={next => edit({ conditions: next ?? [] })} />
        <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={b('permittedOptions')}>
          {control => <MultiChoiceControl {...control} items={[...new Set([...Object.keys(labels), ...row.optionKeys])]}
            itemLabels={labels} value={row.optionKeys} onValueChange={keys => { if (keys.length <= 500) edit({ optionKeys: keys }) }}
            emptyLabel={b('noDefault')} removeLabel={b('removeValue')} />}
        </CrmField>
      </section>
    })}
    <div><ButtonControl label={b('addRule')} appearance={action} disabled={rows.length >= 20} leading={<IconPlus />}
      onClick={() => save([...rows, { conditions: [], optionKeys: [] }])} /></div>
  </>
}
