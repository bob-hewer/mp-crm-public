import { useLingui } from '@lingui/react'
import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { createContext, useContext, useState } from 'react'
import { request } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { NumberControl, SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Choice } from './BuilderFields'
import { zones } from './preferences'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { label, objectKey, type CatalogItem } from './schema'
import { LaunchButton } from './WorkflowButton'
import { WorkflowIntegration } from './WorkflowIntegration'
import { buttonSchema, catalog, scopes, valueTypes, workflowKey, type Binding, type Definition, type Parameters, type WorkflowButton } from './workflow-model'

export function useWorkflowLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, w: (key: string) => ui.i18n._('workflows.' + key),
    action: { ...ui.action, size: 'md' } as const, primary: { ...ui.primary, size: 'md' } as const,
  }
}

export function describeStep(definition: Definition, key: string, w: (key: string) => string) {
  const step = Object.hasOwn(definition.nodes, key) && definition.nodes[key]
  return step ? w(step.kind) + ' · ' + key : key
}

export function useObjectFields(object: string) {
  const { i18n } = useLingui()
  const subject = useSubject()
  return useQuery({ ...schemaQuery(subject, object, i18n.locale), enabled: objectKey.safeParse(object).success })
}

type Props = { dark: boolean; label: string }
type Editable<T> = { value: T; change: (value: T) => void }

export function Entry({ value, change, multiline, ...props }: Props & Editable<string> & {
  issue?: string; disabled?: boolean; required?: boolean; description?: string; multiline?: boolean
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType={multiline ? 'long_text' : 'short_text'}>
    {control => multiline ? <TextareaControl {...control} autoRows={6} value={value} onValueChange={change} /> :
      <InputControl {...control} value={value} onValueChange={change} />}
  </CrmField>
}

export function Toggle({ value, change, ...props }: Props & Editable<boolean>) {
  return <CrmField {...props} standalone hideLabel widthUnits="full" fieldType="boolean">
    {control => <SwitchControl {...control} checked={value} onCheckedChange={change}
      appearance={{ ...control.appearance, variant: 'none' }} />}
  </CrmField>
}

export function Multiple({ value, change, items, display, ...props }: Props & Editable<string[]> & {
  items: string[]; display: (key: string) => string
}) {
  const { w } = useWorkflowLabels(props.dark)
  return <CrmField {...props} standalone widthUnits="full" fieldType="multi_enum">
    {control => <MultiChoiceControl {...control} width="full" value={value} items={items}
      itemLabels={Object.fromEntries(items.map(key => [key, display(key)]))} removeLabel={w('remove')}
      emptyLabel={w('none')} onValueChange={change} />}
  </CrmField>
}

export function ObjectChoice({ dark, items, value, change }: Editable<string> & { dark: boolean; items: CatalogItem[] }) {
  const { w } = useWorkflowLabels(dark)
  return <Choice dark={dark} label={w('object')} value={value} change={change}
    items={items.map(item => item.object)} display={key => items.find(item => item.object === key)?.label || key} />
}

export function OptionalChoice({ items, value, change, display, ...props }: Props & Editable<string> & {
  items: string[]; display?: (key: string) => string
}) {
  const { w } = useWorkflowLabels(props.dark)
  return <Choice {...props} value={value || '$none'} change={key => change(key === '$none' ? '' : key)}
    items={['$none', ...new Set(value ? [...items, value] : items)]}
    display={key => key === '$none' ? w('none') : display?.(key) || key} />
}

export function useWorkflowCatalog() {
  const subject = useSubject()
  return useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'workflows', subject], initialPageParam: '',
    queryFn: async ({ pageParam, signal }) =>
      catalog.parse(await request('admin/workflows' + (pageParam ? '?cursor=' + pageParam : ''), { method: 'GET' }, signal)),
    getNextPageParam: result => result.nextCursor,
  })
}

