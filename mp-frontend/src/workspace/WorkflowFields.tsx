import { useLingui } from '@lingui/react'
import { IconArrowRight, IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { createContext, useContext, useState, type ComponentProps } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CardSection } from '../ui/card/CardSection'
import { CalendarControl } from '../ui/CalendarControl'
import { CrmField } from '../ui/CrmField'
import { ExpressionField } from '../ui/ExpressionField'
import type { ExpressionItem } from '../ui/expression'
import { SelectControl } from '../ui/ChoiceControls'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { NumberControl, SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { usePublishedActions } from './Actions'
import { Choice } from './BuilderFields'
import { useExpressionCatalog } from './expression-catalog'
import { localDateTime } from './field-display'
import { parseFilterTime } from './filter-model'
import { useInputLabels } from './input-labels'
import { PreferencesContext, zones } from './preferences'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { label, objectKey, options as fieldOptions, type CatalogItem, type FieldInfo } from './schema'
import { LaunchButton } from './WorkflowButton'
import { WorkflowIntegration } from './WorkflowIntegration'
import { buttonSchema, catalog, draftSchema, scopes, valueTypes, workflowKey, type Binding, type Definition, type Parameters, type WorkflowButton } from './workflow-model'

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

export function useWorkflowCatalog(enabled = true, fullGraph = true) {
  const subject = useSubject()
  return useInfiniteQuery({
    ...quiet, enabled, queryKey: ['crm', 'workflows', subject, fullGraph], initialPageParam: '',
    queryFn: async ({ pageParam, signal }) =>
      catalog.parse(await request('admin/workflows' + (pageParam ? '?cursor=' + pageParam : ''), { method: 'GET' }, signal)),
    getNextPageParam: result => result.nextCursor,
  })
}

export function ProcessChoice({ current, bindings, update, ...props }: Props & Editable<string> & {
  current: string; bindings: Record<string, Binding>; update: (bindings: Record<string, Binding>) => void
}) {
  const { w, action, problem, t } = useWorkflowLabels(props.dark)
  const subject = useSubject()
  const list = useWorkflowCatalog()
  const active = list.data?.pages.flatMap(page => page.items).filter(item =>
    item.key !== current && item.published && item.publishedScope === 'object') ?? []
  const selected = active.find(row => row.key === props.value)
  const linked = props.value !== current && workflowKey.safeParse(props.value).success
  // The catalog describes the active version, but the detail route serves
  // the latest draft. Only matching revisions describe callable inputs.
  const inspect = linked && list.isSuccess && (selected
    ? selected.revision === selected.published : list.hasNextPage)
  const draft = useQuery({
    ...quiet, queryKey: ['crm', 'workflow', subject, props.value, true], enabled: inspect,
    queryFn: async ({ signal }) => draftSchema.parse(await request('admin/workflows/' + props.value, { method: 'GET' }, signal)),
  })
  const version = selected?.published ?? (inspect ? draft.data?.published : undefined)
  const fromDraft = inspect && draft.isSuccess && version && draft.data.revision === version &&
    draft.data.published === version && draft.data.definition.scope === 'object' ? draft.data.definition : undefined
  const checkAction = !!version && !fromDraft && !draft.isLoading
  const actions = usePublishedActions(checkAction)
  const published = fromDraft ?? (checkAction && actions.isSuccess ? actions.data.find(item =>
    item.key === props.value && item.version === version && item.scope === 'object') : undefined)
  const loading = linked && (list.isPending || draft.isLoading || checkAction && actions.isLoading)
  return <>
    <OptionalChoice {...props} items={active.map(item => item.key)}
      display={key => [active.find(row => row.key === key)?.publishedLabel, key].filter(Boolean).join(' · ')} />
    {linked && <ButtonControl label={w('child')} appearance={action} leading={<IconArrowRight />} nativeButton={false}
      render={<a href={'/crm/workflows/' + props.value} target="_blank" rel="noopener" />} />}
    {list.error && <Alert tone="error" dark={props.dark} title={problem(list.error)} />}
    {(list.hasNextPage || list.error) && <ButtonControl label={list.error ? t('retry') : w('more')} appearance={action}
      disabled={list.isFetching} onClick={() => list.error ? void list.refetch() : void list.fetchNextPage()} />}
    <div className="col-span-full!">
      {linked && !loading && !published && <Alert dark={props.dark} tone="warning" title={w('parametersUnknown')} />}
      {!loading && <Bindings key={props.value} dark={props.dark} value={bindings} change={update}
        parameters={published ? published.parameters ?? {} : undefined} />}
    </div>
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

export function BindingField({ dark, label, value, change, kind, field, literal }: Props & {
  value?: Binding; change: (value: Binding) => void; kind?: string; field?: FieldInfo
  literal?: NonNullable<ComponentProps<typeof ExpressionField>['filter']>['literal']
}) {
  const { w, i18n, problem } = useWorkflowLabels(dark)
  const { t, locale } = useInputLabels()
  const { timeZone } = useContext(PreferencesContext)
  const sources = useContext(BindingSources)
  const fx = !!value && 'expression' in value
  const reference = value && 'ref' in value ? value.ref : ''
  const catalog = useExpressionCatalog(fx, 'go')
  const fields: ExpressionItem[] = [...new Set(reference ? [...sources, reference] : sources)].map(key => ({
    key, label: key.startsWith('context.') || key === 'loop.item' ? w(key) : key, kind: 'field', palette: 'sky',
  }))
  const formulas = catalog.formulas(t('formula'))
  // Only the active editor contributes a binding to the saved definition.
  const [alternate, setAlternate] = useState<Binding>()
  const [previousLiteral, setPreviousLiteral] = useState<Binding>()
  const typed = kind === 'boolean' || kind === 'integer' || kind === 'decimal' || kind === 'json'
  const blank = (): Binding => typed ? { json: '' } : { literal: '' }
  const text = value && 'json' in value ? value.json : value && 'literal' in value ? value.literal : ''
  const enter: typeof literal = (control, id) => {
    if (kind === 'date' || kind === 'datetime') return <CalendarControl {...control} kind={kind} locale={locale} t={t}
      clearLabel={t('clear')} value={kind === 'datetime' && z.iso.datetime({ offset: true }).safeParse(text).success
        ? localDateTime(text, timeZone) : text}
      onValueChange={next => change({ literal: kind === 'datetime' ? parseFilterTime(next, timeZone) : next })} />
    if (kind === 'boolean') return <SelectControl {...control} items={['true', 'false']} value={text || null}
      itemLabels={{ true: i18n._('flow.yes'), false: i18n._('flow.no') }} emptyLabel={t('empty')}
      onValueChange={next => change({ json: next ?? '' })} />
    if (kind === 'json' || !kind && value && 'json' in value) {
      return <TextareaControl {...control} placeholder={i18n._('flow.json')}
        value={value && 'literal' in value && text ? JSON.stringify(text) : text} onValueChange={json => change({ json })} />
    }
    if (field && (field.component ?? field.type) === 'enum') {
      const options = fieldOptions(field).filter(item => item.active || item.key === text)
      return <SelectControl {...control} items={options.map(item => item.key)} value={text || null} emptyLabel={t('empty')}
        itemLabels={Object.fromEntries(options.map(item => [item.key, item.label]))}
        onValueChange={next => change({ literal: next ?? '' })} />
    }
    return <InputControl {...control} id={id} value={text}
      inputMode={kind === 'integer' ? 'numeric' : kind === 'decimal' ? 'decimal' : 'text'}
      onValueChange={next => change(typed ? { json: next } : { literal: next })} />
  }
  return <>
    <ExpressionField dark={dark} label={label} fieldType="dynamicFilter" widthUnits="full" fields={fields} formulas={formulas}
      clearLabel={t('clear')} fxLabel={t('formulaMode')} insertLabel={t(fx ? 'insertFormula' : 'insertField')}
      filter={{ fx, emptyLabel: t('empty'), literal: reference ? undefined : literal ?? enter, onFxChange: next => {
        setAlternate(value)
        change(alternate ?? (next ? { expression: '' } : blank()))
      } }}
      value={fx ? value.expression : reference ? '{' + reference + '}' : text}
      onValueChange={next => {
        if (fx) change({ expression: next })
        else if (next) {
          if (!reference) setPreviousLiteral(value)
          change({ ref: next.slice(1, -1) })
        } else change(previousLiteral ?? blank())
      }} />
    {fx && !!catalog.error && <Alert tone="error" dark={dark} title={problem(catalog.error)} />}
  </>
}

export function Bindings({ dark, value, change, options, fields, parameters }: {
  dark: boolean; options?: Map<string, string>; fields?: Record<string, FieldInfo>; parameters?: Parameters
} & Editable<Record<string, Binding>>) {
  const { w, action } = useWorkflowLabels(dark)
  const keys = [...new Set([...Object.keys(parameters ?? {}), ...Object.keys(value)])]
  const unmatched = parameters && Object.keys(value).some(key => !Object.hasOwn(parameters, key))
  function caption(key: string) {
    const parameter = parameters && Object.hasOwn(parameters, key) ? parameters[key] : undefined
    const name = parameter?.label || options?.get(key) || key
    return parameter?.required ? name + ' · ' + w('required') : name
  }
  // Match workflow FieldKind. Compound and collection literals, and untyped
  // subprocess or webhook arguments, use the JSON editor.
  function kind(key: string) {
    if (parameters && Object.hasOwn(parameters, key)) {
      const { kind } = parameters[key]
      return kind.endsWith('[]') ? 'json' : kind
    }
    const field = fields?.[key]
    if (!field || field.relation || field.multiple || field.attributes.length !== 1) return 'json'
    return field.attributes[0].kind
  }
  const add = (name: string) => change({ ...value, [name]: kind(name) === 'json' ? { json: '' } : { literal: '' } })
  return <div className="grid gap-2">
    {unmatched && <Alert dark={dark} tone="warning" title={w('parametersChanged')} />}
    {keys.map(key => <div key={key} className="flex items-start gap-1">
      <div className="min-w-0 flex-1">
        <BindingField dark={dark} label={caption(key)} kind={kind(key)} field={fields?.[key]}
          value={Object.hasOwn(value, key) ? value[key] : undefined}
          change={entry => change({ ...value, [key]: entry })} />
      </div>
      {Object.hasOwn(value, key) && <ButtonControl label={w('remove') + ' ' + key} iconOnly leading={<IconTrash />} appearance={action}
        onClick={() => { const next = { ...value }; delete next[key]; change(next) }} />}
    </div>)}
    {options ? <Choice dark={dark} label={w('addField')} value="" change={add}
      items={[...options.keys()].filter(key => !Object.hasOwn(value, key))} display={key => options.get(key) || key} /> :
      !parameters && <AddKey dark={dark} label={w('input')} keys={Object.keys(value)} add={add} />}
  </div>
}

const events = ['create', 'update', 'delete', 'restore']
const taskEvents = ['task_assigned', 'task_rescheduled', 'task_completed', 'task_cancelled', 'task_reopened']

// Insets belong to each field so both inspectors keep four 160px tracks at full width.
export const inspectorGrid = 'grid min-w-0 grid-cols-2 items-start @min-[600px]/inspector:grid-cols-4 *:col-span-2 *:min-w-0 *:p-[5px]'

function ButtonSettings({ dark, fallback, value, change, expanded }: Editable<WorkflowButton> & {
  dark: boolean; fallback: string; expanded?: boolean
}) {
  const { w } = useWorkflowLabels(dark)
  const set = (patch: WorkflowButton) => change({ ...value, ...patch })
  const variants = buttonSchema.shape.variant.unwrap()
  const icons = buttonSchema.shape.icon.unwrap()
  const colors = buttonSchema.shape.color.unwrap()
  return <CardSection title={w('appearance')} dark={dark} expanded={expanded}>
    <div className="@container/button grid min-w-0 gap-2.5 pt-1.25">
      <Entry dark={dark} label={w('buttonLabel')} value={value.label ?? ''} change={label => set({ label: label || undefined })} />
      <div className="grid gap-2.5 @min-[480px]/button:grid-cols-2">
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
    </div>
  </CardSection>
}

export function Settings({ dark, items, value: d, change, actionsOnly, editAction = true, source, selectSource }: Editable<Definition> & {
  dark: boolean; items: CatalogItem[]; actionsOnly?: boolean; editAction?: boolean; source: string; selectSource: (kind: string) => void
}) {
  const { w, problem } = useWorkflowLabels(dark)
  const tr = d.trigger ?? {}
  const combined = source === 'combined'
  const keepAction = !editAction && !!d.placements?.length
  const manual = actionsOnly || combined || source === 'action'
  const byDate = !actionsOnly && (combined && d.scope === 'record' || source === 'dateField')
  const schema = useObjectFields(byDate ? d.object : '')
  const fields = schema.data?.fields ?? {}
  const dates = Object.keys(fields).filter(key => ['date', 'datetime'].includes(fields[key].type))
  const edit = (patch: Partial<Definition>) => change({ ...d, ...patch })
  const trigger = (patch: Definition['trigger']) => edit({ trigger: { ...tr, ...patch } })
  const recordEvents = d.object === 'Task' ? [...events, ...taskEvents] : events
  function select(kind: string) {
    selectSource(kind)
    if (kind === 'combined') return
    const event = recordEvents.includes(kind)
    const record = event || kind === 'pipeline' || kind === 'dateField'
    edit({
      scope: record ? 'record' : kind === 'action' || kind === 'webhook' ? d.scope || 'object' : 'object',
      placements: kind === 'action' ? d.placements?.length ? d.placements : ['button'] : undefined,
      trigger: event ? { events: [kind] } : kind === 'pipeline' ? { pipeline: true } :
        kind === 'dateField' ? { dateField: tr.dateField } : kind === 'schedule' ? { cron: tr.cron, zone: tr.zone } :
          kind === 'webhook' ? { webhookKey: tr.webhookKey } : undefined,
    })
  }
  return <div className={actionsOnly ? 'grid min-w-0 gap-2' : inspectorGrid}>
    <div className="col-span-full!">
      <Entry dark={dark} label={w('label')} required value={d.label} change={label => edit({ label })} />
    </div>
    {!actionsOnly && !keepAction && <Choice dark={dark} label={w('triggerType')} value={source} change={select} display={w}
      items={[...editAction ? ['action'] : [], 'subworkflow', ...recordEvents, 'pipeline', 'webhook', 'schedule', 'dateField', 'combined']} />}
    <fieldset className="contents" disabled={keepAction}>
      <ObjectChoice dark={dark} items={items} value={d.object} change={object => {
        if (!actionsOnly && taskEvents.includes(source) && object !== 'Task') selectSource('combined')
        edit({ object, trigger: actionsOnly || !d.trigger ? d.trigger :
          { ...tr, dateField: undefined, events: tr.events?.filter(key => events.includes(key)) } })
      }} />
      {(manual || source === 'webhook') &&
        <Choice dark={dark} label={w('scope')} items={scopes} display={w} value={d.scope}
          change={scope => edit({ scope: scopes.find(key => key === scope)!, trigger: actionsOnly ? d.trigger : { webhookKey: tr.webhookKey } })} />}
    </fieldset>
    {manual && (editAction || keepAction) && <fieldset className="contents" disabled={keepAction}>
      <Multiple dark={dark} label={w('placements')} items={['button', 'api']} value={d.placements ?? []}
        change={placements => edit({ placements })} display={w} />
      {d.placements?.includes('button') && <div className="col-span-full!">
        <ButtonSettings dark={dark} value={d.button ?? {}} expanded={!!actionsOnly}
          fallback={d.label || w('launch')} change={button => edit({ button })} />
      </div>}
    </fieldset>}
    {!actionsOnly && <>
      {combined && d.scope === 'record' && <>
        <Multiple dark={dark} label={w('events')} items={recordEvents}
          value={tr.events ?? []} change={events => trigger({ events })} display={w} />
        <Toggle dark={dark} label={w('pipeline')} value={!!tr.pipeline} change={pipeline => trigger({ pipeline })} />
      </>}
      {byDate && <>
        {schema.error && <Alert tone="error" dark={dark} title={problem(schema.error)} />}
        <OptionalChoice dark={dark} label={w('dateField')} value={tr.dateField ?? ''} items={dates}
          display={key => fields[key] && label(key, fields[key])} change={key => trigger({ dateField: key || undefined })} />
      </>}
      {(source === 'schedule' || combined && d.scope === 'object') && <>
        <Entry dark={dark} label={w('cron')} description={w('cronHelp')} value={tr.cron ?? ''}
          change={cron => trigger({ cron: cron || undefined, zone: cron ? tr.zone || 'UTC' : undefined })} />
        {(tr.zone || tr.cron) && <Choice dark={dark} label={w('zone')} value={tr.zone || 'UTC'}
          items={tr.zone && !zones.includes(tr.zone) ? [tr.zone, ...zones] : zones} change={zone => trigger({ zone })} />}
      </>}
      {(combined || source === 'webhook') && <WorkflowIntegration dark={dark} value={tr.webhookKey}
        change={webhookKey => trigger({ webhookKey })} />}
      <Toggle dark={dark} label={w('suppress')} value={!!d.suppressTriggers}
        change={suppressTriggers => edit({ suppressTriggers })} />
      <Entry dark={dark} label={w('compensation')} description={w('compensationHelp')} value={d.compensation ?? ''}
        change={key => edit({ compensation: key || undefined })} />
    </>}
    <h3 className="col-span-full! mt-1 text-sm font-semibold">{w('parameters')}</h3>
    <fieldset className="col-span-full! min-w-0" disabled={keepAction}>
      <ParameterFields dark={dark} value={d.parameters ?? {}} change={parameters => edit({ parameters })} />
    </fieldset>
  </div>
}
