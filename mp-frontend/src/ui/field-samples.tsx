import { Field } from '@base-ui/react/field'
import type { ReactNode, Ref } from 'react'
import { parsePhoneNumber } from 'react-phone-number-input'
import type en from '../../resources/i18n/en/fields.json'
import { InputControl, type InputControlProps } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { CollectionControl } from './CollectionControl'
import { ControlGroup } from './ControlGroup'
import { MultiChoiceControl } from './MultiChoiceControl'
import { PhoneControl } from './PhoneControl'
import { CopyFieldValue } from './FieldActions'
import { Tag } from './Tag'
import type { FieldControl } from './CrmField'
import { SwitchControl, TextareaControl } from './ValueControls'
import { AttachmentControl } from './AttachmentControl'
import { useFieldDraft, useFieldSession, type PreparedDraft } from './field-edit'
import { describeIssue, feedbackLabels } from './feedback/messages'
import { checkInput } from './feedback/validation'
import { useFieldContent, useFieldPresentation } from './field-presentation'
import type { Labels } from './primitive-preview'

export type FieldLabels = (key: keyof typeof en | Parameters<Labels>[0]) => string
export const sections = {
  details: ['short_text', 'integer', 'decimal', 'currency', 'date', 'datetime', 'duration', 'boolean', 'long_text'],
  contacts: ['phone', 'email', 'url', 'contact'],
  links: ['enum', 'multi_enum'],
  collections: ['string_array', 'multi_phone', 'multi_email', 'multi_url', 'multi_contact', 'attachments'],
} as const

export function staticValues(t: FieldLabels) {
  return {
    auto_number: 'ALB-0042', expression: t('amount'), lookup: t('studio'), rollup: '9',
    createdAt: t('created'), createdBy: t('editor'), updatedAt: t('updated'), updatedBy: t('producer'),
    uuid: 'c744a3cc-4ff5-4e06-9d69-bfb3fc093bcb',
  }
}

type Sample = FieldControl & { t: FieldLabels; locale?: 'ru' | 'en' }
type FieldType = typeof sections[keyof typeof sections][number]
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
    : <InputControl {...input} type="text" inputMode={value.kind} addHint={!!placeholder} placeholder={placeholder}
        clear={clearText(clearLabel, input.onValueChange)} />
  const kind = !hideKind && (
    <Field.Root className="flex items-stretch">
      <SelectControl appearance={appearance} items={options} label={t('kind')} value={options[contactTypes.indexOf(value.kind)]}
        emptyLabel={t('empty')} onValueChange={option => {
          if (!option) return
          const kind = contactTypes[options.indexOf(option)]
          if (kind === value.kind) return
          // A contact may have been pasted before its kind was selected.
          const text = kind === 'phone' ? parsePhoneNumber(value.text, { extract: false })?.number ?? '' : value.text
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
  function address(kind: 'email' | 'url', text: string, index?: number): PreparedDraft<string> {
    // A standalone address can be cleared. An existing row must have a value
    // until the user removes that row explicitly.
    const result = checkInput({ type: kind, settings: { required: index !== undefined } }, text)
    if (result.status === 'ok') return { value: typeof result.value === 'string' ? result.value : '' }
    const reason = result.status === 'unresolved' ? message('unchecked') : describeIssue(result, message)
    return { issue: index === undefined ? reason : message('rowMessage', { row: index + 1, message: reason }) }
  }
  function prepareContact(value: ContactValue, index?: number): PreparedDraft<ContactValue> {
    if (value.kind === 'phone') return { value }
    const next = address(value.kind, value.text, index)
    return 'issue' in next ? next : { value: { ...value, text: next.value } }
  }
  switch (fieldType) {
    case 'short_text': return <SampleInput {...entry} required={props.required} initial={t('name')} />
    case 'long_text': return (
      <Draft inlineCopy initial={t('description')} display={value => value}>
        {(draft, endContent) => <TextareaControl {...control} {...draft} endContent={endContent} clear={clearText(clearLabel, draft.onValueChange)} />}
      </Draft>
    )
    case 'phone': return (
      <Draft inlineCopy initial={examples.phone.initial} display={displayPhone}>
        {(draft, endContent) => <PhoneControl {...entry} {...draft} endContent={endContent} locale={props.locale ?? 'ru'} countryLabel={t('country')} />}
      </Draft>
    )
    case 'email':
    case 'url': return <SampleInput {...entry} type="text" {...examples[fieldType]} prepare={value => address(fieldType, value)} />
    case 'contact': return (
      <Draft inlineCopy initial={contact} display={displayContact} prepare={prepareContact}>
        {(draft, endContent) => <Contact {...props} {...draft} endContent={endContent} clearLabel={clearLabel} />}
      </Draft>
    )
    case 'integer':
    case 'decimal':
    case 'duration': return <SampleInput {...entry} inputMode={fieldType === 'decimal' ? 'decimal' : 'numeric'}
      className="tabular-nums" initial={{ integer: '12', decimal: '10.0', duration: '2180' }[fieldType]} />
    case 'currency': return (
      <Draft inlineCopy initial={{ amount: '1200.00', unit: 'RUB' }} display={value => value.amount ? value.amount + ' ' + value.unit : ''}>
        {({ value, onValueChange }, endContent) => (
          <ControlGroup {...control} growIndex={0}>
            <InputControl {...control} className="tabular-nums" inputMode="decimal" value={value.amount} endContent={endContent}
              clear={clearText(clearLabel, amount => onValueChange({ ...value, amount }))}
              onValueChange={amount => onValueChange({ ...value, amount })} />
            <Field.Root className="flex items-stretch">
              <SelectControl {...choice} label={t('unit')} items={['RUB', 'EUR', 'USD']} value={value.unit}
                onValueChange={unit => { if (unit) onValueChange({ ...value, unit }) }} />
            </Field.Root>
          </ControlGroup>
        )}
      </Draft>
    )
    case 'date': return <SampleInput {...entry} type="date" initial="2026-11-20" />
    case 'datetime': return <SampleInput {...entry} type="datetime-local" initial="2026-10-12T11:30" />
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
        initial={[examples.phone.initial]} blank="" display={displayPhone} filled={value => !!value}>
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
        {({ clearLabel, ...row }) => <InputControl {...row} addHint={!!row.placeholder}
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
