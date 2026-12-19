import { Dialog } from '@base-ui/react/dialog'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useRef, useState } from 'react'
import { expect, it } from 'vitest'
import { Modal } from './Modal'
import { ControlPortalContext } from './control-portal'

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
