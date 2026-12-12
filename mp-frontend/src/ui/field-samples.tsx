import { Field } from '@base-ui/react/field'
import { IconPaperclip, IconPlus, IconX } from '@tabler/icons-react'
import { useRef, useState, type ReactNode, type Ref } from 'react'
import type en from '../../resources/i18n/en/fields.json'
import { InputControl, type InputControlProps } from './ActionControls'
import { ComboboxControl, SelectControl } from './ChoiceControls'
import { ControlGroup } from './ControlGroup'
import { MultiChoiceControl } from './MultiChoiceControl'
import { Tag } from './Tag'
import type { TileControl } from './TiledField'
import { SwitchControl, TextareaControl } from './ValueControls'
import { controlProps, iconClass, minimumHeight, type ControlAppearance } from './control-appearance'
import type { Labels } from './primitive-preview'

export type FieldLabels = (key: keyof typeof en | Parameters<Labels>[0]) => string
export const sections = {
  details: ['short_text', 'integer', 'decimal', 'currency', 'date', 'datetime', 'duration', 'boolean', 'long_text'],
  contacts: ['phone', 'email', 'url', 'contact'],
  links: ['enum', 'relation', 'parent', 'multi_enum', 'relation_many', 'parent_many'],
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
  phone: { type: 'tel', defaultValue: '+12025550129' },
  email: { type: 'email', defaultValue: 'studio@example.org' },
  url: { type: 'url', defaultValue: 'https://example.org' },
}

// The outer frame keeps its focus border while moving between rows or segments.
function Rows({ appearance, children }: Pick<TileControl, 'appearance'> & {
  children: (inner: ControlAppearance) => ReactNode
}) {
  const frame = controlProps(appearance, 'input')
  return (
    <div style={frame.style} className={`${frame.className} h-auto! w-full flex-col items-stretch! gap-0! divide-y divide-divider px-0!`}>
      {children({ ...appearance, variant: 'none', border: { ...appearance.border, width: 0 } })}
    </div>
  )
}

function Contact({ label, appearance, t, action, blank, ref }: {
  label: string
  appearance: ControlAppearance
  t: FieldLabels
  action?: InputControlProps['trailingAction']
  blank?: boolean
  ref?: Ref<HTMLInputElement>
}) {
  const [kind, setKind] = useState<typeof contactTypes[number]>('email')
  const options = [t('mailKind'), t('phoneKind'), t('webKind')]
  return (
    <>
      <ControlGroup appearance={appearance} label={label} growIndex={0}>
        <InputControl ref={ref} autoFocus={blank} label={label} appearance={appearance} type={examples[kind].type}
          defaultValue={blank ? '' : examples.email.defaultValue} placeholder={t(kind)} />
        <Field.Root className="flex items-stretch">
          <SelectControl appearance={appearance} items={options} label={t('kind')} defaultValue={options[0]}
            emptyLabel={t('empty')} onValueChange={value => {
              if (value) setKind(contactTypes[options.indexOf(value)])
            }} />
        </Field.Root>
      </ControlGroup>
      <Field.Root>
        <InputControl appearance={appearance} label={t('note')} trailingAction={action} placeholder={t('note')} defaultValue={blank ? '' : t('work')} />
      </Field.Root>
    </>
  )
}

const lists = {
  string_array: { type: 'text', defaultValue: '' },
  multi_email: examples.email, multi_phone: examples.phone, multi_url: examples.url,
}

function Collection({ fieldType, label, appearance, t }: Sample & { fieldType: keyof typeof lists | 'multi_contact' }) {
  const first = useRef<HTMLInputElement>(null)
  const nextId = useRef(1)
  const [rows, setRows] = useState([0])

  function remove(id: number) {
    // Removing the focused button does not dispatch blur in every browser.
    first.current?.focus()
    setRows(rows.filter(row => row !== id))
  }

  function entry(id: number, index: number, inner: ControlAppearance) {
    const ref = id === 0 ? first : undefined
    const name = index === 0 ? label : `${label} ${index + 1}`
    const action = index === 0
      ? { label: t('add'), icon: <IconPlus />, onClick: () => setRows([...rows, nextId.current++]) }
      : { label: `${t('remove')} ${name}`, icon: <IconX />, onClick: () => remove(id) }
    if (fieldType === 'multi_contact') {
      return <Contact ref={ref} appearance={inner} label={name} t={t} action={action} blank={id !== 0} />
    }
    const example = lists[fieldType]
    return <InputControl ref={ref} autoFocus={id !== 0} appearance={inner} label={name} type={example.type} placeholder={label}
      defaultValue={id === 0 ? example.defaultValue || t('alias') : ''} trailingAction={action} />
  }

  return (
    <Rows appearance={appearance}>
      {inner => rows.map((id, index) => id === 0 ? <div key={id}>{entry(id, index, inner)}</div>
        : <Field.Root key={id}>{entry(id, index, inner)}</Field.Root>)}
    </Rows>
  )
}

