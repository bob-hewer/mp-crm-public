import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { ExpressionMenu } from './ExpressionMenu'
import { ControlGroup } from './ControlGroup'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'

const field = { kind: 'field', key: 'name', label: 'Name', palette: 'sky' } as const
const nested = { ...field, key: 'customer.company.name' }
const props = {
  appearance: defaultAppearance,
  label: 'Insert',
  items: [
    { kind: 'group', key: 'customer', label: 'Customer', items: [{ kind: 'group', key: 'customer.company', label: 'Company', items: [nested] }] },
    field,
  ],
} as const

it('opens both levels in the themed portal and returns the selected path to the focused editor', async () => {
  const user = userEvent.setup()
  const portal = createRef<HTMLDivElement>()
  const editor = createRef<HTMLInputElement>()
  const pick = vi.fn(() => editor.current?.focus())
  render(
    <ControlPortalContext.Provider value={portal}>
      <input ref={editor} />
      <ExpressionMenu {...props} onPick={pick} />
      <div ref={portal} />
    </ControlPortalContext.Provider>,
  )
  const trigger = screen.getByRole('button', { name: props.label })
  trigger.focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'Customer' })
  await user.keyboard('{ArrowRight}')
  await screen.findByRole('menuitem', { name: 'Company' })
  await user.keyboard('{ArrowRight}')
  await waitFor(() => expect(screen.getAllByRole('menu')).toHaveLength(3))
  for (const menu of screen.getAllByRole('menu')) {
    expect(portal.current).toContainElement(menu)
    expect(menu).toHaveClass('w-max', 'bg-popover', 'text-popover-foreground', 'ring-1', 'ring-foreground/5', 'dark:ring-foreground/10')
  }
  await user.keyboard('{Enter}')
  await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument())
  expect(pick).toHaveBeenCalledExactlyOnceWith(nested)
  expect(editor.current).toHaveFocus()
})

it('allows direct selection, cancels with Escape and respects a disabled group', async () => {
  const user = userEvent.setup()
  const pick = vi.fn()
  const sample = (disabled: boolean) => (
    <ControlGroup appearance={defaultAppearance} disabled={disabled}>
      <ExpressionMenu {...props} onPick={pick} />
    </ControlGroup>
  )
  const { rerender } = render(sample(false))
  const trigger = screen.getByRole('button', { name: props.label })
  await user.click(trigger)
  await screen.findByRole('menu')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(pick).not.toHaveBeenCalled()
  await user.click(trigger)
  await user.click(await screen.findByRole('menuitem', { name: field.label }))
  expect(pick).toHaveBeenCalledExactlyOnceWith(field)
  await user.click(trigger)
  await screen.findByRole('menu')
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveFocus())
  expect(pick).toHaveBeenCalledTimes(1)
  rerender(sample(true))
  expect(trigger).toBeDisabled()
})
