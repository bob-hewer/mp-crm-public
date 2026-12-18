import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { MultiChoiceControl } from './MultiChoiceControl'
import { ControlGroup } from './ControlGroup'
import { CrmField } from './CrmField'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'

const props = {
  appearance: { ...defaultAppearance, variant: 'ghost' as const },
  label: 'Roles',
  items: ['Reporter', 'Editor', 'Author'],
  emptyLabel: 'No matches',
  removeLabel: 'Remove',
}

it('opens a card multi-choice from a separate button while preserving chip actions and trailing content', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<CrmField fieldType="multi_enum" label={props.label} dark={false}>
    {control => <MultiChoiceControl {...props} {...control} defaultValue={['Author']} onValueChange={change}
      endContent={<button type="button" data-field-view="">Copy</button>} />}
  </CrmField>)
  const arrow = screen.getByRole('button', { name: props.label })
  const frame = screen.getByRole('combobox', { name: props.label }).closest('.control-frame')
  expect(frame).not.toContainElement(arrow)
  expect(frame).toContainElement(screen.getByRole('button', { name: 'Copy' }))
  expect(frame).toContainElement(screen.getByRole('button', { name: 'Remove Author' }))
  await user.click(arrow)
  await user.click(await screen.findByRole('option', { name: 'Editor' }))
  expect(change).toHaveBeenCalledWith(['Author', 'Editor'], expect.anything())
})

it('filters choices in the themed portal and appends a selection with Enter', async () => {
  const user = userEvent.setup()
  const ref = createRef<HTMLInputElement>()
  const portal = createRef<HTMLDivElement>()
  const change = vi.fn()
  render(
    <ControlPortalContext.Provider value={portal}>
      <MultiChoiceControl {...props} ref={ref} defaultValue={['Author']} onValueChange={change} />
      <div ref={portal} />
    </ControlPortalContext.Provider>,
  )
  const input = screen.getByRole('combobox', { name: props.label })
  expect(ref.current).toBe(input)
  await user.type(input, 'xyz')
  expect(await screen.findByText(props.emptyLabel)).toBeVisible()
  await user.clear(input)
  await user.type(input, 'edit')
  const option = await screen.findByRole('option', { name: 'Editor' })
  expect(portal.current).toContainElement(option)
  expect(screen.queryByRole('option', { name: 'Reporter' })).not.toBeInTheDocument()
  await user.keyboard('{Enter}')
  expect(change).toHaveBeenLastCalledWith(['Author', 'Editor'], expect.anything())
  expect(screen.getByRole('button', { name: 'Remove Editor' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'Remove Author' })).toBeVisible()
})

it('removes tags by their own buttons or by keyboard and gives focus back to the input', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  render(<MultiChoiceControl {...props} defaultValue={['Author', 'Editor']} arrow="none" onValueChange={change} />)
  const input = screen.getByRole('combobox', { name: props.label })
  const remove = screen.getByRole('button', { name: 'Remove Author' })
  expect(remove).toHaveAttribute('tabindex', '-1')
  await user.tab()
  expect(input).toHaveFocus()
  await user.click(remove)
  expect(change).toHaveBeenLastCalledWith(['Editor'], expect.anything())
  expect(input).toHaveFocus()
  await user.keyboard('{ArrowLeft}{Delete}')
  await waitFor(() => expect(change).toHaveBeenLastCalledWith([], expect.anything()))
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  expect(input).toHaveFocus()
})

it('respects a controlled selection and toggles options without duplicating them', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  const { rerender } = render(<MultiChoiceControl {...props} value={['Author']} onValueChange={change} />)
  await user.click(screen.getByRole('button', { name: props.label }))
  const option = await screen.findByRole('option', { name: 'Author', selected: true })
  await user.click(option)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  expect(change).toHaveBeenLastCalledWith([], expect.anything())
  expect(screen.getByRole('button', { name: 'Remove Author' })).toBeInTheDocument()
  rerender(<MultiChoiceControl {...props} value={[]} onValueChange={change} />)
  expect(screen.queryByRole('button', { name: 'Remove Author' })).not.toBeInTheDocument()
})

it.each([true, false])('disables filtering, the trigger and individual tag removal when grouped=%s', async grouped => {
  const user = userEvent.setup()
  const change = vi.fn()
  const control = <MultiChoiceControl {...props} disabled={!grouped} defaultValue={['Author']} onValueChange={change} />
  render(<>
    {grouped ? <ControlGroup appearance={props.appearance} disabled label="Permissions">{control}</ControlGroup> : control}
    <button>Next</button>
  </>)
  await user.tab()
  expect(screen.getByText('Next')).toHaveFocus()
  const input = screen.getByRole('combobox', { name: props.label })
  expect(input).toBeDisabled()
  await user.type(input, 'editor')
  await user.click(screen.getByRole('button', { name: props.label }))
  await user.click(screen.getByRole('button', { name: 'Remove Author' }))
  expect(input).toHaveValue('')
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  expect(change).not.toHaveBeenCalled()
  const chip = screen.getByRole('button', { name: 'Remove Author' }).parentElement!
  expect(chip).toBeVisible()
  expect(chip).toHaveTextContent('Author')
})
