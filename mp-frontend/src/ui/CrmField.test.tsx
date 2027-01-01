import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { InputControl } from './ActionControls'
import { CollectionControl } from './CollectionControl'
import { RecordFields, useFieldDraft } from './field-edit'
import { FieldLayoutGroup, FieldSet } from './field-presentation'
import { CrmField, CrmValue } from './CrmField'
import { defaultAppearance } from './control-appearance'
import { FieldSample } from './field-samples'
import { checkInput } from './feedback/validation'

it('keeps administrative edits local even inside a record and reads one width from the group', async () => {
  const user = userEvent.setup()
  const write = vi.fn((name: string) => ({ name }))
  function Entry() {
    const [value, setValue] = useFieldDraft<string>('A', write)
    return <input aria-label="Name" value={value} onChange={event => setValue(event.target.value)} />
  }
  render(<RecordFields object="Album" id="439d64f1-2432-4453-a3ba-911d5c9ca0cc" version={1} csrfToken="csrf" error="Failed" conflict="Conflict">
    <FieldSet layout="linear" usage="admin">
      <FieldLayoutGroup labelWidth={148}>
        <CrmField fieldType="short_text" label="Name" dark={false}>
          {({ appearance }) => <div data-variant={appearance.variant}><Entry /></div>}
        </CrmField>
        <CrmValue fieldType="auto_number" label="No." value="42" />
      </FieldLayoutGroup>
    </FieldSet>
    <button>Next</button>
  </RecordFields>)
  const input = screen.getByRole('textbox')
  const group = input.closest<HTMLElement>('[data-field-group]')!
  expect(group.style.getPropertyValue('--spacing-field-label')).toBe('148px')
  expect(group.querySelectorAll('[data-field-layout=linear]')).toHaveLength(2)
  expect(input.parentElement).toHaveAttribute('data-variant', 'none')
  expect(input.closest('[data-field-entry]')).not.toBeNull()
  await user.type(input, 'b{Enter}c')
  expect(input).toHaveFocus()
  await user.click(screen.getByText('Next'))
  expect(write).not.toHaveBeenCalled()
  expect(input).toHaveValue('Abc')
  expect(input.closest('[data-field-mode]')).toHaveAttribute('data-field-mode', 'edit')
})

it.each(['tile', 'linear'] as const)('prioritizes an error over a warning and a description in a %s field', layout => {
  const view = (warning?: string, issue?: string) => (
    <FieldSet layout={layout}>
      <CrmField fieldType="short_text" label="Title" description="Help" warning={warning} issue={issue} dark={false}>
        {control => <InputControl {...control} />}
      </CrmField>
    </FieldSet>
  )
  const { rerender } = render(view('Check', 'Invalid'))
  const input = screen.getByRole('textbox')
  expect(input).toHaveAccessibleDescription('Invalid')
  expect(input).toHaveAttribute('aria-invalid', 'true')
  expect(screen.getByRole('button')).toHaveAttribute('data-field-help', 'issue')
  expect(screen.getByRole('button').tabIndex).toBe(0)
  rerender(view('Check'))
  expect(input).not.toHaveAttribute('aria-invalid', 'true')
  expect(input).toHaveAccessibleDescription('Check')
  expect(screen.getByRole('button')).toHaveAttribute('data-field-help', 'warning')
  expect(screen.getByRole('button').tabIndex).toBe(0)
  rerender(view())
  expect(input).toHaveAccessibleDescription('Help')
  expect(screen.getByRole('button')).toHaveAttribute('data-field-help', 'info')
  expect(screen.getByRole('button').tabIndex).toBe(-1)
})