export function ProcessChoice({ current, ...props }: Props & Editable<string> & { current: string }) {
  const { w, action, problem, t } = useWorkflowLabels(props.dark)
  const list = useWorkflowCatalog()
  const active = list.data?.pages.flatMap(page => page.items).filter(item =>
    item.key !== current && item.published && item.publishedScope === 'object') ?? []
  return <>
    <OptionalChoice {...props} items={active.map(item => item.key)}
      display={key => [active.find(row => row.key === key)?.publishedLabel, key].filter(Boolean).join(' · ')} />
    {list.error && <p role="alert">{problem(list.error)}</p>}
    {(list.hasNextPage || list.error) && <ButtonControl label={list.error ? t('retry') : w('more')} appearance={action}
      disabled={list.isFetching} onClick={() => list.error ? void list.refetch() : void list.fetchNextPage()} />}
  </>
}

export const BindingSources = createContext<string[]>([])

export function AddKey({ dark, label, keys, add }: Props & { keys: string[]; add: (key: string) => void }) {
  const { action, w } = useWorkflowLabels(dark)
  const [key, set] = useState('')
  const valid = workflowKey.safeParse(key).success && !keys.includes(key)
  return <div className="flex items-end gap-1">
    <Entry dark={dark} label={label} value={key} change={set} issue={key && !valid ? w('keyRules') : undefined} />
    <ButtonControl label={w('add')} leading={<IconPlus />} disabled={!valid} appearance={action}
      onClick={() => { add(key); set('') }} />
  </div>
}

export function ParameterFields({ dark, value, change }: { dark: boolean } & Editable<Parameters>) {
  const { action, w } = useWorkflowLabels(dark)
  return <div className="grid gap-2">
    {Object.entries(value).map(([name, parameter]) => {
      const array = parameter.kind.endsWith('[]')
      const kind = parameter.kind.replace(/\[\]$/, '')
      const set = (patch: Partial<typeof parameter>) => change({ ...value, [name]: { ...parameter, ...patch } })
      return <div key={name} className="grid gap-1 rounded-md border border-divider p-2">
        <div className="flex items-end gap-1">
          <Choice dark={dark} label={name} items={valueTypes} value={kind} display={w}
            change={next => set({ kind: next + (array ? '[]' : '') })} />
          <ButtonControl label={w('remove') + ' ' + name} appearance={action} iconOnly leading={<IconTrash />}
            onClick={() => { const next = { ...value }; delete next[name]; change(next) }} />
        </div>
        <Entry dark={dark} label={w('caption')} value={parameter.label ?? ''} change={label => set({ label: label || undefined })} />
        <div className="grid grid-cols-2 gap-1">
          <Toggle dark={dark} label={w('required')} value={!!parameter.required} change={required => set({ required })} />
          <Toggle dark={dark} label={w('array')} value={array} change={selected => set({ kind: kind + (selected ? '[]' : '') })} />
        </div>
      </div>
    })}
    {Object.keys(value).length < 128 && <AddKey dark={dark} label={w('parameter')} keys={Object.keys(value)}
      add={key => change({ ...value, [key]: { kind: 'text' } })} />}
  </div>
}

export function BindingField({ dark, label, value, change }: Props & { value?: Binding; change: (value: Binding) => void }) {
  const { w } = useWorkflowLabels(dark)
  const sources = useContext(BindingSources)
  const mode = !value || 'ref' in value ? 'ref' : 'expression' in value ? 'expression' : 'json' in value ? 'json' : 'literal'
  function update(mode: string, text: string) {
    change(mode === 'expression' ? { expression: text } : mode === 'json' ? { json: text }
      : mode === 'ref' ? { ref: text } : { literal: text })
  }
  const text = value ? Object.values(value)[0] : ''
  return <div className="grid min-w-0 gap-1 rounded-md bg-elevated p-1.5">
    <Choice dark={dark} label={label} display={w} items={['ref', 'literal', 'expression', 'json']}
      value={mode} change={mode => update(mode, text)} />
    {(mode === 'ref' || mode === 'expression') && sources.length > 0 &&
      <Choice dark={dark} label={w('sources')} items={sources} value={mode === 'ref' && sources.includes(text) ? text : ''}
        display={key => key.startsWith('context.') || key === 'loop.item' ? w(key) + ' · ' + key : key}
        change={key => update(mode, mode === 'ref' ? key : text + '{' + key + '}')} />}
    <Entry dark={dark} label={w(mode)} multiline={mode === 'json' || mode === 'expression'} value={text}
      description={mode === 'ref' || mode === 'expression' ? w(mode + 'Help') : undefined}
      change={text => update(mode, text)} />
  </div>
}

