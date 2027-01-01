import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { ComboboxControl, SelectControl } from './ChoiceControls'
import { ControlGroup } from './ControlGroup'
import { CrmField } from './CrmField'
import { defaultAppearance, iconClass } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import { FieldSet } from './field-presentation'

const props = {
  appearance: defaultAppearance,
  label: 'Status',
  items: ['New', 'Ready', 'Closed'],
  emptyLabel: 'No matches',
}

it.each([SelectControl, ComboboxControl])('keeps copying inside the card value and opens %s with a separate action', async Control => {
  const user = userEvent.setup()
  const change = vi.fn()
  const copy = vi.fn()
  render(<CrmField fieldType="enum" label={props.label} dark={false}>
    {control => <Control {...props} {...control} onValueChange={change}
      endContent={<button type="button" data-field-view="" onClick={copy}>Copy</button>} />}
  </CrmField>)
  const trigger = screen.getByRole('combobox', { name: props.label })
  const arrow = screen.getByRole('button', { name: props.label })
  const frame = trigger.closest('.control-frame')
  const trailing = screen.getByRole('button', { name: 'Copy' })
  expect(frame).toContainElement(trailing)
  expect(frame).not.toContainElement(arrow)
  expect(arrow.querySelector('svg')).toBeInTheDocument()
  await user.click(trailing)
  expect(copy).toHaveBeenCalledOnce()
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  await user.click(arrow)
  await user.click(await screen.findByRole('option', { name: 'Ready' }))
  expect(change).toHaveBeenCalledWith('Ready', expect.anything())
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
  await user.click(trigger)
  expect(await screen.findByRole('listbox')).toBeVisible()
  await user.keyboard('{Escape}')
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'))
})

it('keeps administrative and prefix selectors joined to their arrows', () => {
  render(<>
    <CrmField fieldType="phone" label="Phone" dark={false}>
      {control => <ControlGroup appearance={control.appearance}><SelectControl {...props} {...control} /></ControlGroup>}
    </CrmField>
    <FieldSet usage="admin">
      <CrmField fieldType="enum" label={props.label} dark={false}>
        {control => <ComboboxControl {...props} {...control} />}
      </CrmField>
    </FieldSet>
  </>)
  expect(screen.getByRole('combobox', { name: 'Phone' }).querySelector('svg')).toBeInTheDocument()
  expect(screen.getByRole('combobox', { name: props.label }).closest('.control-frame'))
    .toContainElement(screen.getByRole('button', { name: props.label }))
})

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
  expect(ready.closest('[data-slot=select-content]')).toHaveClass('ring-1', 'ring-foreground/5')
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
  expect(empty.closest('[data-slot=combobox-content]')).toHaveClass('ring-1', 'ring-foreground/5')
  await user.clear(input)
  await user.type(input, 'ead')
  expect(await screen.findByRole('option', { name: 'Ready' })).toBeInTheDocument()
  expect(screen.queryByRole('option', { name: 'Closed' })).not.toBeInTheDocument()
  await user.keyboard('{Enter}')
  await waitFor(() => expect(input).toHaveValue('Ready'))
  expect(change).toHaveBeenLastCalledWith('Ready', expect.objectContaining({ reason: 'item-press' }))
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
  expect(onValueChange).toHaveBeenLastCalledWith('Ready', expect.objectContaining({ reason: 'item-press' }))
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())
  expect(within(container).getByText('Ready').tagName).toBe('STRONG')
})

it.each([SelectControl, ComboboxControl])('updates the grouped width sample without exposing extra options or resetting the selection', async Control => {
  const user = userEvent.setup()
  const sample = (items: string[], width?: 'full') => (
    <ControlGroup appearance={defaultAppearance} label="Filters">
      <Control {...props} items={items} width={width} defaultValue="New" />
    </ControlGroup>
  )
  const { container, rerender } = render(sample(props.items))
  const measure = () => container.querySelector('[aria-hidden="true"][inert]')
  const frame = () => container.querySelector('.control-frame .control-frame')
  expect(frame()).toHaveClass('w-max', 'max-w-choice-limit')
  expect(measure()).toHaveTextContent('Closed')
  expect(screen.queryByRole('option')).not.toBeInTheDocument()
  await user.click(screen.getByRole('combobox', { name: props.label }))
  const ready = await screen.findByRole('option', { name: 'Ready' })
  expect(screen.getAllByRole('option')).toHaveLength(props.items.length)
  await user.click(ready)
  await waitFor(() => expect(screen.queryByRole('listbox')).not.toBeInTheDocument())

  const items = ['New', 'Ready', 'Awaiting final approval']
  rerender(sample(items))
  expect(measure()).toHaveTextContent('Awaiting final approval')
  expect(measure()).not.toHaveTextContent('Closed')
  rerender(sample(items, 'full'))
  expect(frame()).toHaveClass('w-full')
  expect(frame()).not.toHaveClass('max-w-choice-limit')
  expect(measure()).toBeNull()
  const trigger = screen.getByRole('combobox', { name: props.label })
  if (trigger instanceof HTMLInputElement) expect(trigger).toHaveValue('Ready')
  else expect(trigger).toHaveTextContent('Ready')
})

it.each([SelectControl, ComboboxControl])('measures rendered labels only when a standalone choice requests auto width', Control => {
  const renderItem = (value: string) => <strong>{value}</strong>
  const { container, rerender } = render(<Control {...props} defaultValue="New" renderItem={renderItem} />)
  const measure = () => container.querySelector('[aria-hidden="true"][inert]')
  expect(measure()).toBeNull()
  rerender(<Control {...props} defaultValue="New" renderItem={renderItem} width="auto" />)
  expect(container.querySelector('.control-frame')).toHaveClass('w-max', 'max-w-full')
  expect(Array.from(measure()!.querySelectorAll('strong'), node => node.textContent)).toEqual(props.items)
  expect(screen.getAllByRole('combobox')).toHaveLength(1)
})

it('lets vertical and flexible segments use the full space supplied by the group', () => {
  const { container, rerender } = render(
    <ControlGroup orientation="vertical" appearance={defaultAppearance} label="Filters">
      <SelectControl {...props} defaultValue="Closed" />
      <ComboboxControl {...props} label="Category" defaultValue="New" />
    </ControlGroup>,
  )
  expect(container.querySelector('[aria-hidden="true"][inert]')).toBeNull()
  rerender(
    <ControlGroup appearance={defaultAppearance} label="Filters" growIndex={0}>
      <SelectControl {...props} defaultValue="Closed" />
      <ComboboxControl {...props} label="Category" defaultValue="New" />
    </ControlGroup>,
  )
  expect(screen.getByRole('combobox', { name: 'Status' })).toHaveClass('w-full')
  expect(container.querySelectorAll('[aria-hidden="true"][inert]')).toHaveLength(1)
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
