import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { RecordLine } from './RecordLine'
import { RecordTable, type RecordColumns } from './RecordTable'
import records from './Records.stories'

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

it('shares filtered records and confirmed stage edits across all four views', async () => {
  const user = userEvent.setup()
  const Records = records.component
  render(<Records />)
  await user.type(screen.getByRole('textbox'), '2048')
  expect(screen.getAllByRole('row')).toHaveLength(2)
  expect(screen.queryByRole('combobox', { name: 'Группировка' })).not.toBeInTheDocument()
  await user.click(screen.getByRole('tab', { name: 'Список' }))
  const checkbox = screen.getByRole('checkbox')
  await user.click(checkbox)
  expect(checkbox).toBeChecked()
  expect(screen.getByRole('listitem')).toHaveTextContent('2048')
  await user.click(screen.getByRole('tab', { name: 'Галерея' }))
  const card = screen.getByRole('article')
  await user.click(within(card).getByRole('button'))
  const dialog = within(await screen.findByRole('dialog'))
  await user.click(dialog.getByRole('combobox', { name: 'Этап' }))
  await user.click(await screen.findByRole('option', { name: 'Готово' }))
  await user.click(dialog.getByRole('button', { name: 'Применить' }))
  expect(card).toHaveTextContent('Готово')
  await user.click(screen.getByRole('tab', { name: 'Канбан' }))
  const done = screen.getByRole('region', { name: 'Готово' })
  expect(within(done).getByRole('article')).toHaveTextContent('2048')
  await user.click(screen.getByRole('radio', { name: 'English' }))
  await user.click(screen.getByRole('tab', { name: 'List' }))
  expect(screen.getByRole('checkbox')).toBeChecked()
  expect(screen.getByRole('listitem')).toHaveTextContent('Done')
  await user.click(screen.getByRole('tab', { name: 'Table' }))
  expect(screen.getAllByRole('row')[1]).toHaveTextContent('Done')
  await user.click(screen.getByRole('button', { name: 'Clear search' }))
  expect(screen.getAllByRole('row').length).toBeGreaterThan(2)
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
  const { container, rerender } = render(<RecordLine layout="twoLines" {...props} />)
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

  const branch = <button type="button" aria-expanded={false}>Children</button>
  for (const selection of [props.selection, undefined]) {
    rerender(<RecordLine layout="twoLines" {...props} selection={selection} branch={branch} />)
    expect(screen.getByRole('button', { name: 'Children' }).parentElement).toHaveClass('col-start-2', 'h-[1lh]')
  }
  rerender(<RecordLine layout="singleLine" {...props} />)
  expect(container.textContent).toBe('ProduceActiveOwnerHigh')
  rerender(<RecordLine layout="twoLines" title="Produce" onOpen={open} />)
  expect(container.textContent).toBe('Produce')
  expect(container.firstElementChild?.children).toHaveLength(2)
})

it('edits compact tags independently on two-line records and shares new choices across rows', async () => {
  const user = userEvent.setup()
  const Records = records.component
  render(<Records view="list" completion />)
  const rows = screen.getAllByRole('listitem')
  const album = within(rows[0])
  const empty = within(rows[3])
  const add = { name: 'Добавить тег' }
  const remove = { name: 'Убрать тег Печать' }
  expect(album.getByText('Музыка').closest('.tag-frame')).toHaveClass('h-control-2xs')
  await user.click(empty.getByRole('button', add))
  expect(empty.getByRole('combobox', { name: 'Название тега' })).toHaveFocus()
  await user.keyboard('Печать{Enter}')
  expect(empty.getByRole('button', add)).toHaveFocus()
  expect(empty.getByRole('button', remove)).toBeVisible()
  await user.click(album.getByRole('button', add))
  await user.click(await screen.findByRole('option', { name: 'Печать' }))
  await user.click(empty.getByRole('button', remove))
  expect(empty.queryByText('Печать')).not.toBeInTheDocument()
  expect(album.getByRole('button', remove)).toBeVisible()
  expect(album.getByText('Музыка')).toBeVisible()
  expect(album.getByRole('checkbox')).not.toBeChecked()
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
})

it('keeps the completion and priority visible when switching the record line to a single row', async () => {
  const user = userEvent.setup()
  const Records = records.component
  render(<Records view="list" completion />)
  const item = within(screen.getAllByRole('listitem')[0])
  const completion = () => item.getByRole('checkbox', { name: /Завершить Запись альбома/ })
  expect(completion()).not.toBeChecked()
  expect(item.getByText('Музыка')).toBeVisible()
  expect(item.getByText('Высокий')).toBeVisible()
  await user.click(completion())
  expect(item.getByText('Готово')).toBeVisible()
  await user.click(screen.getByRole('combobox', { name: 'Макет строки' }))
  await user.click(await screen.findByRole('option', { name: 'Однострочный' }))
  expect(completion()).toBeChecked()
  expect(item.getByText('Высокий')).toBeVisible()
  expect(item.queryByText('Музыка')).not.toBeInTheDocument()
})
