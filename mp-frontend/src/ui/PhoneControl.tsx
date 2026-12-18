import { Field } from '@base-ui/react/field'
import { IconWorld } from '@tabler/icons-react'
import { getExampleNumber, parseIncompletePhoneNumber } from 'libphonenumber-js'
import examples from 'libphonenumber-js/mobile/examples'
import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode, type Ref, type RefObject } from 'react'
import PhoneInput, { getCountries, getCountryCallingCode, type Country } from 'react-phone-number-input'
import flags from 'react-phone-number-input/flags'
import en from 'react-phone-number-input/locale/en'
import ru from 'react-phone-number-input/locale/ru'
import { clearAction, InputControl, type InputControlProps } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { displayPhone, phonePrefix } from './contact-value'
import { ControlGroup, useControlDisabled } from './ControlGroup'
import { iconClass, type ControlAppearance } from './control-appearance'
import { useFieldSession } from './field-edit'
import { useFieldPresentation } from './field-presentation'

type PhoneProps = {
  ref?: Ref<HTMLInputElement>
  appearance: ControlAppearance
  label: string
  formatPhone?: (value: string) => string
  defaultCountry?: Country
  countryLabel: string
  clearLabel?: string
  endContent?: ReactNode
  locale: 'ru' | 'en'
  value: string
  onValueChange: (value: string) => void
  disabled?: boolean
  required?: boolean
}

type CountryOption = { value?: Country; label: string }

function phoneLabels(locale: PhoneProps['locale'], labels: typeof ru) {
  const regions = new Intl.DisplayNames(locale, { type: 'region', style: 'short', fallback: 'none' })
  const names = { ...labels }
  for (const country of getCountries()) {
    const short = regions.of(country)
    if (short && short.length < (labels[country]?.length ?? 0)) names[country] = short
  }
  return names
}

const countryLabels = { ru: phoneLabels('ru', ru), en: phoneLabels('en', en) }

// React Phone Number Input handles the international buffer and formatting.
// Its basic input adapter only needs the entered value. The smart caret assumes
// the complete buffer is visible and would count digits in the other segment.
function SubscriberInput({ value, onChange, clear, typed, view, maskLength, ...props }: Omit<InputControlProps, 'value' | 'onChange'> & {
  value: string
  view?: string
  maskLength: number
  typed: RefObject<string>
  onChange: (event: { target: { value: string } }) => void
}) {
  const { linear, admin } = useFieldPresentation()
  const prefix = phonePrefix(value)
  const local = value.slice(prefix.length).trimStart()
  const text = view ?? local
  const length = Math.max(text.length, maskLength)
  const width = length ? length + 'ch' : 'var(--spacing-field-empty)'
  // Keep the number of unedited digits to the right of a mid-number edit
  // when the formatter inserts or removes spaces.
  const cursor = useRef<{ input: HTMLInputElement; remaining: number }>(undefined)
  useLayoutEffect(() => {
    if (!cursor.current) return
    const { input, remaining } = cursor.current
    cursor.current = undefined
    if (!remaining || input !== document.activeElement) return
    let position = local.length
    let digits = remaining
    while (digits && position) {
      if (/\d/.test(local[--position])) digits--
    }
    input.setSelectionRange(position, position)
  })
  return <InputControl {...props} value={text} trailingAction={clearAction(clear, value)}
    style={linear && admin ? { width } : undefined} onChange={event => {
    const input = event.currentTarget
    const text = input.value
    const remaining = text.slice(input.selectionStart ?? text.length).replace(/\D/g, '').length
    cursor.current = { input, remaining }
    const number = !text || text.trimStart().startsWith('+') ? text : prefix + text
    typed.current = number
    onChange({ target: { value: number } })
  }} />
}