export function Bindings({ dark, value, change, options }: { dark: boolean; options?: Map<string, string> }
  & Editable<Record<string, Binding>>) {
  const { w, action } = useWorkflowLabels(dark)
  const add = (name: string) => change({ ...value, [name]: { literal: '' } })
  return <div className="grid gap-2">
    {Object.entries(value).map(([key, binding]) => <div key={key} className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <BindingField dark={dark} label={options?.get(key) || key} value={binding}
          change={entry => change({ ...value, [key]: entry })} />
      </div>
      <ButtonControl label={w('remove') + ' ' + key} iconOnly leading={<IconTrash />} appearance={action}
        onClick={() => { const next = { ...value }; delete next[key]; change(next) }} />
    </div>)}
    {options ? <Choice dark={dark} label={w('addField')} value="" change={add}
      items={[...options.keys()].filter(key => !Object.hasOwn(value, key))} display={key => options.get(key) || key} /> :
      <AddKey dark={dark} label={w('input')} keys={Object.keys(value)} add={add} />}
  </div>
}

const events = ['create', 'update', 'delete', 'restore']
const taskEvents = ['task_assigned', 'task_rescheduled', 'task_completed', 'task_cancelled', 'task_reopened']

function ButtonSettings({ dark, fallback, value, change }: Editable<WorkflowButton> & { dark: boolean; fallback: string }) {
  const { w } = useWorkflowLabels(dark)
  const set = (patch: WorkflowButton) => change({ ...value, ...patch })
  const variants = buttonSchema.shape.variant.unwrap()
  const icons = buttonSchema.shape.icon.unwrap()
  const colors = buttonSchema.shape.color.unwrap()
  return <section className="grid gap-2 rounded-lg border border-divider p-2">
    <h3 className="font-semibold">{w('appearance')}</h3>
    <Entry dark={dark} label={w('buttonLabel')} value={value.label ?? ''} change={label => set({ label: label || undefined })} />
    <div className="grid grid-cols-2 gap-2">
      <Choice dark={dark} label={w('icon')} items={icons.options} display={key => w('icon.' + key)}
        value={value.icon ?? 'bolt'} change={key => set({ icon: icons.parse(key) })} />
      <Choice dark={dark} label={w('color')} items={colors.options} display={key => w('color.' + key)}
        value={value.color ?? 'blue'} change={key => set({ color: colors.parse(key) })} />
    </div>
    <Choice dark={dark} label={w('variant')} items={variants.options} display={key => w(key === 'link' ? 'linkStyle' : key)}
      value={value.variant ?? 'outline'} change={key => set({ variant: variants.parse(key) })} />
    <Toggle dark={dark} label={w('iconOnly')} value={!!value.iconOnly} change={iconOnly => set({ iconOnly })} />
    <CrmField standalone dark={dark} fieldType="integer" widthUnits="full" label={w('position')}>
      {control => <NumberControl {...control} min={-100} max={100} value={value.position ?? 0}
        decrease={w('decrease')} increase={w('increase')} onValueChange={position => set({ position: position ?? 0 })} />}
    </CrmField>
    <div className="flex items-center justify-between gap-2">
      <span className="text-sm text-muted">{w('preview')}</span>
      <LaunchButton dark={dark} button={value} label={fallback} disabled />
    </div>
  </section>
}

