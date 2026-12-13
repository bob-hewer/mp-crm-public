import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { RelationControl } from './RelationControl'
import { defaultAppearance } from './control-appearance'

const labels = {
  clear: 'Clear', search: 'Search', filters: 'Filters', create: 'Create', close: 'Close', apply: 'Apply', empty: 'Empty',
}
const records = [{ id: 'a', label: 'Alex', canOpen: true }, { id: 'b', label: 'Alex', canOpen: true }]
const props = {
  appearance: defaultAppearance, label: 'Owner', labels, records,
  recordHref: (record: typeof records[number]) => '/records/User/' + record.id,
}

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
  const { rerender } = render(<RelationControl {...props} recordHref={recordHref} value={value} onValueChange={onValueChange} />)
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

it('keeps a readable card link when the relation itself is read-only and never opens a picker', () => {
  const { rerender } = render(<RelationControl {...props} value={records[0]} onValueChange={vi.fn()} readOnly />)
  expect(screen.getByRole('link', { name: 'Alex' })).toHaveAttribute('href', '/records/User/a')
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<RelationControl {...props} value={null} onValueChange={vi.fn()} readOnly />)
  expect(screen.queryByRole('link')).toBeNull()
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