it('links the caption and keeps the tile stroke on the field throughout editing', async () => {
  const user = userEvent.setup()
  render(<>
    <CrmField fieldType="short_text" label="Title" required dark={false}>
      {control => <InputControl {...control} defaultValue="Nine" data-variant={control.appearance.variant} />}
    </CrmField>
    <CrmValue fieldType="auto_number" label="Number" value="ALB-42" description="Generated album number" />
    <button>Next</button>
  </>)
  const input = screen.getByRole('textbox', { name: 'Title' })
  const frame = input.parentElement!
  const expectFrame = (focused: boolean) => {
    expect(input).toHaveAttribute('data-variant', 'none')
    expect(input.closest('[data-field-mode]')).toHaveAttribute('data-field-mode', focused ? 'edit' : 'view')
    expect(frame.style.getPropertyValue('--border-width-action')).toBe('1px')
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')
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

it('keeps the sample checklist visible when disabled and never offers row copying', () => {
  render(<CrmField fieldType="checklist" label="Checklist" dark disabled>
    {control => <FieldSample {...control} t={key => key} fieldType="checklist" />}
  </CrmField>)
  expect(screen.getByRole('checkbox', { name: 'notesMix' })).toBeChecked()
  expect(screen.getByRole('checkbox', { name: 'notesDelivery' })).not.toBeChecked()
  expect(screen.getAllByRole('checkbox').every(item => item.matches(':disabled'))).toBe(true)
  expect(screen.queryByPlaceholderText('addChecklistItem')).toBeNull()
  expect(document.querySelector('[data-copy-field]')).toBeNull()
})

it.each([
  ['string_array', 'addRowHint'],
  ['multi_email', 'addEmailHint'], ['multi_url', 'addUrlHint'],
] as const)(
  'keeps one input below %s rows and cancels only the current draft', async (fieldType, hint) => {
    const user = userEvent.setup()
    render(<>
      <CrmField fieldType={fieldType} label="List" dark>
        {control => <FieldSample {...control} t={key => key} fieldType={fieldType} />}
      </CrmField>
      <button>Next</button>
    </>)
    const rows = () => screen.getAllByRole('textbox')
    const initial = rows()[0]
    const input = screen.getByRole('textbox', { name: 'List' })
    const add = screen.getByRole('button', { name: 'add' })
    const frame = input.parentElement!
    const stack = input.closest('[data-field-parts="vertical"]')!
    expect(stack).toHaveClass('gap-1', 'flex-col')
    expect(stack.querySelectorAll('[data-field-parts="horizontal"]')).toHaveLength(2)
    expect(add.closest('[data-control-group]')).toBeNull()
    expect(rows()).toEqual([initial, input])
    expect(initial).not.toHaveAttribute('placeholder')
    expect(input).toHaveAttribute('placeholder', hint)
    expect(input).toHaveValue('')
    expect(stack).not.toHaveClass('control-frame')
    for (const row of rows()) {
      expect(row.parentElement).not.toHaveClass(/not-focus-within:hover:bg-action-hover-fill/)
      expect(row.closest('[data-field-entry]')).toBe(input.closest('[data-field-entry]'))
    }

    await user.click(add)
    expect(input).toHaveFocus()
    expect(rows()).toHaveLength(2)
    const sample = (id: string) => fieldType === 'multi_email' ? id + '@example.org'
      : fieldType === 'multi_url' ? 'https://example.org/' + id : id
    const displayed = (id: string) => sample(id).replace('https://', '')
    function expectViewing(index: number, id: string) {
      const row = rows()[index]
      if (fieldType === 'multi_url') {
        const link = within(row.parentElement!).getByRole('link', { name: sample(id) })
        expect(link).toHaveAttribute('href', sample(id))
        expect(row).toHaveValue('')
      } else expect(row).toHaveValue(sample(id))
    }
    await user.keyboard(sample('123') + '{Enter}')
    expect(rows()).toHaveLength(3)
    expect(rows()[1]).toHaveValue(displayed('123'))
    if (fieldType === 'multi_url') expect(rows()[1]).toHaveAccessibleDescription('https://')
    expect(input).toHaveValue('')
    expect(input).toHaveFocus()
    await user.keyboard(sample('456'))
    await user.click(add)
    expect(rows()[2]).toHaveValue(displayed('456'))
    expect(input).toHaveFocus()
    await user.keyboard('unfinished{Escape}')
    expect(input).not.toHaveFocus()
    expect(input).toHaveValue('')
    expect(rows()).toHaveLength(4)
    expectViewing(1, '123')
    expectViewing(2, '456')
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')

    await user.click(screen.getByRole('button', { name: 'remove List 2' }))
    expect(input).toHaveFocus()
    expect(rows()).toHaveLength(3)
    expect(rows()[1]).toHaveValue(displayed('456'))
    expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')
    expect(frame).not.toHaveClass(/not-focus-within:hover:bg-action-hover-fill/)
    await user.keyboard(sample('789'))
    await user.click(screen.getByText('Next'))
    expectViewing(2, '789')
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
      <CrmField fieldType="string_array" label="Aliases" dark={false}>
        {control => (
          <CollectionControl<string> {...control} initial={[]} blank="" filled={value => !!value.trim()}
            addLabel="Add" removeLabel="Remove" encode={aliases => ({ aliases })}>
            {row => <InputControl {...row} appearance={control.appearance} />}
          </CollectionControl>
        )}
      </CrmField>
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

it('holds the whole collection back until every address is valid and submits only normalized values', async () => {
  const user = userEvent.setup()
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id, version: 2, values: {} }))
  const encode = vi.fn((emails: string[]) => ({ emails }))
  try {
    render(<RecordFields object="Album" id={id} version={1} csrfToken="fixture" error="Error" conflict="Conflict">
      <CrmField fieldType="multi_email" label="Emails" dark={false}>
        {control => (
          <CollectionControl<string> {...control} initial={['old@example.org']} blank="" filled={Boolean}
            addLabel="Add" removeLabel="Remove" encode={encode} prepareItem={text => {
              const result = checkInput({ type: 'email' }, text)
              return result.status === 'ok' && typeof result.value === 'string'
                ? { value: result.value } : { issue: 'Invalid address' }
            }}>
            {row => <InputControl {...row} appearance={control.appearance} />}
          </CollectionControl>
        )}
      </CrmField>
    </RecordFields>)
    const first = screen.getByRole('textbox', { name: 'Emails 1' })
    const pending = screen.getByRole('textbox', { name: 'Emails' })
    await user.clear(first)
    await user.type(first, 'Mix@EXAMPLE.ORG')
    await user.type(pending, 'New@{Enter}')
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid address')
    expect(first).toHaveValue('Mix@EXAMPLE.ORG')
    expect(pending).toHaveValue('New@')
    expect(encode).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()

    await user.keyboard('EXAMPLE.ORG')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(first).toHaveValue('Mix@example.org')
    expect(screen.getByRole('textbox', { name: 'Emails 2' })).toHaveValue('New@example.org')
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith('/api/web/records/Album/' + id, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ version: 1, values: { emails: ['Mix@example.org', 'New@example.org'] } }),
    }))
  } finally {
    fetch.mockRestore()
  }
})

