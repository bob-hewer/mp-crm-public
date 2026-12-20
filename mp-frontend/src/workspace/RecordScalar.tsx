import { useContext } from 'react'
import { Temporal } from 'temporal-polyfill'
import { PreferencesContext } from './preferences'
import { useFieldDisplay, localDateTime, usePhoneCountry, usePhoneFormat } from './field-display'
import type { RecordProjection, RecordValues } from '../records'
import { InputControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { displayUrl } from '../ui/contact-value'
import { CardTitleControl } from '../ui/card/CardFrame'
import { durationSeconds, temporalIssue } from '../ui/calendar-values'
import { ComboboxControl, SelectControl } from '../ui/ChoiceControls'
import type { FieldControl } from '../ui/CrmField'
import { currencyChoices } from '../ui/currencies'
import { CurrencyControl } from '../ui/CurrencyControl'
import { describeIssue } from '../ui/feedback/messages'
import { checkInput, type EditorField } from '../ui/feedback/validation'
import { useInlineCopy } from '../ui/FieldActions'
import { useFieldDraft, useFieldSession } from '../ui/field-edit'
import { useFieldContent } from '../ui/field-presentation'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { PhoneControl } from '../ui/PhoneControl'
import { UrlControl } from '../ui/UrlControl'
import { CheckboxControl, SwitchControl, TextareaControl } from '../ui/ValueControls'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { catalogOnly, options } from './schema'
import { CatalogIcon } from '../ui/CatalogIcon'

export const scalarTypes = new Set([
  'short_text', 'long_text', 'phone', 'url', 'email', 'boolean', 'integer', 'decimal',
  'currency', 'date', 'datetime', 'duration', 'enum', 'multi_enum',
])

type Value = string | string[] | boolean | null
type Draft = { value: Value; unit: string }
type Parsed = { values: RecordValues; issue?: string; warning?: string }

function duration(seconds: number) {
  return [Math.floor(seconds / 86400), Math.floor(seconds / 3600) % 24, Math.floor(seconds / 60) % 60, seconds % 60]
    .map(value => String(value).padStart(2, '0')).join(':')
}

export function RecordScalar({ control, name, field, row, mode, onChange, onInvalid, cardTitle, onCreateOption }: RecordInputProps & {
  control: FieldControl
  onCreateOption?: (label: string, select: (key: string) => void) => void
}) {
  const { t, locale, feedback } = useInputLabels()
  const kind = field.component ?? field.type
  const key = field.attributes.find(item => item.role === 'value')!.key
  const currency = field.attributes.find(item => item.role === 'currency')?.key
  const fixed = typeof field.settings?.currency === 'string' ? field.settings.currency : undefined
  const choices = options(field)
  const allowed = row.ruleStates?.[name]?.optionKeys
  const items = choices.filter(item => item.active && (!allowed || allowed.includes(item.key))).map(item => item.key)
  const itemLabels = Object.fromEntries(choices.map(item => [item.key, item.label]))
  const settings: NonNullable<EditorField['settings']> = { ...field.settings, options: choices,
    required: mode === 'saved' && control.required }
  const session = useFieldSession()
  const editing = session?.editing
  const { timeZone, availableCurrencies, defaultCurrency } = useContext(PreferencesContext)
  const country = usePhoneCountry(field)
  const formatPhone = usePhoneFormat(field)
  const display = useFieldDisplay()
  function read(record: RecordProjection): Draft {
    const saved = record.values[key]
    const stored = currency && record.values[currency]
    let value: Value
    if (kind === 'multi_enum') value = Array.isArray(saved) ? saved.filter(item => typeof item === 'string') : []
    else if (kind === 'boolean') value = typeof saved === 'boolean' ? saved : null
    else if (kind === 'duration' && typeof saved === 'number') value = duration(saved)
    else if (kind === 'datetime' && typeof saved === 'string') value = localDateTime(saved, timeZone)
    else value = saved == null ? '' : String(saved)
    return { value, unit: typeof stored === 'string' ? stored : '' }
  }

  function parse({ value, unit }: Draft): Parsed {
    const text = String(value ?? '')
    if (kind === 'date' || kind === 'datetime') {
      if (!text) return { values: { [key]: null }, issue: settings.required ? feedback('required') : undefined }
      const invalid = temporalIssue(kind, text)
      if (invalid) return { values: { [key]: text }, issue: t(invalid) }
      if (kind === 'date') return { values: { [key]: text } }
      const local = Temporal.PlainDateTime.from(text)
      const instant = local.toZonedDateTime(timeZone)
      if (!local.equals(instant.toPlainDateTime())) return { values: { [key]: text }, issue: t('calendarTimeFormat') }
      return { values: { [key]: new Date(instant.epochMilliseconds).toISOString() } }
    }
    const input = kind === 'duration' && text ? durationSeconds(text, 'seconds') : value
    if (input === undefined) return { values: { [key]: text }, issue: feedback('incomplete_value') }
    const result = checkInput({ type: currency ? 'decimal' : kind, settings }, input)
    const amount = result.status === 'ok' ? result.value : input
    const values: RecordValues = { [key]: amount }
    if (currency) values[currency] = amount == null ? null : unit || null
    if (result.status === 'invalid' || result.status === 'incomplete') return { values, issue: describeIssue(result, feedback) }
    if (currency && amount != null && !unit) return { values, issue: feedback('invalid_currency') }
    return { values, warning: result.status === 'ok' && result.warning ? feedback(result.warning.code) : undefined }
  }
  const [draft, change] = useFieldDraft(() => read(row), draft => parse(draft).values, read, value => {
    const result = parse(value)
    return result.issue ? { issue: result.issue } : { value, warning: result.warning }
  }, { field: name, local: mode !== 'saved' ? { row, onChange(next) {
    const result = parse(next)
    onInvalid?.(name, result.issue)
    onChange?.(result.values)
  } } : undefined })
  const { unit } = draft
  // Keep the unfiltered snapshot in useFieldDraft. Changing a neighbouring
  // field must never submit a replacement for a currently hidden selection.
  const visible = (key: string) => !catalogOnly(field) || Object.hasOwn(itemLabels, key)
  const value = kind === 'multi_enum' && Array.isArray(draft.value) ? draft.value.filter(visible) :
    kind === 'enum' && typeof draft.value === 'string' && !visible(draft.value) ? '' : draft.value
  const text = String(value ?? '')
  const update = (value: Value) => change({ value, unit })
  const clearLabel = editing ? t('clear') : undefined
  const clear = clearLabel ? { label: clearLabel, onClear: () => update('') } : undefined
  const byKey = new Map(choices.map(item => [item.key, item]))
  function leading(key: string) {
    const name = byKey.get(key)?.icon
    return name ? <CatalogIcon name={name} /> : undefined
  }
  const renderChoice = choices.some(item => item.icon) ? (key: string) => {
    const icon = leading(key)
    return <span className="flex min-w-0 items-center gap-1">
      {icon && <span className="size-icon-sm shrink-0 [&_svg]:size-full">{icon}</span>}
      <span className="truncate">{itemLabels[key] ?? key}</span>
    </span>
  } : undefined
  const full = Array.isArray(value) && (value.length >= (settings.maxItems ?? 2048) ||
    value.some(key => byKey.get(key)?.active === false))
  const create = onCreateOption && !full && choices.length < 1000 ? {
    label: t('createOption'), unavailable: choices.filter(item => !item.active).map(item => item.label),
    onCreate(label: string) {
      onCreateOption(label, key => {
        change(previous => {
          if (kind === 'enum') return { ...previous, value: key }
          const values = Array.isArray(previous.value) ? previous.value : []
          return { ...previous, value: values.includes(key) ? values : [...values, key] }
        })
        session?.finish(true)
      })
    },
  } : undefined
  const view = !editing && text && (kind === 'datetime' || kind === 'date') && (field.settings?.displayFormat || field.settings?.relativeDisplay)
    ? display(field, row.values, name) : undefined
  const selected = value === null ? 'unset' : value ? 'yes' : 'no'
  const shown = kind === 'phone' ? formatPhone(text) : kind === 'url' ? displayUrl(text) : view || text
  const copyText = field.booleanLabels?.[selected] ?? shown
  const toggle = kind === 'boolean' && !field.booleanLabels && field.settings?.displayMode !== 'select'
  const externalCopy = cardTitle || toggle
  useFieldContent({ filled: !!shown, copyText: externalCopy ? copyText : undefined })
  const choice = kind === 'multi_enum' || kind === 'boolean' || (kind === 'enum' && !create)
  const endContent = useInlineCopy(externalCopy ? undefined : copyText, choice)
  const input = { ...control, endContent, value: text, onValueChange: update }
  const select = { ...control, endContent, items, itemLabels, emptyLabel: t('empty') }
  const boolean = { label: control.label, checked: value === true, onCheckedChange: (checked: boolean) => update(checked),
    appearance: control.appearance }
  if (cardTitle && kind === 'short_text') return <CardTitleControl control={control} value={text} onChange={update} />
  switch (kind) {
    case 'boolean':
      if (field.booleanLabels) return <SelectControl {...control} endContent={endContent} items={field.settings?.nullable && !control.required ?
        ['yes', 'no', 'unset'] : ['yes', 'no']} emptyLabel={t('empty')} itemLabels={field.booleanLabels} value={selected}
        onValueChange={choice => update(choice === null || choice === 'unset' ? null : choice === 'yes')} />
      if (field.settings?.displayMode === 'select') return <SelectControl {...control} endContent={endContent} items={['yes', 'no']}
        emptyLabel={t('empty')} itemLabels={{ yes: t('yes'), no: t('no') }}
        value={value === null ? null : value ? 'yes' : 'no'}
        onValueChange={choice => update(choice === null ? null : choice === 'yes')} />
      return field.settings?.displayMode === 'checkbox' ? <CheckboxControl {...boolean} /> : <SwitchControl {...boolean} />
    case 'enum': return create ? <ComboboxControl {...control} endContent={endContent} items={items} emptyLabel={t('empty')} create={create}
      itemToStringLabel={key => itemLabels[key] ?? key} renderItem={renderChoice} clearLabel={clearLabel}
      value={text || null} onValueChange={update} />
      : <SelectControl {...select} renderItem={renderChoice} value={text || null} onValueChange={update} />
    case 'multi_enum': return <MultiChoiceControl {...select} create={create} leading={leading} accent={key => byKey.get(key)?.color} removeLabel={t('remove')} value={Array.isArray(value) ? value : []}
      onValueChange={update} />
    case 'currency': {
      const choices = currencyChoices(availableCurrencies)
      // Keep the suggestion out of the draft until the user enters an amount.
      const selected = unit || fixed || choices.find(code => code === field.settings?.defaultCurrency) || defaultCurrency || ''
      return <CurrencyControl {...control} endContent={endContent} locale={locale} unitLabel={t('unit')} emptyLabel={t('empty')}
        value={{ amount: text, unit: selected }} units={fixed ? choices.filter(code => code === fixed) : choices}
        clearLabel={clearLabel} onValueChange={next => change({ value: next.amount, unit: next.unit })} />
    }
    case 'date':
    case 'datetime':
    case 'duration': return <CalendarControl {...input} displayText={view} kind={kind} locale={locale} t={t}
      clearLabel={clearLabel} durationPrecision="seconds" />
    case 'long_text': return <TextareaControl {...input} clear={clear} />
    case 'phone': return <PhoneControl {...input} formatPhone={formatPhone} defaultCountry={country} countryLabel={t('country')} locale={locale} clearLabel={clearLabel} />
    case 'url': return <UrlControl {...input} clearLabel={clearLabel} />
    default: return <InputControl {...input} clear={clear}
      inputMode={kind === 'integer' ? 'numeric' : kind === 'decimal' ? 'decimal' : kind === 'email' ? 'email' : 'text'} />
  }
}
