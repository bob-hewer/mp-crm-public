import { IconArrowDown, IconArrowUp, IconPlus, IconTrash } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Conditions } from './BuilderConditions'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { optionRecord } from './BuilderOptions'
import { declaredMembers } from './BuilderParameters'
import {
  objectValue, setting, withSetting, type FieldSummary, type Settings,
} from './builder-model'
import { label as fieldLabel, relationCreationAllowed } from './schema'
import { schemaQuery, useSubject } from './runtime'

type Context = { dark: boolean; csrfToken: string; object: string }
type Props = Context & {
  field: FieldSummary; settings: Settings; update: (next: Settings) => void; targets?: string[]
  optionValues?: Settings[string][]
}

const conditions = z.record(z.string(), z.json()).array()
const optionRules = z.object({
  input: z.enum(['current', 'persisted']).optional(), conditions, optionKeys: z.string().array(),
}).array()

export function Predicate({ object, owner, dark, csrfToken, label, value, change, editability }: Context & {
  owner?: string; editability?: boolean
  label: string; value?: Settings[string]; change: (next?: Settings[]) => void
}) {
  const subject = useSubject()
  const { b, action, t, problem, i18n } = useBuilderLabels(dark)
  const result = useQuery(schemaQuery(subject, object, i18n.locale))
  const schema = editability && result.data ? { ...result.data, fields: { ...result.data.fields,
    $persisted: { type: 'boolean', settings: { label: b('persisted') }, multiple: false, create: false, update: false,
      attributes: [{ key: '$persisted', role: 'value', kind: 'boolean', sortable: false, operators: ['eq', 'ne'] }] },
  } } : result.data
  const source = useQuery({ ...schemaQuery(subject, owner ?? '', i18n.locale), enabled: !!owner })
  const failed = result.isError ? result : source.isError ? source : undefined
  const nodes = conditions.optional().parse(value) ?? []
  const link = owner && nodes.find(node => node.op === 'matchesAllLinks')
  const terms = nodes.filter(node => node !== link)
  const sourcePath = link && objectValue(link.value).source
  const path = typeof sourcePath === 'string' ? sourcePath : ''
  const candidate = link && typeof link.field === 'string' ? link.field : '$self'
  function match(source: string, field: string) {
    if (!source) change(terms.length ? terms : undefined)
    else change([...terms, { op: 'matchesAllLinks', field, value: { source } }])
  }
  return <>
    <Conditions dark={dark} csrfToken={csrfToken} schema={owner && !source.data ? undefined : schema}
      sourceSchema={source.data} label={label} value={terms}
      change={next => change(link ? [...next ?? [], link] : next)} />
    {owner && <div className="grid gap-2">
      <LinkPath dark={dark} object={owner} path={path} allowMany change={key => match(key, candidate)} />
      {path && <LinkPath dark={dark} object={object} path={candidate === '$self' ? '' : candidate}
        candidate change={key => match(path, key || '$self')} />}
    </div>}
    {failed && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="warning" title={problem(failed.error)} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => void failed.refetch()} />
    </div>}
  </>
}

// Each hop uses its own published schema. Changing an earlier link
// drops the obsolete suffix without touching other conditions or targets.
function LinkPath({ dark, object, path, change, depth = 0, allowMany, candidate }: {
  dark: boolean; object: string; path: string; change: (key: string) => void
  depth?: number; allowMany?: boolean; candidate?: boolean
}) {
  const { b, i18n, problem, action, t } = useBuilderLabels(dark)
  const schema = useQuery(schemaQuery(useSubject(), object, i18n.locale))
  const [key, ...rest] = path.split('.')
  const options = Object.entries(schema.data?.fields ?? {}).filter(([, field]) =>
    field.targets?.length === 1 && (field.relation === 'one' || allowMany && field.relation === 'many') &&
    field.attributes.some(attr => attr.operators?.includes('has')))
  const selected = options.find(([id]) => id === key)?.[1]
  const next = selected?.targets?.[0]
  if (schema.isError) return <>
    <Alert dark={dark} tone="warning" title={problem(schema.error)} />
    <ButtonControl label={t('reload')} appearance={action} onClick={() => void schema.refetch()} />
  </>
  if (schema.data && depth >= schema.data.maxHops || !options.length && !key) return null
  const empty = b(depth ? 'stopPath' : candidate ? 'candidateSelf' : 'noLinkMatch')
  const labels = Object.fromEntries(options.map(([id, field]) => [id, fieldLabel(id, field)]))
  return <>
    <Choice dark={dark} label={depth ? object : b(candidate ? 'candidateLink' : 'sourceLink')}
      description={!depth && !candidate ? b('linkMatchHint') : undefined}
      items={['$end', ...Object.keys(labels)]} value={key || '$end'}
      display={id => id === '$end' ? empty : labels[id] ?? id}
      change={id => change(id === '$end' ? '' : id)} />
    {next && depth + 1 < (schema.data?.maxHops ?? 0) &&
      <LinkPath dark={dark} object={next} path={rest.join('.')} depth={depth + 1}
        allowMany={allowMany && !selected?.multiple} candidate={candidate}
        change={suffix => change(suffix ? key + '.' + suffix : key)} />}
  </>
}

