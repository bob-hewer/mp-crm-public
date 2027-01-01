import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { ControlPortalContext } from '../control-portal'
import { ShellActions, type ShellActionsProps } from './ShellActions'
import { useShellLabels } from './shell-labels'

function Actions(props: ShellActionsProps) {
  const t = useShellLabels('en')
  return <ShellActions context={{ t, dark: false }} {...props} />
}

it('uses a single responsive create button and honors an empty replacement', async () => {
  const user = userEvent.setup()
  const onCreate = vi.fn()
  const { rerender } = render(<Actions onCreate={onCreate} />)
  const create = screen.getByRole('button', { name: 'Create' })
  expect(create).toHaveTextContent('Create')
  await user.click(create)
  expect(onCreate).toHaveBeenCalledOnce()
  await user.keyboard('{Enter}')
  expect(onCreate).toHaveBeenCalledTimes(2)
  rerender(<Actions onCreate={onCreate} actions={[]} />)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
})

it('keeps a single split action and its menu mounted when the label collapses', async () => {
  const user = userEvent.setup()
  const create = vi.fn()
  const copy = vi.fn()
  render(<Actions actions={[{
    id: 'records', label: 'Records', buttons: [{ id: 'create', label: 'Create', onClick: create }],
    more: [{ id: 'copy', label: 'Copy', onClick: copy }],
  }]} />)
  await user.click(screen.getByRole('button', { name: 'Create' }))
  expect(create).toHaveBeenCalledOnce()
  await user.click(screen.getByRole('button', { name: 'More actions' }))
  await user.click(await screen.findByRole('menuitem', { name: 'Copy' }))
  expect(copy).toHaveBeenCalledOnce()
})

it('keeps standalone commands separate and opens extra group commands from the keyboard', async () => {
  const user = userEvent.setup()
  const portal = createRef<HTMLDivElement>()
  const onCreate = vi.fn()
  const print = vi.fn()
  const save = vi.fn()
  const copy = vi.fn()
  const archive = vi.fn()
  render(
    <ControlPortalContext.Provider value={portal}>
      <Actions onCreate={onCreate} actions={[
        { id: 'print', label: 'Print', onClick: print },
        {
          id: 'edit', label: 'Edit',
          buttons: [{ id: 'save', label: 'Save', onClick: save }],
          more: [
            { id: 'copy', label: 'Copy', onClick: copy },
            { id: 'archive', label: 'Archive', onClick: archive, disabled: true },
          ],
        },
      ]} />
      <div ref={portal} />
    </ControlPortalContext.Provider>,
  )
  expect(screen.queryByRole('button', { name: 'Create' })).not.toBeInTheDocument()
  const group = within(screen.getByRole('group', { name: 'Edit' }))
  expect(group.queryByRole('button', { name: 'Print' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Print' }))
  await user.click(group.getByRole('button', { name: 'Save' }))
  expect(print).toHaveBeenCalledOnce()
  expect(save).toHaveBeenCalledOnce()

  const trigger = group.getByRole('button', { name: 'More actions' })
  expect(screen.queryByRole('menu')).not.toBeInTheDocument()
  trigger.focus()
  await user.keyboard('{Enter}')
  expect(portal.current).toContainElement(await screen.findByRole('menu'))
  const disabled = screen.getByRole('menuitem', { name: 'Archive' })
  expect(disabled).toHaveAttribute('aria-disabled', 'true')
  await user.click(disabled)
  expect(screen.getByRole('menu')).toBeInTheDocument()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(copy).not.toHaveBeenCalled()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'Copy' })
  await user.keyboard('{Enter}')
  await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  expect(copy).toHaveBeenCalledOnce()
  expect(archive).not.toHaveBeenCalled()
  expect(onCreate).not.toHaveBeenCalled()
})

it('offers standalone, grouped and menu-only commands in order in the compact menu', async () => {
  const user = userEvent.setup()
  const send = vi.fn()
  render(<Actions onCreate={vi.fn()} actions={[
    { id: 'print', label: 'Print', onClick: vi.fn() },
    { id: 'edit', label: 'Edit', buttons: [{ id: 'save', label: 'Save', onClick: vi.fn() }] },
    { id: 'export', label: 'Export', more: [{ id: 'send', label: 'Send', onClick: send }] },
  ]} />)
  await user.click(screen.getByRole('button', { name: 'More actions' }))
  const items = await screen.findAllByRole('menuitem')
  expect(items.map(item => item.textContent)).toEqual(['Print', 'Save', 'Send'])
  await user.click(items[2])
  expect(send).toHaveBeenCalledOnce()
})
