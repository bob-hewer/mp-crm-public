import colors from 'tailwindcss/colors'
import { color as toneColor, colorName as toneName, type Tone } from './order-theme'
import type { TextSize } from './typography'

export const states = ['normal', 'hover', 'pressed'] as const
export const layers = ['fill', 'stroke', 'ink'] as const
export const paints = ['current', 'surface', 'text', 'white', 'black'] as const
export const radii = ['rounded-none', 'rounded-xs', 'rounded-sm', 'rounded-md', 'rounded-lg', 'rounded-xl', 'rounded-2xl', 'rounded-full'] as const
export const buttonSizes = {
  xs: 'h-7 px-2', sm: 'h-8 px-3', md: 'h-10 px-4', lg: 'h-11 px-5', xl: 'h-12 px-6',
  '2xl': 'h-14 px-7', '3xl': 'h-16 px-8', '4xl': 'h-20 px-9', '5xl': 'h-24 px-10',
} satisfies Record<TextSize, string>

export type State = typeof states[number]
type Paint = { color: typeof paints[number]; alpha: number }
type Layer = typeof layers[number]
type Radius = typeof radii[number]
export type Recipe = {
  tone: Tone
  radius: Radius
  width: number
  states: Record<State, Record<Layer, Paint>>
}

function paint(alpha: number, color: Paint['color'] = 'current'): Paint {
  return { color, alpha }
}

type Triple<T> = readonly [T, T, T]

function recipe(tone: Tone, width: number, fill: Triple<number>, stroke: Triple<number>, ink: Triple<Paint>): Recipe {
  function at(i: number) {
    return { fill: paint(fill[i]), stroke: paint(stroke[i]), ink: ink[i] }
  }
  return {
    tone, radius: 'rounded-md', width,
    states: { normal: at(0), hover: at(1), pressed: at(2) },
  }
}

export function buttonDefaults(dark: boolean) {
  const tone: Tone = { palette: 'blue', shade: dark ? '400' : '700' }
  const contrast = paint(100, dark ? 'black' : 'white')
  const solidInk: Triple<Paint> = [contrast, contrast, contrast]
  const ink: Triple<Paint> = [paint(100), paint(100), paint(100)]
  const border: Triple<number> = [100, 100, 100]
  return {
    solid: recipe(tone, 0, [100, 90, 80], border, solidInk),
    outline: recipe(tone, 1, [0, 8, 16], [90, 100, 100], ink),
    soft: recipe(tone, 0, [12, 20, 28], border, ink),
    subtle: recipe(tone, 1, [8, 16, 24], [30, 50, 70], ink),
    ghost: recipe(tone, 0, [0, 10, 20], border, ink),
    link: recipe(tone, 0, [0, 0, 0], border, [paint(100), paint(80), paint(65)]),
  }
}

export type ButtonStyles = ReturnType<typeof buttonDefaults>
export type Variant = keyof ButtonStyles
export const variants = Object.keys(buttonDefaults(false)) as Variant[]

export function buttonSettings(styles: ButtonStyles) {
  return variants.map(variant => {
    const { tone, radius, width, states: values } = styles[variant]
    const rows = states.map(state => {
      const row = layers.map(layer => {
        const { color, alpha } = values[state][layer]
        return `${layer}=${color}/${alpha}`
      })
      return `${state}(${row.join(' ')})`
    })
    return `${variant}: ${toneName(tone)} ${radius} ${width}px ${rows.join(' ')}`
  }).join('\n')
}

export function paintColor(tone: Tone, value: Paint) {
  const sources = {
    current: toneColor(tone), surface: 'var(--order-surface)', text: 'var(--order-text)',
    white: colors.white, black: colors.black,
  }
  return `color-mix(in srgb, ${sources[value.color]} ${value.alpha}%, transparent)`
}
