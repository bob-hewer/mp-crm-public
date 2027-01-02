import { workspaceSideInset } from '../workspace-spacing'
import { color, initialThemes, themeVariables, type palettes, type Tone } from '../order-theme'

export const menuBounds = { min: 180, max: 440 } as const

const sizes = {
  rail: 64, railButton: 64, railIcon: 25, railGap: 0,
  menu: 260, compact: 48, menuButton: 32, menuIcon: 18, menuGap: 4, searchHeight: 32, logo: 32,
  header: 48, headerButton: 32, headerIcon: 18, headerGutter: workspaceSideInset,
  tabHeight: 40, tabGutter: workspaceSideInset, tabPadding: 10, tabGap: 0, tabIcon: 16, tabLine: 2,
  searchWidth: 440, searchMaxHeight: 600, popupWidth: 320,
  sideGutter: workspaceSideInset, gutter: 5, border: 1,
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
  tabHeight: { min: 32, max: 80 },
  tabGutter: { min: 0, max: 64 },
  tabPadding: { min: 8, max: 32 },
  tabGap: { min: 0, max: 24 },
  tabIcon: { min: 14, max: 32, fit: s => s.tabHeight - 16 },
  tabLine: { min: 1, max: 4 },
  searchWidth: { min: 288, max: 720 },
  searchMaxHeight: { min: 240, max: 840 },
  popupWidth: { min: 240, max: 480 },
  sideGutter: { min: 0, max: 64 },
  gutter: { min: 0, max: 64 },
  border: { min: 0, max: 4 },
}

