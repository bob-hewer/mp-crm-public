import { useState, type ReactNode } from 'react'
import { SettingsDialog } from '../ui/SettingsDialog'
import { optionLabel, type CatalogOption } from '../ui/catalog-model'
import { FieldCatalog, catalogOptions } from './BuilderOptions'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { CardSection } from '../ui/card/CardSection'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { SwitchControl, TextareaControl } from '../ui/ValueControls'
import { Alert } from '../ui/feedback/Feedback'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { BuilderParameters, commonSettings, FieldBasics, type FieldParameters } from './BuilderParameters'
import { BuilderFieldPreview } from './BuilderFieldPreview'
import { TaskFieldScope } from './TaskFieldScope'
import {
  computed, destinations, generated, setting, taskScopeProblem, withSetting,
  type DraftField, type Manager, type ObjectSummary,
} from './builder-model'
import { useLabels } from './runtime'

export function useBuilderLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, dark,
    b: (key: string) => ui.i18n._('builder.' + key),
    action: { ...ui.action, size: 'md' } as const,
    primary: { ...ui.primary, size: 'md' } as const,
  }
}

type Entry = { dark: boolean; label: string; value: string; change: (value: string) => void; disabled?: boolean }

export function TextEntry({ value, change, required = true, inputMode, ...props }: Entry & {
  issue?: string; description?: string; required?: boolean; inputMode?: 'numeric'
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="text" required={required}>
    {control => <InputControl {...control} inputMode={inputMode} value={value} onValueChange={change} />}
  </CrmField>
}

export function Choice({ items, display, value, change, ...props }: Entry & {
  items: readonly string[]
  display?: (key: string) => string
  description?: string
}) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="enum">
    {control => <SelectControl {...control} items={items} width="full" emptyLabel={props.label}
      itemLabels={display && Object.fromEntries((value && !items.includes(value) ? [...items, value] : items)
        .map(key => [key, display(key)]))}
      value={value || null} onValueChange={selected => { if (selected) change(selected) }} />}
  </CrmField>
}

export function Toggle({ checked, change, ...props }: {
  dark: boolean; label: string; disabled?: boolean; checked: boolean; change: (checked: boolean) => void
}) {
  return <CrmField {...props} standalone hideLabel widthUnits="full" fieldType="boolean">
    {control => <SwitchControl {...control} checked={checked} onCheckedChange={change}
      appearance={{ ...control.appearance, variant: 'none' }} />}
  </CrmField>
}

export function Description({ value, change, ...props }: Entry) {
  return <CrmField {...props} standalone widthUnits="full" fieldType="long_text">
    {control => <TextareaControl {...control} value={value} onValueChange={change} />}
  </CrmField>
}

export function FieldDialogFrame({ dark, title, children, close, save, saveOnClose = save, blocked, wide, dirty, busy }: {
  dark: boolean; title: string; children: ReactNode; close: () => void; save?: () => void; blocked?: boolean; wide?: boolean; dirty: boolean; busy?: boolean
  saveOnClose?: () => void
}) {
  const { primary, t, b } = useBuilderLabels(dark)
  return <SettingsDialog dark={dark} title={title} onClose={close} wide={wide} dirty={dirty} busy={busy}
    onSave={saveOnClose} saveDisabled={blocked}
    cancelLabel={t(save || dirty ? 'cancel' : 'back')}
    actions={save && <ButtonControl label={b('applyField')} appearance={primary} disabled={blocked} onClick={save} />}>
    {children}
  </SettingsDialog>
}

export function DraftRequired({ dark, field, conditions, update }: {
  dark: boolean; field: DraftField; conditions: Map<string, string>; update: (patch: Partial<DraftField>) => void
}) {
  const { b } = useBuilderLabels(dark)
  return conditions.size || field.when ?
    <Choice dark={dark} label={b('required')} items={['$no', '$yes', ...conditions.keys()]}
      display={key => key === '$yes' ? b('always') : key === '$no' ? b('optional') : b('if') + ' ' + conditions.get(key)}
      value={field.when || (field.required ? '$yes' : '$no')}
      change={key => update({ required: key === '$yes', when: key.startsWith('$') ? '' : key })} /> :
    <Toggle dark={dark} label={b('required')} checked={field.required} change={required => update({ required })} />
}

