import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { ComboboxControl, SelectControl } from './ChoiceControls'
import { ControlGroup } from './ControlGroup'
import { defaultAppearance, iconClass } from './control-appearance'
import { ControlPortalContext } from './control-portal'

const props = {
  appearance: defaultAppearance,
  label: 'Status',
  items: ['New', 'Ready', 'Closed'],
  emptyLabel: 'No matches',
}

it('keeps Select keyboard navigation and a themed portal when the arrow is hidden', async () => {
  const user = userEvent.setup()
  const ref = createRef<HTMLButtonElement>()
  const portal = createRef<HTMLDivElement>()
  const change = vi.fn()
  render(
    <ControlPortalContext.Provider value={portal}>
      <SelectControl {...props} defaultValue="New" ref={ref} arrow="none" onValueChange={change} />
      <div ref={portal} />
    </ControlPortalContext.Provider>,
  )
  const trigger = screen.getByRole('combobox', { name: props.label })
  expect(ref.current).toBe(trigger)
  expect(trigger.querySelector('svg')).toBeNull()
  await user.tab()
  expect(trigger).toHaveFocus()
  await user.keyboard('{Enter}')
  const ready = await screen.findByRole('option', { name: 'Ready' })
  expect(portal.current).toContainElement(ready)
  expect(ready.closest('.border')).toHaveClass('border-popup-border')
  await user.keyboard('{ArrowDown}{Enter}')
  await waitFor(() => expect(trigger).toHaveTextContent('Ready'))
  expect(change).toHaveBeenLastCalledWith('Ready', expect.anything())
})

it('allows filtering, empty results and keyboard selection with no Combobox trigger', async () => {
  const user = userEvent.setup()
  const ref = createRef<HTMLInputElement>()
  const change = vi.fn()
  render(<ComboboxControl {...props} appearance={{ ...defaultAppearance, dark: true }} arrow="none" ref={ref} onValueChange={change} />)
  const input = screen.getByRole('combobox', { name: props.label })
  expect(ref.current).toBe(input)
  expect(screen.queryByRole('button')).not.toBeInTheDocument()
  await user.type(input, 'xyz')
  const empty = await screen.findByText(props.emptyLabel)
  expect(empty).toBeInTheDocument()
  expect(empty.closest('.border')).toHaveClass('border-popup-border')
  await user.clear(input)
  await user.type(input, 'ead')
  expect(await screen.findByRole('option', { name: 'Ready' })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'Closed' })).not.toBeInTheDocument()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(input).toHaveValue('Ready'))
  expect(change).toHaveBeenLastCalledWith('Ready', expect.anything())
})

it('can resize or remove arrows independently of the selected value', () => {
  for (const Control of [SelectControl, ComboboxControl]) {
    const { container, rerender, unmount } = render(<Control {...props} defaultValue="New" arrow="xs" />)
    expect(container.querySelector('svg')).toHaveClass(iconClass('xs'))
    rerender(<Control {...props} defaultValue="New" arrow="lg" />)
    expect(container.querySelector('svg')).toHaveClass(iconClass('lg'))
    rerender(<Control {...props} defaultValue="New" arrow="none" />)
    expect(container.querySelector('svg')).toBeNull()
    const trigger = screen.getByRole('combobox', { name: props.label })
    if (trigger instanceof HTMLInputElement) expect(trigger).toHaveValue('New')
    else expect(trigger).toHaveTextContent('New')
    unmount()
  }
})

it('opens the Combobox from its arrow and keeps the selected item when closed', async () => {
  const user = userEvent.setup()
  render(<ComboboxControl {...props} defaultValue="Closed" />)
  await user.click(screen.getByRole('button', { name: props.label }))
  expect(await screen.findByRole('option', { name: 'Ready' })).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  expect(screen.getByRole('combobox', { name: props.label })).toHaveValue('Closed')
})

it.each([SelectControl, ComboboxControl])('renders decorated choices and selects by the original string', async Control => {
  const user = userEvent.setup()
  const onValueChange = vi.fn()
  const { container } = render(<Control {...props} defaultValue="New" onValueChange={onValueChange}
    renderItem={value => <strong>{value}</strong>} />)
  expect(screen.getByText('New').tagName).toBe('STRONG')
  const trigger = screen.getByRole('combobox', { name: 'Status' })
  await user.click(trigger)
  const option = await screen.findByRole('option', { name: 'Ready' })
  expect(option.querySelector('strong')).toHaveTextContent('Ready')
  await user.click(option)
  expect(onValueChange).toHaveBeenLastCalledWith('Ready', expect.anything())
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  expect(within(container).getByText('Ready').tagName).toBe('STRONG')
})

it('disables both choices and the popup trigger with their group', async () => {
  const user = userEvent.setup()
  render(
    <ControlGroup appearance={defaultAppearance} label="Filters" disabled>
      <SelectControl {...props} defaultValue="Ready" />
      <ComboboxControl {...props} label="Category" defaultValue="New" />
    </ControlGroup>,
  )
  const select = screen.getByRole('combobox', { name: 'Status' })
  const combo = screen.getByRole('combobox', { name: 'Category' })
  const trigger = screen.getByRole('button', { name: 'Category' })
  expect(select).toBeDisabled()
  expect(combo).toBeDisabled()
  expect(trigger).toBeDisabled()
  await user.click(select)
  await user.type(combo, 'Other')
  await user.click(trigger)
  expect(combo).toHaveValue('New')
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
})
