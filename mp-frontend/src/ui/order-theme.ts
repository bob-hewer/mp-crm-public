export const palettes = ['slate', 'gray', 'zinc', 'neutral', 'stone', 'mauve', 'olive', 'mist', 'taupe'] as const
export const chromatic = [
  'amber', 'blue', 'cyan', 'emerald', 'fuchsia', 'green', 'indigo', 'lime', 'orange',
  'pink', 'purple', 'red', 'rose', 'sky', 'teal', 'violet', 'yellow',
] as const
export const themePalettes = ['neutral', ...chromatic] as const
// Existing bindings can still reference all base grays.
export const buttonPalettes = [...chromatic, ...palettes] as const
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

function neutral(shade: Tone['shade']): Tone {
  return { palette: 'neutral', shade }
}

export const initialThemes: Record<'light' | 'dark', Theme> = {
  light: {
    page: neutral('100'), surface: neutral('white'), text: neutral('900'), muted: neutral('600'),
    border: neutral('200'), divider: neutral('200'), shadow: neutral('black'),
    borderWidth: 1, dividerWidth: 1, elevation: 'shadow-none', alpha: 21,
  },
  dark: {
    page: neutral('950'), surface: neutral('900'), text: neutral('50'), muted: neutral('300'),
    border: neutral('900'), divider: neutral('800'), shadow: neutral('black'),
    borderWidth: 1, dividerWidth: 1, elevation: 'shadow-none', alpha: 10,
  },
}

export function colorName({ palette, shade }: Tone) {
  return shade === 'white' || shade === 'black' ? shade : `${palette}-${shade}`
}

export function color(tone: Tone) {
  return `var(--color-${colorName(tone)})`
}

export type ThemeTokens = Record<`--${'color' | 'border-width' | 'opacity'}-${string}`, string>

export function themeVariables(theme: Theme, dark: boolean, neutralPalette = theme.text.palette): ThemeTokens {
  const neutral = (shade: Tone['shade']) => color({ palette: neutralPalette, shade })
  return {
    '--color-page': color(theme.page),
    '--color-surface': color(theme.surface),
    '--color-content': color(theme.text),
    '--color-neutral-ink': neutral(dark ? '200' : '700'),
    '--color-elevated': neutral(dark ? '800' : '100'),
    '--color-accented': neutral(dark ? '700' : '200'),
    '--color-control-border': neutral(dark ? '700' : '300'),
    '--color-popup-border': neutral(dark ? '800' : '200'),
    '--color-danger': color({ palette: 'red', shade: dark ? '300' : '700' }),
    '--color-danger-surface': color({ palette: 'red', shade: dark ? '950' : '50' }),
    '--color-warning': color({ palette: 'amber', shade: dark ? '300' : '700' }),
    '--color-warning-surface': color({ palette: 'amber', shade: dark ? '950' : '50' }),
    '--color-muted': color(theme.muted),
    '--color-outline': color(theme.border),
    '--color-divider': color(theme.divider),
    '--border-width-card': `${theme.borderWidth}px`,
    '--border-width-rule': `${theme.dividerWidth}px`,
    '--color-elevation': color(theme.shadow),
    '--opacity-elevation': `${theme.alpha}%`,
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