function Files({ appearance, label, t }: Sample) {
  const [names, setNames] = useState<string[]>([])
  const frame = controlProps(appearance, 'input')
  return (
    <div style={frame.style} className={`${frame.className} ${minimumHeight[appearance.size]} relative h-auto! w-full`}>
      <span className="min-w-0 flex-1 wrap-anywhere">{names.length ? names.join(', ') : t('choose')}</span>
      <IconPaperclip aria-hidden className={iconClass(appearance.size)} />
      <Field.Control type="file" multiple aria-label={label}
        onChange={event => setNames(Array.from(event.currentTarget.files ?? [], file => file.name))}
        className="absolute inset-0 size-full cursor-pointer opacity-0 file:cursor-pointer" />
    </div>
  )
}

export function FieldSample({ fieldType, ...props }: Sample & { fieldType: FieldType }) {
  const { t, label, appearance } = props
  const control = { appearance, label }
  const choice = { ...control, emptyLabel: t('empty') }
  const people = [t('editor'), t('producer'), t('artist')]
  const records = [t('project'), t('event'), t('session')]
  switch (fieldType) {
    case 'short_text': return <InputControl {...control} required={props.required} defaultValue={t('name')} />
    case 'long_text': return <TextareaControl {...control} defaultValue={t('description')} />
    case 'phone':
    case 'email':
    case 'url': return <InputControl {...control} {...examples[fieldType]} />
    case 'contact': return (
      <Rows appearance={appearance}>{inner => <Contact {...props} appearance={inner} />}</Rows>
    )
    case 'integer':
    case 'decimal':
    case 'duration': return <InputControl {...control} inputMode={fieldType === 'decimal' ? 'decimal' : 'numeric'}
      className="tabular-nums" defaultValue={{ integer: '12', decimal: '10.0', duration: '2180' }[fieldType]} />
    case 'currency': return (
      <ControlGroup {...control} growIndex={0}>
        <InputControl {...control} className="tabular-nums" inputMode="decimal" defaultValue="1200.00" />
        <Field.Root className="flex items-stretch">
          <SelectControl {...choice} label={t('unit')} items={['RUB', 'EUR', 'USD']} defaultValue="RUB" />
        </Field.Root>
      </ControlGroup>
    )
    case 'date': return <InputControl {...control} type="date" defaultValue="2026-11-20" />
    case 'datetime': return <InputControl {...control} type="datetime-local" defaultValue="2026-10-12T11:30" />
    case 'boolean': return <SwitchControl appearance={{ ...appearance, variant: 'ghost' }} label={t('active')} defaultChecked />
    case 'enum': return <SelectControl {...choice} items={[t('draft'), t('progress'), t('complete')]} defaultValue={t('progress')}
      renderItem={value => <Tag label={value} shape="badge" appearance={{ dark: appearance.dark, border: { line: 'solid' } }} />} />
    case 'relation':
    case 'parent': {
      const items = fieldType === 'relation' ? people : records
      return <ComboboxControl {...choice} items={items} defaultValue={items[0]} />
    }
    case 'multi_enum':
    case 'relation_many':
    case 'parent_many': {
      const items = { multi_enum: [t('rock'), t('folk'), t('jazz'), t('soul')], relation_many: people, parent_many: records }[fieldType]
      return <MultiChoiceControl {...choice} items={items} defaultValue={items.slice(0, fieldType === 'multi_enum' ? 2 : 1)}
        removeLabel={t('remove')} />
    }
    case 'multi_contact':
    case 'string_array':
    case 'multi_phone':
    case 'multi_email':
    case 'multi_url': return <Collection {...props} fieldType={fieldType} />
    case 'attachments': return <Files {...props} />
  }
}
