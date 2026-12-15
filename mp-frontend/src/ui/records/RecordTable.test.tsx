import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { RecordTable, type RecordColumns, type TableWindow } from './RecordTable'
import { bufferedRange } from './table-window'

afterEach(() => vi.restoreAllMocks())

it('keeps row commands outside the data projection and independent from opening or checking the row', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
  const onWindowChange = vi.fn<(range: TableWindow) => void>()
  const open = vi.fn()
  const menu = vi.fn()
  const data = [{ id: 'A', title: 'Order' }]
  render(<RecordTable data={data} rowId={row => row.id}
    label="Orders" emptyLabel="Empty" virtual={{ height: 200, columnWidth: 250,
      columnLayout: { title: { pinned: 'right', width: 140 } }, onWindowChange }}
    columns={[{ accessorKey: 'id', header: 'ID' }, { accessorKey: 'title', header: 'Title' }]}
    onRowOpen={open} selectRow={() => <input type="checkbox" />}
    rowActions={{ label: 'Actions', render: (row, page) => <button onClick={() => menu(row.id, page)}>More</button> }} />)
  expect(screen.getByRole('table')).toHaveAttribute('aria-colcount', '3')
  expect(onWindowChange.mock.calls.at(-1)![0].columnIds).toEqual(['id', 'title'])
  expect(screen.getByText('Order')).toHaveStyle({ right: '28px' })
  fireEvent.click(screen.getByRole('button', { name: 'More' }))
  expect(menu).toHaveBeenCalledWith('A', data)
  expect(open).not.toHaveBeenCalled()
  expect(screen.getByRole('checkbox')).not.toBeChecked()
})

it('keeps keyboard column moves and resize separate from sorting', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
  const move = vi.fn()
  const resize = vi.fn()
  const sort = vi.fn()
  render(<RecordTable data={[{ id: 'A', title: 'Order' }]} rowId={row => row.id}
    label="Orders" emptyLabel="Empty" virtual={{ height: 200, columnWidth: 250 }}
    columns={[{ accessorKey: 'id', header: 'ID' }, { accessorKey: 'title', header: 'Title' }]}
    onSortChange={sort} editColumns={{ move, resize, resizeLabel: key => 'Resize ' + key }} />)
  expect(screen.getByRole('columnheader', { name: /ID/ })).not.toHaveAttribute('draggable', 'true')
  fireEvent.keyDown(screen.getByRole('button', { name: 'ID' }), { key: 'ArrowRight', altKey: true })
  expect(move).toHaveBeenCalledWith('id', 'title', true)
  fireEvent.keyDown(screen.getByRole('separator', { name: 'Resize title' }), { key: 'ArrowLeft' })
  expect(resize).toHaveBeenCalledWith('title', 240)
  expect(sort).not.toHaveBeenCalled()
})

it('allows reordering within a pin group when widths are locked', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
  const move = vi.fn()
  render(<RecordTable data={[{ id: 'A', title: 'Order', total: 3 }]} rowId={row => row.id}
    label="Orders" emptyLabel="Empty" virtual={{ height: 200, columnWidth: 120, columnLayout: { id: { pinned: 'left' } } }}
    columns={[{ accessorKey: 'id', header: 'ID' }, { accessorKey: 'title', header: 'Title' }, { accessorKey: 'total', header: 'Total' }]}
    editColumns={{ move, resizeLabel: key => 'Resize ' + key }} />)
  expect(screen.queryByRole('separator')).toBeNull()
  const title = screen.getByRole('button', { name: 'Title' })
  fireEvent.keyDown(title, { key: 'ArrowLeft', altKey: true })
  expect(move).not.toHaveBeenCalled()
  fireEvent.keyDown(title, { key: 'ArrowRight', altKey: true })
  expect(move).toHaveBeenCalledWith('title', 'total', true)
})

it('projects both pinned edges and variable-width columns while moving the horizontal window', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(480)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
  const onWindowChange = vi.fn<(range: TableWindow) => void>()
  const columns = Array.from({ length: 60 }, (_, i) => ({
    id: 'c' + i, accessorFn: () => 'Value ' + i, header: 'Column ' + i,
  }))
  const columnLayout = { c0: { width: 90, pinned: 'left' }, c1: { width: 80, pinned: 'left' },
    c2: { width: 430 }, c59: { width: 70, pinned: 'right' } } as const
  const footer = { label: 'Totals', cells: new Map([['c0', 'Count 123'], ['c2', 'Sum 931'], ['c59', 'Mean 4']]) }
  render(<RecordTable data={[{ id: 'A' }]} columns={columns} rowId={row => row.id} footer={footer}
    label="Orders" emptyLabel="Empty" virtual={{ height: 200, columnWidth: 100, columnLayout, onWindowChange }} />)
  const grid = screen.getByRole('table')
  expect(grid).toHaveAttribute('aria-rowcount', '3')
  expect(screen.getByRole('rowgroup', { name: 'Totals' })).toContainElement(screen.getByText('Sum 931'))
  expect(screen.getByText('Sum 931')).toHaveStyle({ width: '430px' })
  expect(grid).toHaveStyle({ width: '6270px' })
  expect(screen.getByText('Value 2')).toHaveStyle({ width: '430px' })
  fireEvent.scroll(grid.parentElement!, { target: { scrollLeft: 3200 } })
  expect(screen.queryByText('Value 2')).toBeNull()
  expect(screen.queryByText('Sum 931')).toBeNull()
  expect(screen.getByText('Count 123')).toHaveStyle({ position: 'sticky', left: '0px' })
  expect(screen.getByText('Mean 4')).toHaveStyle({ position: 'sticky', right: '0px' })
  expect(screen.getByText('Value 0')).toHaveStyle({ position: 'sticky', left: '0px' })
  expect(screen.getByText('Value 1')).toHaveStyle({ position: 'sticky', left: '90px' })
  expect(screen.getByText('Value 59')).toHaveStyle({ position: 'sticky', right: '0px' })
  expect(onWindowChange.mock.calls.at(-1)![0].columnIds).toEqual(expect.arrayContaining(['c0', 'c1', 'c29', 'c59']))
})

