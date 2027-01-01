import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { expect, it, vi } from 'vitest'
import { ButtonControl, InputControl, ToggleControl } from './ActionControls'
import { buttonTone } from './button-preview'
import { ControlGroup } from './ControlGroup'
import { TextareaControl } from './ValueControls'
import { defaultAppearance, iconClass, squareClass } from './control-appearance'

const appearance = { ...defaultAppearance, size: 'md' as const }

it('defaults button and toggle dimensions to sm and follows explicit sizes', () => {
  const look = { dark: false, radius: 'rounded-md', border: { line: 'solid' }, variant: 'ghost' } as const
  render(<>
    <ButtonControl label="Search" appearance={look} iconOnly />
    <ToggleControl label="Filter" appearance={look} />
    <ButtonControl label="Large" appearance={{ ...look, size: 'lg' }} />
  </>)
  const search = screen.getByRole('button', { name: 'Search' })
  expect(search).toHaveClass('size-control-sm', 'text-sm')
  expect(search.firstElementChild).toHaveClass('size-icon-sm')
  expect(screen.getByRole('button', { name: 'Filter' })).toHaveClass('h-control-sm', 'text-sm')
  expect(screen.getByRole('button', { name: 'Large' })).toHaveClass('h-control-lg', 'text-lg')
})

it('keeps the button ref and accessible label when showing only an icon', async () => {
  const user = userEvent.setup()
  const ref = createRef<HTMLButtonElement>()
  const onClick = vi.fn()
  const { rerender } = render(
    <ButtonControl ref={ref} appearance={appearance} label="Save" iconOnly onClick={onClick} />,
  )
  const button = screen.getByRole('button', { name: 'Save' })
  expect(ref.current).toBe(button)
  expect(button).toHaveClass(...squareClass('md').split(' '))
  expect(button).not.toHaveTextContent('Save')
  expect(button.querySelectorAll('svg')).toHaveLength(1)
  await user.click(button)
  expect(onClick).toHaveBeenCalledOnce()
  rerender(<ButtonControl appearance={appearance} label="Save" iconOnly loading="right" onClick={onClick} />)
  expect(button).toHaveAttribute('aria-busy', 'true')
  expect(button).toBeDisabled()
  expect(button.querySelectorAll('svg')).toHaveLength(1)
  await user.click(button)
  expect(onClick).toHaveBeenCalledOnce()
})

it.each(['left', 'right', 'both'] as const)('replaces icons independently when loading on %s', loading => {
  render(<ButtonControl appearance={appearance} label="Save" leading="before" trailing="after"
    iconSize="lg" loading={loading} />)
  const button = screen.getByRole('button', { name: 'Save' })
  expect(button).toHaveTextContent('Save')
  expect(button.querySelectorAll('svg')).toHaveLength(loading === 'both' ? 2 : 1)
  expect(button.textContent?.includes('before')).toBe(loading === 'right')
  expect(button.textContent?.includes('after')).toBe(loading === 'left')
  expect(button.firstElementChild).toHaveClass(...iconClass('lg').split(' '))
})

it.each([['md', 'sm'], ['xs', 'xs']] as const)('keeps both input icons and actions at %s', async (size, step) => {
  const user = userEvent.setup()
  const ref = createRef<HTMLInputElement>()
  const onValueChange = vi.fn()
  const leadingAction = { label: 'Open', icon: <svg />, onClick: vi.fn() }
  const trailingAction = { label: 'Clear', icon: <svg />, onClick: vi.fn() }
  const props = {
    appearance: { ...appearance, size }, label: 'Order', leading: 'before', trailing: 'after',
    leadingAction, trailingAction, onValueChange,
  }
  const { rerender } = render(<InputControl ref={ref} {...props} />)
  const input = screen.getByRole('textbox', { name: 'Order' })
  expect(ref.current).toBe(input)
  await user.click(input.parentElement!)
  expect(input).toHaveFocus()
  expect(screen.getByText('before')).toHaveAttribute('aria-hidden', 'true')
  expect(screen.getByText('after')).toHaveAttribute('aria-hidden', 'true')
  await user.type(input, 'A')
  expect(onValueChange).toHaveBeenCalledWith('A', expect.anything())
  for (const action of [leadingAction, trailingAction]) {
    const button = screen.getByRole('button', { name: action.label })
    expect(button).toHaveClass('text-neutral-ink', ...squareClass(step).split(' '))
    expect(button.firstElementChild).toHaveClass(...iconClass(step).split(' '))
    expect(within(button).queryByRole('button')).toBeNull()
    await user.click(button)
    expect(action.onClick).toHaveBeenCalledOnce()
  }
  rerender(<InputControl {...props} disabled />)
  expect(input).toBeDisabled()
  for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled()
})

