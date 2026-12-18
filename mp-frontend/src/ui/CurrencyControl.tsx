import { Field } from '@base-ui/react/field'
import type { ReactNode } from 'react'
import { InputControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { ControlGroup } from './ControlGroup'
import type { FieldControl } from './CrmField'

type Amount = { amount: string; unit: string }

function symbol(unit: string, locale: string) {
  const format = new Intl.NumberFormat(locale, { style: 'currency', currency: unit, currencyDisplay: 'narrowSymbol' })
  return format.formatToParts(0).find(part => part.type === 'currency')?.value ?? unit
}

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
  const names = new Intl.DisplayNames(locale, { type: 'currency' })
  const labels = Object.fromEntries(units.map(code => [code, `${names.of(code)} · ${code} · ${symbol(code, locale)}`]))
  const change = (amount: string) => onValueChange({ ...value, amount })
  return (
    <ControlGroup {...control} growIndex={1} segmentClasses={['w-14']}>
      <Field.Root className="flex w-full min-w-0 items-stretch">
        <SelectControl appearance={control.appearance} width="full" label={unitLabel} emptyLabel={emptyLabel}
          items={units} itemLabels={labels} renderValue={unit => symbol(unit, locale)} value={value.unit || null}
          onValueChange={unit => { if (unit) onValueChange({ ...value, unit }) }} />
      </Field.Root>
      <InputControl {...control} className="tabular-nums" inputMode="decimal" value={value.amount} endContent={endContent}
        clear={clearLabel ? { label: clearLabel, onClear: () => change('') } : undefined} onValueChange={change} />
    </ControlGroup>
  )
}