it('requests more rows in the scroll direction and clamps the range to the active selection', () => {
  const range = { count: 100, overscan: 3, startIndex: 40, endIndex: 50 }
  expect(bufferedRange(range, 'forward')).toEqual({ start: 37, end: 57 })
  expect(bufferedRange(range, 'backward')).toEqual({ start: 34, end: 54 })
  expect(bufferedRange({ ...range, startIndex: 0, endIndex: 98 }, null)).toEqual({ start: 0, end: 100 })
})

it('orders the whole selection through the host without sorting the current page locally', () => {
  const onSortChange = vi.fn()
  const data = [{ id: 'B' }, { id: 'A' }]
  render(<RecordTable data={data} columns={[{ accessorKey: 'id', header: 'ID' }]}
    label="Orders" emptyLabel="Empty" rowId={row => row.id} onSortChange={onSortChange} />)
  const button = screen.getByRole('button')
  fireEvent.click(button)
  expect(onSortChange).toHaveBeenLastCalledWith([{ field: 'id', desc: false }])
  expect(screen.getAllByRole('cell').map(cell => cell.textContent)).toEqual(['B', 'A'])
  fireEvent.click(button)
  expect(onSortChange).toHaveBeenLastCalledWith([{ field: 'id', desc: true }])
})

it('keeps the absolute row and column coordinates while waiting for a distant page', () => {
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200)
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(320)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(40)
  const onWindowChange = vi.fn<(range: TableWindow) => void>()
  const columns: RecordColumns<{ id: string }> = Array.from({ length: 60 }, (_, i) => ({
    id: 'c' + i, accessorFn: row => row.id + '-' + i, header: 'Column ' + i,
  }))
  const table = (offset: number, columnWidth = 160) => (
    <RecordTable data={Array.from({ length: 40 }, (_, i) => ({ id: 'r' + (i + offset) }))}
      columns={columns} rowId={row => row.id} label="Orders" emptyLabel="Empty"
      virtual={{ height: 200, rowHeight: 40, columnWidth, offset, total: 500, onWindowChange }} />
  )
  const { rerender } = render(table(0))
  const grid = screen.getByRole('table')
  expect(grid).toHaveAttribute('aria-rowcount', '501')
  expect(grid).toHaveAttribute('aria-colcount', '60')
  expect(screen.getByText('r0-0')).toBeVisible()
  expect(screen.queryByText('r0-59')).toBeNull()
  expect(screen.queryByText('r39-0')).toBeNull()
  onWindowChange.mockClear()
  fireEvent.scroll(grid.parentElement!, { target: { scrollTop: 4000, scrollLeft: 3200 } })
  expect(screen.queryByText('r0-0')).toBeNull()
  expect(screen.queryByText('Empty')).toBeNull()
  expect(onWindowChange).toHaveBeenCalledTimes(1)
  const frame = onWindowChange.mock.calls.at(-1)![0]
  expect(frame.start).toBeLessThan(100)
  expect(frame.end).toBeGreaterThan(104)
  expect(frame.columnIds).toContain('c20')
  expect(frame.columnIds).not.toContain('c0')
  onWindowChange.mockClear()
  rerender(table(90))
  const cell = screen.getByText('r100-20')
  expect(cell).toHaveAttribute('aria-colindex', '21')
  expect(cell.closest('tr')).toHaveAttribute('aria-rowindex', '102')
  expect(onWindowChange).not.toHaveBeenCalled()

  rerender(table(90, 200))
  expect(screen.getByText('r100-16')).toHaveAttribute('aria-colindex', '17')
  expect(onWindowChange).toHaveBeenCalledTimes(1)
  expect(onWindowChange.mock.calls[0][0].columnIds).toContain('c16')
})

it('keeps selection separate from opening and wraps only when the caller requests a taller row', () => {
  const onRowOpen = vi.fn()
  const check = vi.fn()
  const data = [{ id: 'B' }]
  render(<RecordTable data={data} columns={[{ accessorKey: 'id', header: 'ID' }, { id: 'caption', accessorFn: () => 'Text', header: 'Caption' }]}
    label="Orders" emptyLabel="Empty" rowId={row => row.id} onRowOpen={onRowOpen} lineCount={4}
    selectRow={row => <button onClick={() => check(row.id)}>Choose</button>} />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose' }))
  expect(check).toHaveBeenCalledWith('B')
  expect(onRowOpen).not.toHaveBeenCalled()
  const text = screen.getByText('Text')
  expect(text).toHaveClass('line-clamp-4')
  fireEvent.click(text)
  expect(onRowOpen).toHaveBeenCalledWith(data[0])
})
