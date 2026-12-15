import { I18nProvider } from '@lingui/react'
import tablerIcons from '@tabler/icons-react/icons-list'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { catalogIconNames } from './CatalogIcon'
import { ColorIconField, colorAccent, type ColorIconValue } from './ColorIconField'

afterEach(() => vi.restoreAllMocks())

it('keeps color and icon independent, searches every Tabler icon and limits the rendered window', async () => {
  expect(catalogIconNames).toEqual([...tablerIcons].sort())
  expect(colorAccent('#aabbcc')).toBe('#aabbcc')
  expect(colorAccent('rose')).toBe('var(--color-rose-500)')
  expect(colorAccent('slate')).toBeUndefined()
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
  const change = vi.fn()
  function Editor() {
    const [value, set] = useState<ColorIconValue>({ color: '#aabbcc', icon: 'star' })
    return <ColorIconField {...value} dark={false} wide label="Status" onChange={next => { set(next); change(next) }} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><Editor /></I18nProvider>)
  const group = within(screen.getByRole('group', { name: 'Status' }))
  fireEvent.click(group.getByRole('button', { name: 'Choose color' }))
  const colors = within(await screen.findByRole('group', { name: 'Colors' }))
  expect(colors.getAllByRole('button')).toHaveLength(20)
  fireEvent.click(colors.getByRole('button', { name: 'rose' }))
  expect(change).toHaveBeenLastCalledWith({ color: 'rose', icon: 'star' })
  const icon = group.getByRole('button', { name: 'Choose icon' })
  fireEvent.click(icon)
  const input = await screen.findByRole('combobox', { name: 'Search icons' })
  expect(await screen.findByRole('option', { name: 'No icon' })).toBeVisible()
  expect(screen.getAllByRole('option').length).toBeLessThan(100)
  fireEvent.change(input, { target: { value: 'Zoom In Filled' } })
  expect(await screen.findByRole('option', { name: 'zoom-in-filled' })).toBeVisible()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(change).toHaveBeenLastCalledWith({ color: 'rose', icon: 'zoom-in-filled' })
  await waitFor(() => expect(icon.querySelector('.tabler-icon-zoom-in-filled')).toBeInTheDocument())
  fireEvent.click(icon)
  fireEvent.click(await screen.findByRole('option', { name: 'No icon' }))
  expect(change).toHaveBeenLastCalledWith({ color: 'rose', icon: undefined })
})
