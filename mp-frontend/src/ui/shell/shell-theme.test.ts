import { expect, it } from 'vitest'
import { changeSize, exportShell, initialShell, shellVariables } from './shell-theme'

it('keeps the Maia table surfaces until a record color is customized', () => {
  const settings = structuredClone(initialShell)
  expect(shellVariables(settings, 'dark').style).not.toHaveProperty('--table-header')
  settings.colors.dark.recordHeader = { palette: 'sky', shade: '900' }
  settings.colors.dark.recordHeaderInk = { role: 'primary', shade: '50' }
  settings.colors.dark.recordHover = { palette: 'blue', shade: '800' }
  settings.colors.dark.recordSelection = { palette: 'amber', shade: '500' }
  expect(shellVariables(settings, 'dark').style).toMatchObject({
    '--table-header': 'var(--color-sky-900)', '--table-header-ink': 'var(--color-neutral-50)',
    '--table-hover': 'var(--color-blue-800)', '--table-selected': expect.stringContaining('var(--color-record-selection)'),
  })
  expect(shellVariables(settings, 'light').style).not.toHaveProperty('--table-hover')
})

it('keeps tab icons within the bar when resizing and exports the effective sizes', () => {
  const tall = changeSize(initialShell.sizes, 'tabHeight', 64)
  const large = changeSize(tall, 'tabIcon', 32)
  expect(large.tabIcon).toBe(32)
  const sizes = changeSize(large, 'tabHeight', 32)
  const settings = { ...initialShell, sizes }
  expect(shellVariables(settings, 'light').style).toMatchObject({
    '--shell-tab-height': '32px', '--shell-tab-icon': '16px',
  })
  expect(JSON.parse(exportShell(settings)).sizes).toMatchObject({ tabHeight: 32, tabIcon: 16 })
})

it.each([
  ['neutral', '900', '50', '200', '900'],
  ['emerald', '700', '50', '800', '50'],
  ['lime', '400', '900', '500', '900'],
  ['yellow', '400', '900', '500', '900'],
] as const)('applies the Maia %s pair to both color schemes', (palette, day, dayInk, night, nightInk) => {
  const settings = structuredClone(initialShell)
  settings.roles.light.primary = settings.roles.dark.primary = palette
  expect(shellVariables(settings, 'light').style).toMatchObject({
    '--primary': `var(--color-${palette}-${day})`, '--primary-foreground': `var(--color-${palette}-${dayInk})`,
  })
  expect(shellVariables(settings, 'dark').style).toMatchObject({
    '--primary': `var(--color-${palette}-${night})`, '--primary-foreground': `var(--color-${palette}-${nightInk})`,
  })
})
