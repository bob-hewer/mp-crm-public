import { Field } from '@base-ui/react/field'
import { parseIncompletePhoneNumber } from 'libphonenumber-js'
import type { ReactNode, Ref } from 'react'
import { parsePhoneNumber, type Country } from 'react-phone-number-input'
import { InputControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { contactTypes, type ContactValue } from './contact-value'
import { FieldGroup } from './ControlGroup'
import type { FieldControl } from './CrmField'
import { useFieldPresentation } from './field-presentation'
import { PhoneControl } from './PhoneControl'
import { UrlControl, withUrlScheme } from './UrlControl'

export function Contact({
  label, appearance, t, locale = 'ru', defaultCountry, availableCountries, formatPhone, ref, disabled, required,
  placeholder, hideKind, clearLabel, endContent, value, onValueChange,
}: FieldControl & {
  t: (key: 'mailKind' | 'phoneKind' | 'webKind' | 'country' | 'kind' | 'empty' | 'note') => string
  locale?: 'ru' | 'en'
  defaultCountry?: Country
  availableCountries?: Country[]
  formatPhone?: (value: string) => string
  value: ContactValue
  onValueChange: (value: ContactValue) => void
  placeholder?: string
  hideKind?: boolean
  endContent?: ReactNode
  clearLabel?: string
  ref?: Ref<HTMLInputElement>
}) {
  const { linear } = useFieldPresentation()
  const options = { email: t('mailKind'), phone: t('phoneKind'), url: t('webKind') }
  const input = { ref, label, required, appearance, endContent, value: value.value,
    onValueChange: (text: string) => onValueChange({ ...value, value: text }) }
  const entry = value.kind === 'phone'
    ? <PhoneControl {...input} locale={locale} defaultCountry={defaultCountry} availableCountries={availableCountries}
      formatPhone={formatPhone} countryLabel={t('country')} clearLabel={clearLabel} />
    : value.kind === 'url' ? <UrlControl {...input} placeholder={placeholder} clearLabel={clearLabel} />
    : <InputControl {...input} type="text" inputMode="email" addHint={!!placeholder} placeholder={placeholder}
        clear={clearLabel ? { label: clearLabel, onClear: () => input.onValueChange('') } : undefined} />
  const kind = !hideKind && (
    <Field.Root className="flex items-stretch">
      <SelectControl appearance={appearance} items={contactTypes} itemLabels={options} label={t('kind')} value={value.kind}
        emptyLabel={t('empty')} onValueChange={option => {
          const kind = contactTypes.find(item => item === option)
          if (!kind || kind === value.kind) return
          // A contact may have been pasted before its kind was selected.
          let text = value.value
          if (kind === 'phone') {
            // Keep a pasted international number editable even if its calling code is unknown.
            text = parsePhoneNumber(text, { extract: false })?.number
              ?? (/^\s*\+[\d\s().-]*$/.test(text) ? parseIncompletePhoneNumber(text) : '')
          }
          // Preserve an email as an invalid site instead of interpreting its
          // local part as URL credentials when switching the contact kind.
          if (kind === 'url' && !/^[^/?]*@/.test(text)) text = withUrlScheme(text)
          onValueChange({ ...value, kind, value: text })
        }} />
    </Field.Root>
  )
  const changeNote = (label: string) => onValueChange({ ...value, label })
  const note = (
    <Field.Root className={linear ? 'flex items-stretch' : undefined}>
      <InputControl appearance={appearance} label={t('note')} value={value.label}
        onValueChange={changeNote} clear={clearLabel ? { label: clearLabel, onClear: () => changeNote('') } : undefined} />
    </Field.Root>
  )
  if (linear) return (
    <div className="min-w-0 overflow-x-auto">
      <div className="w-max min-w-full">
        <FieldGroup appearance={appearance} disabled={disabled} label={label} growIndex={0}>
          {entry}{kind}{note}
        </FieldGroup>
      </div>
    </div>
  )
  return (
    <FieldGroup orientation="vertical" disabled={disabled} appearance={appearance}>
      <FieldGroup appearance={appearance} label={label} growIndex={0}>
        {entry}{kind}
      </FieldGroup>
      {note}
    </FieldGroup>
  )
}
