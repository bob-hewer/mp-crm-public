import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { CrmField } from './CrmField'
import { RelationCollection, RelationControl } from './RelationControl'
import { RelationSamples } from './RelationSamples'
import { defaultAppearance } from './control-appearance'
import { FieldSet } from './field-presentation'

const labels = {
  clear: 'Clear', search: 'Search', filters: 'Filters', create: 'Create', close: 'Close', apply: 'Apply', empty: 'Empty',
}
const records = [{ id: 'a', label: 'Alex', canOpen: true }, { id: 'b', label: 'Alex', canOpen: true }]
const props = {
  appearance: defaultAppearance, label: 'Owner', labels, records,
  recordHref: (record: typeof records[number]) => '/records/User/' + record.id,
}

function expectStaticFrames(container: HTMLElement) {
  const frames = container.querySelectorAll<HTMLElement>('.control-frame, .tag-frame')
  expect(frames.length).toBeGreaterThan(0)
  for (const frame of frames) {
    expect(frame.className).not.toMatch(/(?:hover|active):/)
    if (frame.matches('.control-frame')) expect(frame.style.getPropertyValue('--opacity-action-normal-stroke')).toBe('0%')
  }
}

it.each(['tile', 'linear'] as const)('keeps the type and clear action with the %s link and separates search', async layout => {
  const user = userEvent.setup()
  const onValueChange = vi.fn()
  const polymorphic = {
    objectLabel: 'Type', allLabel: 'All', locale: 'en',
    objects: [{ key: 'User', label: 'User', palette: 'blue' }],
  } as const
  render(<FieldSet layout={layout} usage="card">
    <CrmField label="Owner" fieldType="parent" dark={false}>
      {control => <RelationControl {...props} {...control} polymorphic={polymorphic}
        value={{ ...records[0], object: 'User' }} onValueChange={onValueChange} />}
    </CrmField>
  </FieldSet>)
  const link = screen.getByRole('link')
  const clear = screen.getByRole('button', { name: 'Clear' })
  expect(link.closest('[data-control-group]')).toContainElement(screen.getByRole('combobox', { name: 'Type' }))
  expect(link.closest('.control-frame')).toContainElement(clear)
  expect(screen.getByRole('button', { name: 'Search' }).closest('[data-control-group]')).toBeNull()
  await user.click(clear)
  expect(onValueChange).toHaveBeenCalledWith(null)
})

it('keeps row removal and the picker beside separate card controls and groups them in admin forms', async () => {
  const user = userEvent.setup()
  const onValuesChange = vi.fn()
  function field(usage: 'card' | 'admin') {
    return <FieldSet usage={usage}>
      <CrmField label="Owner" fieldType="relation_many" dark={false}>
        {control => <RelationCollection {...props} {...control} presentation="rows" values={records}
          removeLabel="Remove" placeholder="Add owner" onValuesChange={onValuesChange} />}
      </CrmField>
    </FieldSet>
  }
  const { rerender } = render(field('card'))
  const group = screen.getByRole('group', { name: 'Owner' })
  expect(group).toHaveAttribute('data-field-parts', 'vertical')
  expect(group.querySelector('[data-control-group]')).toBeNull()
  const remove = screen.getAllByRole('button', { name: 'Clear' })[0]
  expect(screen.getAllByRole('link')[0].closest('.control-frame')).not.toContainElement(remove)
  const add = screen.getByPlaceholderText('Add owner')
  expect(add.closest('[data-field-parts="horizontal"]')).toContainElement(screen.getByRole('button', { name: 'Search' }))
  await user.click(remove)
  expect(onValuesChange).toHaveBeenCalledWith([records[1]])
  rerender(field('admin'))
  const admin = screen.getByRole('group', { name: 'Owner' })
  expect(admin).toHaveAttribute('data-control-group')
  expect(admin.querySelector('[data-field-parts]')).toBeNull()
})

