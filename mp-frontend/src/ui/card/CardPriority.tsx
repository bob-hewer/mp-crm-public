import { IconFlag } from '@tabler/icons-react'
import { SelectControl } from '../ChoiceControls'
import type { InterfaceLocale } from '../InterfaceSettings'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { useCardChoiceLabels } from './card-choice-messages'

const colors = { low: 'teal', normal: 'blue', high: 'orange', urgent: 'red' } as const
export type Priority = keyof typeof colors | null

export function CardPriority({ value, onChange, locale, dark }: {
  value: Priority
  onChange: (next: Priority) => void
  locale: InterfaceLocale
  dark: boolean
}) {
  const t = useCardChoiceLabels(locale)
  const keys = Object.keys(colors) as (keyof typeof colors)[]
  const labels = Object.fromEntries([...keys, 'none' as const].map(key => [key, t(key)]))
  function pill(key: string, label = labels[key]) {
    const priority = keys.find(item => item === key)
    return <Tag shape="pill" label={label} leading={<IconFlag />} appearance={{
      dark, border: defaultAppearance.border, variant: priority ? 'subtle' : 'outline',
      tone: priority ? buttonTone(dark, colors[priority]) : 'content',
    }} />
  }
  return (
    <SelectControl label={t('priority')} showValueHint={false} appearance={{
      ...defaultAppearance, dark, variant: 'none', size: 'sm', fontSize: 'sm', radius: 'rounded-full',
    }} arrow="none" triggerClassName="w-fit! max-w-full px-0! h-auto! [&_.tag-frame]:cursor-pointer"
      items={[...keys, 'none']} itemLabels={labels} emptyLabel={t('none')} value={value ?? 'none'}
      renderItem={pill} renderValue={key => pill(key, key === 'none' ? t('priority') : labels[key])}
      onValueChange={key => onChange(keys.find(item => item === key) ?? null)} />
  )
}
