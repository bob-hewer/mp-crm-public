import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { RecordList } from './RecordList'
import { moveVisibleRecord } from './SortableRecords'

it('groups on stable keys, recomputes visible subtotals and preserves collapse across label changes', async () => {
  const user = userEvent.setup()
  const visibleOrder = vi.fn()
  const records = [
    { id: 'a', team: 'North', key: '1', total: 15 },
    { id: 'b', team: 'South', key: '2', total: 25 },
    { id: 'c', team: 'North', key: '1', total: 5 },
  ]
  const grouped = (data: typeof records) => (
    <RecordList data={data} rowId={row => row.id} label="Orders" emptyLabel="Empty"
      moveLabel={row => 'Move ' + row.id} onReorder={vi.fn()} onVisibleOrder={visibleOrder}
      grouping={{
        key: row => row.key, compare: (a, b) => a.team.localeCompare(b.team), heading: row => <strong>{row.team}</strong>,
        summary: rows => '$' + rows.reduce((sum, row) => sum + row.total, 0),
        collapseAllLabel: 'Collapse', expandAllLabel: 'Expand', onMove: vi.fn(),
      }}>
      {row => <>{row.team} {row.total}</>}
    </RecordList>
  )
  const { rerender } = render(grouped(records))
  expect(visibleOrder).toHaveBeenLastCalledWith(['a', 'c', 'b'])
  const north = within(screen.getByRole('region', { name: 'North' }))
  expect(north.getByRole('button', { expanded: true })).toHaveAccessibleName('North 2 $20')
  expect(north.getAllByRole('listitem').map(item => item.textContent)).toEqual(['North 15', 'North 5'])
  await user.click(screen.getByRole('button', { name: 'Collapse' }))
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  expect(visibleOrder).toHaveBeenLastCalledWith([])
  await user.click(screen.getByRole('button', { name: 'Expand' }))
  await user.click(north.getByRole('button', { expanded: true }))
  expect(visibleOrder).toHaveBeenLastCalledWith(['b'])
  rerender(grouped(records.slice(0, 2).map(row => ({ ...row, team: row.team === 'North' ? 'Nord' : row.team }))))
  expect(screen.getByRole('button', { expanded: false })).toHaveAccessibleName('Nord 1 $15')
  rerender(grouped([]))
  expect(screen.getByRole('status')).toHaveTextContent('Empty')
})

it('moves relative to a visible neighbour without disturbing filtered records', () => {
  const all = ['a', 'hidden1', 'b', 'hidden2', 'c']
  const visible = ['a', 'b', 'c']
  const move = (id: string, index: number, peers = visible) => moveVisibleRecord(all, id, peers, index, item => item)
  expect(move('c', 0)).toEqual(['c', 'a', 'hidden1', 'b', 'hidden2'])
  expect(move('a', 1)).toEqual(['hidden1', 'b', 'hidden2', 'a', 'c'])
  expect(move('b', 2)).toEqual(['a', 'hidden1', 'hidden2', 'c', 'b'])
  expect(move('b', 1)).toBe(all)
  expect(move('b', 0, [])).toBe(all)
  expect(move('b', 0, ['removed'])).toBe(all)
  expect(move('removed', 0)).toBe(all)
})
