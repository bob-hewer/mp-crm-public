import { buttonDefaults, buttonVariables, radii, states, stateClasses, type State, type Variant } from './button-preview'
import { controlSizeClasses, controlSizes, type CompactSize } from './control-size'
import { color, type Tone, type widths } from './order-theme'
import type { TextSize } from './typography'

export const borderStyles = ['solid', 'dashed', 'dotted'] as const
const lines = { solid: 'border-solid', dashed: 'border-dashed', dotted: 'border-dotted' }
export type NeutralVariant = Exclude<Variant, 'solid' | 'link'> | 'none'
export type ControlAppearance<V extends Variant | 'none' = NeutralVariant> = {
  size: TextSize
  fontSize: TextSize
  radius: typeof radii[number]
  variant: V
  dark: boolean
  tone?: Tone | 'accent' | 'content'
  border: {
    width?: typeof widths[number]
    tone?: Tone
    alpha?: number
    line: typeof borderStyles[number]
  }
}

export const defaultAppearance = {
  size: 'md', fontSize: 'md', radius: 'rounded-md', variant: 'outline', dark: false, border: { line: 'solid' },
} satisfies ControlAppearance

const recipes = { light: buttonDefaults(false), dark: buttonDefaults(true) }
const hover = 'hover:bg-action-hover-fill/(--opacity-action-hover-fill) hover:border-action-hover-stroke/(--opacity-action-hover-stroke) hover:text-action-hover-ink/(--opacity-action-hover-ink)'
const active = 'active:bg-action-pressed-fill/(--opacity-action-pressed-fill) active:border-action-pressed-stroke/(--opacity-action-pressed-stroke) active:text-action-pressed-ink/(--opacity-action-pressed-ink)'

type Kind = 'button' | 'input' | 'control'

export function controlProps(appearance: ControlAppearance<Variant | 'none'>, kind: Kind = 'control') {
  const frame = controlFrame(appearance, kind)
  const link = appearance.variant === 'link' ? 'underline underline-offset-2' : ''
  const size = controlSizeClasses(appearance.size, appearance.fontSize, false)
  return { ...frame, className: `${frame.className} ${size} ${link}` }
}

export function controlFrame(
  appearance: Omit<ControlAppearance<Variant | 'none'>, 'size' | 'fontSize'>,
  kind: Kind,
  preview: State | 'auto' = 'auto',
) {
  const { radius, variant, dark, border } = appearance
  const plain = variant === 'none'
  const recipe = recipes[dark ? 'dark' : 'light'][plain ? 'ghost' : variant]
  const button = kind === 'button'
  const tone = appearance.tone ?? (button ? 'accent' : 'content')
  const style = buttonVariables(recipe, !appearance.tone || tone === 'accent' ? recipe.tone : tone)
  const stroke = border.tone ? color(border.tone) : 'var(--color-control-border)'
  if (border.width !== undefined) style['--border-width-action'] = `${border.width}px`
  for (const state of states) {
    if (variant === 'solid' && tone !== 'accent' && (tone === 'content' || tone.shade !== recipe.tone.shade)) {
      const ink = tone === 'content' ? 'surface' : tone.shade === 'white' || Number(tone.shade) <= 400 ? 'black' : 'white'
      style[`--color-action-${state}-ink`] = `var(--color-${ink})`
    }
    // Keep neutral labels and fills independent of the accent used by choice indicators.
    if (!button && !appearance.tone) {
      style[`--color-action-${state}-fill`] = 'var(--color-content)'
      style[`--color-action-${state}-ink`] = 'var(--color-content)'
    }
    if (!button) style[`--color-action-${state}-stroke`] = stroke
    style[`--opacity-action-${state}-stroke`] = button ? '100%' : `${border.alpha ?? 100}%`
  }
  const className = [
    'inline-flex shrink-0 items-center border-action leading-tight focus-visible:outline-none',
    'disabled:cursor-not-allowed disabled:opacity-50',
    radius, lines[border.line], stateClasses[preview === 'auto' ? 'normal' : preview],
    plain || preview !== 'auto' ? '' : hover,
    plain || preview !== 'auto' || kind === 'input' ? '' : active,
  ].join(' ')
  return { className, style }
}

export const minimumHeight = {
  xs: 'min-h-control-xs', sm: 'min-h-control-sm', md: 'min-h-control-md', lg: 'min-h-control-lg', xl: 'min-h-control-xl',
  '2xl': 'min-h-control-2xl', '3xl': 'min-h-control-3xl', '4xl': 'min-h-control-4xl', '5xl': 'min-h-control-5xl',
}

const icons = {
  '2xs': 'size-icon-2xs',
  xs: 'size-icon-xs', sm: 'size-icon-sm', md: 'size-icon-md', lg: 'size-icon-lg', xl: 'size-icon-xl',
  '2xl': 'size-icon-2xl', '3xl': 'size-icon-3xl', '4xl': 'size-icon-4xl', '5xl': 'size-icon-5xl',
}
const squares = {
  xs: 'size-control-xs', sm: 'size-control-sm', md: 'size-control-md', lg: 'size-control-lg', xl: 'size-control-xl',
  '2xl': 'size-control-2xl', '3xl': 'size-control-3xl', '4xl': 'size-control-4xl', '5xl': 'size-control-5xl',
}

export function iconClass(size: CompactSize) {
  return `${icons[size]} shrink-0`
}

export function squareClass(size: TextSize) {
  return `${squares[size]} px-0!`
}

export function smallerSize(size: TextSize) {
  return controlSizes[Math.max(0, controlSizes.indexOf(size) - 1)]
}
