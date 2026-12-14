import { act, renderHook } from '@testing-library/react'
import { expect, it } from 'vitest'
import { setPreviewColors, usePreviewColors } from '../preview-theme'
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

it('extends older palettes from their own bindings and keeps subsequent tab edits independent', () => {
  const key = 'mp-crm.storybook.palette.v1'
  function previousColors(mode: 'light' | 'dark') {
    return Object.fromEntries(Object.entries(initialShell.colors[mode]).filter(([slot]) => !slot.startsWith('tab')))
  }
  const roles = { ...initialShell.roles, light: { ...initialShell.roles.light, primary: 'teal' } }
  const headerBg = { palette: 'stone', shade: '100' }
  const crumb = { role: 'secondary', shade: '400' }
  const light = { ...previousColors('light'), headerBg }
  const dark = { ...previousColors('dark'), crumb }
  const original = JSON.stringify({ roles, colors: { light, dark } })
  localStorage.setItem(key, original)

  const { result } = renderHook(usePreviewColors)
  expect(result.current).toMatchObject({
    roles, colors: { light: { ...light, tabBg: headerBg }, dark: { ...dark, tabSelected: crumb } },
  })
  expect(localStorage.getItem(key)).toBe(original)
  expect(shellVariables({ ...initialShell, ...result.current }, 'light').style).toMatchObject({
    '--shell-tab-bg': 'var(--color-stone-100)', '--shell-tab-selected': 'var(--color-teal-500)',
  })

  const { colors } = result.current
  const tabBg = { role: 'primary', shade: '200' } as const
  act(() => setPreviewColors({
    ...result.current, colors: { ...colors, light: { ...colors.light, tabBg } },
  }))
  act(() => window.dispatchEvent(new StorageEvent('storage', { key })))
  expect(result.current.colors.light).toMatchObject({ headerBg, tabBg })
  expect(result.current.colors.dark.tabSelected).toEqual(crumb)

  act(() => setPreviewColors(initialShell))
  expect(localStorage.getItem(key)).toBeNull()
  expect(result.current).toEqual({ roles: initialShell.roles, colors: initialShell.colors })
})