it('uses the group width and tone while allowing a button to opt into its own color', () => {
  render(
    <ControlGroup appearance={appearance} label="Amount">
      <InputControl appearance={appearance} label="Value" />
      <ButtonControl appearance={appearance} label="Add" />
      <ButtonControl appearance={{ ...appearance, tone: 'accent', variant: 'solid' }} label="Apply" />
      <ButtonControl appearance={{ ...appearance, tone: 'danger', variant: 'ghost' }} label="Delete" />
    </ControlGroup>,
  )
  const group = within(screen.getByRole('group', { name: 'Amount' }))
  expect(group.getByRole('textbox')).toHaveClass('w-segment')
  const accent = (name: string) => group.getByRole('button', { name }).style.getPropertyValue('--color-accent')
  expect(accent('Add')).toBe('var(--color-content)')
  expect(group.getByRole('button', { name: 'Delete' })).toHaveClass('bg-destructive/10', 'text-destructive')
  expect(accent('Apply')).toBe('var(--color-control-accent, var(--color-blue-500))')
})

it.each(['solid', 'ghost', 'subtle'] as const)('uses the same Maia destructive action for %s deletion buttons', variant => {
  render(<ButtonControl label="Delete" appearance={{ ...appearance, variant, tone: 'danger' }} />)
  const button = screen.getByRole('button', { name: 'Delete' })
  expect(button).toHaveAttribute('data-slot', 'button')
  expect(button).toHaveClass('bg-destructive/10', 'text-destructive', 'hover:bg-destructive/20', 'dark:bg-destructive/20')
  expect(button.style.getPropertyValue('--color-accent')).toBe('')
})

it('uses themed input colors with the original surface and interaction colors as fallbacks', () => {
  render(<>
    <InputControl appearance={appearance} label="Name" />
    <InputControl appearance={{ ...appearance, variant: 'subtle' }} label="City" />
  </>)
  const frame = (name: string) => screen.getByRole('textbox', { name }).parentElement!.style
  expect(frame('Name').getPropertyValue('--color-accent')).toBe('var(--color-control-accent, var(--color-blue-500))')
  expect(frame('Name').getPropertyValue('--color-action-normal-ink')).toBe('var(--color-control-ink, var(--color-content))')
  expect(frame('Name').getPropertyValue('--color-action-normal-fill')).toBe('var(--color-control-bg, var(--color-surface))')
  const hover = 'var(--color-control-hover, var(--color-elevated))'
  expect(frame('Name').getPropertyValue('--color-action-hover-fill')).toBe(hover)
  expect(frame('City').getPropertyValue('--color-action-normal-fill')).toBe(hover)
  expect(frame('City').getPropertyValue('--color-action-hover-fill')).toBe('var(--color-control-raised, var(--color-accented))')
})

it('disables every segment and input action while preserving values and independent restrictions', async () => {
  const user = userEvent.setup()
  const clear = vi.fn()
  function sample(disabled: boolean) {
    return <>
      <ControlGroup appearance={appearance} label="Amount" disabled={disabled} growIndex={1}>
        <ToggleControl appearance={appearance} label="Pin" defaultPressed />
        <InputControl appearance={appearance} label="Value" defaultValue="12" disabled={false}
          trailingAction={{ label: 'Clear', icon: <svg />, onClick: clear }} />
        <ButtonControl appearance={appearance} label="Add" disabled />
      </ControlGroup>
      <button>Next</button>
    </>
  }
  const { rerender } = render(sample(true))
  const frame = screen.getByRole('group', { name: 'Amount' })
  const group = within(frame)
  const input = group.getByRole('textbox')
  expect(frame).toHaveAttribute('aria-disabled', 'true')
  expect(frame).toHaveClass('w-full', 'min-w-0')
  expect(frame.children[1]).toHaveClass('flex-1', 'min-w-0')
  expect(frame.children[0]).toHaveClass('shrink-0')
  expect(input).toBeDisabled()
  for (const button of group.getAllByRole('button')) expect(button).toBeDisabled()
  await user.tab()
  expect(screen.getByText('Next')).toHaveFocus()
  await user.click(group.getByRole('button', { name: 'Clear' }))
  expect(clear).not.toHaveBeenCalled()

  rerender(sample(false))
  expect(input).toBeEnabled()
  expect(input).toHaveValue('12')
  expect(group.getByRole('button', { name: 'Pin', pressed: true })).toBeEnabled()
  expect(group.getByRole('button', { name: 'Add' })).toBeDisabled()
  await user.click(group.getByRole('button', { name: 'Clear' }))
  expect(clear).toHaveBeenCalledOnce()
})

