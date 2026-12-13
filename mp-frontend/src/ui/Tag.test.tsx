import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { InputControl } from './ActionControls'
import { ControlGroup } from './ControlGroup'
import { MonacoInput } from './MonacoInput'
import { Tag, tagDefaults, type TagAppearance } from './Tag'
import { states, variants } from './button-preview'
import { controlProps, defaultAppearance } from './control-appearance'

vi.mock('./MonacoEditor', () => ({ default: () => null }))

const appearance = { variant: 'subtle', dark: false, border: { line: 'solid' } } satisfies TagAppearance

it('defaults to a subtle tag with the current theme accent', () => {
  const { container } = render(<Tag shape="badge" label="Alex" appearance={{ dark: true, border: { line: 'solid' } }} />)
  const frame = container.firstElementChild as HTMLElement
  expect(tagDefaults.variant).toBe('subtle')
  expect(frame.style.getPropertyValue('--color-accent')).toBe('var(--color-blue-400)')
  expect(frame.style.getPropertyValue('--opacity-action-normal-fill')).toBe('10%')
  expect(frame.style.getPropertyValue('--border-width-action')).toBe('1px')
})

it.each(['badge', 'pill'] as const)('keeps the %s frame when adding a keyboard action', async shape => {
  const user = userEvent.setup()
  const onClick = vi.fn()
  const props = { shape, label: 'Client', appearance }
  const { container, rerender } = render(<Tag {...props} />)
  const frame = container.firstElementChild!
  const classes = frame.className
  expect(frame).toHaveClass('cursor-default', 'h-control-xs', 'text-xs', shape === 'pill' ? 'rounded-full' : 'rounded-md')
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<Tag {...props} onClick={onClick} />)
  expect(container.firstElementChild?.className).toBe(classes)
  await user.tab()
  expect(screen.getByRole('button', { name: 'Client' })).toHaveFocus()
  expect(screen.getByRole('button', { name: 'Client' })).toHaveClass('cursor-pointer')
  await user.keyboard('{Enter} ')
  expect(onClick).toHaveBeenCalledTimes(2)
})

it.each([
  ['2xs', '2xs'], ['xs', '2xs'], ['sm', 'xs'], ['md', 'sm'], ['lg', 'md'], ['5xl', '4xl'],
] as const)('sizes icons and actions one step down from %s with a manual override', (size, expected) => {
  const props = {
    label: 'Client', appearance: { ...appearance, size }, leading: <svg />, trailing: <svg />,
    leadingAction: { icon: <svg />, label: 'Pin', onClick: vi.fn() },
    trailingAction: { icon: <svg />, label: 'Remove', onClick: vi.fn() },
  }
  const { container, rerender } = render(<Tag shape="badge" {...props} />)
  expect(container.querySelectorAll(`.size-icon-${expected}`)).toHaveLength(4)
  rerender(<Tag shape="badge" {...props} iconSize="xl" />)
  expect(container.querySelectorAll('.size-icon-xl')).toHaveLength(4)
})

it('keeps avatar, both icons and both actions independent of the tag click', async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  const pin = vi.fn()
  const remove = vi.fn()
  const { container } = render(
    <Tag shape="pill" label="Alex" appearance={appearance} onClick={open} avatar={{ initials: 'AJ' }}
      leading={<svg />} trailing={<svg />}
      leadingAction={{ label: 'Pin', icon: <svg />, onClick: pin }}
      trailingAction={{ label: 'Remove', icon: <svg />, onClick: remove }} />,
  )
  expect(await screen.findByText('AJ')).toBeInTheDocument()
  expect(container.querySelectorAll('svg')).toHaveLength(4)
  expect(container.querySelector('button button')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Pin' }))
  await user.click(screen.getByRole('button', { name: 'Remove' }))
  expect(pin).toHaveBeenCalledOnce()
  expect(remove).toHaveBeenCalledOnce()
  expect(open).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Alex' }))
  expect(open).toHaveBeenCalledOnce()
})

it.each([false, true])('shares button colors and keeps the subtle border tied to the text in dark=%s', dark => {
  const tone = { palette: 'teal', shade: '800' } as const
  const { container, rerender } = render(<Tag shape="badge" label="Client" appearance={appearance} />)
  for (const variant of variants) {
    const look = { ...defaultAppearance, variant, dark, tone }
    rerender(<Tag shape="badge" label="Client" appearance={look} />)
    const style = (container.firstElementChild as HTMLElement).style
    const button = controlProps(look, 'button')
    for (const state of states) {
      const stroke = `--color-action-${state}-stroke` as const
      expect(style.getPropertyValue(stroke)).toBe(button.style[stroke])
      expect(style.getPropertyValue(stroke)).toBe('var(--color-accent)')
      if (variant === 'subtle') {
        expect(style.getPropertyValue(stroke)).toBe(style.getPropertyValue(`--color-action-${state}-ink`))
        expect(style.getPropertyValue(`--opacity-action-${state}-stroke`)).toBe('25%')
        expect(style.getPropertyValue(`--opacity-action-${state}-ink`)).toBe('100%')
      }
    }
  }
})

it.each([
  ['Tag', null, false],
  ['ControlGroup', null, true],
  ['grouped InputControl', InputControl, true],
  ['InputControl', InputControl, false],
  ['MonacoInput', MonacoInput, false],
] as const)('disables all tag actions with %s and restores them on re-enable', async (_, Input, grouped) => {
  const user = userEvent.setup()
  const activate = vi.fn()
  function sample(disabled: boolean) {
    const tag = (
      <Tag shape="badge" label="Alex" appearance={appearance} disabled={!Input && !grouped && disabled} onClick={activate}
        leadingAction={{ label: 'Pin', icon: <svg />, onClick: activate }}
        trailingAction={{ label: 'Remove', icon: <svg />, onClick: activate }} />
    )
    const content = Input
      ? <Input label="Owner" appearance={defaultAppearance} disabled={!grouped && disabled} startContent={tag} />
      : tag
    return <>
      {grouped ? <ControlGroup appearance={defaultAppearance} disabled={disabled}>{content}</ControlGroup> : content}
      <button>Next</button>
    </>
  }

  const { rerender } = render(sample(true))
  await user.tab()
  expect(screen.getByText('Next')).toHaveFocus()
  const buttons = ['Pin', 'Alex', 'Remove'].map(name => screen.getByRole('button', { name }))
  for (const button of buttons) {
    expect(button).toBeDisabled()
    await user.click(button)
  }
  expect(activate).not.toHaveBeenCalled()

  rerender(sample(false))
  for (const button of buttons) {
    expect(button).toBeEnabled()
    button.focus()
    await user.keyboard('{Enter}')
  }
  expect(activate).toHaveBeenCalledTimes(3)
})
