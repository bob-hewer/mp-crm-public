import { expect, it } from 'vitest'
import { color, exportThemes, initialThemes, themeVariables, type Theme } from './order-theme'

it('exports the same independent color and line settings used by the preview', () => {
  const light: Theme = {
    ...initialThemes.light,
    page: { palette: 'mist', shade: '100' },
    borderWidth: 0,
    dividerWidth: 2,
    elevation: 'shadow-lg',
    alpha: 35,
  }
  const dark: Theme = { ...initialThemes.dark, page: { palette: 'zinc', shade: 'black' } }
  const vars = themeVariables(light)
  expect(vars['--order-page']).toBe(color(light.page))
  expect(vars['--order-border-width']).toBe('0px')
  expect(vars['--order-divider-width']).toBe('2px')
  expect(vars['--order-shadow']).toContain('35%')
  const [day, night] = exportThemes({ light, dark }).split('\n\n')
  expect(day).toContain('[light]\npage: bg-mist-100')
  expect(day).toContain('border: 0px slate-200')
  expect(day).toContain('divider: 2px slate-200')
  expect(day).toContain('shadow: shadow-lg black/35')
  expect(night).toContain('[dark]\npage: bg-black')
  expect(night).toContain('border: 1px slate-700')
})
