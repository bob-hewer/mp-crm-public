import { I18nProvider } from '@lingui/react'
import tablerIcons from '@tabler/icons-react/icons-list'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { catalogIconNames } from './CatalogIcon'
import { ColorIconField, ColorPicker, colorAccent, type ColorIconValue } from './ColorIconField'

afterEach(() => vi.restoreAllMocks())

it('opens only the supplied catalog colors from a custom trigger and can restore the source color', async () => {
  const change = vi.fn()
  const restore = vi.fn()
  render(<I18nProvider i18n={createI18n(['en'])}>
    <ColorPicker dark={false} value="rose" colors={['rose', '#19355A', 'unknown', 'rose']} onChange={change}
      trigger={<button type="button" aria-label="Color · Won" />} reset={{ label: 'Use stage color', onClick: restore }} />
  </I18nProvider>)
  const trigger = screen.getByRole('button', { name: 'Color · Won' })
  expect(screen.queryByRole('button', { name: 'Choose icon' })).toBeNull()
  fireEvent.click(trigger)
  const palette = within(await screen.findByRole('group', { name: 'Colors' }))
  expect(palette.getAllByRole('button')).toHaveLength(3)
  expect(palette.getByRole('button', { name: 'rose' })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(palette.getByRole('button', { name: '#19355A' }))
  expect(change).toHaveBeenCalledWith('#19355A')
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  fireEvent.click(trigger)
  fireEvent.click(await screen.findByRole('button', { name: 'Use stage color' }))
  expect(restore).toHaveBeenCalledOnce()
  expect(change).toHaveBeenCalledOnce()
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
  expect(colors.getAllByRole('button')).toHaveLength(20)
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
