import { color as toneColor, colorName as toneName, type ThemeTokens, type Tone } from './order-theme'

export const states = ['normal', 'hover', 'pressed'] as const
export const layers = ['fill', 'stroke', 'ink'] as const
export const paints = ['current', 'surface', 'text', 'white', 'black'] as const
export const radii = ['rounded-none', 'rounded-xs', 'rounded-sm', 'rounded-md', 'rounded-lg', 'rounded-xl', 'rounded-2xl', 'rounded-full'] as const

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

export function buttonTone(dark: boolean, palette: Tone['palette'] = 'blue'): Tone {
  return { palette, shade: dark ? '500' : '700' }
}

export function buttonDefaults(dark: boolean) {
  const tone = buttonTone(dark)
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

export const stateClasses = {
  normal: 'bg-action-normal-fill/(--opacity-action-normal-fill) border-action-normal-stroke/(--opacity-action-normal-stroke) text-action-normal-ink/(--opacity-action-normal-ink)',
  hover: 'bg-action-hover-fill/(--opacity-action-hover-fill) border-action-hover-stroke/(--opacity-action-hover-stroke) text-action-hover-ink/(--opacity-action-hover-ink)',
  pressed: 'bg-action-pressed-fill/(--opacity-action-pressed-fill) border-action-pressed-stroke/(--opacity-action-pressed-stroke) text-action-pressed-ink/(--opacity-action-pressed-ink)',
} satisfies Record<State, string>

// One set of tokens per variant. All sizes and interaction states share it.
export function buttonVariables(recipe: Recipe, tone: Tone | 'content' = recipe.tone): ThemeTokens {
  const sources = {
    current: 'var(--color-accent)', surface: 'var(--color-surface)', text: 'var(--color-content)',
    white: 'var(--color-white)', black: 'var(--color-black)',
  }
  const tokens: ThemeTokens = {
    '--color-accent': tone === 'content' ? 'var(--color-content)' : toneColor(tone),
    '--border-width-action': `${recipe.width}px`,
  }
  for (const state of states) {
    for (const layer of layers) {
      const paint = recipe.states[state][layer]
      tokens[`--color-action-${state}-${layer}`] = sources[paint.color]
      tokens[`--opacity-action-${state}-${layer}`] = `${paint.alpha}%`
    }
  }
  return tokens
}
