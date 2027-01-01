import { expect, it } from 'vitest'
import { color, exportThemes, initialThemes, themeVariables, type Theme } from './order-theme'

it('exports the same independent color and line settings used by the preview', () => {
  const light: Theme = {
    ...initialThemes.light,
    page: { palette: 'mist', shade: '100' },
    text: { palette: 'stone', shade: '900' },
    borderWidth: 0,
    dividerWidth: 2,
    elevation: 'shadow-lg',
    alpha: 35,
  }
  const dark: Theme = { ...initialThemes.dark, page: { palette: 'zinc', shade: 'black' } }
  const vars = themeVariables(light, false)
  expect(vars['--color-control-border']).toBe('var(--color-stone-300)')
  expect(themeVariables(dark, true)['--color-control-border']).toBe('var(--color-neutral-700)')
  expect(vars['--color-neutral-ink']).toBe('var(--color-stone-700)')
  expect(vars['--color-elevated']).toBe('var(--color-stone-100)')
  expect(vars['--color-accented']).toBe('var(--color-stone-200)')
  expect(themeVariables(dark, true)['--color-neutral-ink']).toBe('var(--color-neutral-200)')
  expect(themeVariables(dark, true)['--color-elevated']).toBe('var(--color-neutral-800)')
  expect(themeVariables(dark, true)['--color-accented']).toBe('var(--color-neutral-700)')
  expect(vars['--color-popup-border']).toBe('var(--color-stone-200)')
  expect(themeVariables(dark, true)['--color-popup-border']).toBe('var(--color-neutral-800)')
  expect(vars['--color-page']).toBe(color(light.page))
  expect(vars['--border-width-card']).toBe('0px')
  expect(vars['--border-width-rule']).toBe('2px')
  expect(vars['--color-elevation']).toBe('var(--color-black)')
  expect(vars['--opacity-elevation']).toBe('35%')
  const [day, night] = exportThemes({ light, dark }).split('\n\n')
  expect(day).toContain('[light]\npage: bg-mist-100')
  expect(day).toContain('border: 0px neutral-200')
  expect(day).toContain('divider: 2px neutral-200')
  expect(day).toContain('shadow: shadow-lg black/35')
  expect(night).toContain('[dark]\npage: bg-black')
  expect(night).toContain('border: 1px neutral-900')
})

it('restores both palettes without enabling shadows', () => {
  const [light, dark] = exportThemes(initialThemes).split('\n\n')
  expect(light).toContain('page: bg-neutral-100\nsurface: bg-white\ntext: text-neutral-900\nmuted: text-neutral-600')
  expect(light).toContain('shadow: shadow-none black/21')
  expect(dark).toContain('page: bg-neutral-950\nsurface: bg-neutral-900\ntext: text-neutral-50\nmuted: text-neutral-300')
  expect(dark).toContain('divider: 1px neutral-800\nshadow: shadow-none black/10')
})
