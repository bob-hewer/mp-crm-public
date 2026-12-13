import { color, initialThemes, themeVariables, type Tone } from '../order-theme'

export const menuBounds = { min: 180, max: 440 } as const

const sizes = {
  rail: 64, railButton: 64, railIcon: 25, railGap: 0,
  menu: 260, compact: 48, menuButton: 32, menuIcon: 18, menuGap: 4, searchHeight: 32, logo: 32,
  header: 48, headerButton: 32, headerIcon: 18, headerGutter: 10,
  searchWidth: 440, searchMaxHeight: 600, popupWidth: 320,
  gutter: 0, border: 1,
}

type Sizes = typeof sizes
type Size = keyof Sizes
type Limit = { min: number; max: number; fit?: (sizes: Sizes) => number }

// Parent dimensions precede their children so a narrower bar can also
// shrink its buttons and icons in the same update.
const limits: Record<Size, Limit> = {
  rail: { min: 64, max: 128 },
  railButton: { min: 32, max: 128, fit: s => s.rail },
  railIcon: { min: 16, max: 48, fit: s => s.railButton - 10 },
  railGap: { min: 0, max: 24 },
  menu: menuBounds,
  compact: { min: 44, max: 84, fit: s => s.rail - 8 },
  menuButton: { min: 28, max: 60, fit: s => s.compact - 8 },
  menuIcon: { min: 14, max: 32, fit: s => s.menuButton - 10 },
  menuGap: { min: 0, max: 20 },
  searchHeight: { min: 28, max: 56 },
  logo: { min: 16, max: 40 },
  header: { min: 48, max: 128 },
  headerButton: { min: 28, max: 72, fit: s => s.header - 12 },
  headerIcon: { min: 16, max: 40, fit: s => s.headerButton - 10 },
  headerGutter: { min: 0, max: 64 },
  searchWidth: { min: 288, max: 720 },
  searchMaxHeight: { min: 240, max: 840 },
  popupWidth: { min: 240, max: 480 },
  gutter: { min: 0, max: 64 },
  border: { min: 0, max: 4 },
}

export function sizeBounds(key: Size, current: Sizes) {
  const { min, max, fit } = limits[key]
  return { min, max: fit ? Math.min(max, fit(current)) : max }
}

export function changeSize(current: Sizes, key: Size, value: number): Sizes {
  const next = { ...current, [key]: Math.round(value) }
  // Keep the buttons flush with the rail until a smaller button size is chosen.
  if (key === 'rail' && current.railButton === current.rail) next.railButton = next.rail
  for (const name of Object.keys(limits) as Size[]) {
    const { min, max } = sizeBounds(name, next)
    next[name] = Math.max(min, Math.min(max, next[name]))
  }
  return next
}

function tones(dark: boolean) {
  const slate = (shade: Tone['shade']): Tone => ({ palette: 'slate', shade })
  const blue = (shade: Tone['shade']): Tone => ({ palette: 'blue', shade })
  const gray = (shade: Tone['shade']): Tone => ({ palette: 'gray', shade })
  const { muted, divider } = initialThemes[dark ? 'dark' : 'light']
  const page = dark ? slate('950') : gray('100')
  const surface = dark ? slate('900') : gray('white')
  const text = slate(dark ? '50' : '950')
  return {
    page, surface, text, muted, divider, accent: blue('500'),
    railBg: slate('950'),
    railText: slate(dark ? '300' : '100'),
    railHover: dark ? slate('800') : gray('900'),
    railActive: dark ? slate('900') : gray('800'),
    railSelected: slate('white'),
    menuBg: slate(dark ? '900' : 'white'),
    menuText: slate(dark ? '200' : '950'),
    menuHover: dark ? slate('800') : gray('100'),
    menuActive: dark ? blue('950') : slate('200'),
    menuSelected: dark ? blue('300') : slate('950'),
    logo: blue(dark ? '400' : '600'),
    search: slate(dark ? '800' : 'white'),
    searchText: text,
    headerBg: page,
    headerText: text,
    headerHover: slate(dark ? '800' : '200'),
  }
}

export type ShellSettingsValue = {
  sizes: Sizes
  colors: Record<'light' | 'dark', ReturnType<typeof tones>>
  updates: boolean
}

export const initialShell: ShellSettingsValue = {
  sizes, colors: { light: tones(false), dark: tones(true) }, updates: true,
}

function shellToken(name: string) {
  return '--shell-' + name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())
}

export function shellVariables(settings: ShellSettingsValue, dark: boolean) {
  const colorScheme = dark ? 'dark' : 'light'
  const { page, surface, text, muted, divider, accent, ...navigation } = settings.colors[colorScheme]
  const theme = { ...initialThemes[colorScheme], page, surface, text, muted, divider, border: divider }
  const tokens: Record<string, string> = {}
  for (const [key, tone] of Object.entries(navigation)) tokens[shellToken(key)] = color(tone)
  for (const [key, value] of Object.entries(settings.sizes)) {
    tokens[shellToken(key === 'logo' ? 'logoSize' : key)] = value + 'px'
  }
  return { colorScheme, ...themeVariables(theme, dark), '--color-accent': color(accent), ...tokens }
}