export function CreationRule({ dark, csrfToken, object, field, settings, update }: Props) {
  const { b } = useBuilderLabels(dark)
  const property = setting(field, 'allowCreateRelation')
  const allowed = relationCreationAllowed(settings.allowCreateRelation ?? property?.value)
  return <>
    {property?.editable && <Toggle dark={dark} label={b('allowCreate')} checked={allowed}
      change={allowCreateRelation => update({ ...settings, allowCreateRelation })} />}
    {setting(field, 'toggleCreateWhen')?.editable &&
      <Predicate dark={dark} csrfToken={csrfToken} object={object}
        label={b(allowed ? 'preventCreateWhen' : 'allowCreateWhen')} value={settings.toggleCreateWhen}
        change={value => update(withSetting(settings, 'toggleCreateWhen', value))} />}
  </>
}

export function BuilderRules(props: Props) {
  const { dark, csrfToken, object, targets = [], settings, update, field } = props
  const { b, action } = useBuilderLabels(dark)
  const [expanded, show] = useState(false)
  const members = setting(field, 'rules')?.editable ? declaredMembers(field, 'rules') : {}
  const editable = (key: string) => Object.hasOwn(members, key) || setting(field, 'rules/' + key)?.editable === true
  const canValidate = (key: string) => editable('validation') || editable('validation/' + key)
  const validationKeys = ['message', 'relatedObject', 'invalidWhen', 'onEnter']
  const filters = targets.filter(target => setting(field, 'filters')?.editable || setting(field, 'filters/' + target)?.editable)
  const options = setting(field, 'optionRules')?.editable
  if (!filters.length && !options && !['visible', 'required', 'editable'].some(editable) && !validationKeys.some(canValidate)) return null
  const context = { dark, csrfToken, object }
  const base = (key: string) => settings[key] ?? setting(field, key)?.value
  const editing = base('editability')
  const automatic = objectValue(base('formula')).enabled === true
  const outcome = (key: string) => {
    if (key === 'visible' && base('visible') === false) return 'shown'
    if (key === 'required' && base('required')) return 'optional'
    if (key === 'editable' && editing === 'read_only') return 'writable'
    return key
  }
  const rules = objectValue(settings.rules)
  const validation = objectValue(rules.validation)
  const message = String(validation.message ?? setting(field, 'rules/validation/message')?.value ?? '')
  const related = typeof validation.relatedObject === 'string' ? validation.relatedObject : undefined
  const write = (key: string, value: Settings) => update(withSetting(settings, key, Object.keys(value).length ? value : undefined))
  const rule = (key: string, value?: Settings[string]) => write('rules', withSetting(rules, key, value))
  const validate = (key: string, value?: Settings[string]) => {
    const next = withSetting(validation, key, value)
    if (!next.relatedObject && canValidate('onEnter')) delete next.onEnter
    rule('validation', Object.keys(next).length ? next : undefined)
  }
  return <section className="grid min-w-0 gap-4">
    <div><ButtonControl label={b('fieldRules')} appearance={action} onClick={() => show(!expanded)} /></div>
    {expanded && <>
      {['visible', 'required', 'editable'].filter(key => editable(key) && !(key === 'editable' && automatic)).map(key =>
        <div key={key} className="grid gap-1">
          <Predicate {...context} editability={key === 'editable'} label={b('rules.' + outcome(key))}
            value={rules[key] ?? setting(field, 'rules/' + key)?.value} change={value => rule(key, value)} />
          {key === 'visible' && base('hidden') === true && <p>{b('rules.hiddenHint')}</p>}
          {key === 'editable' && editing === 'api_only' && <p>{b('rules.lockedHint')}</p>}
        </div>)}
      {validationKeys.some(canValidate) && <>
        {targets.length > 0 && canValidate('relatedObject') && <Choice dark={dark} label={b('relatedObject')} items={['$owner', ...targets]}
          value={related ?? '$owner'} display={key => key === '$owner' ? b('currentRecord') : key}
          change={key => validate('relatedObject', key === '$owner' ? undefined : key)} />}
        {canValidate('invalidWhen') && <Predicate {...context} object={related ?? object} owner={related ? object : undefined} label={b('invalidWhen')}
          value={validation.invalidWhen ?? setting(field, 'rules/validation/invalidWhen')?.value}
          change={value => validate('invalidWhen', value)} />}
        {related && canValidate('onEnter') && <Predicate {...context} label={b('onEnter')} value={validation.onEnter} change={value => validate('onEnter', value)} />}
        {(rules.validation || setting(field, 'rules/validation/message')?.editable) && <div className="flex items-end gap-2">
          {canValidate('message') && <TextEntry dark={dark} label={b('validationMessage')} value={message}
            change={v => validate('message', v)} issue={editable('validation') && !validation.invalidWhen || !message.trim() ||
              Array.from(message).length > 512 ? b('incompleteValidation') : undefined} />}
          {editable('validation') && <ButtonControl label={b('removeValidation')} appearance={{ ...action, tone: 'danger' }} leading={<IconTrash />} onClick={() => rule('validation')} />}
        </div>}
      </>}
      {filters.map(target => <Predicate {...context} key={target} object={target} owner={object}
        label={b('candidateFilters') + ' · ' + target} value={objectValue(settings.filters)[target] ?? setting(field, 'filters/' + target)?.value}
        change={next => write('filters', withSetting(objectValue(settings.filters), target, next))} />)}
      {options && <Options {...props} />}
    </>}
  </section>
}

function Options({ dark, object, optionValues, settings, update, csrfToken }: Props) {
  const { b, action } = useBuilderLabels(dark)
  const items = optionValues ?? settings.options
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
          <ButtonControl label={b('removeValue') + id} appearance={{ ...action, tone: 'danger' }} iconOnly leading={<IconTrash />}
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
