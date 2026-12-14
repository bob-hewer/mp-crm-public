import { Field } from '@base-ui/react/field'
import { parseIncompletePhoneNumber } from 'libphonenumber-js'
import type { ReactNode, Ref } from 'react'
import { parsePhoneNumber } from 'react-phone-number-input'
import type en from '../../resources/i18n/en/fields.json'
import { InputControl, type InputControlProps } from './ActionControls'
import { CalendarControl } from './CalendarControl'
import { calendarFormats, temporalIssue } from './calendar-values'
import { SelectControl } from './ChoiceControls'
import { CollectionControl } from './CollectionControl'
import { ControlGroup } from './ControlGroup'
import { MultiChoiceControl } from './MultiChoiceControl'
import { CurrencyControl } from './CurrencyControl'
import { UrlControl, withUrlScheme } from './UrlControl'
import { PhoneControl } from './PhoneControl'
import { CopyFieldValue } from './FieldActions'
import { Tag } from './Tag'
import type { FieldControl } from './CrmField'
import { SwitchControl, TextareaControl } from './ValueControls'
import { AttachmentControl } from './AttachmentControl'
import { useFieldDraft, useFieldSession, type PreparedDraft } from './field-edit'
import { describeIssue, feedbackLabels } from './feedback/messages'
import { checkInput, unfamiliarZone } from './feedback/validation'
import { useFieldContent, useFieldPresentation } from './field-presentation'
import type { Labels } from './primitive-preview'

export type FieldLabels = (key: keyof typeof en | Parameters<Labels>[0]) => string
export const sections = {
  details: ['short_text', 'integer', 'decimal', 'currency', 'date', 'datetime', 'duration', 'boolean', 'long_text'],
  calendarTools: ['time', 'dateRange', 'datetimeRange'],
  contacts: ['phone', 'email', 'url', 'contact'],
  links: ['enum', 'multi_enum'],
  collections: ['string_array', 'multi_phone', 'multi_email', 'multi_url', 'multi_contact', 'attachments'],
} as const

export function staticValues(t: FieldLabels, locale: 'ru' | 'en') {
  const { display } = calendarFormats[locale]
  return {
    auto_number: 'ALB-0042', expression: t('amount'), lookup: t('studio'), rollup: '9',
    createdAt: display('2026-10-03 12:45'), createdBy: t('editor'), updatedAt: display('2026-10-08 15:10'), updatedBy: t('producer'),
    uuid: 'c744a3cc-4ff5-4e06-9d69-bfb3fc093bcb',
  }
}

type Sample = FieldControl & { t: FieldLabels; locale?: 'ru' | 'en' }
type FieldType = typeof sections[keyof typeof sections][number]
const temporalValues = {
  date: '2026-11-20', datetime: '2026-10-12 11:30', duration: '00:01:30',
  time: '10:15', dateRange: '2026-10-12 – 2026-10-16', datetimeRange: '2026-10-12 11:30 – 2026-10-12 13:00',
}
const contactTypes = ['email', 'phone', 'url'] as const
// Native email inputs convert international domains to ASCII. Address fields
// keep the exact draft until commit and hint the appropriate mobile keyboard.
const examples = {
  phone: { initial: '+12025550129' },
  email: { inputMode: 'email' as const, initial: 'studio@example.org' },
  url: { inputMode: 'url' as const, initial: 'https://example.org' },
}

type Binding<T> = { value: T; onValueChange: (value: T) => void }

function Draft<T>({ initial, display, inlineCopy, prepare, children }: {
  prepare?: (input: T) => PreparedDraft<T>
  inlineCopy?: boolean
  initial: T
  display: (value: T) => string
  children: (binding: Binding<T>, endContent?: ReactNode) => ReactNode
}) {
  const [value, onValueChange] = useFieldDraft<T>(initial, undefined, undefined, prepare)
  const text = display(value)
  const copy = useFieldContent({ filled: !!text, copyText: inlineCopy ? undefined : text })
  return children({ value, onValueChange }, inlineCopy && copy && text ? <CopyFieldValue value={text} labels={copy} /> : undefined)
}

function clearText(label: string | undefined, change: (value: string) => void) {
  return label ? { label, onClear: () => change('') } : undefined
}

