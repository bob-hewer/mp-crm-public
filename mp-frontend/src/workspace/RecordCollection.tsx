import { Field } from '@base-ui/react/field'
import type { Ref } from 'react'
import { z } from 'zod'
import type { RecordProjection, RecordValues } from '../records'
import { InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CollectionControl } from '../ui/CollectionControl'
import { ControlGroup } from '../ui/ControlGroup'
import type { FieldControl } from '../ui/CrmField'
import { describeIssue } from '../ui/feedback/messages'
import { checkInput } from '../ui/feedback/validation'
import { useFieldDraft, type PreparedDraft } from '../ui/field-edit'
import { PhoneControl } from '../ui/PhoneControl'
import { UrlControl } from '../ui/UrlControl'
import { usePhoneCountry } from './field-display'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'

export const collectionTypes = new Set(['string_array', 'multi_email', 'multi_phone', 'multi_url', 'multi_contact'])
export const contact = z.object({ kind: z.enum(['email', 'phone', 'url']), value: z.string(), label: z.string() })
type Contact = z.infer<typeof contact>
const blank: Contact = { kind: 'email', value: '', label: '' }

type Props = RecordInputProps & { control: FieldControl }

function Entry({ field, control, value, set, input, contact, kind }: {
  field: RecordInputProps['field']
  control: FieldControl
  value: Contact
  set: (item: Contact) => void
  input?: Ref<HTMLInputElement>
  contact: boolean
  kind: string
}) {
  const { t, locale } = useInputLabels()
  const country = usePhoneCountry(field)
  const common = { ...control, ref: input, value: value.value, onValueChange: (text: string) => set({ ...value, value: text }) }
  const entry = kind === 'phone' ? <PhoneControl {...common} defaultCountry={country} locale={locale} countryLabel={t('country')} /> :
    kind === 'url' ? <UrlControl {...common} /> :
    <InputControl {...common} inputMode={kind === 'email' ? 'email' : 'text'} />
  if (!contact) return entry
  return <ControlGroup orientation="vertical" appearance={control.appearance}>
    <ControlGroup appearance={control.appearance} growIndex={0} label={control.label}>
      {entry}
      <Field.Root className="flex items-stretch">
        <SelectControl appearance={control.appearance} label={t('kind')} emptyLabel={t('empty')}
          items={['email', 'phone', 'url']} itemLabels={{ email: t('email'), phone: t('phone'), url: t('url') }}
          value={value.kind} onValueChange={next => {
            if (next === 'email' || next === 'phone' || next === 'url') set({ ...value, kind: next, value: '' })
          }} />
      </Field.Root>
    </ControlGroup>
    <Field.Root>
      <InputControl appearance={control.appearance} label={t('note')} value={value.label}
        onValueChange={label => set({ ...value, label })} />
    </Field.Root>
  </ControlGroup>
}

export function RecordCollection(props: Props) {
  const { name, row, field, mode, control, onChange, onInvalid } = props
  const { t, feedback } = useInputLabels()
  const type = field.component ?? field.type
  const compound = type === 'multi_contact'
  const kind = type === 'string_array' ? 'short_text' : type.slice('multi_'.length)
  function read(record: RecordProjection): Contact[] {
    const raw = record.values[name]
    if (!Array.isArray(raw)) return []
    return compound ? contact.array().parse(raw) : raw.map(value => ({ ...blank, value: String(value) }))
  }
  function encode(items: Contact[]) {
    return { [name]: compound ? items : items.map(item => item.value) }
  }
  function checkCount(count: number) {
    const settings = field.settings
    if (mode === 'saved' && control.required && !count) return feedback('required')
    const minItems = settings?.minItems
    const maxItems = typeof settings?.maxItems === 'number' ? Math.min(2048, settings.maxItems) : 2048
    if (count > maxItems) return feedback('max_items', { maxItems })
    if (typeof minItems === 'number' && count < minItems) return feedback('min_items', { minItems })
  }
  function check(item: Contact, index: number): PreparedDraft<Contact> {
    const result = checkInput({ type: compound ? item.kind : kind, settings: { ...field.settings, required: true } }, item.value)
    const atRow = (message: string) => feedback('rowMessage', { row: index + 1, message })
    if (result.status === 'invalid' || result.status === 'incomplete') return { issue: atRow(describeIssue(result, feedback)) }
    if (result.status !== 'ok' || typeof result.value !== 'string') return { value: item }
    return { value: { ...item, value: result.value }, warning: result.warning && atRow(feedback(result.warning.code)) }
  }
  return <CollectionControl {...control} field={name} addLabel={t('add')} removeLabel={t('remove')} blank={blank}
    initial={read(row)} readSaved={read} prepareItem={check} encode={encode} checkCount={checkCount}
    filled={item => !!item.value || !!item.label} display={item => item.value}
    local={mode === 'saved' ? undefined : { row, onChange(items) {
      let issue = checkCount(items.length)
      const values = items.map((item, index) => {
        const result = check(item, index)
        if ('issue' in result) { issue ??= result.issue; return item }
        return result.value
      })
      onInvalid?.(name, issue)
      onChange?.(encode(values))
    } }}>
    {entry => <Entry field={field} control={{ ...control, label: entry.label }} input={entry.ref} contact={compound}
      value={entry.value} set={entry.onValueChange} kind={compound ? entry.value.kind : kind} />}
  </CollectionControl>
}

export function RecordContact({ name, row, field, control, mode, onChange, onInvalid }: Props) {
  const { feedback } = useInputLabels()
  const keys = Object.fromEntries(field.attributes.map(attr => [attr.role, attr.key]))
  function read(record: RecordProjection): Contact {
    const { values } = record
    const raw = { kind: values[keys.kind], value: values[keys.value], label: values[keys.label] }
    return contact.safeParse(raw).data ?? blank
  }
  function encode(item: Contact): RecordValues {
    const empty = !item.value && !item.label
    return { [keys.kind]: empty ? null : item.kind, [keys.value]: empty ? null : item.value, [keys.label]: empty ? null : item.label }
  }
  function check(item: Contact): PreparedDraft<Contact> {
    if (!item.value && !item.label && (mode !== 'saved' || !control.required)) return { value: item }
    const result = checkInput({ type: item.kind, settings: { ...field.settings, required: true } }, item.value)
    if (result.status === 'invalid' || result.status === 'incomplete') return { issue: describeIssue(result, feedback) }
    if (result.status !== 'ok' || typeof result.value !== 'string') return { value: item }
    return { value: { ...item, value: result.value }, warning: result.warning && feedback(result.warning.code) }
  }
  const [value, set] = useFieldDraft(() => read(row), encode, read, check, { field: name,
    local: mode !== 'saved' ? { row, onChange(item) {
      const result = check(item)
      onInvalid?.(name, 'issue' in result ? result.issue : undefined)
      onChange?.(encode('issue' in result ? item : result.value))
    } } : undefined,
  })
  return <Entry field={field} control={control} contact value={value} set={set} kind={value.kind} />
}
