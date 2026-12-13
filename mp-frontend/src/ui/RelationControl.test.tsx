import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { RelationControl } from './RelationControl'
import { defaultAppearance } from './control-appearance'

const labels = {
  clear: 'Clear', search: 'Search', filters: 'Filters', create: 'Create', close: 'Close', apply: 'Apply', empty: 'Empty',
}
const records = [{ id: 'a', label: 'Alex' }, { id: 'b', label: 'Alex' }]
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

it('preserves a disabled value outside the candidates and blocks both actions', async () => {
  const user = userEvent.setup()
  const onValueChange = vi.fn()
  render(<RelationControl {...props} value={{ id: 'saved', label: 'Taylor' }} onValueChange={onValueChange} disabled />)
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
