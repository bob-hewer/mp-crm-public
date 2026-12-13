import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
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
