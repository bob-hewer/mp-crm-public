import { SelectControl } from './ChoiceControls'
import { defaultAppearance } from './control-appearance'

const formats = ['portrait', 'square'] as const
export type CoverFormat = typeof formats[number]

export function coverAspect(format: CoverFormat = 'portrait') {
  return format === 'square' ? 'aspect-square' : 'aspect-3/4'
}

export function CoverFormatControl({ value, onChange, dark, t }: {
  value: CoverFormat
  onChange: (format: CoverFormat) => void
  dark: boolean
  t: (key: 'coverFormat' | 'coverPortrait' | 'coverSquare') => string
}) {
  return (
    <SelectControl width="auto" label={t('coverFormat')} items={formats} value={value}
      itemLabels={{ portrait: t('coverPortrait'), square: t('coverSquare') }} emptyLabel={t('coverPortrait')}
      appearance={{ ...defaultAppearance, variant: 'subtle', size: 'sm', fontSize: 'sm', dark }}
      onValueChange={next => onChange(next === 'square' ? next : 'portrait')} />
  )
}