export function FieldEditor({ dark, csrfToken, initial, types, object, objects, catalogs, maxHops, fieldTypes,
  drafts, local, prepareBackground, canUpdateAll, allowPipeline, problem, conditions, apply, close, title }: {
  dark: boolean
  csrfToken: string
  initial: DraftField
  title: string
  types: string[]
  object: string
  objects: ObjectSummary[]
  maxHops?: number
  fieldTypes: Manager['fieldTypes']
  drafts?: DraftField[]
  local: string[]
  catalogs: Manager['optionCatalogs']
  prepareBackground?: () => void
  canUpdateAll?: (field: DraftField, changed?: CatalogOption[]) => boolean
  allowPipeline: boolean
  problem: (field: DraftField) => string | undefined
  conditions: Map<string, string>
  apply: (next: DraftField, changed?: CatalogOption[]) => void
  close: () => void
}) {
  const { action, b, i18n } = useBuilderLabels(dark)
  const [field, setField] = useState(initial)
  const [changed, setChanged] = useState<CatalogOption[]>()
  const [blocked, setBlocked] = useState(false)
  const [checked, check] = useState(false)
  const issue = problem(field)
  const scoped = object === 'Task' && setting(objects.find(item => item.key === object), 'taskFieldScopes')?.editable
  const scopeIssue = taskScopeProblem(field.taskScope, field.settings, field.required || !!field.when)
  function update(patch: Partial<DraftField>) {
    setField({ ...field, ...patch, ...patch.settings?.hidden === true && { taskScope: undefined } })
  }
  const descriptor = fieldTypes.find(type => type.key === field.type)
  const configurable = descriptor?.properties?.find(p => p.path === '/settings/options')?.editable
  const options = configurable ?? (field.type === 'enum' || field.type === 'multi_enum')
  const entries = field.catalog ? changed ?? catalogOptions(catalogs[field.catalog]?.options ?? []) : field.options
  const stages = field.pipeline ? entries : []
  const keys = stages.map(option => option.key)
  const captions = Object.fromEntries(stages.map(item => [item.key, item.label]))
  const optionValues = options ? entries.map(item => ({ ...item, label: optionLabel(item, i18n.locale) })) : undefined
  const summary = { key: field.key, open: true, properties: descriptor?.properties }
  const calculationSetting = field.type === 'expression' ? 'expressionTemplate' : 'calculation'
  const updateAllChanged = computed.has(field.type) && field.settings.materialized === true &&
    (initial.type !== field.type || initial.settings.materialized !== true ||
      JSON.stringify(field.settings[calculationSetting]) !== JSON.stringify(initial.settings[calculationSetting]))
  const updateAllAllowed = updateAllChanged && !blocked && !scopeIssue && !issue &&
    canUpdateAll?.(field, changed) === true
  const parameters: FieldParameters = { dark, csrfToken, type: field.type, field: summary, optionValues, settings: field.settings,
    updateAll: computed.has(field.type) ? { disabled: !updateAllAllowed, onClick: () => {
      check(true)
      if (!updateAllAllowed) return
      prepareBackground?.()
      apply(field, changed)
    } } : undefined,
    update: settings => update({ settings }), object, objects, maxHops, fieldTypes, drafts, local, creating: true,
    stage: field.pipeline, required: field.required || !!field.when }
  const catalog = catalogs[field.catalog]
  const requiredControl = !generated.has(field.type) && field.type !== 'image' && setting(summary, 'required')?.editable !== false &&
    <DraftRequired dark={dark} field={field} conditions={conditions} update={update} />
  return <FieldDialogFrame dark={dark} title={title} close={close} dirty={field !== initial || !!changed || blocked}
    blocked={blocked || !!scopeIssue} save={() => {
      check(true)
      if (!issue && !blocked) apply(field, changed)
    }}>
    <FieldBasics {...parameters} draftRequired={requiredControl}>
      <TextEntry dark={dark} label={b('fieldKey')} description={b('invalidField')} value={field.key}
        change={key => update({ key })} />
      <TextEntry dark={dark} label={b('fieldName')} value={field.label} change={label => update({ label })} />
      <Choice dark={dark} label={b('type')} items={types} display={b} value={field.type} change={type => {
        if (type === field.type) return
        setChanged(undefined)
        setBlocked(false)
        const target = { ...summary, properties: fieldTypes.find(item => item.key === type)?.properties }
        const required = !generated.has(type) && type !== 'image' && setting(target, 'required')?.editable !== false
        update({ type, options: [], settings: commonSettings(field.settings, target), catalog: '', pipeline: false, reopen: false, moves: new Map(),
          when: required ? field.when : '', required: required && field.required })
      }} />
    </FieldBasics>
    {scoped && field.settings.hidden !== true && <TaskFieldScope dark={dark} csrfToken={csrfToken} value={field.taskScope} issue={scopeIssue}
      change={taskScope => update({ taskScope })} />}
    {field.type === 'image' && <Choice dark={dark} label={b('imageMode')} items={['none', 'avatar', 'cover']}
      display={key => b(key === 'none' ? 'plainImage' : key)} value={field.mode} change={mode => update({ mode })} />}
    {options && <FieldCatalog dark={dark} catalogs={catalogs} objects={objects} id={field.catalog}
      options={entries} onBlocked={setBlocked} select={field.pipeline || !setting(summary, 'optionSource')?.editable && field.type !== 'enum' && field.type !== 'multi_enum' ? undefined : catalog => {
        setChanged(undefined)
        const settings = withSetting(field.settings, 'defaultValue', undefined)
        if (catalogs[catalog]?.readOnly || catalogs[catalog]?.pipelineBound) delete settings.allowCustomOptions
        update({ catalog, settings })
      }} update={options => field.catalog ? setChanged(options) : update({ options })} />}
    <div className="grid items-end gap-2.5 empty:hidden @min-[26rem]:grid-cols-2">
      {options && !field.pipeline && setting(summary, 'allowCustomOptions')?.editable &&
        <Toggle label={b('allowCustomOptions')} dark={dark} disabled={catalog?.readOnly || catalog?.pipelineBound}
          checked={field.settings.allowCustomOptions === true}
          change={value => update({ settings: withSetting(field.settings, 'allowCustomOptions', value) })} />}
      {field.type === 'enum' && allowPipeline && !field.catalog && <Toggle dark={dark} label={b('pipeline')} checked={field.pipeline}
        change={pipeline => update({ pipeline, reopen: false, required: false, when: '',
          settings: withSetting(withSetting(field.settings, 'defaultValue', undefined), 'allowCustomOptions', undefined) })} />}
      {field.pipeline && <Toggle dark={dark} label={b('reopen')} checked={field.reopen} change={reopen => update({ reopen })} />}
    </div>
    {field.pipeline && <p className="text-sm text-muted">{b('pipelineHint')}</p>}
    {field.pipeline && <CardSection dark={dark} title={b('editMoves')}>
      <div className="grid gap-3 pt-2">
        {keys.length >= 3 && keys.every(Boolean) && new Set(keys).size === keys.length &&
          keys.slice(0, -2).map(from => <CrmField key={from} standalone dark={dark} widthUnits="full"
            fieldType="multi_enum" label={b('movesFrom') + ' ' + captions[from]}>
            {control => <MultiChoiceControl {...control} items={keys.filter(to => to !== from)} itemLabels={captions}
              value={destinations(field, keys, from)} emptyLabel={b('noMoves')} removeLabel={b('remove')}
              onValueChange={next => update({ moves: new Map(field.moves).set(from, next) })} />}
          </CrmField>)}
        <ButtonControl label={b('resetMoves')} appearance={action} disabled={!field.moves.size}
          onClick={() => update({ moves: new Map() })} />
      </div>
    </CardSection>}
    {descriptor && <BuilderParameters {...parameters} />}
    {descriptor && <BuilderFieldPreview dark={dark} csrfToken={csrfToken} object={object} name={field.key} descriptor={descriptor}
      settings={{ ...field.settings, label: field.label, required: field.required || field.pipeline,
        ...(optionValues && { options: optionValues }), ...(field.pipeline && keys.length && { defaultValue: keys[0] }) }} />}
    {checked && issue && <Alert dark={dark} tone="error" title={b(issue)} />}
  </FieldDialogFrame>
}
