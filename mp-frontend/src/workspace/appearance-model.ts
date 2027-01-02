import { z } from 'zod'
import { themeFormat, type ThemeSnapshot, type ThemeValues } from '../theme'
import { buttonPalettes, palettes, shades, type Tone } from '../ui/order-theme'
import { changeSize, colorRoles, initialShell, sizeBounds, type ShellSettingsValue } from '../ui/shell/shell-theme'

export const schemes = ['light', 'dark'] as const
const sizeKeys = Object.keys(initialShell.sizes) as (keyof ShellSettingsValue['sizes'])[]
const colors = Object.keys(initialShell.colors.light) as (keyof ShellSettingsValue['colors']['light'])[]
const palette = z.enum(buttonPalettes)
const neutral = z.enum(palettes)
const shade = z.enum(shades)
const binding = z.union([z.object({ role: z.enum(colorRoles), shade }), z.object({ palette, shade })])
const keys = new Set([
  'linkColor',
  ...sizeKeys.map(key => 'sizes.' + key),
  ...schemes.flatMap(mode => [
    ...colorRoles.map(key => mode + '.roles.' + key),
    ...colors.map(key => mode + '.colors.' + key),
  ]),
])

export function resetShell(values: ThemeValues) {
  return Object.fromEntries(Object.keys(values).filter(key => keys.has(key)).map(key => [key, undefined]))
}

// Each setting inherits independently. In particular a personal role can
// recolor an inherited binding without storing a resolved copy of that color.
export function resolveShell(snapshot?: ThemeSnapshot, accent?: Tone['palette']): ShellSettingsValue {
  const sources = snapshot?.theme.formatVersion === themeFormat ? [snapshot.personal.values, snapshot.theme.values] : []
  function read<T>(key: string, schema: z.ZodType<T>, fallback: T): T {
    for (const source of sources) {
      if (!Object.hasOwn(source, key)) continue
      const parsed = schema.safeParse(source[key])
      if (parsed.success) return parsed.data
    }
    return fallback
  }
  const shell = structuredClone(initialShell)
  shell.linkColor = read('linkColor', palette, 'blue')
  // Resolve parents first. Changing their dimensions also constrains child
  // buttons and icons without writing inferred sizes into the document.
  for (const key of sizeKeys) {
    const name = 'sizes.' + key
    if (!sources.some(source => Object.hasOwn(source, name))) continue
    const { min, max } = sizeBounds(key)
    shell.sizes = changeSize(shell.sizes, key, read(name, z.int().min(min).max(max), shell.sizes[key]))
  }
  for (const mode of schemes) {
    const roles = shell.roles[mode]
    roles.neutral = read(mode + '.roles.neutral', neutral, roles.neutral)
    roles.primary = read(mode + '.roles.primary', palette, accent ?? roles.primary)
    roles.secondary = read(mode + '.roles.secondary', palette, roles.secondary)
    for (const key of colors) {
      shell.colors[mode][key] = read(mode + '.colors.' + key, binding, shell.colors[mode][key])
    }
  }
  return shell
}
