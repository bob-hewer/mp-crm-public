import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { RecordTable, type RecordColumns } from './RecordTable'

it('groups on stable keys, recomputes visible subtotals and preserves grouped labels during a sort', async () => {
  const user = userEvent.setup()
  const records = [
    { id: 'a', team: 'North', key: 1, total: 15 },
    { id: 'b', team: 'South', key: 2, total: 25 },
    { id: 'c', team: 'North', key: 1, total: 5 },
  ]
  type Item = typeof records[number]
  const columns: RecordColumns<Item> = [
    { accessorKey: 'total', header: 'Total' },
    { accessorKey: 'team', header: 'Team', getGroupingValue: row => row.key },
  ]
  const grouped = (data: Item[]) => (
    <RecordTable data={data} columns={columns} rowId={row => row.id} label="Orders" emptyLabel="Empty"
      grouping={{
        column: 'team', heading: row => <strong>{row.team}</strong>,
        summary: rows => '$' + rows.reduce((sum, row) => sum + row.total, 0),
        collapseAllLabel: 'Collapse', expandAllLabel: 'Expand', onMove: vi.fn(), moveLabel: row => 'Move ' + row.id,
      }} />
  )
  const { rerender } = render(grouped(records))
  const north = within(screen.getByRole('rowgroup', { name: 'North' }))
  expect(north.getByRole('rowheader')).toHaveAccessibleName('North 2 $20')
  expect(north.getAllByRole('cell', { name: 'North' })).toHaveLength(2)
  await user.click(screen.getByRole('button', { name: 'Total' }))
  expect(north.getAllByRole('cell').map(cell => cell.textContent)).toEqual(['', '5', 'North', '', '15', 'North'])
  await user.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(screen.queryAllByRole('cell')).toHaveLength(0)
  await user.click(screen.getByRole('button', { name: 'Expand' }))
  await user.click(north.getByRole('button', { expanded: true }))
  rerender(grouped(records.slice(0, 2).map(row => ({ ...row, team: row.team === 'North' ? 'Nord' : row.team }))))
  expect(screen.getByRole('button', { expanded: false })).toHaveAccessibleName('Nord 1 $15')
  rerender(grouped([]))
  expect(screen.getByRole('cell')).toHaveTextContent('Empty')
})