function SampleInput({ initial, clearLabel, prepare, ...control }: InputControlProps & {
  initial: string
  clearLabel?: string
  prepare?: (input: string) => PreparedDraft<string>
}) {
  const [value, onValueChange] = useFieldDraft(initial, undefined, undefined, prepare)
  const copy = useFieldContent({ filled: !!value })
  return <InputControl {...control} value={value} onValueChange={onValueChange} clear={clearText(clearLabel, onValueChange)}
    endContent={copy && value ? <CopyFieldValue value={value} labels={copy} /> : undefined} />
}

type ContactValue = { kind: typeof contactTypes[number]; text: string; note: string }
const emptyContact: ContactValue = { kind: 'email', text: '', note: '' }
const diagnostics = { en: feedbackLabels('en'), ru: feedbackLabels('ru') }

function displayPhone(value: string) {
  return parsePhoneNumber(value, { extract: false })?.formatInternational() ?? value
}

function displayContact({ kind, text, note }: ContactValue) {
  return [kind === 'phone' ? displayPhone(text) : text, note].filter(Boolean).join(' · ')
}

function Contact({ label, appearance, t, locale = 'ru', ref, disabled, placeholder, hideKind, clearLabel, endContent, value, onValueChange }: Sample & Binding<ContactValue> & {
  placeholder?: string
  hideKind?: boolean
  endContent?: ReactNode
  clearLabel?: string
  ref?: Ref<HTMLInputElement>
}) {
  const { linear } = useFieldPresentation()
  const options = [t('mailKind'), t('phoneKind'), t('webKind')]
  const input = { ref, label, appearance, endContent, value: value.text, onValueChange: (text: string) => onValueChange({ ...value, text }) }
  const entry = value.kind === 'phone'
    ? <PhoneControl {...input} locale={locale} countryLabel={t('country')} clearLabel={clearLabel} />
    : value.kind === 'url' ? <UrlControl {...input} placeholder={placeholder} clearLabel={clearLabel} />
    : <InputControl {...input} type="text" inputMode="email" addHint={!!placeholder} placeholder={placeholder}
        clear={clearText(clearLabel, input.onValueChange)} />
  const kind = !hideKind && (
    <Field.Root className="flex items-stretch">
      <SelectControl appearance={appearance} items={options} label={t('kind')} value={options[contactTypes.indexOf(value.kind)]}
        emptyLabel={t('empty')} onValueChange={option => {
          if (!option) return
          const kind = contactTypes[options.indexOf(option)]
          if (kind === value.kind) return
          // A contact may have been pasted before its kind was selected.
          let text = value.text
          if (kind === 'phone') {
            // Keep a pasted international number editable even if its calling code is unknown.
            text = parsePhoneNumber(text, { extract: false })?.number
              ?? (/^\s*\+[\d\s().-]*$/.test(text) ? parseIncompletePhoneNumber(text) : '')
          }
          // Preserve an email as an invalid site instead of interpreting its
          // local part as URL credentials when switching the contact kind.
          if (kind === 'url' && !/^[^/?]*@/.test(text)) text = withUrlScheme(text)
          onValueChange({ ...value, kind, text })
        }} />
    </Field.Root>
  )
  const changeNote = (note: string) => onValueChange({ ...value, note })
  const note = (
    <Field.Root className={linear ? 'flex items-stretch' : undefined}>
      <InputControl appearance={appearance} label={t('note')} value={value.note}
        onValueChange={changeNote} clear={clearText(clearLabel, changeNote)} />
    </Field.Root>
  )
  if (linear) return (
    <div className="min-w-0 overflow-x-auto">
      <div className="w-max min-w-full">
        <ControlGroup appearance={appearance} disabled={disabled} label={label} growIndex={0}>
          {entry}{kind}{note}
        </ControlGroup>
      </div>
    </div>
  )
  return (
    <ControlGroup orientation="vertical" disabled={disabled} appearance={appearance}>
      <ControlGroup appearance={appearance} label={label} growIndex={0}>
        {entry}{kind}
      </ControlGroup>
      {note}
    </ControlGroup>
  )
}

