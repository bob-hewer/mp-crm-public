import { useLingui } from '@lingui/react'
import { IconArrowRight, IconPlus, IconTrash } from '@tabler/icons-react'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useContext, useLayoutEffect, useState, type ComponentProps } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { CrmField } from '../ui/CrmField'
import { ExpressionField } from '../ui/ExpressionField'
import { SelectControl } from '../ui/ChoiceControls'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { parameterTitle, referenceMenu, referencePath, stepLabels, type ReferenceLabel } from './workflow-labels'
import { WorkflowParameterLiteral } from './WorkflowParameterLiteral'
import { Choice } from './BuilderFields'
import { useExpressionCatalog } from './expression-catalog'
import { localDateTime } from './field-display'
import { parseFilterTime } from './filter-model'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { quiet, schemaQuery, useLabels, useSubject } from './runtime'
import { objectKey, type CatalogItem, type FieldInfo } from './schema'
import { WorkflowChoices, workflowChoices } from './WorkflowChoices'
import { WorkflowTargets } from './WorkflowTargets'
import { actionCatalog, catalog, draftSchema, newDraft, newProcessKey, parameterComponents, saveDefinition, valueTypes, workflowKey, type Binding, type Definition, type Parameters } from './workflow-model'

export function useWorkflowLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, w: (key: string) => ui.i18n._('workflows.' + key),
    action: { ...ui.action, size: 'md' } as const, primary: { ...ui.primary, size: 'md' } as const,
  }
}

export function describeStep(definition: Definition, key: string, w: (key: string) => string) {
  return stepLabels(definition.nodes, w).get(key) ?? w('unavailableStep')
}

export function useObjectFields(object: string) {
  const { i18n } = useLingui()
  const subject = useSubject()
  return useQuery({ ...schemaQuery(subject, object, i18n.locale), enabled: objectKey.safeParse(object).success })
}

type Props = { dark: boolean; label: string }
export type Editable<T> = { value: T; change: (value: T) => void }

