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

it('keeps read-only branches and navigation within the displayed group of each record', async () => {
  const user = userEvent.setup()
  const visibleOrder = vi.fn()
  const rows = [
    { id: 'outside', parent: 'root', group: 'B' },
    { id: 'nested', parent: 'root', group: 'A' },
    { id: 'root', group: 'A' },
  ]
  render(
    <RecordList readOnly data={rows} rowId={row => row.id} label="Orders" emptyLabel="Empty" onVisibleOrder={visibleOrder}
      grouping={{ key: row => row.group, heading: row => row.group, compare: (a, b) => a.group.localeCompare(b.group),
        expandAllLabel: 'Expand groups', collapseAllLabel: 'Collapse groups' }}
      hierarchy={{ parentId: row => row.parent, toggleLabel: row => 'Toggle ' + row.id,
        expandAllLabel: 'Expand all', collapseAllLabel: 'Collapse all' }}>
      {(row, branch) => <>{branch}{row.id}</>}
    </RecordList>,
  )
  expect(visibleOrder).toHaveBeenLastCalledWith(['root', 'nested', 'outside'])
  expect(screen.getAllByRole('listitem').map(item => item.getAttribute('aria-level'))).toEqual(['1', '2', '1'])
  await user.click(screen.getByRole('button', { name: 'Toggle root · 1' }))
  expect(visibleOrder).toHaveBeenLastCalledWith(['root', 'outside'])
  await user.click(screen.getByRole('button', { name: 'A 2' }))
  expect(visibleOrder).toHaveBeenLastCalledWith(['outside'])
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
})

it('preserves nesting and disclosure when the task tree uses compact indents', async () => {
  const user = userEvent.setup()
  const records = [{ id: 'one' }, { id: 'two', parent: 'one' }, { id: 'three', parent: 'two' }]
  render(
    <RecordList readOnly compactTree data={records} rowId={row => row.id} label="Tasks" emptyLabel="Empty"
      hierarchy={{
        parentId: row => row.parent, toggleLabel: (row, expanded) => (expanded ? 'Collapse ' : 'Expand ') + row.id,
        expandAllLabel: 'Expand all', collapseAllLabel: 'Collapse all',
      }}>
      {(row, branch) => <>{branch}{row.id}</>}
    </RecordList>,
  )
  const levels = () => screen.getAllByRole('listitem').map(item => item.getAttribute('aria-level'))
  expect(levels()).toEqual(['1', '2', '3'])
  await user.click(screen.getByRole('button', { name: 'Collapse one · 1' }))
  expect(levels()).toEqual(['1'])
  await user.click(screen.getByRole('button', { name: 'Expand one · 1' }))
  expect(levels()).toEqual(['1', '2', '3'])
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
