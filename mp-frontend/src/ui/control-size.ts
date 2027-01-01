import type { CSSProperties } from 'react'
import { textSize, type TextSize } from './typography'

export const controlSizes = Object.keys(textSize) as TextSize[]
export const controlMetrics = ['height', 'font', 'padding', 'icon', 'gap'] as const
type ControlDimensions = Record<typeof controlMetrics[number], number>
export type ControlScale = Record<TextSize, ControlDimensions>

export type CompactSize = '2xs' | TextSize

// Keep utilities static for Tailwind's source scanner.
const controlClasses = {
  '2xs': 'h-control-2xs px-inset-2xs gap-gutter-2xs',
  'xs': 'h-control-xs px-inset-xs gap-gutter-xs',
  'sm': 'h-control-sm px-inset-sm gap-gutter-sm',
  'md': 'h-control-md px-inset-md gap-gutter-md',
  'lg': 'h-control-lg px-inset-lg gap-gutter-lg',
  'xl': 'h-control-xl px-inset-xl gap-gutter-xl',
  '2xl': 'h-control-2xl px-inset-2xl gap-gutter-2xl',
  '3xl': 'h-control-3xl px-inset-3xl gap-gutter-3xl',
  '4xl': 'h-control-4xl px-inset-4xl gap-gutter-4xl',
  '5xl': 'h-control-5xl px-inset-5xl gap-gutter-5xl',
} satisfies Record<CompactSize, string>

const descendantIcons = {
  '2xs': '[&_svg]:size-icon-2xs',
  'xs': '[&_svg]:size-icon-xs',
  'sm': '[&_svg]:size-icon-sm',
  'md': '[&_svg]:size-icon-md',
  'lg': '[&_svg]:size-icon-lg',
  'xl': '[&_svg]:size-icon-xl',
  '2xl': '[&_svg]:size-icon-2xl',
  '3xl': '[&_svg]:size-icon-3xl',
  '4xl': '[&_svg]:size-icon-4xl',
  '5xl': '[&_svg]:size-icon-5xl',
} satisfies Record<CompactSize, string>

// Give the custom size an explicit length so class merging keeps the tag's text color.
const controlFonts = { ...textSize, '2xs': 'text-[length:var(--text-11px)]', '15px': 'text-15px' }
export function controlSizeClasses(size: CompactSize, fontSize: keyof typeof controlFonts = size, defaultIcons = true) {
  const font = controlFonts[fontSize]
  return [controlClasses[size], font, defaultIcons && descendantIcons[size]].filter(Boolean).join(' ')
}

// Keep the first line at the same offset after a wrap. Each renderer supplies
// its own line height (native text or an inline row of badges).
const lineInset = '[--editor-line-inset:max(var(--editor-min-inset,0px),(var(--spacing-editor-row)-1lh)/2)]'
export const editorInset = `${lineInset} py-(--editor-line-inset)`
export const editorMargin = `${lineInset} my-(--editor-line-inset)`

export const chipRows = `flex min-w-0 flex-1 flex-wrap items-center gap-1 leading-[max(1lh,var(--spacing-control-xs))]
  [--editor-min-inset:--spacing(0.5)] ${editorInset}`

export function editorRowVariables(size: TextSize, physicalBorder: boolean): CSSProperties & Record<string, string> {
  const height = `var(${controlTokens(size).height})`
  return {
    '--spacing-editor-row': physicalBorder ? `calc(${height} - 2 * var(--border-width-action))` : height,
  }
}

export function controlTokens(size: TextSize) {
  return {
    height: `--spacing-control-${size}`,
    font: `--${textSize[size]}`,
    padding: `--spacing-inset-${size}`,
    icon: `--spacing-icon-${size}`,
    gap: `--spacing-gutter-${size}`,
  } as const
}

// Read the installed Tailwind theme, including text-base for the md alias.
// All scale entries in the stylesheet use rem. The editor displays design px.
export function defaultControlScale(root = getComputedStyle(document.documentElement)) {
  const scale = {} as ControlScale
  for (const size of controlSizes) {
    const tokens = controlTokens(size)
    const dimensions = {} as ControlDimensions
    for (const key of controlMetrics) {
      const value = root.getPropertyValue(tokens[key]).trim()
      if (!value.endsWith('rem')) throw new Error(`Expected rem for ${tokens[key]}, got "${value}"`)
      dimensions[key] = Number.parseFloat(value) * 16
    }
    scale[size] = dimensions
  }
  return scale
}

export function scaleVariables(scale: ControlScale, sizes = controlSizes): CSSProperties & Record<string, string> {
  const variables: Record<string, string> = {}
  for (const size of sizes) {
    const tokens = controlTokens(size)
    for (const key of controlMetrics) variables[tokens[key]] = `${scale[size][key] / 16}rem`
  }
  return variables
}

export function exportControlScale(scale: ControlScale) {
  const declarations = Object.entries(scaleVariables(scale)).map(([key, value]) => `  ${key}: ${value};`)
  return ['@theme {', ...declarations, '}'].join('\n')
}
