import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import { CheckboxControl, NumberControl, RadioControl, SwitchControl, TextareaControl } from './ValueControls'
import { ControlGroup } from './ControlGroup'
import { defaultAppearance } from './control-appearance'

const appearance = { ...defaultAppearance, variant: 'soft' as const }

it('lets Base UI step a numeric value by button or keyboard within its range', async () => {
  const user = userEvent.setup()
  render(<NumberControl appearance={appearance} label="Count" increase="More" decrease="Less" defaultValue={2} max={3} />)
  const input = screen.getByLabelText('Count')
  await user.click(screen.getByRole('button', { name: 'More' }))
  expect(input).toHaveValue('3')
  await user.click(input)
  await user.keyboard('{ArrowUp}')
  expect(input).toHaveValue('3')
  await user.keyboard('{ArrowDown}')
  expect(input).toHaveValue('2')
  await user.click(screen.getByRole('button', { name: 'Less' }))
  expect(input).toHaveValue('1')
})

it('preserves multiline input and control state when switching variants', async () => {
  const user = userEvent.setup()
  const { rerender } = render(<TextareaControl appearance={appearance} label="Notes" />)
  const notes = screen.getByRole('textbox', { name: 'Notes' })
  expect(notes).not.toHaveAttribute('placeholder')
  rerender(<TextareaControl appearance={appearance} label="Notes" placeholder="Optional details" />)
  expect(notes).toHaveAttribute('placeholder', 'Optional details')
  await user.type(notes, 'One{Enter}Two')
  rerender(<TextareaControl appearance={{ ...appearance, variant: 'none' }} label="Notes" />)
  expect(notes).toHaveValue('One\nTwo')
  expect(notes).not.toHaveAttribute('placeholder')
})

const choice = { ...appearance, variant: 'none' as const }

it('keeps the choice surface plain even when a CRM field supplies a visible frame', () => {
  const outlined = { ...defaultAppearance, border: { line: 'dashed', width: 3, alpha: 100 } } as const
  render(<>
    <CheckboxControl appearance={outlined} label="Active" />
    <SwitchControl appearance={outlined} label="Sync" />
    <RadioControl appearance={outlined} label="Mode" options={['One', 'Two']} />
  </>)
  for (const role of ['checkbox', 'switch', 'radiogroup']) {
    const root = screen.getByRole(role)
    expect(root).toHaveClass('w-fit')
    expect(root.className).not.toMatch(/border-(action|dashed)|bg-action|inset-ring-action/)
    expect(root.style.getPropertyValue('--border-width-action')).toBe('')
    expect(root.style.getPropertyValue('--opacity-action-normal-fill')).toBe('')
  }
})

it('allows pointer and keyboard activation of the binary controls', async () => {
  const user = userEvent.setup()
  render(<>
    <CheckboxControl appearance={choice} label="Active" />
    <SwitchControl appearance={choice} label="Sync" />
  </>)
  const check = screen.getByRole('checkbox', { name: 'Active' })
  const toggle = screen.getByRole('switch', { name: 'Sync' })
  await user.click(check)
  expect(check).toBeChecked()
  await user.tab()
  expect(toggle).toHaveFocus()
  await user.keyboard(' ')
  expect(toggle).toBeChecked()
  await user.click(toggle)
  expect(toggle).not.toBeChecked()
})

it('keeps radio selection exclusive and supports arrow navigation', async () => {
  const user = userEvent.setup()
  render(<RadioControl appearance={choice} label="Mode" options={['One', 'Two']} />)
  const first = screen.getByRole('radio', { name: 'One' })
  const second = screen.getByRole('radio', { name: 'Two' })
  await user.click(first)
  expect(first).toBeChecked()
  await user.keyboard('{ArrowRight}')
  expect(second).toBeChecked()
  expect(first).not.toBeChecked()
})

it('keeps disabled numeric, multiline and choice controls out of the tab order', async () => {
  const user = userEvent.setup()
  render(<>
    <ControlGroup appearance={appearance} label="Settings" disabled>
      <NumberControl appearance={appearance} label="Count" increase="More" decrease="Less" defaultValue={2} />
      <TextareaControl appearance={appearance} label="Notes" />
      <CheckboxControl appearance={choice} label="Active" defaultChecked />
      <RadioControl appearance={choice} label="Mode" options={['One', 'Two']} defaultValue="One" />
      <SwitchControl appearance={choice} label="Sync" />
    </ControlGroup>
    <button>Next</button>
  </>)
  const count = screen.getByLabelText('Count')
  expect(count).toBeDisabled()
  expect(screen.getByLabelText('Notes')).toBeDisabled()
  expect(screen.getByRole('checkbox')).toBeDisabled()
  expect(screen.getByRole('switch')).toBeDisabled()
  for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled()
  for (const name of ['More', 'Less']) {
    await user.click(screen.getByRole('button', { name }))
    expect(count).toHaveValue('2')
  }
  await user.tab()
  expect(screen.getByText('Next')).toHaveFocus()
})
