import { expect, it } from 'vitest'
import { changeSize, exportShell, initialShell, shellVariables } from './shell-theme'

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
