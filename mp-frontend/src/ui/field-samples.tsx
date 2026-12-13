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
import { Tag } from './Tag'
import type { TileControl } from './TiledField'
import { SwitchControl, TextareaControl } from './ValueControls'
import { AttachmentControl } from './AttachmentControl'
import { useFieldDraft } from './field-edit'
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

type Sample = TileControl & { t: FieldLabels; locale?: 'ru' | 'en' }
type FieldType = typeof sections[keyof typeof sections][number]
const contactTypes = ['email', 'phone', 'url'] as const
const examples = {
  phone: { initial: '+12025550129' },
  email: { type: 'email', initial: 'studio@example.org' },
  url: { type: 'url', initial: 'https://example.org' },
}

type Binding<T> = { value: T; onValueChange: (value: T) => void }

function Draft<T>({ initial, children }: { initial: T; children: (binding: Binding<T>) => ReactNode }) {
  const [value, onValueChange] = useFieldDraft<T>(initial)
  return children({ value, onValueChange })
}

function SampleInput({ initial, ...control }: InputControlProps & { initial: string }) {
  const [value, onValueChange] = useFieldDraft(initial)
  return <InputControl {...control} value={value} onValueChange={onValueChange} />
}

type ContactValue = { kind: typeof contactTypes[number]; text: string; note: string }
const emptyContact: ContactValue = { kind: 'email', text: '', note: '' }

function Contact({ label, appearance, t, locale = 'ru', ref, disabled, placeholder, hideKind, value, onValueChange }: Sample & Binding<ContactValue> & {
  placeholder?: string
  hideKind?: boolean
  ref?: Ref<HTMLInputElement>
}) {
  const options = [t('mailKind'), t('phoneKind'), t('webKind')]
  const input = { ref, label, appearance, value: value.text, onValueChange: (text: string) => onValueChange({ ...value, text }) }
  return (
    <ControlGroup orientation="vertical" disabled={disabled} appearance={appearance}>
      <ControlGroup appearance={appearance} label={label} growIndex={0}>
        {value.kind === 'phone'
          ? <PhoneControl {...input} locale={locale} countryLabel={t('country')} />
          : <InputControl {...input} type={examples[value.kind].type} addHint={!!placeholder} placeholder={placeholder} />}
        {!hideKind && (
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
        )}
      </ControlGroup>
      <Field.Root>
        <InputControl appearance={appearance} label={t('note')}
          value={value.note} onValueChange={note => onValueChange({ ...value, note })} />
      </Field.Root>
    </ControlGroup>
  )
}

const lists = {
  string_array: { type: 'text', initial: '', hint: 'addRowHint' },
  multi_email: { ...examples.email, hint: 'addEmailHint' },
  multi_url: { ...examples.url, hint: 'addUrlHint' },
} as const

const statuses = ['draft', 'progress', 'complete'] as const
const genres = ['rock', 'folk', 'jazz', 'soul'] as const

export function FieldSample({ fieldType, ...props }: Sample & { fieldType: FieldType }) {
  const { t, label, appearance, disabled } = props
  const control = { appearance, label, disabled }
  const choice = { ...control, emptyLabel: t('empty') }
  const contact: ContactValue = { kind: 'email', text: examples.email.initial, note: t('work') }
  switch (fieldType) {
    case 'short_text': return <SampleInput {...control} required={props.required} initial={t('name')} />
    case 'long_text': return <Draft initial={t('description')}>{draft => <TextareaControl {...control} {...draft} />}</Draft>
    case 'phone': return (
      <Draft initial={examples.phone.initial}>
        {draft => <PhoneControl {...control} {...draft} locale={props.locale ?? 'ru'} countryLabel={t('country')} />}
      </Draft>
    )
    case 'email':
    case 'url': return <SampleInput {...control} {...examples[fieldType]} />
    case 'contact': return <Draft initial={contact}>{draft => <Contact {...props} {...draft} />}</Draft>
    case 'integer':
    case 'decimal':
    case 'duration': return <SampleInput {...control} inputMode={fieldType === 'decimal' ? 'decimal' : 'numeric'}
      className="tabular-nums" initial={{ integer: '12', decimal: '10.0', duration: '2180' }[fieldType]} />
    case 'currency': return (
      <Draft initial={{ amount: '1200.00', unit: 'RUB' }}>
        {({ value, onValueChange }) => (
          <ControlGroup {...control} growIndex={0}>
            <InputControl {...control} className="tabular-nums" inputMode="decimal" value={value.amount}
              onValueChange={amount => onValueChange({ ...value, amount })} />
            <Field.Root className="flex items-stretch">
              <SelectControl {...choice} label={t('unit')} items={['RUB', 'EUR', 'USD']} value={value.unit}
                onValueChange={unit => { if (unit) onValueChange({ ...value, unit }) }} />
            </Field.Root>
          </ControlGroup>
        )}
      </Draft>
    )
    case 'date': return <SampleInput {...control} type="date" initial="2026-11-20" />
    case 'datetime': return <SampleInput {...control} type="datetime-local" initial="2026-10-12T11:30" />
    case 'boolean': return (
      <Draft initial={true}>
        {({ value, onValueChange }) => <SwitchControl disabled={disabled} appearance={{ ...appearance, variant: 'ghost' }}
          label={t('active')} checked={value} onCheckedChange={onValueChange} />}
      </Draft>
    )
    case 'enum': return (
      <Draft<string | null> initial="progress">
        {draft => <SelectControl {...choice} items={statuses} {...draft}
          renderItem={value => <Tag label={t(value as typeof statuses[number])} shape="badge" appearance={{ dark: appearance.dark, border: { line: 'solid' } }} />} />}
      </Draft>
    )
    case 'multi_enum': {
      return (
        <Draft<string[]> initial={genres.slice(0, 2)}>
          {draft => <MultiChoiceControl {...choice} items={genres} {...draft} removeLabel={t('remove')}
            itemLabels={Object.fromEntries(genres.map(key => [key, t(key)]))} />}
        </Draft>
      )
    }
    case 'multi_contact': return (
      <CollectionControl {...control} addLabel={t('add')} removeLabel={t('remove')} placeholder={t('addContactHint')}
        initial={[contact]} blank={emptyContact} filled={row => !!row.text.trim()}>
        {(row, preview) => <Contact {...props} {...row} hideKind={preview} />}
      </CollectionControl>
    )
    case 'multi_phone': return (
      <CollectionControl {...control} addLabel={t('add')} removeLabel={t('remove')}
        initial={[examples.phone.initial]} blank="" filled={value => !!value}>
        {row => <PhoneControl {...row} appearance={appearance} locale={props.locale ?? 'ru'} countryLabel={t('country')} />}
      </CollectionControl>
    )
    case 'string_array':
    case 'multi_email':
    case 'multi_url': return (
      <CollectionControl {...control} addLabel={t('add')} removeLabel={t('remove')} placeholder={t(lists[fieldType].hint)}
        initial={[lists[fieldType].initial || t('alias')]} blank="" filled={value => !!value.trim()}>
        {row => <InputControl {...row} addHint={!!row.placeholder} appearance={appearance} type={lists[fieldType].type} />}
      </CollectionControl>
    )
    case 'attachments': return (
      <Draft<File[]> initial={[]}>
        {draft => <AttachmentControl {...control} {...draft} removeLabel={t('remove')} />}
      </Draft>
    )
  }
}
