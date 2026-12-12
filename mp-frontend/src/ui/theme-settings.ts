import { z } from 'zod'
import { themeFormat, type ThemeSnapshot, type ThemeValues } from '../theme'
import { buttonDefaults, layers, paints, radii, states, variants } from './button-preview'
import { buttonPalettes, colorRoles, initialThemes, palettes, shades, shadows, widths } from './order-theme'
import { fonts } from './preview-fonts'
import { lowercaseAxis, roles, sizes, type Size } from './type-preview'
import {
  defaultGap, gaps, letterSpacing, lineHeight, textStyles, textWeight, wordSpacing,
  type TextRole, type TextStyle,
} from './typography'

const modes = ['light', 'dark'] as const
const percent = z.int().min(0).max(100)
const tone = z.object({ palette: z.enum(buttonPalettes), shade: z.enum(shades) })
const neutral = tone.extend({ palette: z.enum(palettes) })
const paint = z.object({ color: z.enum(paints), alpha: percent })
const width = z.literal(widths)
const size = z.enum(Object.keys(sizes) as Size[])

function numericKeys<T extends number>(map: Record<T, string>) {
  return z.literal(Object.keys(map).map(Number) as T[])
}

const metrics = {
  weight: numericKeys(textWeight), leading: numericKeys(lineHeight),
  tracking: numericKeys(letterSpacing), words: numericKeys(wordSpacing),
}

type Style = Omit<TextStyle, 'size'> & { size: Size }

type ThemeSettings = {
  mode: 'system' | 'light' | 'dark'
  family: string
  height: number
  gap: keyof typeof gaps
  draft: Record<TextRole, Style>
  themes: typeof initialThemes
  buttons: Record<typeof modes[number], ReturnType<typeof buttonDefaults>>
}

function defaults(): ThemeSettings {
  return {
    mode: 'system', family: lowercaseAxis.family, height: lowercaseAxis.default, gap: defaultGap,
    draft: textStyles, themes: initialThemes,
    buttons: { light: buttonDefaults(false), dark: buttonDefaults(true) },
  }
}

type Token = <T extends ThemeValues[string]>(key: string, schema: z.ZodType<T>, value: T) => T

// Both directions use the same keys. Dots never imply object traversal.
function mapTheme(settings: ThemeSettings, token: Token): ThemeSettings {
  const draft = { ...settings.draft }
  for (const role of roles) {
    const key = `typography.${role}`
    const base = settings.draft[role]
    draft[role] = {
      size: token(key + '.size', size, base.size),
      weight: token(key + '.weight', metrics.weight, base.weight),
      leading: token(key + '.leading', metrics.leading, base.leading),
      tracking: token(key + '.tracking', metrics.tracking, base.tracking),
      words: token(key + '.words', metrics.words, base.words),
    }
  }

  const themes = structuredClone(settings.themes)
  const buttons = structuredClone(settings.buttons)
  for (const mode of modes) {
    const panel = themes[mode]
    for (const role of colorRoles) {
      panel[role] = token(`${mode}.colors.${role}`, neutral, panel[role])
    }
    panel.borderWidth = token(mode + '.borderWidth', width, panel.borderWidth)
    panel.dividerWidth = token(mode + '.dividerWidth', width, panel.dividerWidth)
    panel.elevation = token(mode + '.elevation', z.enum(shadows), panel.elevation)
    panel.alpha = token(mode + '.alpha', percent, panel.alpha)

    for (const variant of variants) {
      const key = `${mode}.buttons.${variant}`
      const recipe = buttons[mode][variant]
      recipe.tone = token(key + '.tone', tone, recipe.tone)
      recipe.radius = token(key + '.radius', z.enum(radii), recipe.radius)
      recipe.width = token(key + '.width', width, recipe.width)
      for (const state of states) {
        for (const layer of layers) {
          const row = recipe.states[state]
          row[layer] = token(`${key}.${state}.${layer}`, paint, row[layer])
        }
      }
    }
  }

  return {
    mode: token('mode', z.enum(['system', ...modes]), settings.mode),
    family: token('typography.family', z.enum(fonts.map(font => font.name)), settings.family),
    height: token('typography.ytlc', z.int().min(lowercaseAxis.min).max(lowercaseAxis.max), settings.height),
    gap: token('typography.gap', numericKeys(gaps), settings.gap),
    draft, themes, buttons,
  }
}

export function resolveTheme({ theme, personal }: Pick<ThemeSnapshot, 'theme' | 'personal'>) {
  const sources = theme.formatVersion === themeFormat ? [personal.values, theme.values] : []
  return mapTheme(defaults(), (key, schema, fallback) => {
    for (const source of sources) {
      if (!Object.hasOwn(source, key)) continue
      const parsed = schema.safeParse(source[key])
      if (parsed.success) return parsed.data
    }
    return fallback
  })
}

// A complete preset for export. Personal updates only send explicitly chosen tokens.
export function themePreset(settings: ThemeSettings) {
  const values: ThemeValues = {}
  mapTheme(settings, (key, schema, value) => {
    const checked = schema.parse(value)
    values[key] = checked
    return checked
  })
  return values
}
