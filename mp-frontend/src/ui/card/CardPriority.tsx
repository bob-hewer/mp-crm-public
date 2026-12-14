import { IconFlag } from '@tabler/icons-react'
import { SelectControl } from '../ChoiceControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { useCardChoiceLabels } from './card-choice-messages'

const colors = { low: 'teal', normal: 'blue', high: 'orange', urgent: 'red' } as const
export type Priority = keyof typeof colors | null

type Props = { locale: InterfaceLocale; dark: boolean } & ({
  value: Priority
  onChange: (next: Priority) => void
} | {
  options: { key: string; label: string; active: boolean; color?: string }[]
  value: string | null
  required: boolean
  disabled: boolean
  label?: string
  onChange: (next: string | null) => void
})

export function CardPriority(props: Props) {
  const { locale, dark, value } = props
  const t = useCardChoiceLabels(locale)
  const keys = Object.keys(colors) as (keyof typeof colors)[]
  const choices = 'options' in props ? props.options : keys.map(key => ({ key, label: t(key), color: undefined, active: true }))
  const items = choices.filter(item => item.active).map(item => item.key)
  const label = 'options' in props && props.label || t('priority')
  if (!('options' in props && props.required)) items.push('')
  const labels = Object.fromEntries(choices.map(item => [item.key, item.label]))
  labels[''] = t('none')
  function pill(key: string, text = labels[key] ?? key) {
    const priority = keys.find(item => item === key)
    const color = choices.find(item => item.key === key)?.color
    const flag = color && /^#[a-f0-9]{6}$/i.test(color) ? color : undefined
    return <Tag shape="pill" label={text} leading={<IconFlag color={flag} />} appearance={{
      dark, border: defaultAppearance.border, variant: key ? 'subtle' : 'outline',
      tone: priority ? buttonTone(dark, colors[priority]) : 'content',
    }} />
  }
  return (
    <SelectControl label={label} showValueHint={false} appearance={{
      ...defaultAppearance, dark, variant: 'none', size: 'sm', fontSize: 'sm', radius: 'rounded-full',
    }} arrow="none" triggerClassName="w-fit! max-w-full px-0! h-auto! [&_.tag-frame]:cursor-pointer"
      disabled={'options' in props && props.disabled} items={items} itemLabels={labels} emptyLabel={t('none')} value={value ?? ''}
      renderItem={pill} renderValue={key => pill(key, key ? labels[key] : label)}
      onValueChange={key => {
        if (key == null || !items.includes(key)) return
        if ('options' in props) props.onChange(key || null)
        else props.onChange(keys.find(item => item === key) ?? null)
      }} />
  )
}
