import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import { InputControl } from './ActionControls'
import { TiledField, TiledValue } from './TiledField'
import { FieldSample } from './field-samples'

it('links the caption to its input and reserves the outline across focus changes', async () => {
  const user = userEvent.setup()
  render(<>
    <TiledField fieldType="short_text" label="Title" required dark={false}>
      {control => <InputControl {...control} defaultValue="Nine" data-variant={control.appearance.variant} />}
    </TiledField>
    <TiledValue fieldType="auto_number" label="Number" value="ALB-42" />
    <button>Next</button>
  </>)
  const input = screen.getByRole('textbox', { name: 'Title' })
  const frame = input.parentElement!
  const expectFrame = (focused: boolean) => {
    expect(input).toHaveAttribute('data-variant', focused ? 'outline' : 'ghost')
    expect(frame.style.getPropertyValue('--border-width-action')).toBe('1px')
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe(focused ? '100%' : '0%')
  }
  expect(input).toBeRequired()
  expectFrame(false)
  await user.click(screen.getByText('Title'))
  expect(input).toHaveFocus()
  expectFrame(true)
  await user.keyboard('{End} songs')
  await user.tab()
  expect(screen.getByText('Next')).toHaveFocus()
  expect(screen.getByRole('definition')).toHaveTextContent('ALB-42')
  expectFrame(false)
  await user.tab({ shift: true })
  expect(input).toHaveFocus()
  expect(input).toHaveValue('Nine songs')
  expectFrame(true)
})

it('keeps focus in the collection when a row is added or removed and releases it on exit', async () => {
  const user = userEvent.setup()
  render(<>
    <TiledField fieldType="multi_phone" label="Phones" dark>
      {control => <FieldSample {...control} t={key => key} fieldType="multi_phone" />}
    </TiledField>
    <button>Next</button>
  </>)
  const initial = screen.getByRole('textbox', { name: 'Phones' })
  const frame = initial.closest('[data-field-type]')!.querySelector<HTMLElement>('.control-frame')!
  await user.click(screen.getByRole('button', { name: 'add' }))
  expect(screen.getByRole('textbox', { name: 'Phones 2' })).toHaveFocus()
  expect(frame).toHaveClass('bg-transparent!')
  for (const input of screen.getAllByRole('textbox')) {
    expect(input.parentElement).toHaveClass(/not-focus-within:hover:bg-action-hover-fill/)
  }
  await user.keyboard('+12025550155')
  await user.click(screen.getByRole('button', { name: 'remove Phones 2' }))
  expect(initial).toHaveFocus()
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('100%')
  await user.click(screen.getByText('Next'))
  expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')
})

it.each(['currency', 'contact'] as const)('shows %s separators only while the tile has focus', async fieldType => {
  const user = userEvent.setup()
  render(<>
    <TiledField fieldType={fieldType} label="Value" dark={false}>
      {control => <FieldSample {...control} t={key => key} fieldType={fieldType} />}
    </TiledField>
    <button>Next</button>
  </>)
  const group = screen.getByRole('group', { name: 'Value' })
  const outer = fieldType === 'contact' ? group.parentElement!.closest('.control-frame')! : group
  expect(outer).toHaveClass('rounded-md', 'overflow-clip', '[&_.control-frame]:rounded-none!', '[&_.control-frame]:inset-ring-0!')
  const separator = group.children[1]
  function checkDividers(focused: boolean) {
    expect(separator).toHaveClass('not-first:border-s', focused ? 'border-control-border' : 'border-transparent')
    if (fieldType === 'contact') {
      expect(outer).toHaveClass('flex-col', 'bg-transparent!')
      expect(outer.children[1]).toHaveClass('not-first:border-t', focused ? 'border-control-border' : 'border-transparent')
      expect(group).toHaveClass('bg-transparent!')
      for (const input of screen.getAllByRole('textbox')) {
        expect(input.parentElement).toHaveClass(/not-focus-within:hover:bg-action-hover-fill/)
      }
      expect(screen.getByRole('combobox')).toHaveClass(/:hover:bg-action-hover-fill/)
    }
  }
  checkDividers(false)
  await user.click(screen.getByText('Value'))
  checkDividers(true)
  await user.tab()
  expect(screen.getByRole('combobox')).toHaveFocus()
  checkDividers(true)
  await user.click(screen.getByText('Next'))
  checkDividers(false)
})

it('skips disabled tiles and preserves edits when enabling nested controls again', async () => {
  const user = userEvent.setup()
  const sample = (disabled: boolean) => <>
    <button>Before</button>
    {(['short_text', 'multi_contact', 'attachments'] as const).map(fieldType => (
      <TiledField key={fieldType} fieldType={fieldType} label={fieldType} disabled={disabled} dark={false}>
        {control => <FieldSample {...control} t={key => key} fieldType={fieldType} />}
      </TiledField>
    ))}
    <button>Next</button>
  </>
  const { rerender } = render(sample(false))
  const title = screen.getByRole('textbox', { name: 'short_text' })
  await user.clear(title)
  await user.type(title, 'Edited title')
  await user.click(screen.getByRole('button', { name: 'add' }))
  await user.type(screen.getByRole('textbox', { name: 'multi_contact 2' }), 'work@example.org')
  const before = screen.getByText('Before')
  await user.click(before)

  rerender(sample(true))
  for (const control of [...screen.getAllByRole('textbox'), ...screen.getAllByRole('combobox')]) {
    expect(control).toBeDisabled()
  }
  expect(screen.getByRole('button', { name: 'add' })).toBeDisabled()
  expect(screen.getByRole('button', { name: 'remove multi_contact 2' })).toBeDisabled()
  expect(screen.getByLabelText('attachments')).toBeDisabled()
  await user.tab()
  expect(screen.getByText('Next')).toHaveFocus()

  rerender(sample(false))
  await user.click(before)
  await user.tab()
  expect(title).toHaveFocus()
  expect(title).toHaveValue('Edited title')
  expect(screen.getByRole('textbox', { name: 'multi_contact 2' })).toHaveValue('work@example.org')
  expect(screen.getByRole('button', { name: 'remove multi_contact 2' })).toBeEnabled()
  expect(screen.getByLabelText('attachments')).toBeEnabled()
})

it('keeps the admin outline and focuses a control with an explicit id from its caption', async () => {
  const user = userEvent.setup()
  render(<>
    <TiledField fieldType="formula" dark={false} outline="always" label="Formula" controlId="source">
      {({ appearance }) => <textarea id="source" data-variant={appearance.variant} />}
    </TiledField>
    <button>Next</button>
  </>)
  const input = screen.getByRole('textbox', { name: 'Formula' })
  expect(input).toHaveAttribute('data-variant', 'outline')
  await user.click(screen.getByText('Formula'))
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('data-variant', 'outline')
  await user.tab()
  expect(input).not.toHaveFocus()
  expect(input).toHaveAttribute('data-variant', 'outline')
})
