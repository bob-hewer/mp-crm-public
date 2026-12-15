import { buttonPalettes, color, palettes } from './order-theme'

const roles = ['primary', 'secondary', 'neutral'] as const
type Hue = Exclude<typeof buttonPalettes[number], typeof palettes[number]>
export const chromatic = buttonPalettes.filter((name): name is Hue => !palettes.some(neutral => neutral === name))
export const catalogColors = [...roles, ...chromatic]
const accents = new Map<string, string>(chromatic.map(palette => [palette, color({ palette, shade: '500' })]))
for (const name of roles) {
  const fallback = name === 'primary' ? 'blue' : name === 'secondary' ? 'slate' : 'neutral'
  accents.set(name, `var(--color-role-${name}, var(--color-${fallback}-500))`)
}

// Catalogs store palette names. Existing explicit colors remain valid until changed.
export function colorAccent(value?: string): string | undefined {
  if (!value) return
  return /^#[0-9a-f]{6}$/i.test(value) ? value : accents.get(value)
}