export function sizeBounds(key: Size, current?: Sizes) {
  const { min, max, fit } = limits[key]
  return { min, max: fit && current ? Math.min(max, fit(current)) : max }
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

export const colorRoles = ['neutral', 'primary', 'secondary'] as const
export type ColorRole = typeof colorRoles[number]
export type RolePalettes = {
  neutral: typeof palettes[number]
  primary: Tone['palette']
  secondary: Tone['palette']
}
type Mode = 'light' | 'dark'
export type ShellTone = Tone | { role: ColorRole; shade: Tone['shade'] }

function baseTones(dark: boolean) {
  const neutral = (shade: Tone['shade']): ShellTone => ({ role: 'neutral', shade })
  const primary = (shade: Tone['shade']): ShellTone => ({ role: 'primary', shade })
  const secondary = (shade: Tone['shade']): ShellTone => ({ role: 'secondary', shade })
  // Keep the section rail independent from the configurable neutral palette.
  const rail = (shade: Tone['shade']): ShellTone => ({ palette: 'neutral', shade })
  const page = neutral(dark ? '950' : '100')
  const surface = neutral(dark ? '900' : 'white')
  const text = neutral(dark ? '50' : '950')
  return {
    page, surface, text,
    muted: neutral(dark ? '300' : '600'),
    divider: neutral(dark ? '800' : '200'),
    accent: primary('500'),
    controlAccent: primary(dark ? '400' : '500'),
    controlBg: surface,
    controlInk: text,
    neutralInk: neutral(dark ? '200' : '700'),
    controlHover: neutral(dark ? '800' : '100'),
    controlRaised: neutral(dark ? '700' : '200'),
    controlBorder: neutral(dark ? '700' : '300'),
    popupBorder: neutral(dark ? '800' : '200'),
    elevated: neutral(dark ? '800' : '100'),
    crumb: primary('500'),
    updateDot: primary('500'),
    avatar: primary('500'),
    recordHeader: neutral(dark ? '800' : '100'),
    recordHeaderInk: neutral(dark ? '300' : '700'),
    recordRow: surface,
    recordInk: text,
    recordHover: neutral(dark ? '800' : '100'),
    recordDivider: neutral(dark ? '800' : '200'),
    recordSort: primary('500'),
    recordSelection: primary('500'),
    railBg: rail('950'),
    railText: rail(dark ? '300' : '100'),
    railHover: rail(dark ? '800' : '900'),
    railActive: rail(dark ? '900' : '800'),
    railSelected: rail('white'),
    menuBg: surface,
    menuText: neutral(dark ? '200' : '950'),
    menuHover: neutral(dark ? '800' : '100'),
    menuActive: secondary(dark ? '950' : '200'),
    menuSelected: secondary(dark ? '300' : '950'),
    logo: primary(dark ? '400' : '600'),
    search: neutral(dark ? '800' : 'white'),
    searchText: text,
    searchHighlight: secondary(dark ? '800' : '100'),
    searchAll: primary('500'),
    headerBg: dark ? page : surface,
    headerText: text,
    headerHover: neutral(dark ? '800' : '200'),
  }
}

// Start new and previously saved palettes with matching tab colors.
// Each tab binding can then be edited independently.
export function tabTones(base: ReturnType<typeof baseTones>) {
  return {
    tabBg: base.headerBg,
    tabText: base.muted,
    tabHover: base.headerHover,
    tabActive: base.controlBorder,
    tabSelected: base.text,
  }
}

function tones(dark: boolean) {
  const base = baseTones(dark)
  return { ...base, ...tabTones(base) }
}

export type ShellSettingsValue = {
  linkColor?: Tone['palette']
  sizes: Sizes
  roles: Record<Mode, RolePalettes>
  colors: Record<Mode, ReturnType<typeof tones>>
  updates: boolean
}

export const initialShell: ShellSettingsValue = {
  sizes,
  roles: {
    light: { neutral: 'neutral', primary: 'neutral', secondary: 'neutral' },
    dark: { neutral: 'neutral', primary: 'neutral', secondary: 'neutral' },
  },
  colors: { light: tones(false), dark: tones(true) }, updates: true,
}

// Keep the binding in the export alongside the resolved swatch shown in the editor.
export function shellColors(settings: ShellSettingsValue, mode: Mode) {
  const roles = settings.roles[mode]
  const result = {} as Record<keyof ReturnType<typeof tones>, Tone & { role?: ColorRole }>
  for (const key of Object.keys(settings.colors[mode]) as (keyof typeof result)[]) {
    const tone = settings.colors[mode][key]
    result[key] = 'role' in tone ? { ...tone, palette: roles[tone.role] } : tone
  }
  return result
}

export function exportShell(settings: ShellSettingsValue) {
  const colors = { light: shellColors(settings, 'light'), dark: shellColors(settings, 'dark') }
  return JSON.stringify({ ...settings, colors }, null, 2)
}

function tokenName(name: string, scope: 'shell' | 'color') {
  return '--' + scope + '-' + name.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())
}

// Maia's pairs are exact Tailwind shades. They only apply to the default
// binding so custom control accents keep their chosen palette and shade.
function primaryPair(tone: Tone & { role?: ColorRole }, dark: boolean) {
  const { palette, shade, role } = tone
  const bright = palette === 'lime' || palette === 'yellow'
  if (role !== 'primary' || shade !== (dark ? '400' : '500')) {
    const light = shade === 'white' || Number(shade) <= (bright ? 600 : 400)
    return [color(tone), light ? 'var(--color-black)' : 'var(--color-white)']
  }
  const swatch = (shade: Tone['shade']) => color({ palette, shade })
  if (palette === 'neutral') return dark ? [swatch('200'), swatch('900')] : [swatch('900'), swatch('50')]
  if (bright) return [swatch(dark ? '500' : '400'), swatch('900')]
  return [swatch(dark ? '800' : '700'), swatch('50')]
}