it('keeps link and create distinct in the single heading of a related table', async () => {
  const user = userEvent.setup()
  render(<RelationSamples table locale="en" dark={false} showTypes={false} disabled={false} t={key => key} />)
  await user.click(screen.getByRole('button', { name: 'expandRelation relation_many' }))
  const expanded = within(await screen.findByRole('dialog', { name: 'relation_many' }))
  expect(expanded.getByRole('table', { name: 'relation_many' })).toBeVisible()
  expect(expanded.queryByRole('button', { name: 'expandRelation relation_many' })).toBeNull()
  await user.click(expanded.getByRole('button', { name: 'close' }))
  const heading = await screen.findByRole('heading', { name: 'relation_many 2' })
  const toolbar = within(heading.parentElement!)
  const table = within(screen.getByRole('table', { name: 'relation_many' }))
  expect(within(heading).getByText('2')).toBeVisible()
  const create = toolbar.getByRole('button', { name: 'create' })
  const menu = toolbar.getByRole('button', { name: 'relationActions' })
  expect(create.closest('[data-control-group]')).toBe(menu.closest('[data-control-group]'))
  expect(create.closest('[data-control-group]')).not.toBeNull()
  await user.click(menu)
  await user.click(await screen.findByRole('menuitem', { name: 'attachRelation' }))
  const picker = within(await screen.findByRole('dialog'))
  await user.click(picker.getByRole('checkbox', { name: 'artist' }))
  await user.click(picker.getByRole('button', { name: 'apply' }))
  expect(table.getByText('artist')).toBeVisible()
  expect(within(heading).getByText('3')).toBeVisible()
  await user.click(toolbar.getByRole('button', { name: 'create' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'create' }))
  await user.type(dialog.getByRole('textbox'), 'New member')
  await user.click(dialog.getByRole('button', { name: 'create' }))
  expect(table.getByText('New member')).toBeVisible()
  await user.click(table.getByRole('button', { name: 'relationActions · artist' }))
  await user.click(await screen.findByRole('menuitem', { name: 'unlink' }))
  expect(table.queryByText('artist')).toBeNull()
  expect(table.getByText('New member')).toBeVisible()
})

