import { color as toneColor, colorName as toneName, type ThemeTokens, type Tone } from './order-theme'

export const states = ['normal', 'hover', 'pressed'] as const
export const layers = ['fill', 'stroke', 'ink'] as const
export const paints = ['current', 'surface', 'text', 'white', 'black'] as const
export const radii = ['rounded-none', 'rounded-xs', 'rounded-sm', 'rounded-md', 'rounded-lg', 'rounded-xl', 'rounded-2xl', 'rounded-4xl', 'rounded-full'] as const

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

function recipe(tone: Tone, fill: [number, number], stroke: number | null = null, ink: Paint['color'] = 'current', hoverInk = 100): Recipe {
  function at(i: 0 | 1) {
    return { fill: paint(fill[i]), stroke: paint(stroke ?? 100), ink: paint(i ? hoverInk : 100, ink) }
  }
  // The theme editor can still override each state independently.
  return {
    tone: { ...tone }, radius: 'rounded-4xl', width: stroke === null ? 0 : 1,
    states: { normal: at(0), hover: at(1), pressed: at(1) },
  }
}

export function buttonTone(dark: boolean, palette: Tone['palette'] = 'blue'): Tone {
  return { palette, shade: dark ? '400' : '500' }
}

export function buttonDefaults(dark: boolean, tone = buttonTone(dark)) {
  return {
    solid: recipe(tone, [100, 75], null, dark ? 'black' : 'white'),
    outline: recipe(tone, [0, 10], 50),
    soft: recipe(tone, [10, 15]),
    subtle: recipe(tone, [10, 15], 25),
    ghost: recipe(tone, [0, 10]),
    link: recipe(tone, [0, 0], null, 'current', 75),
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

export const colorTransition = 'motion-safe:transition-[color,background-color,border-color,box-shadow,opacity] motion-safe:duration-150 motion-safe:ease-out'
export const insetStroke = 'inset-ring-(length:--border-width-action)'

export const stateClasses = {
  normal: 'bg-action-normal-fill/(--opacity-action-normal-fill) border-action-normal-stroke/(--opacity-action-normal-stroke) inset-ring-action-normal-stroke/(--opacity-action-normal-stroke) text-action-normal-ink/(--opacity-action-normal-ink)',
  hover: 'bg-action-hover-fill/(--opacity-action-hover-fill) border-action-hover-stroke/(--opacity-action-hover-stroke) inset-ring-action-hover-stroke/(--opacity-action-hover-stroke) text-action-hover-ink/(--opacity-action-hover-ink)',
  pressed: 'bg-action-pressed-fill/(--opacity-action-pressed-fill) border-action-pressed-stroke/(--opacity-action-pressed-stroke) inset-ring-action-pressed-stroke/(--opacity-action-pressed-stroke) text-action-pressed-ink/(--opacity-action-pressed-ink)',
} satisfies Record<State, string>

// One set of tokens per variant. All sizes and interaction states share it.
export function buttonVariables(recipe: Recipe, tone: Tone | 'content' | 'danger' = recipe.tone): ThemeTokens {
  const sources = {
    current: 'var(--color-accent)', surface: 'var(--color-surface)', text: 'var(--color-content)',
    white: 'var(--color-white)', black: 'var(--color-black)',
  }
  const tokens: ThemeTokens = {
    '--color-accent': typeof tone === 'object' ? toneColor(tone) : `var(--color-${tone})`,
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