export function Settings({ dark, items, value: d, change, actionsOnly }: Editable<Definition> & {
  dark: boolean; items: CatalogItem[]; actionsOnly?: boolean
}) {
  const { w, problem } = useWorkflowLabels(dark)
  const tr = d.trigger ?? {}
  const schema = useObjectFields(!actionsOnly && d.scope === 'record' ? d.object : '')
  const fields = schema.data?.fields ?? {}
  const dates = Object.keys(fields).filter(key => ['date', 'datetime'].includes(fields[key].type))
  const edit = (patch: Partial<Definition>) => change({ ...d, ...patch })
  const trigger = (patch: Definition['trigger']) => edit({ trigger: { ...tr, ...patch } })
  return <div className="grid min-w-0 gap-2">
    <Entry dark={dark} label={w('label')} required value={d.label} change={label => edit({ label })} />
    <ObjectChoice dark={dark} items={items} value={d.object} change={object => edit({
      object, trigger: actionsOnly ? d.trigger : { ...tr, dateField: undefined, events: tr.events?.filter(key => events.includes(key)) },
    })} />
    <Choice dark={dark} label={w('scope')} items={scopes} display={w} value={d.scope}
      change={scope => edit({ scope: scopes.find(key => key === scope)!, trigger: actionsOnly ? d.trigger : { webhookKey: tr.webhookKey } })} />
    <Multiple dark={dark} label={w('placements')} items={['button', 'api']} value={d.placements ?? []}
      change={placements => edit({ placements })} display={w} />
    {d.placements?.includes('button') && <ButtonSettings dark={dark} value={d.button ?? {}}
      fallback={d.label || w('launch')} change={button => edit({ button })} />}
    {!actionsOnly && <>
    <h3 className="mt-1 text-sm font-semibold">{w('triggers')}</h3>
    {d.scope === 'record' && <>
      <Multiple dark={dark} label={w('events')} items={d.object === 'Task' ? [...events, ...taskEvents] : events}
        value={tr.events ?? []} change={events => trigger({ events })} display={w} />
      <Toggle dark={dark} label={w('pipeline')} value={!!tr.pipeline} change={pipeline => trigger({ pipeline })} />
      {schema.error && <p role="alert">{problem(schema.error)}</p>}
      <OptionalChoice dark={dark} label={w('dateField')} value={tr.dateField ?? ''} items={dates}
        display={key => fields[key] && label(key, fields[key])} change={key => trigger({ dateField: key || undefined })} />
    </>}
    {d.scope === 'object' && <>
      <Entry dark={dark} label={w('cron')} description={w('cronHelp')} value={tr.cron ?? ''}
        change={cron => trigger({ cron: cron || undefined, zone: cron ? tr.zone || 'UTC' : undefined })} />
      {(tr.zone || tr.cron) && <Choice dark={dark} label={w('zone')} value={tr.zone || 'UTC'}
        items={tr.zone && !zones.includes(tr.zone) ? [tr.zone, ...zones] : zones} change={zone => trigger({ zone })} />}
    </>}
    <WorkflowIntegration dark={dark} value={tr.webhookKey} change={webhookKey => trigger({ webhookKey })} />
    <Toggle dark={dark} label={w('suppress')} value={!!d.suppressTriggers}
      change={suppressTriggers => edit({ suppressTriggers })} />
    <Entry dark={dark} label={w('compensation')} description={w('compensationHelp')} value={d.compensation ?? ''}
      change={key => edit({ compensation: key || undefined })} />
    </>}
    <h3 className="mt-1 text-sm font-semibold">{w('parameters')}</h3>
    <ParameterFields dark={dark} value={d.parameters ?? {}} change={parameters => edit({ parameters })} />
  </div>
}
