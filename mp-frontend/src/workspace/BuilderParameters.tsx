import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { TextareaControl } from '../ui/ValueControls'
import { BuilderCalculation } from './BuilderCalculation'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { optionRecord } from './BuilderOptions'
import {
  computed, objectValue, setting, withSetting, type DraftField, type FieldSummary, type Manager, type ObjectSummary, type Settings,
} from './builder-model'

export type FieldParameters = {
  dark: boolean; type: string; field: FieldSummary; settings: Settings; update: (next: Settings) => void
  fieldTypes: Manager['fieldTypes']; drafts?: DraftField[]
  optionValues?: Settings[string][]
  object: string; objects: ObjectSummary[]; local: string[]; stage?: boolean; creating?: boolean
}

const groups = {
  api: ['read', 'write'], query: ['filter', 'sort', 'search'], workflowService: ['publishExternal'],
  presentation: ['create', 'detail', 'compact', 'list', 'layoutEditor', 'copyable', 'inlineEditable'],
}

export function declaredMembers(field: FieldSummary, key: string) {
  return objectValue(objectValue(setting(field, key)?.declaration?.shape).properties)
}

const stringList = new Set(['multi_email', 'multi_phone', 'multi_url', 'string_array'])
const defaultTypes = new Set(['short_text', 'long_text', 'email', 'phone', 'url', 'boolean', 'integer',
  'decimal', 'currency', 'duration', 'date', 'datetime', 'enum', 'multi_enum', ...stringList])

function exactInteger(value: string) {
  const num = Number(value)
  return /^-?\d+$/.test(value) && Number.isSafeInteger(num) ? num : value
}

function DefaultValue({ dark, settings, update, type, optionValues }: FieldParameters) {
  const { b } = useBuilderLabels(dark)
  const value = settings.defaultValue
  const change = (v?: Settings[string]) => update(withSetting(settings, 'defaultValue', v))
  const label = b('defaultValue')
  if (type === 'boolean') return <Choice dark={dark} label={label} items={['inherit', 'enabled', 'disabled']} display={b}
    value={value == null ? 'inherit' : value ? 'enabled' : 'disabled'} change={v => change(v === 'inherit' ? undefined : v === 'enabled')} />
  if (type === 'currency') {
    const current = objectValue(value)
    return <>
      <TextEntry dark={dark} label={label} required={false} value={String(current.value ?? '')}
        change={v => change(v ? { ...current, value: v, currency: current.currency ?? settings.currency ?? '' } : undefined)} />
      <TextEntry dark={dark} label={b('defaultCurrency')} required={false} value={String(current.currency ?? settings.currency ?? '')}
        change={currency => change({ ...current, currency })} />
    </>
  }
  if (stringList.has(type)) {
    return <CrmField dark={dark} standalone widthUnits="full" fieldType="long_text" label={label} description={b('onePerLine')}>
      {control => <TextareaControl {...control} autoRows={4} value={Array.isArray(value) ? value.join('\n') : ''}
        onValueChange={text => change(text ? text.split('\n') : undefined)} />}
    </CrmField>
  }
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
  return <TextEntry dark={dark} label={label} required={false} value={String(value ?? '')}
    change={v => change(type === 'integer' || type === 'duration' ? exactInteger(v) : v)} />
}

export function BuilderParameters(props: FieldParameters) {
  const { dark, type, field, settings, update, stage, creating } = props
  const { b } = useBuilderLabels(dark)
  const can = (name: string) => setting(field, name)?.editable
  const write = (key: string, value?: Settings[string]) => update(withSetting(settings, key, value))
  const flags = ['nullable', 'allowCreate', 'relativeDisplay', 'preserveEmpty', 'protected']
    .concat(creating ? ['showInFeed', 'hidden', ...(stage ? [] : ['allowCustomOptions'])] : []).filter(can)
  const ints = ['start', 'digits', 'precision', ...(creating ? ['minLength', 'maxLength', 'minItems', 'maxItems'] : [])]
  const limits = ['min', 'max', ...ints].filter(can)
  return <>
    {computed.has(type) && <BuilderCalculation {...props} />}
    <div className="grid gap-3 empty:hidden sm:grid-cols-2">
      {limits.map(key => {
        const value = settings[key]
        const declaration = setting(field, key)?.declaration
        const integer = declaration?.kind === 'integer' || ints.includes(key) || type === 'integer' || type === 'duration'
        const invalid = integer && value != null && (typeof value !== 'number' ||
          value < (declaration?.minimum ?? Number.MIN_SAFE_INTEGER) || value > (declaration?.maximum ?? Number.MAX_SAFE_INTEGER))
        return <TextEntry key={key} dark={dark} label={b(key)} required={false} value={String(value ?? '')}
          issue={invalid ? b('invalidLimit') : undefined} change={v => write(key, integer ? exactInteger(v) : v)} />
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
          display={item => item === '$default' ? b('inherit') : desc?.integerChoices ? item : b(item === 'none' ? 'plainImage' : item)}
          change={item => write(key, item === '$default' ? undefined : desc?.integerChoices ? Number(item) : item)} />
      })}
      {flags.map(key => <Flag key={key} label={b(key)} value={settings[key]} dark={dark} change={value => write(key, value)} />)}
      {!stage && can('defaultValue') && defaultTypes.has(type) && <DefaultValue {...props} />}
    </div>
    {Object.entries(groups).map(([group, fields]) => {
      if (!can(group)) return null
      const members = declaredMembers(field, group)
      const offered = fields.filter(key => Object.hasOwn(members, key))
      if (!offered.length) return null
      const current = objectValue(settings[group])
      return <section key={group} className="grid gap-2">
        <h3 className="font-semibold">{b(group)}</h3>
        <div className="grid gap-2 sm:grid-cols-2">
          {offered.map(key => <Flag key={key} dark={dark} label={b(group + '.' + key)} value={current[key]} change={value => {
            const next = withSetting(current, key, value)
            write(group, Object.keys(next).length ? next : undefined)
          }} />)}
        </div>
      </section>
    })}
  </>
}

function Flag({ label, value, dark, change }: {
  label: string; value?: Settings[string]; dark: boolean; change: (value?: boolean) => void
}) {
  const { b } = useBuilderLabels(dark)
  return <Choice dark={dark} label={label} items={['inherit', 'enabled', 'disabled']} display={b}
    value={value == null ? 'inherit' : value ? 'enabled' : 'disabled'}
    change={item => change(item === 'inherit' ? undefined : item === 'enabled')} />
}
