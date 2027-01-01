import type { Ref } from 'react'
import { IconFlagFilled } from '@tabler/icons-react'
import { CatalogIcon } from '../CatalogIcon'
import { SelectControl } from '../ChoiceControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Tag } from '../Tag'
import { defaultAppearance, type ControlAppearance } from '../control-appearance'
import { useCardChoiceLabels } from './card-choice-messages'

export const defaultPriorities = [
  { key: 'normal', color: 'neutral', icon: 'flag-filled' },
  { key: 'medium', color: 'amber', icon: 'flag-filled' },
  { key: 'high', color: 'red', icon: 'flag-filled' },
] as const
export type Priority = typeof defaultPriorities[number]['key'] | null

type Appearance = { locale: InterfaceLocale; dark: boolean }
type Option = { key: string; label: string; active: boolean; color?: string; icon?: string }

export function PriorityTag({ locale, dark, value, label, color, icon, size }: Appearance & {
  value: string | null; label?: string; color?: string; icon?: string; size?: ControlAppearance['size']
}) {
  const t = useCardChoiceLabels(locale)
  const key = value || 'normal'
  const preset = defaultPriorities.find(item => item.key === key)
  return <Tag shape="pill" label={label || (preset ? t(preset.key) : key)}
    accent={color || preset?.color || 'neutral'}
    leading={icon && icon !== 'flag-filled' ? <CatalogIcon name={icon} /> : <IconFlagFilled />}
    appearance={{ dark, border: defaultAppearance.border, variant: 'subtle', tone: 'accent', size, fontSize: 'xs' }} />
}

type Props = Appearance & { ref?: Ref<HTMLButtonElement>; triggerSize?: ControlAppearance['size'] } & ({
  value: Priority
  onChange: (next: Priority) => void
} | {
  options: Option[]
  value: string | null
  disabled: boolean
  pending?: boolean
  label?: string
  onChange: (next: string) => void
})

export function CardPriority(props: Props) {
  const { locale, dark, value } = props
  const t = useCardChoiceLabels(locale)
  const choices: Option[] = 'options' in props ? props.options :
    defaultPriorities.map(item => ({ ...item, label: t(item.key), active: true }))
  const items = choices.filter(item => item.active).map(item => item.key)
  const label = 'options' in props && props.label || t('priority')
  const labels = Object.fromEntries(choices.map(item => [item.key, item.label]))
  const current = value || 'normal'
  function pill(key: string, size?: ControlAppearance['size']) {
    const item = choices.find(item => item.key === key)
    return <PriorityTag dark={dark} locale={locale} value={key} label={item?.label} color={item?.color} icon={item?.icon} size={size} />
  }
  return (
    <SelectControl ref={props.ref} label={label} showValueHint={false} appearance={{
      ...defaultAppearance, dark, variant: 'none', size: 'sm', fontSize: 'sm', radius: 'rounded-full',
    }} arrow="none" triggerClassName={`w-fit! max-w-full px-0! h-auto! [&_.tag-frame]:cursor-pointer ${
      'options' in props && props.pending ? 'data-disabled:opacity-100!' : ''}`}
      disabled={'options' in props && props.disabled} items={items} itemLabels={labels} emptyLabel={t('normal')} value={current}
      renderItem={pill} renderValue={() => pill(current, props.triggerSize)}
      onValueChange={key => {
        if (!key || !items.includes(key)) return
        if ('options' in props) props.onChange(key)
        else {
          const preset = defaultPriorities.find(item => item.key === key)
          if (preset) props.onChange(preset.key)
        }
      }} />
  )
}
