import type { RecordProjection, RecordValues } from '../records'
import { InputControl } from '../ui/ActionControls'
import { ChecklistControl } from '../ui/ChecklistControl'
import { checklist, type ChecklistItem } from '../ui/checklist-value'
import { CollectionControl } from '../ui/CollectionControl'
import { Contact } from '../ui/Contact'
import { contactList, displayContact, displayUrl, emptyContact, type ContactValue } from '../ui/contact-value'
import type { FieldControl } from '../ui/CrmField'
import { describeIssue } from '../ui/feedback/messages'
import { checkInput } from '../ui/feedback/validation'
import { useFieldDraft, useFieldSession, type PreparedDraft } from '../ui/field-edit'
import { useFieldContent } from '../ui/field-presentation'
import { CopyFieldValue } from '../ui/FieldActions'
import { PhoneControl } from '../ui/PhoneControl'
import { UrlControl } from '../ui/UrlControl'
import { readContact, usePhoneCountry, usePhoneFormat } from './field-display'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { collectionLimit } from './schema'

export const collectionTypes = new Set(['string_array', 'checklist', 'multi_email', 'multi_phone', 'multi_url', 'multi_contact'])

type Props = RecordInputProps & { control: FieldControl }

export function RecordCollection(props: Props) {
  const { name, row, field, mode, control, onChange, onInvalid } = props
  const { t, locale, feedback } = useInputLabels()
  const country = usePhoneCountry(field)
  const formatPhone = usePhoneFormat(field)
  const clearLabel = useFieldSession()?.editing ? t('clear') : undefined
  const type = field.component ?? field.type
  const compound = type === 'multi_contact'
  const kind = type === 'string_array' ? 'short_text' : type.slice('multi_'.length)
  function read(record: RecordProjection): ContactValue[] {
    const raw = record.values[name]
    if (!Array.isArray(raw)) return []
    return compound ? contactList.parse(raw) : raw.map(value => ({ ...emptyContact, value: String(value) }))
  }
  function encode(items: ContactValue[]) {
    return { [name]: compound ? items : items.map(item => item.value) }
  }
  function checkCount(count: number) {
    const settings = field.settings
    if (mode === 'saved' && control.required && !count) return feedback('required')
    const minItems = settings?.minItems
    const maxItems = collectionLimit(field)
    if (count > maxItems) return feedback('max_items', { maxItems })
    if (typeof minItems === 'number' && count < minItems) return feedback('min_items', { minItems })
  }
  if (type === 'checklist') {
    const readItems = (record: RecordProjection) => checklist.parse(record.values[name] ?? [])
    const patch = (items: ChecklistItem[]) => ({ [name]: items })
    const checkText = (item: ChecklistItem, index: number) => item.text.trim()
      ? undefined : feedback('rowMessage', { row: index + 1, message: feedback('required') })
    return <ChecklistControl {...control} field={name} addLabel={t('add')} removeLabel={t('remove')}
      placeholder={t('addChecklistItem')} clearLabel={clearLabel} checkCount={checkCount}
      initial={readItems(row)} readSaved={readItems} encode={patch}
      prepareItem={(item, index) => {
        const issue = checkText(item, index)
        return issue ? { issue } : { value: item }
      }}
      local={mode === 'saved' ? undefined : { row, onChange(items) {
        onInvalid?.(name, checkCount(items.length) ?? items.map(checkText).find(Boolean))
        onChange?.(patch(items))
      } }} />
  }
  function check(item: ContactValue, index: number): PreparedDraft<ContactValue> {
    const result = checkInput({ type: compound ? item.kind : kind, settings: { ...field.settings, required: true } }, item.value)
    const atRow = (message: string) => feedback('rowMessage', { row: index + 1, message })
    if (result.status === 'invalid' || result.status === 'incomplete') return { issue: atRow(describeIssue(result, feedback)) }
    if (result.status !== 'ok' || typeof result.value !== 'string') return { value: item }
    return { value: { ...item, value: result.value }, warning: result.warning && atRow(feedback(result.warning.code)) }
  }
  const placeholder = compound ? t('addContactHint') : kind === 'email' ? t('addEmailHint') :
    kind === 'url' ? t('addUrlHint') : kind === 'phone' ? undefined : t('addRowHint')
  return <CollectionControl {...control} field={name} addLabel={t('add')} removeLabel={t('remove')} blank={emptyContact}
    placeholder={placeholder} clearLabel={clearLabel}
    initial={read(row)} readSaved={read} prepareItem={check} encode={encode} checkCount={checkCount}
    filled={item => !!item.value || !!item.label}
    display={item => compound ? displayContact(item, formatPhone) : kind === 'phone' ? formatPhone(item.value)
      : kind === 'url' ? displayUrl(item.value) : item.value}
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
    {({ value, onValueChange, clearLabel, ...entry }, preview) => {
      const shared = { ...entry, appearance: control.appearance }
      if (compound) return <Contact {...shared} value={value} onValueChange={onValueChange} hideKind={preview}
        clearLabel={clearLabel} defaultCountry={country} formatPhone={formatPhone} locale={locale} t={t} />
      const input = { ...shared, value: value.value, onValueChange: (text: string) => onValueChange({ ...value, value: text }) }
      if (kind === 'phone') return <PhoneControl {...input} locale={locale} defaultCountry={country} formatPhone={formatPhone} countryLabel={t('country')} clearLabel={clearLabel} />
      if (kind === 'url') return <UrlControl {...input} clearLabel={clearLabel} />
      return <InputControl {...input} inputMode={kind === 'email' ? 'email' : 'text'} addHint={!!entry.placeholder}
        clear={clearLabel ? { label: clearLabel, onClear: () => input.onValueChange('') } : undefined} />
    }}
  </CollectionControl>
}

export function RecordContact({ name, row, field, control, mode, onChange, onInvalid }: Props) {
  const { t, locale, feedback } = useInputLabels()
  const country = usePhoneCountry(field)
  const formatPhone = usePhoneFormat(field)
  const clearLabel = useFieldSession()?.editing ? t('clear') : undefined
  const keys = Object.fromEntries(field.attributes.map(attr => [attr.role, attr.key]))
  function read(record: RecordProjection): ContactValue {
    return readContact(field, record.values) ?? emptyContact
  }
  function encode(item: ContactValue): RecordValues {
    const empty = !item.value && !item.label
    return { [keys.kind]: empty ? null : item.kind, [keys.value]: empty ? null : item.value, [keys.label]: empty ? null : item.label }
  }
  function check(item: ContactValue): PreparedDraft<ContactValue> {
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
  const text = displayContact(value, formatPhone)
  const copy = useFieldContent({ filled: !!text })
  return <Contact {...control} value={value} onValueChange={set} t={t} locale={locale} defaultCountry={country} formatPhone={formatPhone}
    clearLabel={clearLabel} endContent={copy && text ? <CopyFieldValue value={text} labels={copy} /> : undefined} />
}
