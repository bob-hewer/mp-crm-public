import { buttonDefaults, buttonVariables, colorTransition, insetStroke, radii, states, stateClasses, type State, type Variant } from './button-preview'
import { controlSizeClasses, controlSizes, type CompactSize } from './control-size'
import { color, type ThemeTokens, type Tone, type widths } from './order-theme'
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
const hover = 'not-data-disabled:hover:bg-action-hover-fill/(--opacity-action-hover-fill) not-data-disabled:hover:border-action-hover-stroke/(--opacity-action-hover-stroke) not-data-disabled:hover:inset-ring-action-hover-stroke/(--opacity-action-hover-stroke) not-data-disabled:hover:text-action-hover-ink/(--opacity-action-hover-ink)'
const inputHover = 'not-data-disabled:not-focus-within:hover:bg-action-hover-fill/(--opacity-action-hover-fill) not-data-disabled:not-focus-within:hover:border-action-hover-stroke/(--opacity-action-hover-stroke) not-data-disabled:not-focus-within:hover:inset-ring-action-hover-stroke/(--opacity-action-hover-stroke) not-data-disabled:not-focus-within:hover:text-action-hover-ink/(--opacity-action-hover-ink)'
const active = 'not-data-disabled:active:bg-action-pressed-fill/(--opacity-action-pressed-fill) not-data-disabled:active:border-action-pressed-stroke/(--opacity-action-pressed-stroke) not-data-disabled:active:inset-ring-action-pressed-stroke/(--opacity-action-pressed-stroke) not-data-disabled:active:text-action-pressed-ink/(--opacity-action-pressed-ink)'

type Kind = 'button' | 'input' | 'control'

// Keep sizing and typography when a control displays a value without an editor.
export function readOnlyAppearance(appearance: ControlAppearance): ControlAppearance<'none'> {
  return { ...appearance, variant: 'none', border: { line: appearance.border.line, alpha: 0 } }
}

export function controlProps(appearance: ControlAppearance<Variant | 'none'>, kind: Kind = 'control', state: State | 'auto' = 'auto') {
  const frame = controlFrame(appearance, kind, state)
  const link = appearance.variant === 'link' ? 'crm-link!' : ''
  const size = controlSizeClasses(appearance.size, appearance.fontSize, false)
  // Group segments share a frame, but tags inside a segment keep their own borders and corners.
  return { ...frame, className: `control-frame ${frame.className} ${size} ${link}` }
}

// Controls inherit the surrounding surface palette unless the theme overrides them.
const controlColors = {
  background: 'var(--color-control-bg, var(--color-surface))',
  ink: 'var(--color-control-ink, var(--color-content))',
  hover: 'var(--color-control-hover, var(--color-elevated))',
  raised: 'var(--color-control-raised, var(--color-accented))',
}

function neutralColors(style: ThemeTokens, variant: Variant | 'none', button: boolean) {
  const ink = button ? 'var(--color-neutral-ink)' : controlColors.ink
  for (const state of states) {
    const rest = state === 'normal'
    let background = controlColors.hover
    let opacity = rest ? 0 : 100
    let foreground = ink
    switch (variant) {
      case 'solid':
        foreground = controlColors.background
        background = controlColors.ink
        opacity = rest ? 100 : 90
        break
      case 'outline':
        background = rest ? controlColors.background : controlColors.hover
        opacity = 100
        break
      case 'soft':
      case 'subtle':
        background = rest ? controlColors.hover : controlColors.raised
        opacity = rest ? 100 : 75
        break
      case 'link':
        foreground = rest ? 'var(--color-muted)' : ink
        opacity = 0
        break
      case 'none':
        opacity = 0
        break
    }
    style[`--color-action-${state}-fill`] = background
    style[`--opacity-action-${state}-fill`] = `${opacity}%`
    style[`--color-action-${state}-ink`] = foreground
    style[`--opacity-action-${state}-ink`] = '100%'
    style[`--color-action-${state}-stroke`] = 'var(--color-control-border)'
    style[`--opacity-action-${state}-stroke`] = '100%'
  }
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
  const useAccent = !appearance.tone || tone === 'accent'
  const style = buttonVariables(recipe, useAccent ? recipe.tone : tone)
  if (useAccent) style['--color-accent'] = `var(--color-control-accent, ${style['--color-accent']})`
  if (border.width !== undefined) style['--border-width-action'] = `${border.width}px`
  if (tone === 'content') neutralColors(style, variant, button)
  for (const state of states) {
    if (variant === 'solid' && tone !== 'content' && tone !== 'accent' && tone.shade !== recipe.tone.shade) {
      const ink = tone.shade === 'white' || Number(tone.shade) <= 400 ? 'black' : 'white'
      style[`--color-action-${state}-ink`] = `var(--color-${ink})`
    }
    if (!button && border.tone) style[`--color-action-${state}-stroke`] = color(border.tone)
    if (!button && border.alpha !== undefined) style[`--opacity-action-${state}-stroke`] = `${border.alpha}%`
  }
  const className = [
    'inline-flex shrink-0 items-center align-middle leading-tight',
    'focus-visible:outline-1 focus-visible:-outline-offset-2 focus-visible:outline-current',
    'data-disabled:cursor-default data-disabled:opacity-50 data-disabled:*:pointer-events-none',
    colorTransition, border.line === 'solid' ? insetStroke : 'border-action',
    radius, lines[border.line], stateClasses[preview === 'auto' ? 'normal' : preview],
    plain || preview !== 'auto' ? '' : kind === 'input' ? inputHover : hover,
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
