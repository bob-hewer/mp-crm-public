import { Field } from '@base-ui/react/field'
import { IconWorld } from '@tabler/icons-react'
import { useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type ReactNode, type Ref, type RefObject } from 'react'
import PhoneInput, { getCountryCallingCode, type Country } from 'react-phone-number-input'
import en from 'react-phone-number-input/locale/en'
import ru from 'react-phone-number-input/locale/ru'
import { InputControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { ControlGroup, useControlDisabled } from './ControlGroup'
import { iconClass, type ControlAppearance } from './control-appearance'
import { useFieldSession } from './field-edit'

type PhoneProps = {
  ref?: Ref<HTMLInputElement>
  appearance: ControlAppearance
  label: string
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

function CountrySelect({ appearance, label, options, value, onChange, input }: {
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

  // The number already contains its dialling prefix. Leave the country
  // unspecified while a shared prefix could still refer to several countries.
  return (
    <Field.Root className="flex min-w-0 items-stretch">
      <SelectControl appearance={appearance} width="full" label={label} emptyLabel={label}
        items={items} itemLabels={names} value={value ?? ''}
        renderValue={key => key || <IconWorld aria-hidden className={iconClass(appearance.size)} />}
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
  appearance, label, countryLabel, clearLabel, endContent, locale, value, onValueChange, disabled: disabledProp, required, ref,
}: PhoneProps) {
  const disabled = useControlDisabled(disabledProp)
  const session = useFieldSession()
  const input = useRef<HTMLInputElement | null>(null)
  useImperativeHandle(ref, () => input.current!, [])

  // A lone "+" or a prefix selected from the menu can remain in the
  // library's editing buffer even though its external value is empty.
  const [reset, setReset] = useState(0)
  useLayoutEffect(() => {
    if (session?.editing === false && !value && input.current?.value) setReset(previous => previous + 1)
  }, [session?.editing, value])

  function onClear() {
    // Reset even the uncommitted dialling prefix kept by the library.
    setReset(previous => previous + 1)
    onValueChange('')
  }

  return (
    <PhoneInput international value={value || undefined} onChange={next => onValueChange(next ?? '')}
      labels={locale === 'ru' ? ru : en} locales={locale} disabled={disabled}
      reset={reset}
      ref={(node: unknown) => { input.current = node instanceof HTMLInputElement ? node : null }}
      containerComponent={ControlGroup}
      containerComponentProps={{ appearance, label, growIndex: 1, segmentClasses: ['w-16'], disabled }}
      countrySelectComponent={CountrySelect} focusInputOnCountrySelection={false}
      countrySelectProps={{ appearance, label: countryLabel, input }}
      inputComponent={InputControl}
      numberInputProps={{ appearance, label, required, endContent, clear: clearLabel ? { label: clearLabel, onClear } : undefined }}
      onPaste={(event: ClipboardEvent<HTMLInputElement>) => {
        // A pasted international number replaces even a previously selected prefix.
        if (event.clipboardData.getData('text/plain').trimStart().startsWith('+')) event.currentTarget.select()
      }} />
  )
}
