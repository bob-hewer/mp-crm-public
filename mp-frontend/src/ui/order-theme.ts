import colors from 'tailwindcss/colors'
import type { CSSProperties } from 'react'

export const palettes = ['slate', 'gray', 'zinc', 'neutral', 'stone', 'mauve', 'olive', 'mist', 'taupe'] as const
export const buttonPalettes = [
  'red', 'orange', 'amber', 'yellow', 'lime', 'green', 'emerald', 'teal', 'cyan', 'sky',
  'blue', 'indigo', 'violet', 'purple', 'fuchsia', 'pink', 'rose', ...palettes,
] as const
export const shades = ['white', '50', '100', '200', '300', '400', '500', '600', '700', '800', '900', '950', 'black'] as const
export const colorRoles = ['page', 'surface', 'text', 'muted', 'border', 'divider', 'shadow'] as const
export const shadows = ['shadow-none', 'shadow-2xs', 'shadow-xs', 'shadow-sm', 'shadow-md', 'shadow-lg', 'shadow-xl', 'shadow-2xl'] as const
export const widths = [0, 1, 2, 3, 4] as const

export type Tone = { palette: typeof buttonPalettes[number]; shade: typeof shades[number] }
export type Theme = Record<typeof colorRoles[number], Tone> & {
  borderWidth: typeof widths[number]
  dividerWidth: typeof widths[number]
  elevation: typeof shadows[number]
  alpha: number
}

function slate(shade: Tone['shade']): Tone {
  return { palette: 'slate', shade }
}

export const initialThemes: Record<'light' | 'dark', Theme> = {
  light: {
    page: slate('100'), surface: slate('white'), text: slate('950'), muted: slate('600'),
    border: slate('200'), divider: slate('200'), shadow: slate('black'),
    borderWidth: 1, dividerWidth: 1, elevation: 'shadow-sm', alpha: 10,
  },
  dark: {
    page: slate('950'), surface: slate('900'), text: slate('100'), muted: slate('400'),
    border: slate('700'), divider: slate('700'), shadow: slate('black'),
    borderWidth: 1, dividerWidth: 1, elevation: 'shadow-sm', alpha: 10,
  },
}

export function colorName({ palette, shade }: Tone) {
  return shade === 'white' || shade === 'black' ? shade : `${palette}-${shade}`
}

export function color({ palette, shade }: Tone) {
  return shade === 'white' || shade === 'black' ? colors[shade] : colors[palette][shade]
}

export function themeVariables(theme: Theme): CSSProperties & Record<`--order-${string}`, string> {
  return {
    '--order-page': color(theme.page),
    '--order-surface': color(theme.surface),
    '--order-text': color(theme.text),
    '--order-muted': color(theme.muted),
    '--order-border': color(theme.border),
    '--order-border-width': `${theme.borderWidth}px`,
    '--order-divider': color(theme.divider),
    '--order-divider-width': `${theme.dividerWidth}px`,
    '--order-shadow': `color-mix(in srgb, ${color(theme.shadow)} ${theme.alpha}%, transparent)`,
  }
}

export function exportThemes(themes: typeof initialThemes) {
  return (['light', 'dark'] as const).map(mode => {
    const theme = themes[mode]
    return [
      `[${mode}]`,
      `page: bg-${colorName(theme.page)}`,
      `surface: bg-${colorName(theme.surface)}`,
      `text: text-${colorName(theme.text)}`,
      `muted: text-${colorName(theme.muted)}`,
      `border: ${theme.borderWidth}px ${colorName(theme.border)}`,
      `divider: ${theme.dividerWidth}px ${colorName(theme.divider)}`,
      `shadow: ${theme.elevation} ${colorName(theme.shadow)}/${theme.alpha}`,
    ].join('\n')
  }).join('\n\n')
}