it.each(['rows', 'tags'] as const)('swaps only open neighbors in %s and preserves unloaded draft IDs', async presentation => {
  const user = userEvent.setup()
  const onValuesChange = vi.fn()
  const hidden = { label: 'Private', canOpen: false } as const
  const unloaded = { ...hidden, id: 'c' }
  const field = (last: typeof hidden | typeof unloaded) => <RelationCollection {...props} presentation={presentation}
    values={[...records, last]} moveLabels={{ up: 'Up', down: 'Down' }} removeLabel="Remove" onValuesChange={onValuesChange} />
  const { rerender } = render(field(hidden))
  expect(screen.queryByRole('button', { name: /^(Up|Down) / })).toBeNull()
  rerender(field(unloaded))
  expect(screen.getAllByRole('button', { name: /^(Up|Down) / })).toHaveLength(2)
  expect(screen.queryByRole('link', { name: 'Private' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Up Alex' }))
  expect(onValuesChange).toHaveBeenCalledWith([records[1], records[0], unloaded])
})

it('keeps protected tags navigable but prevents removal by chip, keyboard or picker', async () => {
  const user = userEvent.setup()
  const onValuesChange = vi.fn()
  const protectedMember = { ...records[0], removable: false }
  render(<RelationCollection {...props} values={[protectedMember]} presentation="tags"
    removeLabel="Remove" onValuesChange={onValuesChange} />)
  expect(screen.getByRole('link', { name: 'Alex' })).toHaveAttribute('href', '/records/User/a')
  expect(screen.queryByRole('button', { name: 'Remove Alex' })).toBeNull()
  await user.click(screen.getByRole('combobox'))
  await user.keyboard('{Backspace}{Backspace}{Escape}')
  expect(onValuesChange).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const dialog = within(await screen.findByRole('dialog'))
  const choices = dialog.getAllByRole('checkbox', { name: 'Alex' })
  expect(choices[0]).toBeChecked()
  expect(choices[0]).toHaveAttribute('data-disabled')
  await user.click(choices[1])
  await user.click(dialog.getByRole('button', { name: 'Apply' }))
  expect(onValuesChange).toHaveBeenCalledWith([protectedMember, records[1]])
})

it('uses record identity for duplicate titles in the list and the single-choice picker', async () => {
  const user = userEvent.setup()
  const onValueChange = vi.fn()
  const { rerender } = render(<RelationControl {...props} value={null} onValueChange={onValueChange} />)
  await user.tab()
  const options = await screen.findAllByRole('option', { name: 'Alex' })
  await user.click(options[1])
  expect(onValueChange).toHaveBeenLastCalledWith(records[1])
  rerender(<RelationControl {...props} value={{ ...records[1] }} onValueChange={onValueChange} required />)
  expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: 'Search' }))
  const dialog = within(await screen.findByRole('dialog'))
  await user.click(dialog.getByRole('button', { name: 'Filters' }))
  expect(dialog.getByRole('textbox').closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  for (const name of ['Apply', 'Filters', 'Close']) expect(dialog.getByRole('button', { name })).toHaveClass('h-control-md')
  const rows = dialog.getAllByRole('checkbox', { name: 'Alex' })
  expect(rows[1]).toBeChecked()
  await user.click(rows[0])
  expect(rows[0]).toBeChecked()
  expect(rows[1]).not.toBeChecked()
  expect(onValueChange).toHaveBeenCalledOnce()
  await user.click(dialog.getByRole('button', { name: 'Apply' }))
  expect(onValueChange).toHaveBeenLastCalledWith(records[0])
})

it('shows a name and avatar without a card URL when a visible relation cannot be opened', async () => {
  const user = userEvent.setup()
  const recordHref = vi.fn(props.recordHref)
  const onValueChange = vi.fn()
  const value = { label: 'Taylor', avatar: { initials: 'TA' }, canOpen: false } as const
  const { container, rerender } = render(<RelationControl {...props} recordHref={recordHref} value={value} onValueChange={onValueChange} />)
  expectStaticFrames(container)
  const name = screen.getByText('Taylor')
  expect(name).toBeVisible()
  expect(screen.getByText('TA')).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  expect(name.closest('a,button,[tabindex]')).toBeNull()
  await user.click(name)
  expect(recordHref).not.toHaveBeenCalled()
  expect(onValueChange).not.toHaveBeenCalled()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()

  // An ID by itself does not grant navigation, even if the title matches an option.
  rerender(<RelationControl {...props} recordHref={recordHref} value={{ ...records[0], canOpen: false }}
    onValueChange={onValueChange} />)
  expect(screen.getByText('Alex')).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  expect(recordHref).not.toHaveBeenCalled()
  rerender(<RelationControl {...props} recordHref={recordHref} value={records[0]} onValueChange={onValueChange} />)
  expect(screen.getByRole('link', { name: 'Alex' })).toHaveAttribute('href', '/records/User/a')
})

it.each(['link', 'tag'] as const)('keeps a read-only %s static and allows opening the linked card', presentation => {
  const options = { ...props, presentation, readOnly: true, onValueChange: vi.fn() }
  const { container, rerender } = render(<RelationControl {...options} value={records[0]} />)
  expectStaticFrames(container)
  expect(screen.getByRole('link', { name: 'Alex' })).toHaveAttribute('href', '/records/User/a')
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<RelationControl {...options} value={null} />)
  expectStaticFrames(container)
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
})

it.each(['rows', 'tags'] as const)('keeps read-only %s static without disabling their links', presentation => {
  const { container } = render(<RelationCollection {...props} presentation={presentation} readOnly
    values={records} onValuesChange={vi.fn()} removeLabel="Remove" />)
  expectStaticFrames(container)
  expect(screen.getAllByRole('link').map(link => link.getAttribute('href'))).toEqual(records.map(props.recordHref))
  expect(screen.queryByRole('button')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
})

it('preserves a disabled value outside the candidates and blocks both actions', async () => {
  const user = userEvent.setup()
  const onValueChange = vi.fn()
  render(<RelationControl {...props} value={{ id: 'saved', label: 'Taylor', canOpen: true }} onValueChange={onValueChange} disabled />)
  expect(screen.getByText('Taylor')).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  expect(screen.queryByRole('combobox')).toBeNull()
  for (const name of ['Search', 'Clear']) {
    const button = screen.getByRole('button', { name })
    expect(button).toBeDisabled()
    await user.click(button)
  }
  expect(onValueChange).not.toHaveBeenCalled()
  expect(screen.queryByRole('listbox')).not.toBeInTheDocument()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})
