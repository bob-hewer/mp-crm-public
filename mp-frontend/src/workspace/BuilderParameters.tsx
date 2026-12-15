import { useState } from 'react'
import { CheckboxControl } from '../ui/ValueControls'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { RecordInput } from './RecordInput'
import { display } from './schema'
import { BuilderCalculation } from './BuilderCalculation'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { optionRecord } from './BuilderOptions'
import {
  computed, initialValues, invalidFileLimits, localField, objectValue, setting, withSetting, type DraftField, type FieldSummary, type Manager, type ObjectSummary, type Settings,
} from './builder-model'

export type FieldParameters = {
  dark: boolean; csrfToken: string; type: string; field: FieldSummary; settings: Settings; update: (next: Settings) => void
  fieldTypes: Manager['fieldTypes']; drafts?: DraftField[]
  optionValues?: Settings[string][]
  object: string; objects: ObjectSummary[]; local: string[]; stage?: boolean; creating?: boolean; required?: boolean
}

export function declaredMembers(field: FieldSummary, key: string) {
  return objectValue(objectValue(setting(field, key)?.declaration?.shape).properties)
}

const defaultTypes = new Set(['short_text', 'long_text', 'rich_text', 'email', 'phone', 'url', 'boolean', 'integer',
  'decimal', 'currency', 'duration', 'date', 'datetime', 'enum', 'multi_enum', 'multi_email', 'multi_phone', 'multi_url', 'string_array'])

function exactInteger(value: string) {
  const num = Number(value)
  return /^-?\d+$/.test(value) && Number.isSafeInteger(num) ? num : value
}

// Both editors store only maxItems. Keep the previous bound locally so
// switching back to multiple files does not silently remove a custom limit.
export function FileSelection({ dark, minimum, maximum, change }: {
  dark: boolean; minimum: string; maximum: string; change: (value: string) => void
}) {
  const { b } = useBuilderLabels(dark)
  const single = Number(maximum) === 1
  const [previous, remember] = useState(single ? '' : maximum)
  const blocked = !single && Number(minimum) > 1
  return <Choice dark={dark} label={b('fileSelection')} items={['singleFile', 'multipleFiles']} display={b}
    value={single ? 'singleFile' : 'multipleFiles'} disabled={blocked}
    description={blocked ? b('singleFileMinimum') : undefined}
    change={mode => {
      if (mode === 'singleFile') {
        remember(maximum)
        change('1')
      } else change(previous)
    }} />
}

function DefaultValue({ dark, csrfToken, object, settings, update, type, optionValues, fieldTypes }: FieldParameters) {
  const { b } = useBuilderLabels(dark)
  const [issue, setIssue] = useState<string>()
  const value = settings.defaultValue
  const change = (v?: Settings[string]) => update(withSetting(settings, 'defaultValue', v))
  const label = b('defaultValue')
  if (type === 'boolean') return <Choice dark={dark} label={label} items={['noDefault', 'enabled', 'disabled']} display={b}
    value={value == null ? 'noDefault' : value ? 'enabled' : 'disabled'} change={v => change(v === 'noDefault' ? undefined : v === 'enabled')} />
  if (type === 'enum' || type === 'multi_enum') {
    const items = (optionValues ?? (Array.isArray(settings.options) ? settings.options : [])).map(optionRecord).filter(item => item?.active)
    const labels = Object.fromEntries(items.map(item => [item!.key, item!.label]))
    const keys = Object.keys(labels)
    if (!keys.length && value == null) return null
    if (type === 'multi_enum') return <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={label}>
      {control => <MultiChoiceControl {...control} items={keys} itemLabels={labels}
        value={Array.isArray(value) ? value.filter(v => typeof v === 'string') : []}
        onValueChange={next => change(next.length ? next : undefined)} emptyLabel={b('noDefault')} removeLabel={b('removeValue')} />}
    </CrmField>
    return <Choice dark={dark} label={label} items={['$none', ...keys]} value={String(value ?? '$none')}
      display={id => id === '$none' ? b('noDefault') : labels[id] ?? id} change={next => change(next === '$none' ? undefined : next)} />
  }
  const descriptor = fieldTypes.find(item => item.key === type)
  const name = 'defaultValue'
  const field = descriptor && localField(descriptor, name, { ...settings, label, required: false }, true)
  if (!field || field.relation) return null
  const valueKey = field.multiple ? name : field.attributes.find(attr => attr.role === 'value')?.key
  const unitKey = field.attributes.find(attr => attr.role === 'currency')?.key
  if (!valueKey || (type === 'currency' && !unitKey)) return null
  return <RecordInput dark={dark} mode="admin" csrfToken={csrfToken} name={name} field={field}
    row={{ object, id: '', values: initialValues(field, name) }} issue={issue} onInvalid={(_, next) => setIssue(next)}
    onChange={values => {
      const next = values[valueKey]
      if (next == null || Array.isArray(next) && !next.length || type === 'rich_text' && !display(field, values).trim()) change()
      else change(unitKey ? { value: next, currency: values[unitKey] } : next)
    }} />
}