export function Entry({ value, change, multiline, placeholder, maxLength, ...props }: Props & Editable<string> & {
  issue?: string; disabled?: boolean; required?: boolean; description?: string; multiline?: boolean
  placeholder?: string; maxLength?: number
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType={multiline ? 'long_text' : 'short_text'}>
    {control => multiline ? <TextareaControl {...control} autoRows={6} value={value} onValueChange={change} /> :
      <InputControl {...control} placeholder={placeholder} maxLength={maxLength} value={value} onValueChange={change} />}
  </CrmField>
}

export function Toggle({ value, change, ...props }: Props & Editable<boolean> & { disabled?: boolean }) {
  return <CrmField {...props} standalone hideLabel widthUnits="full" fieldType="boolean">
    {control => <SwitchControl {...control} checked={value} onCheckedChange={change}
      appearance={{ ...control.appearance, variant: 'none' }} />}
  </CrmField>
}

export function Multiple({ value, change, items, display, ...props }: Props & Editable<string[]> & {
  description?: string; items: string[]; display: (key: string) => string
}) {
  const { w } = useWorkflowLabels(props.dark)
  return <CrmField {...props} standalone widthUnits="full" fieldType="multi_enum">
    {control => <MultiChoiceControl {...control} width="full" value={value} items={items}
      itemLabels={Object.fromEntries([...items, ...value].map(key => [key, display(key)]))} removeLabel={w('remove')}
      emptyLabel={w('none')} onValueChange={change} />}
  </CrmField>
}

export function workflowObjectLabel(items: CatalogItem[], key: string, w: (key: string) => string) {
  const item = items.find(item => item.object === key)
  return item ? item.label || item.object : w('unavailableObject')
}

export function ObjectChoice({ dark, items, value, change }: Editable<string> & { dark: boolean; items: CatalogItem[] }) {
  const { w } = useWorkflowLabels(dark)
  return <Choice dark={dark} label={w('object')} value={value} change={change}
    items={items.map(item => item.object)} display={key => workflowObjectLabel(items, key, w)} />
}

export function OptionalChoice({ items, value, change, display, ...props }: Props & Editable<string> & {
  items: string[]; display?: (key: string) => string
}) {
  const { w } = useWorkflowLabels(props.dark)
  return <Choice {...props} value={value || '$none'} change={key => change(key === '$none' ? '' : key)}
    items={['$none', ...new Set(value ? [...items, value] : items)]}
    display={key => key === '$none' ? w('none') : display?.(key) || key} />
}

export function useWorkflowCatalog(enabled = true, fullGraph = true, actionsOnly = false) {
  const subject = useSubject()
  return useInfiniteQuery({
    ...quiet, enabled, queryKey: ['crm', 'workflows', subject, fullGraph, actionsOnly], initialPageParam: '',
    queryFn: async ({ pageParam, signal }): Promise<z.infer<typeof catalog>> => {
      const path = actionsOnly ? 'admin/workflow-actions' : 'admin/workflows'
      const result = await request(path + (pageParam ? '?cursor=' + pageParam : ''), { method: 'GET' }, signal)
      return (actionsOnly ? actionCatalog : catalog).parse(result)
    },
    getNextPageParam: result => result.nextCursor,
  })
}

function NewChild({ dark, object, objects, csrfToken, bindings, created }: {
  dark: boolean; object: string; objects: CatalogItem[]; csrfToken: string; bindings: Record<string, Binding>
  created: (key: string) => void
}) {
  const { w, action, problem, t } = useWorkflowLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [name, rename] = useState('')
  const [editing, show] = useState(false)
  const [inputs, update] = useState<Parameters>({})
  const create = useMutation({
    ...quiet,
    mutationFn: async () => {
      const key = newProcessKey()
      const draft = newDraft(object, false, name.trim(), false)
      const definition = saveDefinition({ ...draft.definition, parameters: inputs })
      const saved = draftSchema.parse(await request('admin/workflows/' + key, {
        method: 'PUT', body: { revision: 0, definition }, csrfToken,
      }))
      return { key, saved }
    },
    onSuccess: ({ key, saved }) => {
      client.setQueryData(['crm', 'workflow', subject, key, true], saved)
      void client.invalidateQueries({ queryKey: ['crm', 'workflows'] })
      created(key)
    },
  })
  if (!editing) return <ButtonControl label={w('newChild')} appearance={action} leading={<IconPlus />} onClick={() => {
    update(Object.fromEntries(Object.keys(bindings).map(key => [key, { kind: 'text' }])))
    show(true)
  }} />
  return <fieldset className="col-span-full! grid gap-2" disabled={create.isPending}>
    <Entry dark={dark} label={w('childName')} required value={name} change={rename} />
    <ParameterFields dark={dark} objects={objects} value={inputs} change={update} />
    {create.isError && <Alert dark={dark} tone="error" title={problem(create.error)} />}
    <div className="flex gap-2">
      <ButtonControl label={w('createChild')} appearance={action} disabled={!name.trim()} onClick={() => create.mutate()} />
      <ButtonControl label={t('cancel')} appearance={action} onClick={() => { create.reset(); show(false) }} />
    </div>
  </fieldset>
}

export function ProcessChoice({ current, bindings, update, create, context, csrfToken, ...props }: Props & Editable<string> & {
  current: string; bindings: Record<string, Binding>; update: (bindings: Record<string, Binding>) => void
  create?: { object: string; objects: CatalogItem[] }; context?: Definition; csrfToken: string
}) {
  const { w, action, problem, t } = useWorkflowLabels(props.dark)
  const subject = useSubject()
  const list = useWorkflowCatalog()
  const available = list.data?.pages.flatMap(page => page.items).filter(item => {
    if (item.key === current) return false
    if (!context) return (item.published ? item.publishedScope : item.scope) === 'object'
    return item.published && item.publishedScope === context.scope &&
      (item.publishedObject ?? item.object) === context.object && (!item.pipeline || context.trigger?.pipeline)
  }) ?? []
  const linked = props.value !== current && workflowKey.safeParse(props.value).success
  const draft = useQuery({
    ...quiet, queryKey: ['crm', 'workflow', subject, props.value, true], enabled: !context && linked,
    refetchOnWindowFocus: 'always',
    queryFn: async ({ signal }) => draftSchema.parse(await request('admin/workflows/' + props.value, { method: 'GET' }, signal)),
  })
  // An unactivated child can already be configured. Once active, calls
  // bind only the published contract, even when its draft was edited.
  const child = draft.data
  const inputs = child?.published && child.published !== child.revision ? child.publishedInputs : child?.definition
  const contract = inputs?.scope === 'object' ? inputs : undefined
  return <>
    <OptionalChoice {...props} items={available.map(item => item.key)} display={key => {
      const row = available.find(item => item.key === key)
      const title = row?.publishedLabel || row?.label || (key === props.value && contract?.label)
      if (!title) return list.isFetching || draft.isFetching ? t('loading') : w('unavailableProcess')
      const matches = available.filter(item => (item.publishedLabel || item.label) === title)
      const position = matches.findIndex(item => item.key === key)
      return matches.length > 1 && position >= 0 ? title + ' ' + (position + 1) : title
    }} />
    {!context && !props.value && create && <NewChild {...create} csrfToken={csrfToken} dark={props.dark} bindings={bindings} created={props.change} />}
    {linked && <ButtonControl label={w('child')} appearance={action} leading={<IconArrowRight />} nativeButton={false}
      render={<a href={'/crm/workflows/' + props.value} target="_blank" rel="noopener" />} />}
    {list.error && <Alert tone="error" dark={props.dark} title={problem(list.error)} />}
    {(list.hasNextPage || list.error) && <ButtonControl label={list.error ? t('retry') : w('more')} appearance={action}
      disabled={list.isFetching} onClick={() => list.error ? void list.refetch() : void list.fetchNextPage()} />}
    {!context && <div className="col-span-full!">
      {linked && draft.isError && <Alert dark={props.dark} tone="error" title={problem(draft.error)} />}
      {linked && draft.isSuccess && !contract && <Alert inline dark={props.dark} tone="warning" title={w('parametersUnknown')} />}
      {(!linked || !draft.isPending) && <Bindings key={props.value} dark={props.dark} csrfToken={csrfToken} value={bindings}
        change={update} parameters={linked ? contract?.parameters ?? {} : {}} />}
    </div>}
  </>
}

export const BindingSources = createContext<{ keys: string[]; kinds?: ReadonlyMap<string, string>; labels?: ReadonlyMap<string, ReferenceLabel> }>({ keys: [] })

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

// Names and options only enter the saved definition when the user clicks Add.
// Several option rows or nested columns can have unfinished input at once.
export const PendingParameter = createContext<(() => () => void) | null>(null)

function useParameterInput() {
  const input = useState('')
  const register = useContext(PendingParameter)
  const pending = !!input[0]
  useLayoutEffect(() => pending ? register?.() : undefined, [pending, register])
  return input
}

function ParameterOptions({ dark, value, change }: { dark: boolean } & Editable<string[]>) {
  const { action, w } = useWorkflowLabels(dark)
  const [text, enter] = useParameterInput()
  const option = text.trim()
  return <>
    {value.map(name => <div key={name} className="flex items-center justify-between gap-1">
      <span className="wrap-anywhere">{name}</span>
      <ButtonControl label={w('remove') + ' ' + name} appearance={{ ...action, tone: 'danger' }} iconOnly leading={<IconTrash />}
        onClick={() => change(value.filter(item => item !== name))} />
    </div>)}
    <div className="flex items-end gap-1">
      <Entry dark={dark} label={w('option')} value={text} maxLength={200} change={enter} />
      <ButtonControl label={w('addOption')} leading={<IconPlus />} disabled={!option || value.includes(option) || value.length >= 100}
        appearance={action} onClick={() => { change([...value, option]); enter('') }} />
    </div>
  </>
}

export function ParameterFields({ dark, value, change, objects, reserved = [], columns = false }: {
  dark: boolean; objects?: CatalogItem[]; reserved?: string[]; columns?: boolean
} & Editable<Parameters>) {
  const { action, w, i18n } = useWorkflowLabels(dark)
  const [title, rename] = useParameterInput()
  const keys = new Set([...Object.keys(value), ...reserved])
  const base = columns ? 'column' : 'parameter'
  let n = 1
  while (keys.has(base + n)) n++
  return <div className="grid gap-2">
    {Object.entries(value).map(([name, parameter]) => {
      const array = parameter.kind.endsWith('[]')
      const kind = parameter.kind.replace(/\[\]$/, '')
      const set = (patch: Partial<typeof parameter>) => change({ ...value, [name]: { ...parameter, ...patch } })
      return <div key={name} className="grid gap-1 rounded-md border border-divider p-2">
        <div className="flex items-end gap-1">
          <Choice dark={dark} label={w('typedValue')} items={valueTypes} value={kind} display={w}
            change={next => set({ kind: next + (array ? '[]' : ''), options: undefined, target: undefined, columns: undefined, component: undefined })} />
          <ButtonControl label={w('remove') + ' ' + parameterTitle(name, parameter, w)} appearance={{ ...action, tone: 'danger' }} iconOnly leading={<IconTrash />}
            onClick={() => { const next = { ...value }; delete next[name]; change(next) }} />
        </div>
        <Entry dark={dark} label={w('caption')} value={parameter.label ?? ''} placeholder={parameterTitle(name, {}, w)} maxLength={120} change={label => set({ label: label || undefined })} />
        <div className="grid grid-cols-2 gap-1">
          <Toggle dark={dark} label={w('required')} value={!!parameter.required} change={required => set({ required })} />
          {!columns && <Toggle dark={dark} label={w('array')} value={array}
            change={selected => set({ kind: kind + (selected ? '[]' : ''), columns: undefined, component: undefined })} />}
        </div>
        {parameterComponents[parameter.kind] && <OptionalChoice dark={dark} label={w('inputComponent')}
          items={parameterComponents[parameter.kind]} value={parameter.component ?? ''}
          display={key => i18n._('builder.' + key)}
          change={component => set({ component: component || undefined, options: undefined })} />}
        {kind === 'text' && !parameter.component && <ParameterOptions dark={dark} value={parameter.options ?? []}
          change={options => set({ options: options.length ? options : undefined })} />}
        {kind === 'uuid' && objects && <OptionalChoice dark={dark} label={w('chooseObject')} value={parameter.target ?? ''}
          items={objects.map(item => item.object)} display={key => workflowObjectLabel(objects, key, w)}
          change={target => set({ target: target || undefined })} />}
        {!columns && kind === 'json' && array && <ParameterFields dark={dark} columns objects={objects}
          value={parameter.columns ?? {}} change={next => set({ columns: Object.keys(next).length ? next : undefined })} />}
      </div>
    })}
    {Object.keys(value).length < (columns ? 4 : 128) && <div className="flex items-end gap-1">
      <Entry dark={dark} label={w(columns ? 'newColumn' : 'newParameter')} value={title} change={rename} maxLength={120} />
      <ButtonControl label={w('add')} leading={<IconPlus />} disabled={!title.trim()} appearance={action}
        onClick={() => {
          change({ ...value, [base + n]: { kind: 'text', label: title.trim() } })
          rename('')
        }} />
    </div>}
  </div>
}

export function TemplateField({ dark, label, value, change, insertLabel, kinds }: Props & Editable<string> & {
  insertLabel: string; kinds: ReadonlyMap<string, string>
}) {
  const { t } = useInputLabels()
  const { w } = useWorkflowLabels(dark)
  const { keys, labels } = useContext(BindingSources)
  const fields = referenceMenu(keys.filter(key => {
    const kind = kinds.get(key)
    return kind !== 'json' && !kind?.endsWith('[]')
  }), labels, w)
  return <ExpressionField dark={dark} label={label} widthUnits="full" fieldType="dynamicFilter" template
    fields={fields} formulas={{ kind: 'group', key: 'formulas', label: '', items: [] }}
    insertLabel={insertLabel} clearLabel={t('clear')} fxLabel={t('formulaMode')} value={value} onValueChange={change} />
}

export function BindingField({ dark, label, value, change, kind, field, literal, allowFx }: Props & {
  allowFx?: boolean
  value?: Binding; change: (value: Binding) => void; kind?: string; field?: FieldInfo
  literal?: NonNullable<ComponentProps<typeof ExpressionField>['filter']>['literal']
}) {
  const { w, i18n, problem } = useWorkflowLabels(dark)
  const { t, locale } = useInputLabels()
  const { timeZone } = useContext(PreferencesContext)
  const { keys, kinds, labels } = useContext(BindingSources)
  // Keep unresolved child results and existing draft references editable. The
  // server checks the published child contract and exact scalar kind on publish.
  const sources = kinds && (kind === 'uuid' || kind === 'integer' || kind === 'decimal')
    ? keys.filter(key => !kinds.has(key) || kinds.get(key) === kind) : keys
  const fx = !!value && 'expression' in value
  const reference = value && 'ref' in value ? value.ref : ''
  const catalog = useExpressionCatalog(fx, 'go')
  const fields = referenceMenu(reference ? [...sources, reference] : sources, labels, w)
  const formulas = catalog.formulas(t('formula'))
  // Only the active editor contributes a binding to the saved definition.
  const [alternate, setAlternate] = useState<Binding>()
  const [previousLiteral, setPreviousLiteral] = useState<Binding>()
  const typed = kind === 'boolean' || kind === 'integer' || kind === 'decimal' || kind === 'json'
  const blank = (): Binding => typed ? { json: '' } : { literal: '' }
  const text = value && 'json' in value ? value.json === 'null' && field ? '' : value.json : value && 'literal' in value ? value.literal : ''
  const enter: typeof literal = (control, id) => {
    if (kind === 'date' || kind === 'datetime') return <CalendarControl {...control} kind={kind} locale={locale} t={t}
      clearLabel={t('clear')} value={kind === 'datetime' && z.iso.datetime({ offset: true }).safeParse(text).success
        ? localDateTime(text, timeZone) : text}
      onValueChange={next => change({ literal: kind === 'datetime' ? parseFilterTime(next, timeZone) : next })} />
    if (kind === 'boolean') return <SelectControl {...control} items={['true', 'false']} value={text || null}
      itemLabels={{ true: i18n._('flow.yes'), false: i18n._('flow.no') }} emptyLabel={t('empty')}
      onValueChange={next => change({ json: next ?? '' })} />
    const choices = field && workflowChoices(field)
    if (choices) return <WorkflowChoices control={control} choices={choices} multiple={field?.multiple} value={value} change={change} />
    if (kind === 'json' || !kind && value && 'json' in value) {
      return <TextareaControl {...control} placeholder={i18n._('flow.json')}
        value={value && 'literal' in value && text ? JSON.stringify(text) : text} onValueChange={json => change({ json })} />
    }
    return <InputControl {...control} id={id} value={text}
      inputMode={kind === 'integer' ? 'numeric' : kind === 'decimal' ? 'decimal' : 'text'}
      onValueChange={next => change(typed ? { json: next } : { literal: next })} />
  }
  return <>
    <ExpressionField dark={dark} label={label} fieldType="dynamicFilter" widthUnits="full" fields={fields} formulas={formulas}
      clearLabel={t('clear')} fxLabel={t('formulaMode')} insertLabel={t(fx ? 'insertFormula' : 'insertField')}
      filter={{ fx, allowFx, emptyLabel: t('empty'), literal: reference ? undefined : literal ?? enter, onFxChange: next => {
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

export function Bindings({ dark, value, change, options, fields, parameters, csrfToken, groups }: {
  dark: boolean; options?: Map<string, string>; fields?: Record<string, FieldInfo>; parameters?: Parameters
  csrfToken?: string; groups?: Map<string, string[]>
} & Editable<Record<string, Binding>>) {
  const { w, action } = useWorkflowLabels(dark)
  const { labels } = useContext(BindingSources)
  const keys = [...new Set([...Object.keys(parameters ?? {}), ...Object.keys(value)])]
  // Parameter controls stay visible after removal. Reset only that editor,
  // including pending collection rows and the alternate expression draft.
  const [resets, setResets] = useState(() => new Map<string, number>())
  function remove(key: string) {
    const next = { ...value }
    delete next[key]
    if (parameters) setResets(previous => new Map(previous).set(key, (previous.get(key) ?? 0) + 1))
    change(next)
  }
  const unmatched = parameters && Object.keys(value).some(key => !Object.hasOwn(parameters, key))
  function caption(key: string) {
    const parameter = parameters && Object.hasOwn(parameters, key) ? parameters[key] : undefined
    const name = parameter ? parameterTitle(key, parameter, w) : options?.get(key) || (fields ? w('unavailableField') : parameters ? parameterTitle(key, {}, w) : key)
    return parameter?.required ? name + ' · ' + w('required') : name
  }
  // Subprocesses use the parameter's typed control. Compound record
  // literals and untyped webhook arguments use the JSON editor.
  function kind(key: string) {
    if (parameters && Object.hasOwn(parameters, key)) {
      const { kind } = parameters[key]
      return kind.endsWith('[]') ? 'json' : kind
    }
    const field = fields?.[key]
    if (!field || field.multiple || field.attributes.length !== 1) return 'json'
    return field.attributes[0].kind
  }
  const add = (name: string) => change({ ...value, [name]: kind(name) === 'json' ? { json: '' } : { literal: '' } })
  return <div className="grid gap-2">
    {unmatched && <Alert dark={dark} tone="warning" title={w('parametersChanged')} />}
    {keys.map(key => {
      const binding = Object.hasOwn(value, key) ? value[key] : undefined
      const field = fields?.[key]
      const parameter = parameters && Object.hasOwn(parameters, key) ? parameters[key] : undefined
      const target = (field?.relation === 'one' || field?.relation === 'many') && field.targets?.length === 1 ? field.targets[0] : undefined
      const many = field?.relation === 'many'
      let members: string[] | undefined
      if (target && many && binding && 'json' in binding && binding.json) {
        try {
          members = z.array(z.object({ id: z.guid() })).parse(JSON.parse(binding.json)).map(item => item.id)
        } catch { /* Leave an incompatible old literal editable as JSON. */ }
      }
      const board = target === 'TaskBoard' && key === 'boardId'
      const backlog = board && !!binding && 'json' in binding && binding.json === 'null'
      return <div key={key + ':' + (resets.get(key) ?? 0)} className="flex items-start gap-1">
        <div className="min-w-0 flex-1">
          {parameters && !parameter ? <div className="wrap-anywhere">
            <span>{parameterTitle(key, {}, w)}</span>
            {binding && <div className="text-sm text-muted">{'ref' in binding ? referencePath(labels?.get(binding.ref)) ?? w('unavailableField') :
              'expression' in binding ? binding.expression : 'literal' in binding ? binding.literal : binding.json}</div>}
          </div> :
            !backlog && <BindingField dark={dark} label={caption(key)} kind={kind(key)} field={field} value={binding}
            literal={parameter && csrfToken ? control => <WorkflowParameterLiteral dark={dark} control={control}
              csrfToken={csrfToken} field={parameter} binding={binding} change={entry => change({ ...value, [key]: entry })} />
              : target && csrfToken && (!many || members || !binding || !('json' in binding && binding.json))
                ? control => <WorkflowTargets control={control} dark={dark} csrfToken={csrfToken}
                  object={target} disabled={false} multiple={many} values={members ?? []}
                  value={binding && 'literal' in binding ? binding.literal : undefined}
                  change={ids => change({ ...value, [key]: many ? { json: JSON.stringify(ids.map(id => ({ id }))) }
                    : ids[0] ? { literal: ids[0] } : { json: 'null' } })} /> : undefined}
            change={entry => change({ ...value, [key]: entry })} />}
          {board && <Toggle dark={dark} label={w('toBacklog')} value={backlog}
            change={enabled => change({ ...value, [key]: enabled ? { json: 'null' } : { literal: '' } })} />}
        </div>
        {Object.hasOwn(value, key) && <ButtonControl label={w('remove') + ' ' + caption(key)} iconOnly leading={<IconTrash />} appearance={{ ...action, tone: 'danger' }}
          onClick={() => remove(key)} />}
      </div>
    })}
    {groups && options ? [...groups].map(([label, names]) => {
      const available = names.filter(key => !Object.hasOwn(value, key))
      return !!available.length && <Choice key={label} dark={dark} label={label} value="" items={available} change={add}
        display={key => options.get(key) || key} />
    }) : options ? <Choice dark={dark} label={w('addField')} value="" change={add}
      items={[...options.keys()].filter(key => !Object.hasOwn(value, key))} display={key => options.get(key) || key} /> :
      !parameters && <AddKey dark={dark} label={w('input')} keys={Object.keys(value)} add={add} />}
  </div>
}

// A display: contents fieldset still owns its children for CSS selectors.
// Give its fields the same two tracks and insets as direct grid children.
const inspectorCells = '*:col-span-2 *:min-w-0 *:p-[5px]'
export const inspectorGrid = 'grid min-w-0 grid-cols-2 items-start @min-[600px]/inspector:grid-cols-4 ' + inspectorCells
export const inspectorGroup = 'contents ' + inspectorCells
