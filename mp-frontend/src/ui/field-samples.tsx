import { Field } from '@base-ui/react/field'
import { IconPaperclip, IconPlus, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react'
import type en from '../../resources/i18n/en/fields.json'
import { ButtonControl, InputControl, segmentButtonAppearance, type InputControlProps } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { ControlGroup } from './ControlGroup'
import { MultiChoiceControl } from './MultiChoiceControl'
import { Tag } from './Tag'
import type { TileControl } from './TiledField'
import { SwitchControl, TextareaControl } from './ValueControls'
import { controlProps, iconClass, minimumHeight } from './control-appearance'
import { useFieldDraft } from './field-edit'
import type { Labels } from './primitive-preview'

export type FieldLabels = (key: keyof typeof en | Parameters<Labels>[0]) => string
export const sections = {
  details: ['short_text', 'integer', 'decimal', 'currency', 'date', 'datetime', 'duration', 'boolean', 'long_text'],
  contacts: ['phone', 'email', 'url', 'contact'],
  links: ['enum', 'multi_enum', 'relation_many', 'parent_many'],
  collections: ['string_array', 'multi_phone', 'multi_email', 'multi_url', 'multi_contact', 'attachments'],
} as const

export function staticValues(t: FieldLabels) {
  return {
    auto_number: 'ALB-0042', expression: t('amount'), lookup: t('studio'), rollup: '9',
    createdAt: t('created'), createdBy: t('editor'), updatedAt: t('updated'), updatedBy: t('producer'),
    uuid: 'c744a3cc-4ff5-4e06-9d69-bfb3fc093bcb',
  }
}

type Sample = TileControl & { t: FieldLabels }
type FieldType = typeof sections[keyof typeof sections][number]
const contactTypes = ['email', 'phone', 'url'] as const
const examples = {
  phone: { type: 'tel', initial: '+12025550129' },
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

function Contact({ label, appearance, t, ref, disabled, value, onValueChange }: Sample & Binding<ContactValue> & {
  ref?: Ref<HTMLInputElement>
}) {
  const options = [t('mailKind'), t('phoneKind'), t('webKind')]
  return (
    <ControlGroup orientation="vertical" disabled={disabled} appearance={appearance}>
      <ControlGroup appearance={appearance} label={label} growIndex={0}>
        <InputControl ref={ref} label={label} appearance={appearance} type={examples[value.kind].type}
          value={value.text} placeholder={t(value.kind)} onValueChange={text => onValueChange({ ...value, text })} />
        <Field.Root className="flex items-stretch">
          <SelectControl appearance={appearance} items={options} label={t('kind')} value={options[contactTypes.indexOf(value.kind)]}
            emptyLabel={t('empty')} onValueChange={option => {
              if (option) onValueChange({ ...value, kind: contactTypes[options.indexOf(option)] })
            }} />
        </Field.Root>
      </ControlGroup>
      <Field.Root>
        <InputControl appearance={appearance} label={t('note')} placeholder={t('note')}
          value={value.note} onValueChange={note => onValueChange({ ...value, note })} />
      </Field.Root>
    </ControlGroup>
  )
}

const lists = {
  string_array: { type: 'text', initial: '' },
  multi_email: examples.email, multi_phone: examples.phone, multi_url: examples.url,
}

type RowControl<T> = Binding<T> & {
  label: string
  ref?: Ref<HTMLInputElement>
}

function Collection<T>({ label, appearance, t, disabled, initial, blank, children }: Sample & {
  initial: T
  blank: T
  children: (row: RowControl<T>) => ReactNode
}) {
  const first = useRef<HTMLInputElement>(null)
  const last = useRef<HTMLInputElement>(null)
  const nextId = useRef(1)
  const adding = useRef(false)
  const [rows, setRows] = useFieldDraft([{ id: 0, value: initial }])

  // Only an explicit addition should move focus. Esc may remount a deleted row.
  useLayoutEffect(() => {
    if (adding.current) last.current?.focus()
    adding.current = false
  }, [rows.length])

  function add() {
    adding.current = true
    setRows([...rows, { id: nextId.current++, value: blank }])
  }

  function remove(id: number) {
    // Removing the focused button does not dispatch blur in every browser.
    first.current?.focus()
    setRows(rows.filter(row => row.id !== id))
  }

  return (
    <ControlGroup orientation="vertical" disabled={disabled} label={label} appearance={appearance}>
      {rows.map(({ id, value }, index) => {
        const name = index === 0 ? label : `${label} ${index + 1}`
        const entry = (
          <ControlGroup appearance={appearance} growIndex={0}>
            {children({
              ref: index === 0 ? first : index === rows.length - 1 ? last : undefined,
              label: name, value,
              onValueChange: next => setRows(rows.map(row => row.id === id ? { id, value: next } : row)),
            })}
            {index === 0
              ? <ButtonControl label={t('add')} appearance={segmentButtonAppearance(appearance)}
                  iconOnly leading={<IconPlus />} onClick={add} />
              : <ButtonControl label={`${t('remove')} ${name}`} appearance={segmentButtonAppearance(appearance, 'remove')}
                  iconOnly leading={<IconX />} onClick={() => remove(id)} />}
          </ControlGroup>
        )
        return index === 0
          ? <div key={id} data-field-controls="">{entry}</div>
          : <Field.Root key={id} data-field-controls="">{entry}</Field.Root>
      })}
    </ControlGroup>
  )
}

function Files({ appearance, label, t, disabled }: Sample) {
  const [names, setNames] = useFieldDraft<string[]>([])
  const frame = controlProps(appearance, 'input')
  return (
    <div style={frame.style} data-disabled={disabled ? '' : undefined}
      className={`${frame.className} ${minimumHeight[appearance.size]} relative h-auto! w-full`}>
      <span className="min-w-0 flex-1 wrap-anywhere">{names.length ? names.join(', ') : t('choose')}</span>
      <IconPaperclip aria-hidden className={`${iconClass(appearance.size)} text-neutral-ink field-idle:opacity-0`} />
      <Field.Control type="file" multiple disabled={disabled} aria-label={label}
        onChange={event => {
          setNames(Array.from(event.currentTarget.files ?? [], file => file.name))
          // This preview stores names only. Allow the same files to be chosen again after cancellation.
          event.currentTarget.value = ''
        }}
        className="absolute inset-0 size-full cursor-pointer opacity-0 file:cursor-pointer" />
    </div>
  )
}

export function FieldSample({ fieldType, ...props }: Sample & { fieldType: FieldType }) {
  const { t, label, appearance, disabled } = props
  const control = { appearance, label, disabled }
  const choice = { ...control, emptyLabel: t('empty') }
  const people = [t('editor'), t('producer'), t('artist')]
  const records = [t('project'), t('event'), t('session')]
  const contact: ContactValue = { kind: 'email', text: examples.email.initial, note: t('work') }
  switch (fieldType) {
    case 'short_text': return <SampleInput {...control} required={props.required} initial={t('name')} />
    case 'long_text': return <Draft initial={t('description')}>{draft => <TextareaControl {...control} {...draft} />}</Draft>
    case 'phone':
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
      <Draft<string | null> initial={t('progress')}>
        {draft => <SelectControl {...choice} items={[t('draft'), t('progress'), t('complete')]} {...draft}
          renderItem={value => <Tag label={value} shape="badge" appearance={{ dark: appearance.dark, border: { line: 'solid' } }} />} />}
      </Draft>
    )
    case 'multi_enum':
    case 'relation_many':
    case 'parent_many': {
      const items = { multi_enum: [t('rock'), t('folk'), t('jazz'), t('soul')], relation_many: people, parent_many: records }[fieldType]
      return (
        <Draft initial={items.slice(0, fieldType === 'multi_enum' ? 2 : 1)}>
          {draft => <MultiChoiceControl {...choice} items={items} {...draft} removeLabel={t('remove')} />}
        </Draft>
      )
    }
    case 'multi_contact': return (
      <Collection {...props} initial={contact} blank={emptyContact}>
        {row => <Contact {...props} {...row} />}
      </Collection>
    )
    case 'string_array':
    case 'multi_phone':
    case 'multi_email':
    case 'multi_url': return (
      <Collection {...props} initial={lists[fieldType].initial || t('alias')} blank="">
        {row => <InputControl {...row} appearance={appearance} type={lists[fieldType].type} placeholder={label} />}
      </Collection>
    )
    case 'attachments': return <Files {...props} />
  }
}
