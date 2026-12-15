import { Dialog } from '@base-ui/react/dialog'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { expect, it } from 'vitest'
import catalog from './CatalogDialog.stories'
import { Modal } from './Modal'
import { ControlPortalContext } from './control-portal'

it('keeps the initially open catalog and its appearance menu inside the changing Storybook theme', async () => {
  const Catalog = catalog.component
  const user = userEvent.setup()
  const { rerender } = render(<Catalog {...catalog.args} dark />)
  const dialog = await screen.findByRole('dialog')
  const theme = dialog.closest('[style*="color-scheme"]')
  expect(theme).toHaveStyle({ colorScheme: 'dark' })
  expect(dialog).toHaveTextContent(/Цвет\s*Ключ\s*Значение\s*Предпросмотр/)
  expect(dialog.querySelector('input[placeholder]')).toBeNull()
  await user.click(screen.getByRole('combobox', { name: 'Внешний вид' }))
  const menu = await screen.findByRole('listbox')
  expect(theme).toContainElement(menu)
  const colors = () => Array.from(menu.querySelectorAll<HTMLElement>('.tag-frame'),
    tag => tag.style.getPropertyValue('--color-control-accent'))
  const samples = colors()
  expect(samples).toHaveLength(4)
  expect(new Set(samples).size).toBe(4)
  expect(samples).not.toContain('')
  rerender(<Catalog {...catalog.args} dark={false} />)
  expect(theme).toHaveStyle({ colorScheme: 'light' })
  expect(theme).toContainElement(dialog)
  expect(theme).toContainElement(menu)
  expect(colors()).toEqual(samples)
})

it('cancels the catalog reorder on Escape and closes the dialog on the next Escape', async ({ onTestFinished }) => {
  // happy-dom does not implement the document animation query used by dnd-kit.
  document.getAnimations = () => []
  onTestFinished(() => { delete (document as Partial<Document>).getAnimations })
  const Catalog = catalog.component
  const user = userEvent.setup()
  render(<Catalog {...catalog.args} locale="en" />)
  const row = await screen.findByRole('listitem', { name: 'Move option · medium' })
  const first = () => screen.getAllByRole('listitem')[0]
  row.focus()
  await user.keyboard('[Space]')
  await waitFor(() => expect(row).toHaveAttribute('data-drop-slot'))
  await user.keyboard('{ArrowUp}')
  await waitFor(() => expect(first()).toBe(row))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(first()).toHaveAttribute('data-record', 'normal'))
  expect(row).not.toHaveAttribute('data-drop-slot')
  expect(row).toHaveFocus()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
})

function Example() {
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLButtonElement>(null)
  const portal = useRef<HTMLDivElement>(null)
  return (
    <ControlPortalContext.Provider value={portal}>
      <button ref={anchor} onClick={() => setOpen(true)}>Choose</button>
      <Modal title="Records" open={open} anchor={anchor} onClose={() => setOpen(false)}>
        <Dialog.Close>Cancel</Dialog.Close>
      </Modal>
      <div ref={portal} data-testid="theme" />
    </ControlPortalContext.Provider>
  )
}

it('keeps the modal in its theme until explicit dismissal and returns focus to the anchor', async () => {
  const user = userEvent.setup()
  render(<Example />)
  const trigger = screen.getByRole('button', { name: 'Choose' })
  await user.click(trigger)
  const dialog = await screen.findByRole('dialog', { name: 'Records' })
  expect(screen.getByTestId('theme')).toContainElement(dialog)
  await user.click(dialog.parentElement!)
  expect(dialog).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(dialog).not.toBeInTheDocument())
  await waitFor(() => expect(trigger).toHaveFocus())

  await user.click(trigger)
  await user.click(await screen.findByRole('button', { name: 'Cancel' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  await waitFor(() => expect(trigger).toHaveFocus())
})
