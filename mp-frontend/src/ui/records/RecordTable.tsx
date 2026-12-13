import { Button } from '@base-ui/react/button'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  createSortedRowModel, rowSortingFeature, sortFn_text, tableFeatures, useTable, type TableOptions,
} from '@tanstack/react-table'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'
import { splitWheelAxes } from '../wheel-scroll'

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns: { text: sortFn_text },
})

export type RecordColumns<T extends object> = TableOptions<typeof features, T>['columns']

type TableProps<T extends object> = {
  label: string
  emptyLabel: string
  data: T[]
  columns: RecordColumns<T>
  rowId: (record: T) => string
  alignEnd?: readonly string[]
}

// The scroll viewport owns overflow at narrow widths. Only horizontal rules
// separate rows, so a table can also span a card with its own outside frame.
export function RecordTable<T extends object>({ label, emptyLabel, data, columns, rowId, alignEnd }: TableProps<T>) {
  const table = useTable({ features, columns, data, getRowId: rowId, enableMultiSort: false, sortDescFirst: false })
  const rows = table.getRowModel().rows
  const alignment = (id: string) => alignEnd?.includes(id) ? 'text-end tabular-nums' : 'text-start'

  return (
    <div ref={splitWheelAxes} className="w-full min-w-0 overflow-auto bg-surface">
      <table aria-label={label} className={`w-full whitespace-nowrap border-y border-record-divider ${textClasses('body', 'sm')}`}>
        <thead className="bg-record-header/60 text-record-header-ink">
          {table.getHeaderGroups().map(group => (
            <tr key={group.id}>
              {group.headers.map(header => {
                const { column } = header
                const sorted = column.getIsSorted()
                const Arrow = sorted === 'asc' ? IconArrowUp : sorted === 'desc' ? IconArrowDown : IconArrowsSort
                const content = <table.FlexRender header={header} />
                return (
                  <th scope="col" key={header.id} colSpan={header.colSpan}
                    aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
                    className={`px-3 py-1 font-semibold ${alignment(column.id)}`}>
                    {!header.isPlaceholder && (column.getCanSort() ? (
                      <Button type="button" onClick={column.getToggleSortingHandler()}
                        className={`inline-flex h-control-sm cursor-pointer items-center gap-gutter-sm hover:text-record-ink ${colorTransition}`}>
                        {content}
                        <Arrow aria-hidden className={`size-icon-xs ${sorted ? 'text-record-sort' : 'opacity-60'}`} />
                      </Button>
                    ) : content)}
                  </th>
                )
              })}
            </tr>
          ))}
        </thead>
        <tbody>
          {rows.map(row => (
            <tr key={row.id} className={`border-t border-record-divider bg-record-row text-record-ink hover:bg-record-hover/60 focus-within:bg-record-hover/60 ${colorTransition}`}>
              {row.getAllCells().map(cell => (
                <td key={cell.id} className={`px-3 py-2 ${alignment(cell.column.id)}`}>
                  <table.FlexRender cell={cell} />
                </td>
              ))}
            </tr>
          ))}
          {!rows.length && (
            <tr><td className="p-6 text-center text-muted" colSpan={table.getAllLeafColumns().length}>{emptyLabel}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