it('keeps the input after the final row is removed and skips whitespace on Enter', async () => {
  const user = userEvent.setup()
  render(<CrmField fieldType="string_array" label="Aliases" dark={false}>
    {control => <FieldSample {...control} t={key => key} fieldType="string_array" />}
  </CrmField>)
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

it.each(['currency', 'contact'] as const)('keeps %s value prefixes together and other parts spaced in both modes', async fieldType => {
  const user = userEvent.setup()
  render(<>
    <CrmField fieldType={fieldType} label="Value" dark={false}>
      {control => <FieldSample {...control} t={key => key} fieldType={fieldType} />}
    </CrmField>
    <button>Next</button>
  </>)
  const group = screen.getByRole('group', { name: 'Value' })
  function checkDividers(focused: boolean) {
    if (fieldType === 'currency') {
      expect(group).toHaveAttribute('data-control-group')
      expect(group).toHaveClass(defaultAppearance.radius, 'overflow-clip', '[&_.control-frame]:rounded-none!')
      expect(group.children[1]).toHaveClass('not-first:border-s', 'border-transparent')
    } else {
      expect(group).toHaveAttribute('data-field-parts', 'horizontal')
      expect(group).toHaveClass('gap-1')
      expect(group.closest('[data-field-parts="vertical"]')).toHaveClass('flex-col', 'gap-1')
      expect(group.querySelector('[data-control-group]')).toBeNull()
    }
    for (const input of screen.getAllByRole('textbox')) {
      expect(input.parentElement).not.toHaveClass(/not-focus-within:hover:bg-action-hover-fill/)
      expect(input.closest('[data-field-mode]')).toHaveAttribute('data-field-mode', focused ? 'edit' : 'view')
    }
  }
  checkDividers(false)
  await user.click(screen.getByText('Value'))
  checkDividers(true)
  await user.tab()
  expect(screen.getAllByRole('button', { name: 'clear' })[0]).toHaveFocus()
  if (fieldType === 'currency') {
    await user.tab({ shift: true })
    expect(screen.getByRole('textbox')).toHaveFocus()
  }
  await user.tab({ shift: fieldType === 'currency' })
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
      <CrmField key={fieldType} fieldType={fieldType} label={fieldType} disabled={disabled} dark={false}>
        {control => <FieldSample {...control} t={key => key} fieldType={fieldType} />}
      </CrmField>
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
    <CrmField fieldType="formula" dark={false} outline="always" label="Formula" controlId="source">
      {({ appearance }) => <textarea id="source" data-variant={appearance.variant} />}
    </CrmField>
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

it('opens a single issue automatically and lets focus and hover explain different fields independently', async () => {
  const user = userEvent.setup()
  const form = (second?: string) => <FieldSet layout="linear">
    {['First', second].map((issue, index) => <CrmField key={index} fieldType="short_text" label={String(index)} issue={issue} dark={false}>
      {control => <InputControl {...control} />}
    </CrmField>)}
  </FieldSet>
  const { rerender } = render(form())
  expect(await screen.findByRole('tooltip')).toHaveTextContent('First')
  rerender(form('Second'))
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  const [first, second] = screen.getAllByRole('textbox')
  await user.click(first)
  await user.hover(second)
  expect(screen.getAllByRole('tooltip')).toHaveLength(2)
  expect(first).toHaveFocus()
  await user.unhover(second)
  await waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('First'))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
})
