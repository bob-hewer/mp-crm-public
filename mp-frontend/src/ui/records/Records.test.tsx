import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { GalleryCard, galleryColumns } from './RecordCard'
import { RecordLine } from './RecordLine'
import { RecordList } from './RecordList'
import { RecordTable, type RecordColumns } from './RecordTable'

it('sorts raw numbers instead of formatted cell text and keeps an empty table usable', async () => {
  const user = userEvent.setup()
  const data = [{ id: 'a', amount: 20 }, { id: 'b', amount: 100 }, { id: 'c', amount: 5 }]
  const columns: RecordColumns<typeof data[number]> = [
    { accessorKey: 'amount', header: 'Amount', cell: ({ row }) => '$' + row.original.amount },
  ]
  const table = (values: typeof data) => (
    <RecordTable data={values} columns={columns} rowId={row => row.id} label="Orders" emptyLabel="No results" />
  )
  const { rerender } = render(table(data))
  const header = screen.getByRole('columnheader')
  const sort = screen.getByRole('button', { name: 'Amount' })
  const amounts = () => screen.getAllByRole('cell').map(cell => cell.textContent)
  await user.click(sort)
  expect(header).toHaveAttribute('aria-sort', 'ascending')
  expect(amounts()).toEqual(['$5', '$20', '$100'])
  await user.keyboard('{Enter}')
  expect(header).toHaveAttribute('aria-sort', 'descending')
  expect(amounts()).toEqual(['$100', '$20', '$5'])
  rerender(table([]))
  expect(screen.getByRole('cell')).toHaveTextContent('No results')
  expect(screen.getByRole('table', { name: 'Orders' })).toHaveClass('w-full', 'border-y')
})

it('uses the same gallery tracks on both sides of docking and fills both widths', () => {
  for (const [full, dock, wide, narrow] of [
    [1943, 650, 6, 4], [1440, 730, 4, 2], [2200, 970, 7, 4],
    [1810, 650, 6, 4], [1450, 650, 5, 3], [1180, 650, 4, 2],
  ]) {
    const closed = galleryColumns(full, { width: dock, open: false })
    const opened = galleryColumns(full - dock, { width: dock, open: true })
    expect(closed.columns).toBe(wide)
    expect(opened.columns).toBe(narrow)
    expect(closed.width).toBe(opened.width)
    for (const [layout, area] of [[closed, full], [opened, full - dock]] as const) {
      expect(layout.columns * layout.width + (layout.columns - 1) * layout.gap).toBeCloseTo(area)
      expect(layout.gap).toBeGreaterThanOrEqual(10)
      expect(layout.gap).toBeLessThan(50)
    }
  }
  expect(galleryColumns(238, { width: 650, open: true })).toMatchObject({ columns: 1, width: 238 })
})

it('omits empty image and field areas while keeping the gallery title operable', async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  const props = { title: 'Order', onOpen: open, fields: [] }
  const { container, rerender } = render(<GalleryCard {...props} mode="cover" image={undefined} />)
  expect(container.querySelector('[data-image-mode]')).toBeNull()
  expect(container.querySelector('dl')).toBeNull()
  rerender(<GalleryCard {...props} mode="avatar" image={undefined} />)
  expect(container.querySelector('[data-image-mode]')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Order' }))
  expect(open).toHaveBeenCalledOnce()
})

it('keeps two fields per record line in reading order and separates completion from selection', async () => {
  const user = userEvent.setup()
  const open = vi.fn()
  const select = vi.fn()
  const complete = vi.fn()
  const props = {
    title: 'Produce', status: 'Active', tags: 'Studio', onOpen: open,
    topRight: ['High', 'Owner', 'Extra'], bottomRight: ['Tuesday', 'Client', 'Extra'],
    selection: { dark: false, label: 'Select', checked: true, onChange: select },
    completion: { dark: false, label: 'Complete', checked: false, onChange: complete },
  }
  const { container, rerender } = render(
    <RecordList readOnly label="Orders" data={[props]} rowId={row => row.title} emptyLabel="Empty" onRowOpen={open}>
      {row => <RecordLine layout="twoLines" {...row} />}
    </RecordList>,
  )
  expect(container).toHaveTextContent('ProduceActiveOwnerHighStudioClientTuesday')
  expect(container).not.toHaveTextContent('Extra')
  await user.click(screen.getByRole('checkbox', { name: 'Complete' }))
  expect(complete.mock.calls[0][0]).toBe(true)
  expect(select).not.toHaveBeenCalled()
  await user.click(screen.getByRole('checkbox', { name: 'Select' }))
  expect(select.mock.calls[0][0]).toBe(false)
  expect(open).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Produce' }))
  expect(open).toHaveBeenCalledOnce()
  await user.click(screen.getByText('Tuesday'))
  expect(open).toHaveBeenCalledTimes(2)
  expect(open).toHaveBeenLastCalledWith(props)

  const branch = <button type="button" aria-expanded={false}>Children</button>
  for (const selection of [props.selection, undefined]) {
    rerender(<RecordLine layout="twoLines" {...props} selection={selection} branch={branch} />)
    expect(screen.getByRole('button', { name: 'Children' }).parentElement).toHaveClass('col-span-2', 'h-[1lh]')
  }
  rerender(<RecordLine layout="singleLine" {...props} />)
  expect(container.textContent).toBe('ProduceActiveOwnerHigh')
  rerender(<RecordLine layout="twoLines" title="Produce" onOpen={open} />)
  expect(container.textContent).toBe('Produce')
  expect(container.firstElementChild?.children).toHaveLength(2)
})
