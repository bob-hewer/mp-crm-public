import { useContext, useState, type ReactNode } from 'react'
import { currencyChoices, currencyLabels } from '../ui/currencies'
import { availableCountry, phoneRegions } from '../ui/phone-regions'
import { CheckboxControl } from '../ui/ValueControls'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { LocaleChoice } from './LocaleChoices'
import { PreferencesContext } from './preferences'
import { RecordInput } from './RecordInput'
import { display } from './schema'
import { BuilderCalculation } from './BuilderCalculation'
import { Choice, Description, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { optionRecord } from './BuilderOptions'
import {
  computed, generated, initialValues, invalidFileLimits, localField, objectValue, setting, withSetting, type DraftField, type FieldSummary, type Manager, type ObjectSummary, type Settings,
} from './builder-model'

export type FieldParameters = {
  dark: boolean; csrfToken: string; type: string; field: FieldSummary; settings: Settings; update: (next: Settings) => void
  maxHops?: number
  fieldTypes: Manager['fieldTypes']; drafts?: DraftField[]
  optionValues?: Settings[string][]
  object: string; objects: ObjectSummary[]; local: string[]; stage?: boolean; creating?: boolean
}

export function declaredMembers(field: FieldSummary, key: string) {
  return objectValue(objectValue(setting(field, key)?.declaration?.shape).properties)
}

const defaultTypes = new Set(['short_text', 'long_text', 'rich_text', 'email', 'phone', 'url', 'boolean', 'integer',
  'decimal', 'currency', 'duration', 'date', 'datetime', 'enum', 'multi_enum', 'multi_email', 'multi_phone', 'multi_url', 'string_array', 'checklist'])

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
    const empty = !keys.length && value == null
    if (type === 'multi_enum') return <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={label} disabled={empty}>
      {control => <MultiChoiceControl {...control} items={keys} itemLabels={labels}
        value={Array.isArray(value) ? value.filter(v => typeof v === 'string') : []}
        onValueChange={next => change(next.length ? next : undefined)} emptyLabel={b('noDefault')} removeLabel={b('removeValue')} />}
    </CrmField>
    return <Choice dark={dark} label={label} disabled={empty} items={['$none', ...keys]} value={String(value ?? '$none')}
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

const commonFlags = ['protected', 'hidden', 'visible', 'showInFeed']

// Keep authored presentation settings when switching field types. A default,
// formula, constraint or option binding may have a different value contract.
export function commonSettings(settings: Settings, target: FieldSummary) {
  const next: Settings = {}
  for (const key of ['description', 'descriptionEnabled', ...commonFlags, 'editability']) {
    const property = setting(target, key)
    if (!property?.editable || !Object.hasOwn(settings, key)) continue
    if (property.declaration?.choices && !property.declaration.choices.includes(String(settings[key]))) continue
    next[key] = settings[key]
  }
  return next
}

// Drafts and published fields share this layout. Key, name and type are
// supplied by the caller because publication locks the key and type.
export function FieldBasics({ children, draftRequired, readOnly, ...props }: FieldParameters & {
  children: ReactNode; draftRequired?: ReactNode; readOnly?: boolean
}) {
  const { dark, type, field, settings, update, stage, creating } = props
  const { b } = useBuilderLabels(dark)
  const can = (name: string) => setting(field, name)?.editable
  const write = (key: string, value?: Settings[string]) => update(withSetting(settings, key, value))
  const descriptor = props.fieldTypes.find(item => item.key === type)
  const formula = !stage && can('formula') && !computed.has(type) && !descriptor?.composition?.collection
  const help = typeof settings.description === 'string' ? settings.description : ''
  const enabled = settings.descriptionEnabled === true || settings.descriptionEnabled == null && !!help.trim()
  const automatic = generated.has(type) || objectValue(settings.formula ?? setting(field, 'formula')?.value).enabled === true
  const editing = setting(field, 'editability')
  const modes = editing?.declaration?.choices
  const mode = automatic ? 'read_only' : settings.editability ?? editing?.value
  function restriction(value: 'read_only' | 'api_only') {
    return <Toggle dark={dark} label={b(value)} checked={mode === value}
      disabled={!editing?.editable || automatic || !modes?.includes(value) || mode === (value === 'read_only' ? 'api_only' : 'read_only')}
      change={checked => write('editability', checked ? value : 'editable')} />
  }
  const grid = 'grid min-w-0 grid-cols-1 items-end gap-2.5 empty:hidden @min-[26rem]:grid-cols-2'
  function flag(key: string) {
    if (!can(key)) return null
    return <Toggle label={b(key)} dark={dark} checked={(settings[key] ?? setting(field, key)?.value ?? (key === 'showInFeed')) === true}
      change={value => write(key, value)} />
  }
  function pair(left: ReactNode, right: ReactNode) {
    return <div className={grid}>
      {left}
      {right && <div className="min-w-0 empty:hidden @min-[26rem]:col-start-2">{right}</div>}
    </div>
  }
  return <>
    <div className={grid}>{children}</div>
    {!readOnly && <>
      {can('description') && <>
        {can('descriptionEnabled') && <CrmField standalone hideLabel widthUnits="full" fieldType="boolean" dark={dark} label={b('description')}>
          {control => <CheckboxControl {...control} checked={enabled} onCheckedChange={next => write('descriptionEnabled', next)}
            appearance={{ ...control.appearance, variant: 'none' }} />}
        </CrmField>}
        {(enabled || !can('descriptionEnabled')) && <Description dark={dark} label={b('description')}
          value={help} change={v => write('description', v)} />}
      </>}
      {pair(!stage && !automatic && (creating ? draftRequired : flag('required')), flag('protected'))}
      {pair(flag('hidden'), can('visible') && <Toggle dark={dark} label={b('visible')}
        disabled={(settings.hidden ?? setting(field, 'hidden')?.value) === true}
        checked={(settings.visible ?? setting(field, 'visible')?.value) !== false} change={value => write('visible', value)} />)}
      {pair(flag('showInFeed'), null)}
      {editing && pair(restriction('read_only'), restriction('api_only'))}
      {!automatic && !stage && can('defaultValue') && defaultTypes.has(type) && <DefaultValue key={`default:${type}`} {...props} />}
      {formula && <BuilderCalculation key={`formula:${type}`} {...props} />}
    </>}
  </>
}

export function BuilderParameters(props: FieldParameters) {
  const { dark, type, field, settings, update, creating } = props
  const { b, i18n } = useBuilderLabels(dark)
  const { availableCurrencies, availableCountries } = useContext(PreferencesContext)
  const regions = phoneRegions[i18n.locale === 'en' ? 'en' : 'ru']
  const can = (name: string) => setting(field, name)?.editable
  const write = (key: string, value?: Settings[string]) => update(withSetting(settings, key, value))
  const fixedCurrency = type === 'currency' && objectValue(settings.formula).enabled === true
  const flags = ['nullable', 'relativeDisplay', 'preserveEmpty'].filter(can)
  const service = objectValue(settings.workflowService)
  const ints = ['start', 'digits', 'precision', ...(creating ? ['minLength', 'maxLength', 'minItems', 'maxItems'] : [])]
  const limits = ['min', 'max', ...ints].filter(can)
  const fileLimits = invalidFileLimits(type, settings)
  return <>
    {computed.has(type) && <BuilderCalculation key={type} {...props} />}
    <div className="grid min-w-0 gap-2.5 empty:hidden @min-[26rem]:grid-cols-2">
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
      {can('currency') && <LocaleChoice dark={dark} required={fixedCurrency} label={b('fixedCurrency')} fallback={b('noFixedCurrency')}
        items={currencyChoices(availableCurrencies)} labels={currencyLabels(i18n.locale)}
        value={typeof settings.currency === 'string' ? settings.currency : undefined} change={code => write('currency', code)} />}
      {!fixedCurrency && !settings.currency && can('defaultCurrency') && <LocaleChoice dark={dark}
        label={i18n._('settings.defaultCurrency')} fallback={b('inheritLocale')}
        items={currencyChoices(availableCurrencies)} labels={currencyLabels(i18n.locale)}
        value={typeof settings.defaultCurrency === 'string' ? settings.defaultCurrency : undefined}
        change={code => write('defaultCurrency', code)} />}
      {can('defaultCountry') && <LocaleChoice dark={dark} label={b('defaultCountry')} fallback={b('inheritLocale')}
        items={regions.choices(availableCountries)} labels={regions.labels}
        value={availableCountry(availableCountries, settings.defaultCountry)} change={code => write('defaultCountry', code)} />}
      {['prefix', 'suffix', 'displayFormat', 'format']
        .filter(key => can(key) && !setting(field, key)?.declaration?.choices?.length)
        .map(key => <TextEntry key={key} dark={dark} label={b(key)}
          required={false} value={String(settings[key] ?? '')} change={v => write(key, v)} />)}
      {['displayMode', 'displayFormat', 'version', ...(creating ? [] : ['mode'])].filter(can).map(key => {
        const desc = setting(field, key)?.declaration
        const values = desc?.integerChoices?.map(String) ?? desc?.choices
        if (!values?.length) return null
        return <Choice key={key} dark={dark} label={b(key === 'mode' ? 'imageMode' : key)}
          value={String(settings[key] ?? '$default')} items={['$default', ...values]}
          display={item => item === '$default' ? b('automatic') : desc?.integerChoices ? item : b(item === 'none' ? 'plainImage' : item)}
          change={item => write(key, item === '$default' ? undefined : desc?.integerChoices ? Number(item) : item)} />
      })}
      {flags.map(key => {
        const value = settings[key] ?? setting(field, key)?.value
        const checked = (value ?? (key === 'nullable' || key === 'preserveEmpty')) === true
        return <Toggle key={key} label={b(key)} dark={dark} checked={checked} change={next => write(key, next)} />
      })}
      {['api', 'query', 'presentation'].map(group => {
        const prefix = '/settings/' + group + '/'
        const members = can(group) ? Object.keys(declaredMembers(field, group)) :
          field.properties?.filter(p => p.editable && p.path.startsWith(prefix)).map(p => p.path.slice(prefix.length))
        if (!members?.length) return null
        const explicit = objectValue(settings[group])
        const effective = objectValue(setting(field, group)?.value)
        return <fieldset key={group} className="col-span-full grid min-w-0 gap-2 @min-[26rem]:grid-cols-2">
          <legend className="mb-2 font-semibold">{b(group)}</legend>
          {members.map(member => <Toggle key={member} dark={dark} label={b(group + '.' + member)}
            checked={(explicit[member] ?? effective[member] ?? setting(field, group + '/' + member)?.value) !== false}
            change={value => write(group, { ...explicit, [member]: value })} />)}
        </fieldset>
      })}
      {can('workflowService') && Object.hasOwn(declaredMembers(field, 'workflowService'), 'publishExternal') &&
        <Toggle dark={dark} label={b('workflowService.publishExternal')} checked={service.publishExternal === true}
          change={publishExternal => write('workflowService', { ...service, publishExternal })} />}
    </div>
  </>
}