export function shellVariables(settings: ShellSettingsValue, colorScheme: Mode) {
  const dark = colorScheme === 'dark'
  const colors = shellColors(settings, colorScheme)
  const { page, surface, text, muted, divider, ...bindings } = colors
  const theme = { ...initialThemes[colorScheme], page, surface, text, muted, divider, border: divider }
  const tokens: Record<string, string> = {}
  const link = settings.linkColor ?? 'blue'
  // Blue retains the original pair. Neutral follows the actual text tone.
  if (link !== 'blue') {
    tokens['--record-link'] = link === 'neutral' ? color(text) : color({ palette: link, shade: dark ? '300' : '800' })
    tokens['--record-link-hover'] = link === 'neutral' ? color(text) : color({ palette: link, shade: dark ? '200' : '900' })
  }
  for (const role of colorRoles) {
    tokens['--color-role-' + role] = color({ palette: settings.roles[colorScheme][role], shade: '500' })
  }
  for (const [key, tone] of Object.entries(bindings)) {
    const navigation = /^(rail|menu|search|header|tab|logo|crumb|avatar|updateDot)/.test(key)
    tokens[tokenName(key, navigation ? 'shell' : 'color')] = color(tone)
  }
  // Lists and boards share the record settings. Tables use Maia's own
  // surfaces until a reader or an administrator changes a binding.
  const table = { recordHeader: '--table-header', recordHeaderInk: '--table-header-ink',
    recordHover: '--table-hover', recordSelection: '--table-selected' } as const
  for (const key of Object.keys(table) as (keyof typeof table)[]) {
    const base = initialShell.colors[colorScheme][key]
    const tone = colors[key]
    if ('role' in base && tone.role === base.role && tone.shade === base.shade) continue
    tokens[table[key]] = key === 'recordSelection'
      ? 'color-mix(in oklab, var(--color-record-selection) 15%, var(--color-record-row))'
      : color(tone)
  }
  for (const [key, value] of Object.entries(settings.sizes)) {
    tokens[tokenName(key === 'logo' ? 'logoSize' : key, 'shell')] = value + 'px'
  }
  const [fill, ink] = primaryPair(colors.controlAccent, dark)
  tokens['--primary'] = fill
  tokens['--primary-foreground'] = ink
  const shared = themeVariables(theme, dark, settings.roles[colorScheme].neutral)
  return { mode: colorScheme, colors, theme, accent: colors.controlAccent, style: { colorScheme, ...shared, ...tokens } }
}

const groups = [
  {
    label: 'sections',
    sizes: ['rail', 'railButton', 'railIcon', 'railGap'],
    colors: ['railBg', 'railText', 'railHover', 'railActive', 'railSelected', 'updateDot'],
  },
  {
    label: 'sidebar',
    sizes: ['menu', 'compact', 'menuButton', 'menuIcon', 'menuGap', 'logo'],
    colors: ['menuBg', 'menuText', 'menuHover', 'menuActive', 'menuSelected', 'logo'],
  },
  {
    label: 'topbar',
    sizes: ['searchWidth', 'searchMaxHeight'],
    colors: ['search', 'searchText', 'searchHighlight', 'searchAll'],
  },
  {
    label: 'tabs',
    sizes: ['tabHeight', 'tabGutter', 'tabPadding', 'tabGap', 'tabIcon', 'tabLine'],
    colors: ['tabBg', 'tabText', 'tabHover', 'tabActive', 'tabSelected'],
  },
  {
    label: 'popups',
    sizes: ['popupWidth'],
    colors: [],
  },
  {
    label: 'workspace',
    sizes: ['sideGutter', 'gutter'],
    colors: ['page', 'surface', 'text', 'muted', 'divider', 'accent', 'avatar'],
  },
  {
    label: 'controls',
    sizes: [],
    colors: ['controlAccent', 'controlBg', 'controlInk', 'neutralInk', 'controlHover', 'controlRaised', 'controlBorder', 'popupBorder', 'elevated'],
  },
  {
    label: 'records',
    sizes: [],
    colors: ['recordHeader', 'recordHeaderInk', 'recordRow', 'recordInk', 'recordHover', 'recordDivider', 'recordSelection', 'recordSort'],
  },
] as const
export const groupsByTab = {
  sizes: groups.filter(group => group.sizes.length),
  colors: groups.filter(group => group.colors.length),
}