export function BuilderParameters(props: FieldParameters) {
  const { dark, type, field, settings, update, stage, creating } = props
  const { b } = useBuilderLabels(dark)
  const can = (name: string) => setting(field, name)?.editable
  const write = (key: string, value?: Settings[string]) => update(withSetting(settings, key, value))
  const descriptor = props.fieldTypes.find(item => item.key === type)
  const formula = !stage && can('formula') && !computed.has(type) && !descriptor?.composition?.collection
  const automatic = formula && objectValue(settings.formula).enabled === true
  const flags = ['nullable', 'allowCreate', 'relativeDisplay', 'preserveEmpty']
    .concat(creating ? ['showInFeed', 'hidden', ...(stage ? [] : ['allowCustomOptions'])] : []).filter(can)
  const service = objectValue(settings.workflowService)
  const ints = ['start', 'digits', 'precision', ...(creating ? ['minLength', 'maxLength', 'minItems', 'maxItems'] : [])]
  const limits = ['min', 'max', ...ints].filter(can)
  const fileLimits = invalidFileLimits(type, settings)
  return <>
    {(computed.has(type) || formula) && <BuilderCalculation {...props} />}
    <div className="grid gap-3 empty:hidden sm:grid-cols-2">
      {creating && type === 'attachments' && can('maxItems') && <FileSelection dark={dark}
        minimum={String(settings.minItems ?? '')} maximum={String(settings.maxItems ?? '')}
        change={value => write('maxItems', exactInteger(value))} />}
      {limits.map(key => {
        const value = settings[key]
        const declaration = setting(field, key)?.declaration
        const integer = declaration?.kind === 'integer' || ints.includes(key) || type === 'integer' || type === 'duration'
        const invalid = integer && value != null && (typeof value !== 'number' ||
          value < (declaration?.minimum ?? Number.MIN_SAFE_INTEGER) || value > (declaration?.maximum ?? Number.MAX_SAFE_INTEGER))
        const conflict = fileLimits && (key === 'minItems' || key === 'maxItems')
        return <TextEntry key={key} dark={dark} label={b(key)} required={false} value={String(value ?? '')}
          issue={invalid ? b('invalidLimit') : conflict ? b('fileLimits') : undefined} change={v => write(key, integer ? exactInteger(v) : v)} />
      })}
      {['prefix', 'suffix', 'displayFormat', 'defaultCountry', 'currency', 'format']
        .filter(key => can(key) && !setting(field, key)?.declaration?.choices?.length)
        .map(key => <TextEntry key={key} dark={dark} label={b(key === 'currency' ? 'fixedCurrency' : key)}
          required={false} value={String(settings[key] ?? '')} change={v => write(key, v)} />)}
      {['displayMode', 'displayFormat', 'version', ...(creating ? ['editability'] : ['mode'])].filter(can).map(key => {
        const desc = setting(field, key)?.declaration
        const values = desc?.integerChoices?.map(String) ?? desc?.choices
        if (!values?.length) return null
        return <Choice key={key} dark={dark} label={b(key === 'mode' ? 'imageMode' : key)}
          value={String(settings[key] ?? '$default')} items={['$default', ...values]}
          display={item => item === '$default' ? b('automatic') : desc?.integerChoices ? item : b(item === 'none' ? 'plainImage' : item)}
          change={item => write(key, item === '$default' ? undefined : desc?.integerChoices ? Number(item) : item)} />
      })}
      {flags.map(key => <Toggle key={key} label={b(key)} dark={dark}
        checked={(settings[key] ?? setting(field, key)?.value ?? (key === 'nullable' || key === 'preserveEmpty')) === true}
        change={value => write(key, value)} />)}
      {can('protected') && <CrmField dark={dark} label={b('protected')} standalone hideLabel widthUnits="full" fieldType="boolean">
        {control => <CheckboxControl {...control} checked={(settings.protected ?? setting(field, 'protected')?.value) === true}
          onCheckedChange={checked => write('protected', checked)} />}
      </CrmField>}
      {can('workflowService') && Object.hasOwn(declaredMembers(field, 'workflowService'), 'publishExternal') &&
        <Toggle dark={dark} label={b('workflowService.publishExternal')} checked={service.publishExternal === true}
          change={publishExternal => write('workflowService', { ...service, publishExternal })} />}
      {!automatic && !stage && can('defaultValue') && defaultTypes.has(type) && <DefaultValue key={type} {...props} />}
    </div>
  </>
}
