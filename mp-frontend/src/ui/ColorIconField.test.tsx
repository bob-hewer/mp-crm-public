import { I18nProvider } from '@lingui/react'
import tablerIcons from '@tabler/icons-react/icons-list'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { catalogIconNames } from './CatalogIcon'
import { ColorIconField, ColorPicker, IconPickerButton, colorAccent, type ColorIconValue } from './ColorIconField'

afterEach(() => vi.restoreAllMocks())

it('opens the complete standard palette in the same order from a custom trigger without an icon picker', async () => {
  const change = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <ColorPicker dark={false} value="rose" onChange={change} trigger={<button type="button" aria-label="Color · Won" />} />
  </I18nProvider>)
  const trigger = screen.getByRole('button', { name: 'Color · Won' })
  expect(screen.queryByRole('button', { name: 'Choose icon' })).toBeNull()
  fireEvent.click(trigger)
  const palette = within(await screen.findByRole('group', { name: 'Colors' }))
  expect(palette.getAllByRole('button').map(button => button.getAttribute('aria-label'))).toEqual([
    'neutral', 'amber', 'blue', 'cyan', 'emerald', 'fuchsia', 'green', 'indigo', 'lime', 'orange',
    'pink', 'purple', 'red', 'rose', 'sky', 'teal', 'violet', 'yellow',
  ])
  expect(palette.getByRole('button', { name: 'rose' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(palette.getByRole('button', { name: 'teal' }))
  expect(change).toHaveBeenCalledWith('teal')
  expect(change).toHaveBeenCalledOnce()
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
})

it('opens only the icon grid from the supplied button and supports keyboard selection and clearing', async () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
  const select = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <IconPickerButton dark label="Icon · Orders" value="zoom-in-filled" select={select}
      trigger={<button type="button" className="size-(--shell-menu-icon)"><svg aria-hidden /></button>} />
  </I18nProvider>)
  const trigger = screen.getByRole('button', { name: 'Icon · Orders' })
  expect(trigger).toHaveClass('size-(--shell-menu-icon)')
  expect(trigger.querySelector('svg')).toBeInTheDocument()
  expect(trigger).toHaveTextContent(/^$/)
  expect(screen.getAllByRole('button')).toHaveLength(1)
  fireEvent.click(trigger)
  const dialog = within(await screen.findByRole('dialog', { name: 'Icon · Orders' }))
  const search = dialog.getByRole('combobox', { name: 'Search icons' })
  fireEvent.change(search, { target: { value: 'Zoom In Filled' } })
  expect(await dialog.findByRole('option', { name: 'zoom-in-filled' })).toHaveAttribute('aria-selected', 'true')
  fireEvent.change(search, { target: { value: 'zoom-out-filled' } })
  fireEvent.keyDown(search, { key: 'Enter' })
  expect(select).toHaveBeenLastCalledWith('zoom-out-filled')
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  fireEvent.click(trigger)
  fireEvent.click(await screen.findByRole('option', { name: 'No icon' }))
  expect(select).toHaveBeenLastCalledWith(undefined)
})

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
  const left = group.getByRole('button', { name: 'Choose color' })
  fireEvent.click(left)
  const colors = within(await screen.findByRole('group', { name: 'Colors' }))
  expect(colors.getAllByRole('button')).toHaveLength(18)
  const rose = colors.getByRole('button', { name: 'rose' })
  const menuSquare = rose.querySelector('.rounded-sm.bg-current')
  expect(menuSquare).toBeInTheDocument()
  expect(left.querySelector('.rounded-sm.bg-current')?.className).toBe(menuSquare?.className)
  fireEvent.click(rose)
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
  expect(left.querySelector('svg')).toBeNull()
  expect(left.style.getPropertyValue('--color-control-accent')).toBe('var(--color-rose-500)')
  fireEvent.click(await screen.findByRole('option', { name: 'No icon' }))
  expect(left.querySelector('.rounded-sm.bg-current')).toBeInTheDocument()
  expect(icon.querySelector('.tabler-icon-plus')).toBeInTheDocument()
  expect(change).toHaveBeenLastCalledWith({ color: 'rose', icon: undefined })
})

it('leaves the first segment blank and tints both segments only in the fourth example', () => {
  const view = (tinted: boolean) => <I18nProvider i18n={createI18n(['en'])}>
    <ColorIconField label="Status" dark color="amber" marker={tinted ? 'tinted' : undefined} onChange={() => {}} />
  </I18nProvider>
  const { rerender } = render(view(true))
  const left = screen.getByRole('button', { name: 'Choose color' })
  const right = screen.getByRole('button', { name: 'Choose icon' })
  expect(left.querySelector('svg, .bg-current')).toBeNull()
  expect(right.querySelector('.tabler-icon-plus')).toBeInTheDocument()
  for (const segment of [left, right]) {
    expect(segment.style.getPropertyValue('--color-control-accent')).toBe('var(--color-amber-500)')
  }
  rerender(view(false))
  expect(left.querySelector('.rounded-sm.bg-current')).toBeInTheDocument()
  expect(right.style.getPropertyValue('--color-control-accent')).toBe('')
})
