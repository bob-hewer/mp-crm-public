// Keep complete class names so Tailwind can discover every supported variant.
export const textSize = {
  xs: 'text-xs',
  sm: 'text-sm',
  md: 'text-base',
  lg: 'text-lg',
  xl: 'text-xl',
  '2xl': 'text-2xl',
  '3xl': 'text-3xl',
  '4xl': 'text-4xl',
  '5xl': 'text-5xl',
} as const

export type TextSize = keyof typeof textSize

export const gaps = {
  0: 'gap-y-0', 4: 'gap-y-1', 8: 'gap-y-2', 12: 'gap-y-3',
  16: 'gap-y-4', 20: 'gap-y-5', 24: 'gap-y-6', 32: 'gap-y-8',
}

export const defaultGap = 12

export const textWeight = {
  300: 'font-light',
  400: 'font-normal',
  500: 'font-medium',
  600: 'font-semibold',
  700: 'font-bold',
  800: 'font-extrabold',
  900: 'font-black',
} as const

export const lineHeight = {
  1: 'leading-none',
  1.1: 'leading-[1.1]',
  1.2: 'leading-[1.2]',
  1.25: 'leading-tight',
  1.375: 'leading-snug',
  1.5: 'leading-normal',
  1.625: 'leading-relaxed',
  1.75: 'leading-[1.75]',
  2: 'leading-loose',
} as const

export const letterSpacing = {
  [-0.05]: 'tracking-tighter',
  [-0.025]: 'tracking-tight',
  [-0.01]: 'tracking-[-0.01em]',
  0: 'tracking-normal',
  0.01: 'tracking-[0.01em]',
  0.025: 'tracking-wide',
  0.05: 'tracking-wider',
  0.1: 'tracking-widest',
} as const

export const wordSpacing = {
  [-0.05]: '[word-spacing:-0.05em]',
  0: '[word-spacing:0em]',
  0.05: '[word-spacing:0.05em]',
  0.1: '[word-spacing:0.1em]',
  0.15: '[word-spacing:0.15em]',
  0.25: '[word-spacing:0.25em]',
} as const

export type TextStyle = {
  size: TextSize
  weight: keyof typeof textWeight
  leading: keyof typeof lineHeight
  tracking: keyof typeof letterSpacing
  words: keyof typeof wordSpacing
}

const headingWeight = 600

function style(
  size: TextSize,
  weight: keyof typeof textWeight,
  leading: keyof typeof lineHeight = 1.5,
  tracking: keyof typeof letterSpacing = 0,
  words: keyof typeof wordSpacing = 0,
): TextStyle {
  return { size, weight, leading, tracking, words }
}

const regular = style('md', 400, 1.25)
const emphasis = style('md', 500, 1.25)

export const textStyles = {
  h1: style('4xl', headingWeight, 1.2, -0.025),
  h2: style('3xl', headingWeight, 1.25, -0.025),
  h3: style('2xl', headingWeight, 1.25),
  h4: style('xl', headingWeight, 1.375),
  h5: style('lg', headingWeight, 1.375),
  h6: style('md', headingWeight),
  body: regular,
  strong: emphasis,
  em: regular,
  code: emphasis,
  link: emphasis,
  small: style('xs', 400),
  numbers: regular,
  del: regular,
  mark: regular,
}
export type TextRole = keyof typeof textStyles

const accents: Partial<Record<TextRole, string>> = {
  code: 'font-mono',
  em: 'italic',
  del: 'line-through',
  numbers: 'tabular-nums',
  link: 'underline underline-offset-2',
}

export function textMetrics(role: TextRole, value: Omit<TextStyle, 'size'>) {
  return [
    textWeight[value.weight], lineHeight[value.leading],
    letterSpacing[value.tracking], wordSpacing[value.words], accents[role],
  ].filter(Boolean).join(' ')
}

export function textClasses(role: TextRole, size: TextSize = textStyles[role].size) {
  return `${textSize[size]} ${textMetrics(role, textStyles[role])}`
}
