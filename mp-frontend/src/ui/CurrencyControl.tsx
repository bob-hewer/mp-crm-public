import { Field } from '@base-ui/react/field'
import type { ReactNode } from 'react'
import { InputControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { currencyLabels, currencySymbol } from './currencies'
import { ControlGroup } from './ControlGroup'
import type { FieldControl } from './CrmField'

type Amount = { amount: string; unit: string }

export function CurrencyControl({ locale, unitLabel, emptyLabel, units, value, onValueChange, clearLabel, endContent, ...control }: FieldControl & {
  locale: string
  unitLabel: string
  emptyLabel: string
  units: readonly string[]
  value: Amount
  onValueChange: (value: Amount) => void
  clearLabel?: string
  endContent?: ReactNode
}) {
  // A saved unit may no longer be selectable. Keep its full name on the
  // trigger without adding it to the menu or to keyboard navigation.
  const catalog = currencyLabels(locale)
  const codes = value.unit && !units.includes(value.unit) ? [...units, value.unit] : units
  const labels = Object.fromEntries(codes.map(code => [code, catalog[code] ?? code]))
  const change = (amount: string) => onValueChange({ ...value, amount })
  return (
    <ControlGroup {...control} growIndex={1} segmentClasses={['w-14']}>
      <Field.Root className="flex w-full min-w-0 items-stretch">
        <SelectControl appearance={control.appearance} width="full" label={unitLabel} emptyLabel={emptyLabel}
          items={units} disabled={!units.length} itemLabels={labels} renderValue={unit => currencySymbol(unit, locale)} value={value.unit || null}
          onValueChange={unit => { if (unit && units.includes(unit)) onValueChange({ ...value, unit }) }} />
      </Field.Root>
      <InputControl {...control} className="tabular-nums" inputMode="decimal" value={value.amount} endContent={endContent}
        clear={clearLabel ? { label: clearLabel, onClear: () => change('') } : undefined} onValueChange={change} />
    </ControlGroup>
  )
}
