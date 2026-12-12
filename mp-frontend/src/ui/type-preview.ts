import type { ControlScale } from './control-size'
import { setupI18n } from '@lingui/core'
import { useMemo, useState } from 'react'
import en from '../../resources/i18n/en/type-scale.json'
import ru from '../../resources/i18n/ru/type-scale.json'
import {
  defaultGap, gaps, letterSpacing, lineHeight, textMetrics, textSize, textStyles as initial, textWeight, wordSpacing,
  type TextRole as Role, type TextStyle,
} from './typography'

// Intermediate sizes remain available for experiments without expanding the component API.
export const sizes = {
  '11px': 'text-[11px]', xs: textSize.xs, '13px': 'text-[13px]', sm: textSize.sm,
  '15px': 'text-[15px]', md: textSize.md, lg: textSize.lg, xl: textSize.xl,
  '22px': 'text-[22px]', '2xl': textSize['2xl'], '28px': 'text-[28px]', '3xl': textSize['3xl'],
  '32px': 'text-[32px]', '4xl': textSize['4xl'], '40px': 'text-[40px]', '5xl': textSize['5xl'],
}
const pixels = { xs: 12, sm: 14, md: 16, lg: 18, xl: 20, '2xl': 24, '3xl': 30, '4xl': 36, '5xl': 48 }
export type Size = keyof typeof sizes

// The picker also contains custom pixel values. Group changes only land on Tailwind steps.
const orderedSizes = Object.keys(sizes) as Size[]

function nextSize(size: Size, direction: -1 | 1): Size {
  for (let i = orderedSizes.indexOf(size) + direction; i >= 0 && i < orderedSizes.length; i += direction) {
    const candidate = orderedSizes[i]
    if (candidate in textSize) return candidate
  }
  return size
}

export function sizeLabel(size: Size, scale?: ControlScale) {
  if (!(size in pixels)) return size
  const step = size as keyof ControlScale
  return `${step} · ${scale?.[step].font ?? pixels[step]}px`
}

type PreviewStyle = Omit<TextStyle, 'size'> & { size: Size }

export function classes(role: Role, value: PreviewStyle) {
  return `${sizes[value.size]} ${textMetrics(role, value)}`
}

export const roles = Object.keys(initial) as Role[]
export { defaultGap, gaps }
const defaultFamily = 'Nunito Sans'
export const lowercaseAxis = { family: 'Nunito Sans', min: 440, default: 520, max: 540 } as const

function options(map: object) {
  return Object.keys(map).map(Number).sort((a, b) => a - b)
}

export const controls = {
  weight: options(textWeight),
  leading: options(lineHeight),
  tracking: options(letterSpacing),
  words: options(wordSpacing),
  gap: options(gaps),
}
export const controlNames = Object.keys(controls) as (keyof typeof controls)[]

export function useTypePreview(locale: 'ru' | 'en', extraSettings = '') {
  const [family, setFamily] = useState(defaultFamily)
  const [height, setHeight] = useState<number>(lowercaseAxis.default)
  const lowercaseHeight = family === lowercaseAxis.family ? height : undefined
  const i18n = useMemo(() => setupI18n({ locale, messages: { en, ru: ru satisfies typeof en } }), [locale])
  const t = (id: keyof typeof en) => i18n._(id)
  const [draft, setDraft] = useState<Record<Role, PreviewStyle>>(initial)
  const [gap, setGap] = useState<keyof typeof gaps>(defaultGap)
  const [copy, setCopy] = useState<{ value: string; state: 'copied' | 'manual' }>()
  const settings = [
    [family, gaps[gap], lowercaseHeight && `YTLC ${lowercaseHeight}`].filter(Boolean).join(' · '),
    ...roles.map(role => `${role} (${draft[role].size}): ${classes(role, draft[role])}`),
    ...(extraSettings ? ['', extraSettings] : []),
  ].join('\n')
  const copyState = copy?.value === settings ? copy.state : 'copy'

  async function copySettings() {
    try {
      await navigator.clipboard.writeText(settings)
      setCopy({ value: settings, state: 'copied' })
    } catch {
      setCopy({ value: settings, state: 'manual' })
    }
  }

  const label = (role: Role) => role.startsWith('h') ? role.toUpperCase() : t(role)

  function changeGap(raw: string) {
    setGap(Number(raw) as keyof typeof gaps)
  }

  function update(role: Role, key: keyof PreviewStyle, raw: string) {
    const value = key === 'size' ? raw : Number(raw)
    setDraft(current => ({ ...current, [role]: { ...current[role], [key]: value } }))
  }

  function canResize(direction: -1 | 1) {
    return roles.some(role => nextSize(draft[role].size, direction) !== draft[role].size)
  }

  function resizeAll(direction: -1 | 1) {
    setDraft(current => {
      const next = { ...current }
      for (const role of roles) {
        next[role] = { ...current[role], size: nextSize(current[role].size, direction) }
      }
      return next
    })
  }

  function reset() {
    setDraft(initial)
    setFamily(defaultFamily)
    setHeight(lowercaseAxis.default)
    setGap(defaultGap)
  }

  function changeFamily(name: string) {
    setFamily(name)
  }

  function changeHeight(value: number) {
    setHeight(value)
  }

  return {
    t, label, draft, gap, changeGap, family, changeFamily, lowercaseHeight, changeHeight,
    update, canResize, resizeAll, reset, settings, copySettings, copyState,
  }
}