it.each(['outline', 'subtle'] as const)('keeps %s button borders independent of customized control borders', variant => {
  const look = {
    ...appearance, variant,
    border: { ...appearance.border, tone: { palette: 'stone', shade: '300' } as const, alpha: 50 },
  }
  render(<>
    <ButtonControl appearance={look} label="Save" />
    <InputControl appearance={look} label="Name" />
  </>)
  const button = screen.getByRole('button').style
  const input = screen.getByRole('textbox').parentElement!.style
  for (const state of ['normal', 'hover', 'pressed']) {
    expect(button.getPropertyValue(`--color-action-${state}-stroke`)).toBe('var(--color-accent)')
    expect(button.getPropertyValue(`--opacity-action-${state}-stroke`)).toBe(variant === 'subtle' ? '25%' : '50%')
    expect(input.getPropertyValue(`--color-action-${state}-stroke`)).toBe('var(--color-stone-300)')
    expect(input.getPropertyValue(`--opacity-action-${state}-stroke`)).toBe('50%')
  }
})

it('toggles with a stable accessible name and ignores activation during loading', async () => {
  const user = userEvent.setup()
  const changed = vi.fn()
  const props = { appearance, label: 'Pin', onPressedChange: changed }
  const { rerender } = render(<ToggleControl {...props} />)
  const toggle = screen.getByRole('button', { name: 'Pin', pressed: false })
  await user.click(toggle)
  expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await user.keyboard(' ')
  expect(toggle).toHaveAttribute('aria-pressed', 'false')
  rerender(<ToggleControl {...props} loading="left" iconOnly />)
  await user.click(toggle)
  expect(changed).toHaveBeenCalledTimes(2)
  expect(toggle).toBeDisabled()
})

it.each([false, true])('keeps neutral and colored strokes consistent inside and outside groups in dark=%s', dark => {
  const subtle = { ...appearance, dark, variant: 'subtle' as const }
  const teal = { ...subtle, tone: buttonTone(dark, 'teal') }
  render(<>
    <ControlGroup appearance={{ ...appearance, dark }} growIndex={0} label="Formula" segmentBorders>
      <InputControl appearance={appearance} label="Source" />
      <ButtonControl appearance={subtle} label="Choose" />
      <ToggleControl label="Fx" pressed appearance={subtle} activeTone={teal.tone} activeVariant="subtle" />
    </ControlGroup>
    <ButtonControl appearance={teal} label="Apply" />
  </>)
  const group = screen.getByRole('group', { name: 'Formula' })
  expect(group).toHaveClass('segment-borders', 'inset-ring-0!')
  expect(group).not.toHaveClass('[&_.control-frame]:border-0!')
  for (const button of within(group).getAllByRole('button')) {
    expect(button.parentElement).toHaveClass('not-first:border-s', 'border-transparent', 'not-last:[--join-end:0px]')
    expect(button.style.getPropertyValue('--border-width-action')).toBe('1px')
  }
  for (const state of ['normal', 'hover', 'pressed']) {
    const stroke = (name: string) => screen.getByRole('button', { name }).style
      .getPropertyValue(`--color-action-${state}-stroke`)
    expect(stroke('Choose')).toBe('var(--color-control-border)')
    expect(stroke('Fx')).toBe('var(--color-accent)')
    expect(stroke('Apply')).toBe(stroke('Fx'))
    const choose = screen.getByRole('button', { name: 'Choose' }).style
    expect(choose.getPropertyValue(`--opacity-action-${state}-stroke`)).toBe('100%')
    expect(choose.getPropertyValue(`--color-action-${state}-ink`)).toBe('var(--color-neutral-ink)')
    for (const name of ['Apply', 'Fx']) {
      const button = screen.getByRole('button', { name }).style
      expect(button.getPropertyValue('--color-accent')).toBe(`var(--color-teal-${dark ? '400' : '500'})`)
      expect(button.getPropertyValue(`--opacity-action-${state}-stroke`)).toBe('25%')
      expect(button.getPropertyValue(`--opacity-action-${state}-ink`)).toBe('100%')
    }
  }
})

it('keeps read-only text controls static even when given a ghost appearance and a clear action', () => {
  const props = { appearance: { ...appearance, variant: 'ghost' as const }, value: 'Static', readOnly: true,
    clear: { label: 'Clear', onClear: vi.fn() } }
  render(<>
    <InputControl {...props} label="Name" />
    <TextareaControl {...props} label="Notes" />
  </>)
  for (const label of ['Name', 'Notes']) {
    const input = screen.getByRole('textbox', { name: label })
    expect(input).toHaveAttribute('readonly')
    const frame = input.closest('.control-frame')!
    expect(frame).toHaveClass('cursor-default')
    expect(frame.className).not.toContain('hover:')
  }
  expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
})
