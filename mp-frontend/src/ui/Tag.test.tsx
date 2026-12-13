import { Combobox } from '@base-ui/react/combobox'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { InputControl } from './ActionControls'
import { ControlGroup } from './ControlGroup'
import { MonacoInput } from './MonacoInput'
import { Tag, tagDefaults, tagVariants, type TagAppearance } from './Tag'
import { CrmField } from './CrmField'
import { states } from './button-preview'
import { controlProps, defaultAppearance } from './control-appearance'

vi.mock('./MonacoEditor', () => ({ default: () => null }))

const appearance = { variant: 'subtle', dark: false, border: { line: 'solid' } } satisfies TagAppearance

it('defaults to a subtle tag with the current theme accent', () => {
  const { container } = render(<Tag shape="badge" label="Alex" appearance={{ dark: true, border: { line: 'solid' } }} />)
  const frame = container.firstElementChild as HTMLElement
  expect(tagDefaults.variant).toBe('subtle')
  expect(frame.style.getPropertyValue('--color-accent')).toBe('var(--color-control-accent, var(--color-blue-400))')
  expect(frame.style.getPropertyValue('--opacity-action-normal-fill')).toBe('10%')
  expect(frame.style.getPropertyValue('--border-width-action')).toBe('1px')
})

it('limits tag styling to five variants', () => {
  expect(tagVariants).toEqual(['solid', 'outline', 'soft', 'subtle', 'ghost'])
})

it.each(['badge', 'pill'] as const)('keeps the %s frame when adding a keyboard action', async shape => {
  const user = userEvent.setup()
  const onClick = vi.fn()
  const props = { shape, label: 'Client', appearance }
  const { container, rerender } = render(<Tag {...props} />)
  const frame = container.firstElementChild!
  const classes = frame.className
  expect(frame).toHaveClass('cursor-default', 'select-none', 'h-control-xs', 'text-xs', shape === 'pill' ? 'rounded-full' : 'rounded-md')
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<Tag {...props} onClick={onClick} />)
  expect(container.firstElementChild?.className).toBe(classes)
  await user.tab()
  expect(screen.getByRole('button', { name: 'Client' })).toHaveFocus()
  expect(screen.getByRole('button', { name: 'Client' })).toHaveClass('cursor-pointer')
  await user.keyboard('{Enter} ')
  expect(onClick).toHaveBeenCalledTimes(2)
})

it('keeps linked tags in view mode and allows keyboard activation inside a combobox chip', async () => {
  const user = userEvent.setup()
  const changed = vi.fn()
  const { container } = render(
    <CrmField fieldType="relation_many" label="People" dark={false}>
      {() => (
        <Combobox.Root multiple items={['Alex']} defaultValue={['Alex']} onValueChange={changed}>
          <Combobox.InputGroup>
            <Combobox.Chips aria-label="People">
              <Combobox.Chip>
                <Tag shape="badge" label="Alex" appearance={appearance} href="#/records/User/1" avatar={{ initials: 'AJ' }}
                  trailingAction={{ label: 'Remove Alex', icon: <svg />, component: Combobox.ChipRemove }} />
              </Combobox.Chip>
              <Combobox.Input aria-label="Search" />
            </Combobox.Chips>
          </Combobox.InputGroup>
        </Combobox.Root>
      )}
    </CrmField>,
  )
  const link = screen.getByRole('link', { name: 'Alex' })
  const remove = screen.getByRole('button', { name: 'Remove Alex' })
  expect(link).toHaveAttribute('href', '#/records/User/1')
  expect(link).toHaveTextContent('Alex')
  expect(link).not.toContainElement(remove)
  const open = vi.fn((event: Event) => event.preventDefault())
  link.addEventListener('click', open)
  await user.tab()
  expect(link).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(open).toHaveBeenCalledOnce()
  expect(container.firstElementChild).toHaveAttribute('data-field-mode', 'view')
  await user.tab()
  expect(screen.getByRole('combobox')).toHaveFocus()
  await user.tab({ shift: true })
  expect(link).toHaveFocus()
  await user.click(link)
  expect(open).toHaveBeenCalledTimes(2)
  expect(changed).not.toHaveBeenCalled()
  await user.click(remove)
  expect(changed).toHaveBeenCalledWith([], expect.anything())
  expect(open).toHaveBeenCalledTimes(2)
})

it('leaves the tag label without navigation when a link is withheld or its group is disabled', () => {
  const props = { shape: 'badge', label: 'Alex', appearance } as const
  const { rerender } = render(<Tag {...props} />)
  expect(screen.queryByRole('link')).toBeNull()
  rerender(<ControlGroup appearance={defaultAppearance} disabled><Tag {...props} href="#/records/User/1" /></ControlGroup>)
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.getByText('Alex')).toBeVisible()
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
  for (const variant of tagVariants) {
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
