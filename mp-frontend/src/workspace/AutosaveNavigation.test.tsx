import { act, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { createMemoryRouter, Link, RouterProvider, useLocation } from 'react-router'
import { expect, it, vi } from 'vitest'
import { AutosaveNavigation, useAfterAutosave, usePageAutosave } from './AutosaveNavigation'

function Editor({ saving }: { saving: boolean }) {
  const { pathname } = useLocation()
  const [pending, setPending] = useState(true)
  const [permissions, setPermissions] = useState(false)
  const defer = useAfterAutosave()
  usePageAutosave(pending, pending && !saving)
  return <>
    <output>{pathname}</output>
    <button onClick={() => defer?.(() => setPermissions(true))}>{permissions ? 'Editing permissions' : 'Permissions'}</button>
    <button onClick={() => setPending(false)}>{pending ? saving ? 'Finish save' : 'Correct' : 'Saved'}</button>
    <Link to="/profile">Profile</Link>
  </>
}

function mount(saving = false) {
  const theme = { pending: false, data: undefined, draft: undefined, saved: undefined,
    edit: vi.fn(), resolve: vi.fn(), retry: vi.fn(), discard: vi.fn() }
  const router = createMemoryRouter([{
    path: '*', element: <AutosaveNavigation theme={theme}><Editor saving={saving} /></AutosaveNavigation>,
  }], { initialEntries: ['/edit'] })
  render(<RouterProvider router={router} />)
  return router
}

it('keeps a corrected editor open if the cancelled navigation has not rendered yet', async () => {
  const router = mount()
  // Correct the input between the router cancelling the departure and React
  // committing that transition, before the old blocked snapshot disappears.
  const unsubscribe = router.subscribe(({ blockers }) => {
    if ([...blockers.values()].some(blocker => blocker.state === 'unblocked')) {
      unsubscribe()
      fireEvent.click(screen.getByText('Correct'))
    }
  })
  fireEvent.click(screen.getByText('Profile'))
  await screen.findByText('Saved')
  expect(screen.getByRole('status')).toHaveTextContent('/edit')
  fireEvent.click(screen.getByText('Profile'))
  await screen.findByText('/profile')
})

it('chooses the last destination when permissions follow a link before the router renders it', async () => {
  mount(true)
  act(() => {
    fireEvent.click(screen.getByText('Profile'))
    fireEvent.click(screen.getByText('Permissions'))
  })
  fireEvent.click(screen.getByText('Finish save'))
  await screen.findByText('Editing permissions')
  expect(screen.getByRole('status')).toHaveTextContent('/edit')
})

it('chooses a newer link over the pending permissions action', async () => {
  mount(true)
  act(() => {
    fireEvent.click(screen.getByText('Permissions'))
    fireEvent.click(screen.getByText('Profile'))
  })
  fireEvent.click(screen.getByText('Finish save'))
  await screen.findByText('/profile')
  expect(screen.queryByText('Editing permissions')).not.toBeInTheDocument()
})
