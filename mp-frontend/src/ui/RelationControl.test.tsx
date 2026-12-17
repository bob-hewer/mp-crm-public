import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { RelationCollection, RelationControl } from './RelationControl'
import { RelationSamples } from './RelationSamples'
import { defaultAppearance } from './control-appearance'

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

it('keeps link and create distinct in the single heading of a related table', async () => {
  const user = userEvent.setup()
  render(<RelationSamples table locale="en" dark={false} showTypes={false} disabled={false} t={key => key} />)
  const heading = screen.getByRole('heading', { name: 'relation_many 2' })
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
  await user.click(table.getByRole('button', { name: 'unlink artist' }))
  expect(table.queryByText('artist')).toBeNull()
  expect(table.getByText('New member')).toBeVisible()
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
