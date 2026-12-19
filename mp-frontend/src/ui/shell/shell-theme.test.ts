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
