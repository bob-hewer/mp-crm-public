import { ComboboxControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { useLabels } from './runtime'

type Choices<T extends string> = {
  dark: boolean
  label: string
  fallback: string
  items: readonly T[]
  labels: Record<string, string>
}

export function LocaleAvailability<T extends string>({ dark, label, fallback, items, labels, value, change }: Choices<T> & {
  value: T[]; change: (values: T[]) => void
}) {
  const { i18n, t } = useLabels(dark)
  const codes = new Set<string>(items)
  return <CrmField standalone dark={dark} widthUnits="full" fieldType="multi_enum" label={label}>
    {control => <MultiChoiceControl {...control} items={items} itemLabels={labels}
      placeholder={fallback} value={value} emptyLabel={t('empty')} removeLabel={i18n._('builder.removeValue')}
      onValueChange={next => change(next.filter((code): code is T => codes.has(code)))} />}
  </CrmField>
}

export function LocaleChoice<T extends string>({ dark, label, fallback, items, labels, value, change, required }: Choices<T> & {
  value?: string; change: (code?: T) => void; required?: boolean
}) {
  const { t } = useLabels(dark)
  return <CrmField standalone dark={dark} widthUnits="full" fieldType="enum" label={label} required={required}>
    {control => <ComboboxControl {...control} width="full" items={required ? items : ['$none', ...items]}
      value={value ?? (required ? null : '$none')}
      itemToStringLabel={code => code === '$none' ? fallback : labels[code] ?? code} emptyLabel={t('empty')}
      onValueChange={next => { if (next) change(items.find(item => item === next)) }} />}
  </CrmField>
}
