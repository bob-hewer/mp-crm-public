import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { InputControl } from './ActionControls'
import { CollectionControl } from './CollectionControl'
import { RecordFields } from './field-edit'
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

it.each([
  ['string_array', 'addRowHint'], ['multi_phone', 'addPhoneHint'],
  ['multi_email', 'addEmailHint'], ['multi_url', 'addUrlHint'],
] as const)(
  'keeps one input below %s rows and cancels only the current draft', async (fieldType, hint) => {
    const user = userEvent.setup()
    render(<>
      <TiledField fieldType={fieldType} label="List" dark>
        {control => <FieldSample {...control} t={key => key} fieldType={fieldType} />}
      </TiledField>
      <button>Next</button>
    </>)
    const rows = () => screen.getAllByRole('textbox')
    const initial = rows()[0]
    const input = screen.getByRole('textbox', { name: 'List' })
    const add = screen.getByRole('button', { name: 'add' })
    const frame = input.closest('[data-field-type]')!.querySelector<HTMLElement>('.control-frame')!
    expect(rows()).toEqual([initial, input])
    expect(initial).not.toHaveAttribute('placeholder')
    expect(input).toHaveAttribute('placeholder', hint)
    expect(input).toHaveValue('')
    expect(frame).toHaveClass('bg-transparent!')
    for (const row of rows()) {
      expect(row.parentElement).toHaveClass(/not-focus-within:hover:bg-action-hover-fill/)
    }

    await user.click(add)
    expect(input).toHaveFocus()
    expect(rows()).toHaveLength(2)
    await user.keyboard('123{Enter}')
    expect(rows()).toHaveLength(3)
    expect(rows()[1]).toHaveValue('123')
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
    await user.keyboard('456')
    await user.click(add)
    expect(rows()[2]).toHaveValue('456')
    expect(input).toHaveFocus()
    await user.keyboard('unfinished{Escape}')
    expect(input).not.toHaveFocus()
    expect(input).toHaveValue('')
    expect(rows()).toHaveLength(4)
    expect(rows()[1]).toHaveValue('123')
    expect(rows()[2]).toHaveValue('456')
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')

    await user.click(screen.getByRole('button', { name: 'remove List 2' }))
    expect(input).toHaveFocus()
    expect(rows()).toHaveLength(3)
    expect(rows()[1]).toHaveValue('456')
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('100%')
    await user.keyboard('789')
    await user.click(screen.getByText('Next'))
    expect(rows()[2]).toHaveValue('789')
    expect(rows()[3]).toBe(input)
    expect(input).toHaveValue('')
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')
  },
)

it('starts empty and submits just the confirmed values without row IDs or pending text', async () => {
  const user = userEvent.setup()
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id, version: 2, values: {} }))
  try {
    render(<RecordFields object="Album" id={id} version={1} csrfToken="fixture" error="Error" conflict="Conflict">
      <TiledField fieldType="string_array" label="Aliases" dark={false}>
        {control => (
          <CollectionControl<string> {...control} initial={[]} blank="" filled={value => !!value.trim()}
            addLabel="Add" removeLabel="Remove" encode={aliases => ({ aliases })}>
            {row => <InputControl {...row} appearance={control.appearance} />}
          </CollectionControl>
        )}
      </TiledField>
    </RecordFields>)
    const input = screen.getByRole('textbox')
    expect(screen.getByRole('button')).toHaveAccessibleName('Add')
    await user.type(input, 'Alias{Enter}')
    expect(screen.getByRole('textbox', { name: 'Aliases 1' })).toHaveValue('Alias')
    expect(input).toHaveFocus()
    await user.keyboard('discarded{Escape}')
    expect(input).toHaveValue('')
    expect(input).not.toHaveFocus()
    expect(screen.getAllByRole('textbox')).toHaveLength(2)
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith('/api/web/records/Album/' + id, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ version: 1, values: { aliases: ['Alias'] } }),
    }))
  } finally {
    fetch.mockRestore()
  }
})

it('keeps the input after the final row is removed and skips whitespace on Enter', async () => {
  const user = userEvent.setup()
  render(<TiledField fieldType="string_array" label="Aliases" dark={false}>
    {control => <FieldSample {...control} t={key => key} fieldType="string_array" />}
  </TiledField>)
  await user.click(screen.getByRole('button', { name: 'remove Aliases 1' }))
  const input = screen.getByRole('textbox')
  expect(input).toHaveFocus()
  await user.keyboard('   {Enter}')
  expect(screen.getAllByRole('textbox')).toHaveLength(1)
  await user.keyboard('Alias{Enter}')
  const row = screen.getByRole('textbox', { name: 'Aliases 1' })
  expect(row).toHaveValue('Alias')
  expect(input).toHaveFocus()
  await user.type(row, ' draft{Escape}')
  expect(row).toHaveValue('Alias')
  expect(row).not.toHaveFocus()
  await user.type(row, ' saved{Enter}')
  expect(row).toHaveValue('Alias saved')
  expect(row).not.toHaveFocus()
  expect(screen.getAllByRole('textbox')).toHaveLength(2)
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
  expect(screen.getByPlaceholderText('addContactHint')).toHaveAccessibleName('multi_contact')
  expect(screen.getAllByRole('combobox', { name: 'kind' })).toHaveLength(1)
  await user.type(screen.getByRole('textbox', { name: 'multi_contact' }), 'work@example.org')
  expect(screen.getAllByRole('combobox', { name: 'kind' })).toHaveLength(2)
  await user.type(screen.getAllByRole('textbox', { name: 'note' })[1], 'Weekend')
  await user.click(screen.getByRole('button', { name: 'add' }))
  expect(screen.getByRole('textbox', { name: 'multi_contact' })).toHaveFocus()
  expect(screen.getByRole('textbox', { name: 'multi_contact' })).toHaveValue('')
  expect(screen.getAllByRole('textbox', { name: 'note' })[1]).toHaveValue('Weekend')
  expect(screen.getAllByRole('textbox', { name: 'note' })[2]).toHaveValue('')
  const before = screen.getByText('Before')
  await user.click(before)

  rerender(sample(true))
  expect(screen.queryByPlaceholderText('addContactHint')).toBeNull()
  expect(screen.getAllByRole('combobox', { name: 'kind' })).toHaveLength(2)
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
