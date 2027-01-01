import { PopoverContent } from '../components/ui/popover'
import { Popover } from '@base-ui/react/popover'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef, useState } from 'react'
import { expect, it, vi } from 'vitest'
import { ControlPortalContext } from './control-portal'
import { VisibleFields } from './VisibleFields'

async function mount() {
  const change = vi.fn()
  const portal = createRef<HTMLDivElement>()
  const user = userEvent.setup()
  function Section() {
    const [items, update] = useState([
      { key: 'tel', label: 'Phone', visible: false },
      { key: 'name', label: 'Title', visible: true },
      { key: 'city', label: 'City', visible: false },
      { key: 'mode', label: 'Status', visible: true },
    ])
    return <Popover.Root>
      <Popover.Trigger>Section</Popover.Trigger>
      <Popover.Portal container={portal}>
        <Popover.Positioner>
          <PopoverContent aria-label="Section">
            <VisibleFields dark label="Visible fields" searchLabel="Find a field" emptyLabel="No fields"
              items={items} change={(key, visible) => {
                change(key, visible)
                update(current => current.map(item => item.key === key ? { ...item, visible } : item))
              }} />
          </PopoverContent>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  }
  render(<ControlPortalContext.Provider value={portal}><Section /><div ref={portal} /></ControlPortalContext.Provider>)
  await user.click(screen.getByRole('button', { name: 'Section' }))
  const trigger = await screen.findByRole('button', { name: 'Visible fields' })
  const popup = () => screen.findByRole('menu', { name: 'Visible fields' })
  return { user, change, trigger, popup, portal }
}

it('opens on hover in the themed portal and reorders toggled fields without closing the menu or its parent popover', async () => {
  const { user, change, trigger, popup, portal } = await mount()
  await user.hover(trigger)
  const menu = await popup()
  expect(portal.current).toContainElement(menu)
  const list = within(menu)
  const labels = () => list.getAllByRole('button').map(button => button.textContent)
  expect(labels()).toEqual(['Title', 'Status', 'Phone', 'City'])
  const phone = list.getByRole('button', { name: 'Phone', pressed: false })
  expect(phone.querySelector('.tabler-icon-eye-off')).toBeInTheDocument()
  await user.click(phone)
  expect(change).toHaveBeenLastCalledWith('tel', true)
  expect(labels()).toEqual(['Phone', 'Title', 'Status', 'City'])
  expect(list.getByRole('button', { name: 'Phone', pressed: true }).querySelector('.tabler-icon-eye')).toBeInTheDocument()
  await user.click(list.getByRole('button', { name: 'Title', pressed: true }))
  expect(change).toHaveBeenLastCalledWith('name', false)
  expect(labels()).toEqual(['Phone', 'Status', 'Title', 'City'])
  expect(menu).toBeVisible()
  expect(screen.getByRole('dialog', { name: 'Section' })).toBeVisible()
})

it('searches by caption and key and handles keyboard selection, back and reopening', async () => {
  const { user, change, trigger, popup } = await mount()
  trigger.focus()
  await user.keyboard('{ArrowRight}')
  const list = within(await popup())
  const search = list.getByRole('textbox', { name: 'Find a field' })
  await waitFor(() => expect(search).toHaveFocus())
  await user.type(search, 'missing')
  expect(list.getByRole('status')).toHaveTextContent('No fields')
  await user.clear(search)
  await user.type(search, 'TEL')
  expect(list.getAllByRole('button')).toHaveLength(1)
  await user.keyboard('{Enter}')
  expect(change).toHaveBeenLastCalledWith('tel', true)
  expect(search).toHaveValue('TEL')
  await user.clear(search)
  await user.type(search, 'Ci')
  await user.keyboard('{ArrowDown}')
  const city = list.getByRole('button', { name: 'City', pressed: false })
  expect(city).toHaveFocus()
  await user.keyboard(' ')
  expect(change).toHaveBeenLastCalledWith('city', true)
  expect(city).toHaveFocus()
  await user.keyboard('{ArrowLeft}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(screen.queryByRole('menu', { name: 'Visible fields' })).toBeNull()
  await user.click(trigger)
  expect(within(await popup()).getByRole('textbox')).toHaveValue('')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('menu', { name: 'Visible fields' })).toBeNull())
  expect(screen.getByRole('dialog', { name: 'Section' })).toBeVisible()
})

it('keeps focus on a field when it changes group', async () => {
  const { user, trigger, popup } = await mount()
  trigger.focus()
  await user.keyboard('{Enter}')
  const list = within(await popup())
  await waitFor(() => expect(list.getByRole('textbox')).toHaveFocus())
  await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}')
  const phone = list.getByRole('button', { name: 'Phone' })
  expect(phone).toHaveFocus()
  await user.keyboard(' ')
  expect(list.getAllByRole('button')[0]).toBe(phone)
  expect(phone).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(list.getAllByRole('button')[2]).toBe(phone)
  expect(phone).toHaveFocus()
})

it('keeps the relation in a separate popup with its own search and the global field limit', async () => {
  const user = userEvent.setup()
  function Picker() {
    const [active, expand] = useState<string>()
    const [visible, show] = useState(false)
    return <VisibleFields dark={false} label="Visible fields" searchLabel="Find" emptyLabel="No fields" max={2}
      items={[{ key: 'name', label: 'Order', visible: true },
        ...visible ? [{ key: 'buyer.city', label: 'Buyer.City', visible }] : []]}
      relations={{ groups: [{ key: 'buyer', label: 'Buyer' }], active, expand, children: [
        { key: 'buyer.phone', label: 'Phone', visible: false }, { key: 'buyer.city', label: 'City', visible },
      ] }} change={(_, value) => show(value)} />
  }
  render(<Picker />)
  await user.click(screen.getByRole('button', { name: 'Visible fields' }))
  const parent = await screen.findByRole('menu', { name: 'Visible fields' })
  const list = within(parent)
  await user.type(list.getByRole('textbox'), 'buy')
  await user.keyboard('{ArrowDown}{ArrowRight}')
  const child = await screen.findByRole('menu', { name: 'Buyer' })
  expect(parent).not.toContainElement(child)
  const menu = within(child)
  await user.type(menu.getByRole('textbox'), 'city')
  await user.keyboard('{Enter}')
  expect(list.getByRole('textbox')).toHaveValue('buy')
  expect(list.getByRole('button', { name: 'Buyer.City', pressed: true })).toBeVisible()
  await user.clear(menu.getByRole('textbox'))
  expect(menu.getAllByRole('button').map(field => field.textContent)).toEqual(['City', 'Phone'])
  expect(menu.getByRole('button', { name: 'Phone' })).toBeDisabled()
  await user.keyboard('{ArrowLeft}')
  await waitFor(() => expect(child).not.toBeInTheDocument())
  expect(parent).toBeVisible()
})
