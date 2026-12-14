import { setupI18n } from '@lingui/core'
import { useMemo } from 'react'
import en from '../../resources/i18n/en/primitives.json'
import ru from '../../resources/i18n/ru/primitives.json'
import baseEn from '../../resources/i18n/en/type-scale.json'
import baseRu from '../../resources/i18n/ru/type-scale.json'
import { defaultAppearance, type ControlAppearance } from './control-appearance'
import { variants, type Variant } from './button-preview'
import type { TextSize } from './typography'

export const primitiveMessages = { en: { ...baseEn, ...en }, ru: { ...baseRu, ...ru satisfies typeof en } }
export function useLabels(locale: 'ru' | 'en') {
  const i18n = useMemo(() => setupI18n({ locale, messages: primitiveMessages }), [locale])
  return (key: keyof typeof primitiveMessages.en) => i18n._(key)
}
export type Labels = ReturnType<typeof useLabels>

export const previewChoice = (dark: boolean) => ({
  ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark,
} as const)

export const kinds = ['button', 'input', 'select', 'combo'] as const
export const entries = ['number', 'textarea', 'multi'] as const
export const choices = ['checkbox', 'radio', 'switch'] as const
export const secondary = [...entries, ...choices] as const
export const segmentKinds = [...kinds, 'toggle', 'monaco', ...secondary] as const
export const panels = ['frame', ...kinds, 'group'] as const
export type Panel = typeof panels[number]
export const choiceRows = ['none'] as const
export const rows = ['outline', 'soft', 'subtle', 'ghost', ...choiceRows] as const
export type Row = typeof rows[number]
export type Segment = { kind: typeof segmentKinds[number]; variant: Variant | 'none' | 'row'; tone?: ControlAppearance['tone'] }
export type Options = {
  disabled: boolean
  buttonTone: 'content' | 'accent'
  segmentBorders: boolean
  size: TextSize
  font: TextSize | 'auto'
  radius: ControlAppearance['radius']
  border: ControlAppearance['border']
  left: boolean
  right: boolean
  iconOnly: boolean
  loading: 'off' | 'left' | 'right' | 'both'
  icon: TextSize | 'auto'
  leading: boolean
  trailing: boolean
  leadingAction: boolean
  trailingAction: boolean
  select: TextSize | 'auto' | 'none'
  combo: TextSize | 'auto' | 'none'
  segments: Segment[]
}

export const initialOptions: Options = {
  disabled: false, buttonTone: 'content', segmentBorders: false,
  size: defaultAppearance.size, font: 'auto', radius: defaultAppearance.radius,
  border: defaultAppearance.border,
  left: true, right: false, iconOnly: false, loading: 'off', icon: 'auto',
  leading: true, trailing: false, leadingAction: false, trailingAction: false,
  select: 'auto', combo: 'auto',
  segments: [
    { kind: 'select', variant: 'row' },
    { kind: 'input', variant: 'row' },
    { kind: 'button', variant: 'row' },
  ],
}

export function segmentVariants(kind: Segment['kind']): readonly Segment['variant'][] {
  if (kind === 'button' || kind === 'toggle') return ['row', ...variants]
  if (choices.some(choice => choice === kind)) return choiceRows
  return ['row', ...rows]
}

export function segmentVariant(segment: Segment, row: Row): Row {
  const variant = segment.variant
  return variant === 'row' || variant === 'link' || variant === 'solid' ? row : variant
}

export function buttonSegmentVariant(segment: Segment, row: Row): Variant {
  const variant = segment.variant === 'row' ? row : segment.variant
  return variant === 'none' ? 'link' : variant
}