const lists = {
  string_array: { inputMode: 'text', initial: '', hint: 'addRowHint' },
  multi_email: { ...examples.email, hint: 'addEmailHint' },
  multi_url: { ...examples.url, hint: 'addUrlHint' },
} as const

const statuses = ['draft', 'progress', 'complete'] as const
const genres = ['rock', 'folk', 'jazz', 'soul'] as const

export function FieldSample({ fieldType, ...props }: Sample & { fieldType: FieldType }) {
  const { t, label, appearance, disabled } = props
  const editing = useFieldSession()?.editing
  const clearLabel = editing && !disabled ? t('clear') : undefined
  const control = { appearance, label, disabled }
  const entry = { ...control, clearLabel }
  const choice = { ...control, emptyLabel: t('empty') }
  const contact: ContactValue = { kind: 'email', text: examples.email.initial, note: t('work') }
  const message = diagnostics[props.locale ?? 'ru']
  function numeric(type: 'integer' | 'decimal', input: string): PreparedDraft<string> {
    const result = checkInput({ type, settings: type === 'decimal' ? { precision: 2 } : undefined }, input)
    if (result.status === 'ok') return { value: result.value == null ? '' : String(result.value) }
    return { issue: result.status === 'unresolved' ? message('unchecked') : describeIssue(result, message) }
  }
  function address(kind: 'email' | 'url' | 'phone', text: string, index?: number): PreparedDraft<string> {
    // A standalone address can be cleared. An existing row must have a value
    // until the user removes that row explicitly.
    const result = checkInput({ type: kind, settings: { required: index !== undefined } }, text)
    const atRow = (text: string) => index === undefined ? text : message('rowMessage', { row: index + 1, message: text })
    if (result.status === 'ok') {
      const value = typeof result.value === 'string' ? result.value : ''
      if (result.warning) return { value, warning: atRow(message(result.warning.code)) }
      const zone = kind !== 'phone' && unfamiliarZone(kind, value)
      return { value, warning: zone ? atRow(message('unknownZone', { zone })) : undefined }
    }
    return { issue: atRow(result.status === 'unresolved' ? message('unchecked') : describeIssue(result, message)) }
  }
  function prepareContact(value: ContactValue, index?: number): PreparedDraft<ContactValue> {
    const next = address(value.kind, value.text, index)
    return 'issue' in next ? next : { value: { ...value, text: next.value }, warning: next.warning }
  }
  switch (fieldType) {
    case 'short_text': return <SampleInput {...entry} required={props.required} initial={t('name')} />
    case 'long_text': return (
      <Draft inlineCopy initial={t('description')} display={value => value}>
        {(draft, endContent) => <TextareaControl {...control} {...draft} endContent={endContent} clear={clearText(clearLabel, draft.onValueChange)} />}
      </Draft>
    )
    case 'phone': return (
      <Draft inlineCopy initial={examples.phone.initial} display={displayPhone} prepare={value => address('phone', value)}>
        {(draft, endContent) => <PhoneControl {...entry} {...draft} endContent={endContent} locale={props.locale ?? 'ru'} countryLabel={t('country')} />}
      </Draft>
    )
    case 'email': return <SampleInput {...entry} type="text" {...examples.email} prepare={value => address('email', value)} />
    case 'url': return (
      <Draft inlineCopy initial={examples.url.initial} display={value => value} prepare={value => address('url', value)}>
        {(draft, endContent) => <UrlControl {...entry} {...draft} endContent={endContent} />}
      </Draft>
    )
    case 'contact': return (
      <Draft inlineCopy initial={contact} display={displayContact} prepare={prepareContact}>
        {(draft, endContent) => <Contact {...props} {...draft} endContent={endContent} clearLabel={clearLabel} />}
      </Draft>
    )
    case 'integer':
    case 'decimal': return <SampleInput {...entry} inputMode={fieldType === 'decimal' ? 'decimal' : 'numeric'}
      className="tabular-nums" initial={fieldType === 'integer' ? '12' : '10.0'} prepare={value => numeric(fieldType, value)} />
    case 'currency': return (
      <Draft inlineCopy initial={{ amount: '1200.00', unit: 'RUB' }} display={value => value.amount ? value.amount + ' ' + value.unit : ''}
        prepare={value => {
          const amount = numeric('decimal', value.amount)
          return 'issue' in amount ? amount : { value: { ...value, amount: amount.value } }
        }}>
        {(draft, endContent) => <CurrencyControl {...choice} {...draft} endContent={endContent} clearLabel={clearLabel}
          locale={props.locale ?? 'ru'} unitLabel={t('unit')} units={['RUB', 'EUR', 'USD']} />}
      </Draft>
    )
    case 'date':
    case 'datetime':
    case 'time':
    case 'dateRange':
    case 'datetimeRange':
    case 'duration': return (
      <Draft inlineCopy initial={temporalValues[fieldType]} display={value => value} prepare={value => {
        const issue = temporalIssue(fieldType, value)
        return issue ? { issue: t(issue) } : { value }
      }}>
        {(draft, endContent) => <CalendarControl {...entry} {...draft} endContent={endContent} kind={fieldType}
          t={t} locale={props.locale ?? 'ru'} />}
      </Draft>
    )
    case 'boolean': return (
      <Draft initial={true} display={value => t(value ? 'yes' : 'no')}>
        {({ value, onValueChange }) => <SwitchControl disabled={disabled} appearance={{ ...appearance, variant: 'ghost' }}
          label={t('active')} checked={value} onCheckedChange={onValueChange} />}
      </Draft>
    )
    case 'enum': return (
      <Draft<string | null> initial="progress" display={value => value ? t(value as typeof statuses[number]) : ''}>
        {draft => <SelectControl {...choice} items={statuses} {...draft}
          renderItem={value => <Tag label={t(value as typeof statuses[number])} shape="badge" appearance={{ dark: appearance.dark, border: { line: 'solid' } }} />} />}
      </Draft>
    )
    case 'multi_enum': {
      return (
        <Draft<string[]> initial={genres.slice(0, 2)} display={values => values.map(key => t(key as typeof genres[number])).join(', ')}>
          {draft => <MultiChoiceControl {...choice} items={genres} {...draft} removeLabel={t('remove')}
            itemLabels={Object.fromEntries(genres.map(key => [key, t(key)]))} />}
        </Draft>
      )
    }
    case 'multi_contact': return (
      <CollectionControl {...entry} addLabel={t('add')} removeLabel={t('remove')} placeholder={t('addContactHint')}
        initial={[contact]} blank={emptyContact} display={displayContact} prepareItem={prepareContact} filled={row => !!row.text.trim()}>
        {(row, preview) => <Contact {...props} {...row} hideKind={preview} />}
      </CollectionControl>
    )
    case 'multi_phone': return (
      <CollectionControl {...entry} addLabel={t('add')} removeLabel={t('remove')}
        initial={[examples.phone.initial]} blank="" display={displayPhone} filled={value => !!value}
        prepareItem={(value, index) => address('phone', value, index)}>
        {row => <PhoneControl {...row} appearance={appearance} locale={props.locale ?? 'ru'} countryLabel={t('country')} />}
      </CollectionControl>
    )
    case 'string_array':
    case 'multi_email':
    case 'multi_url': return (
      <CollectionControl {...entry} addLabel={t('add')} removeLabel={t('remove')} placeholder={t(lists[fieldType].hint)}
        initial={[lists[fieldType].initial || t('alias')]} blank="" filled={value => !!value.trim()}
        prepareItem={fieldType === 'string_array' ? undefined
          : (value, index) => address(fieldType === 'multi_email' ? 'email' : 'url', value, index)}>
        {({ clearLabel, ...row }) => fieldType === 'multi_url'
          ? <UrlControl {...row} appearance={appearance} clearLabel={clearLabel} />
          : <InputControl {...row} addHint={!!row.placeholder}
              clear={clearText(clearLabel, row.onValueChange)} appearance={appearance} type="text" inputMode={lists[fieldType].inputMode} />}
      </CollectionControl>
    )
    case 'attachments': return (
      <Draft<File[]> initial={[]} display={files => files.map(file => file.name).join('\n')}>
        {draft => <AttachmentControl {...control} {...draft} removeLabel={t('remove')} />}
      </Draft>
    )
  }
}