function CountrySelect({ compact, appearance, label, options, value, onChange, input, number }: {
  number: string
  compact: boolean
  appearance: ControlAppearance
  label: string
  options: CountryOption[]
  value?: Country
  onChange: (value?: Country) => void
  input: RefObject<HTMLInputElement | null>
}) {
  const chosen = useRef(false)
  const { items, names } = useMemo(() => ({
    items: options.map(item => item.value ?? ''),
    names: Object.fromEntries(options.map(({ value, label }) => [
      value ?? '', value ? label + ' +' + getCountryCallingCode(value) : label,
    ])),
  }), [options])

  if (useFieldSession()?.editing === false) return null
  const Flag = value && flags[value]
  const prefix = value ? '+' + getCountryCallingCode(value) : phonePrefix(number)
  return (
    <Field.Root className="flex w-full min-w-0 items-stretch">
      <SelectControl appearance={appearance} width="full" label={label} emptyLabel={label}
        arrow="none" triggerClassName={compact ? 'px-0.5!' : '[&>span]:w-full'} items={items} itemLabels={names} value={value ?? ''}
        renderValue={() => (
          <span className="flex w-full items-center justify-between gap-1 tabular-nums">
            {Flag ? <span aria-hidden className={`shrink-0 [&>svg]:w-full ${compact ? 'w-4' : 'w-5'}`}><Flag title="" /></span>
              : <IconWorld aria-hidden className={iconClass(appearance.size)} />}
            {prefix}
          </span>
        )}
        onValueChange={key => {
          chosen.current = true
          onChange(options.find(item => item.value === key)?.value)
        }}
        finalFocus={() => {
          if (!chosen.current) return true
          chosen.current = false
          return input.current
        }} />
    </Field.Root>
  )
}

export function PhoneControl({
  appearance, label, countryLabel, defaultCountry, formatPhone = displayPhone, clearLabel, endContent, locale, value, onValueChange, disabled: disabledProp, required, ref,
}: PhoneProps) {
  const disabled = useControlDisabled(disabledProp)
  const session = useFieldSession()
  const viewing = session?.editing === false
  const { linear, admin, stretch } = useFieldPresentation()
  const compact = linear && !admin && !stretch
  const [country, setCountry] = useState<Country>()
  const region = country ?? defaultCountry
  const sample = useMemo(() => region && getExampleNumber(region, examples), [region])
  const formatted = formatPhone(value)
  const mask = !sample ? '' : admin
    ? sample.formatInternational().slice(sample.countryCallingCode.length + 1).trimStart()
    : formatPhone(sample.number)
  const input = useRef<HTMLInputElement | null>(null)
  useImperativeHandle(ref, () => input.current!, [])

  // The library reports both a cleared input and a typed "+" or matching
  // country prefix as undefined. Only an actual clear may erase a saved number.
  const typed = useRef('')
  function changeNumber(next?: string) {
    const draft = next ?? parseIncompletePhoneNumber(typed.current)
    typed.current = ''
    onValueChange(draft)
  }

  const [reset, setReset] = useState(0)
  useLayoutEffect(() => {
    if (session?.editing === false && !value) setReset(previous => previous + 1)
  }, [session?.editing, value])

  function onClear() {
    // Reset even the uncommitted dialling prefix kept by the library.
    setReset(previous => previous + 1)
    onValueChange('')
  }

  const segmentClasses = [
    viewing ? 'hidden!' : compact ? 'w-max' : 'w-20',
    compact && !viewing ? '[&>.control-frame]:ps-0! [&>.control-frame]:gap-1!' : '',
  ]
  const phone = (
    <PhoneInput international defaultCountry={defaultCountry} value={value.length > 1 ? value : undefined} onChange={changeNumber}
      onCountryChange={setCountry}
      smartCaret={false} labels={countryLabels[locale]} locales={locale} disabled={disabled}
      reset={reset}
      ref={(node: unknown) => { input.current = node instanceof HTMLInputElement ? node : null }}
      containerComponent={ControlGroup}
      containerComponentProps={{ appearance, label, growIndex: 1, segmentClasses, disabled }}
      countrySelectComponent={CountrySelect} focusInputOnCountrySelection={false}
      countrySelectProps={{ compact, appearance, label: countryLabel, input, number: value }}
      inputComponent={SubscriberInput}
      numberInputProps={{ typed, appearance, label, required, endContent, view: viewing ? formatted : undefined,
        maskLength: mask.length, clear: clearLabel ? { label: clearLabel, onClear } : undefined }}
      onPaste={(event: ClipboardEvent<HTMLInputElement>) => {
        // A pasted international number replaces even a previously selected prefix.
        if (event.clipboardData.getData('text/plain').trimStart().startsWith('+')) event.currentTarget.select()
      }} />
  )
  if (!compact) return phone
  // Size the complete control from the display mask. Showing the selector
  // must use some of that space rather than add to the field's width.
  const length = Math.max(formatted.length, mask.length)
  const measured = `calc(${length}ch + var(--spacing-control-sm) + 2 * var(--spacing-inset-md) + var(--spacing-gutter-md) + 1px)`
  // An incomplete dialling prefix may not identify a country yet. Keep
  // room to type while waiting for the first applicable mask.
  const width = mask ? measured : `max(var(--spacing-field-empty), ${measured})`
  return <div className="min-w-0 max-w-full" style={{ width }}>{phone}</div>
}
