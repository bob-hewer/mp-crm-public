import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { GalleryCard, galleryColumns } from './RecordCard'
import { RecordLine } from './RecordLine'
import { RecordList } from './RecordList'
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

function orderTable() {
  const user = userEvent.setup()
  const Records = records.component
  render(<Records view="table" />)
  const nav = screen.getByRole('navigation', { name: 'Страницы записей' })
  const pager = within(nav)
  const page = (number: number) => pager.getByRole('button', { name: 'Страница ' + number })
  const previous = pager.getByRole('button', { name: 'Предыдущая страница' })
  const next = pager.getByRole('button', { name: 'Следующая страница' })
  const viewport = screen.getByRole('table').parentElement!
  const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1)
  return { user, nav, pager, page, previous, next, viewport, rows }
}

it('keeps focus on numbered pages and allows jumps to both ends of the order preview', async () => {
  const { user, pager, page, previous, next, viewport, rows } = orderTable()
  expect(page(1)).toHaveAttribute('aria-current', 'page')
  expect(previous).toBeDisabled()
  expect(rows()).toHaveLength(50)
  viewport.scrollTop = 500
  page(2).focus()
  await user.keyboard('{Enter}')
  expect(viewport.scrollTop).toBe(0)
  expect(page(2)).toHaveFocus()
  await user.tab()
  expect(page(3)).toHaveFocus()
  await user.keyboard('{Enter}')
  expect(rows()[0]).toHaveTextContent('10100')
  await user.click(next)
  await user.click(next)
  expect(pager.getAllByText('…')).toHaveLength(2)
  await user.click(previous)
  expect(page(4)).toHaveAttribute('aria-current', 'page')
  await user.click(page(42))
  expect(next).toBeDisabled()
  expect(rows()).toHaveLength(21)
  expect(rows().at(-1)).toHaveTextContent('12070')
  await user.click(page(1))
  expect(rows()[0]).toHaveTextContent('10000')
})

it('restarts on page one after changing the preview size, sort or search', async () => {
  const { user, nav, pager, page, previous, next, viewport, rows } = orderTable()
  await user.click(page(3))
  expect(page(3)).toHaveAttribute('aria-current', 'page')
  viewport.scrollTop = 500
  await user.click(pager.getByRole('combobox', { name: 'Записей на странице' }))
  expect((await screen.findAllByRole('option')).map(item => item.textContent)).toEqual(['25', '50', '100', '200'])
  await user.click(await screen.findByRole('option', { name: '25' }))
  expect(viewport.scrollTop).toBe(0)
  expect(previous).toBeDisabled()
  expect(rows()).toHaveLength(25)
  await user.click(page(83))
  expect(rows()).toHaveLength(21)
  const number = screen.getByRole('button', { name: 'Номер' })
  await user.click(number)
  await user.click(number)
  expect(previous).toBeDisabled()
  expect(rows()[0]).toHaveTextContent('12070')
  await user.click(page(3))
  await user.type(screen.getByRole('textbox'), '100')
  expect(page(1)).toHaveAttribute('aria-current', 'page')
  await user.type(screen.getByRole('textbox'), '01')
  expect(nav).toHaveTextContent('Всего записей 1')
  expect(previous).toBeDisabled()
  expect(next).toBeDisabled()
  expect(rows()).toHaveLength(1)
  expect(rows()[0]).toHaveTextContent('10001')
  await user.type(screen.getByRole('textbox'), '0')
  expect(nav).toHaveTextContent('Всего записей 0')
  expect(next).toBeDisabled()
  expect(previous).toBeDisabled()
})

it('allows ten rows for the smaller table in the combined preview', async () => {
  const user = userEvent.setup()
  const Records = records.component
  render(<Records />)
  const rows = () => within(screen.getByRole('table')).getAllByRole('row').slice(1)
  expect(rows()).toHaveLength(10)
  await user.click(screen.getByRole('button', { name: 'Страница 2' }))
  expect(rows()).toHaveLength(2)
  await user.click(screen.getByRole('combobox', { name: 'Записей на странице' }))
  expect((await screen.findAllByRole('option')).map(item => item.textContent)).toEqual(['10', '25', '50', '100', '200'])
  await user.click(screen.getByRole('option', { name: '25' }))
  expect(rows()).toHaveLength(12)
  expect(screen.getByRole('button', { name: 'Следующая страница' })).toBeDisabled()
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

it('can hide gallery artwork independently and restore it as an avatar', async () => {
  const user = userEvent.setup()
  const Records = records.component
  const { container } = render(<Records view="gallery" />)
  const mode = screen.getByRole('combobox', { name: 'Вид изображения' })
  expect(container.querySelector('[data-image-mode=cover]')).toBeInTheDocument()
  await user.click(mode)
  await user.click(await screen.findByRole('option', { name: 'Без изображения' }))
  expect(container.querySelector('[data-image-mode]')).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Формат обложки' })).not.toBeInTheDocument()
  await user.click(mode)
  await user.click(await screen.findByRole('option', { name: 'Аватар' }))
  expect(container.querySelector('[data-image-mode=avatar]')).toBeInTheDocument()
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
  expect(album.getByRole('combobox', { name: 'Название тега' })).toHaveFocus()
  expect(screen.queryByRole('option', { name: 'Печать' })).not.toBeInTheDocument()
  await user.keyboard('{Escape}')
  expect(album.getByRole('button', add)).toHaveFocus()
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
