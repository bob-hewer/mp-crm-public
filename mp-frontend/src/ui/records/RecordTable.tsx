import { Button } from '@base-ui/react/button'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  constructCell, createSortedRowModel, functionalUpdate, rowSortingFeature, sortFns, tableFeatures, useTable,
  type SortingState, type TableOptions,
} from '@tanstack/react-table'
import { useMemo, useState } from 'react'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'
import { useTableWindow, type VirtualTable } from './table-window'

export type { VirtualTable, TableWindow } from './table-window'

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
})

export type RecordColumns<T extends object> = TableOptions<typeof features, T>['columns']

type TableProps<T extends object> = {
  label: string
  emptyLabel: string
  data: T[]
  columns: RecordColumns<T>
  rowId: (record: T) => string
  alignEnd?: readonly string[]
  virtual?: VirtualTable
  /** Pass the host's current order when it can change outside the table. */
  sort?: readonly { field: string; desc: boolean }[]
  /** Host ordering applies to the whole selection, never just the mounted page. */
  onSortChange?: (sort: { field: string; desc: boolean }[]) => void
  onRowOpen?: (row: T) => void
}

// The scroll viewport owns overflow at narrow widths. Only horizontal rules
// separate rows, so a table can also span a card with its own outside frame.
export function RecordTable<T extends object>({
  label, emptyLabel, data, columns, rowId, alignEnd, virtual, sort, onSortChange, onRowOpen,
}: TableProps<T>) {
  const [localSort, setSorting] = useState<SortingState>([])
  const sorting = useMemo(() => sort?.map(({ field, desc }) => ({ id: field, desc })) ?? localSort, [sort, localSort])
  const table = useTable({
    features, columns, data, getRowId: rowId, enableMultiSort: false, sortDescFirst: false,
    manualSorting: !!onSortChange, state: { sorting },
    onSortingChange: update => {
      const next = functionalUpdate(update, sorting)
      if (!sort) setSorting(next)
      if (virtual && view.viewport.current) view.viewport.current.scrollTop = 0
      onSortChange?.(next.map(({ id, desc }) => ({ field: id, desc })))
    },
  })
  const rows = table.getRowModel().rows
  const leaves = table.getAllLeafColumns()
  const groups = table.getHeaderGroups()
  const view = useTableWindow(virtual, rows, leaves, groups.length === 1)
  const alignment = (id: string) => alignEnd?.includes(id) ? 'text-end tabular-nums' : 'text-start'
  const columnTracks = view.columns ?? leaves.map((_, i) => i)
  const rowTracks = view.rows ?? rows.map((_, i) => i)
  const pageStart = virtual?.pageOnly ? virtual.offset ?? 0 : 0

  return (
    <div ref={view.mount} className="w-full min-w-0 overflow-auto bg-surface"
      tabIndex={virtual ? 0 : undefined} style={virtual ? { height: virtual.height } : undefined}
      onBlur={virtual ? () => view.setFocus(undefined) : undefined}>
      <table aria-label={label} aria-rowcount={virtual ? (virtual.total ?? view.total) + groups.length : undefined}
        aria-colcount={view.width ? leaves.length : undefined}
        style={view.width ? { width: view.width * leaves.length } : undefined}
        className={`w-full whitespace-nowrap border-y border-record-divider ${textClasses('body', 'sm')} ${view.width ? 'min-w-full table-fixed' : ''}`}>
        <thead ref={virtual ? view.header : undefined}
          className={`text-record-header-ink ${virtual ? 'sticky top-0 z-10 bg-record-header' : 'bg-record-header/60'}`}>
          {groups.map(group => (
            <tr key={group.id}>
              {(view.columns ?? group.headers.map((_, i) => i)).map((slot, position) => {
                if (typeof slot !== 'number') return <th key={'gap-' + position} aria-hidden style={{ width: slot.gap }} />
                const header = group.headers[slot]
                const { column } = header
                const sorted = column.getIsSorted()
                const Arrow = sorted === 'asc' ? IconArrowUp : sorted === 'desc' ? IconArrowDown : IconArrowsSort
                const content = <table.FlexRender header={header} />
                return (
                  <th scope="col" key={header.id} colSpan={header.colSpan}
                    onFocus={view.width ? () => view.setFocus({ column: column.id }) : undefined}
                    aria-colindex={view.width ? slot + 1 : undefined}
                    aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
                    className={`px-3 py-1 font-semibold ${alignment(column.id)} ${view.width ? 'truncate' : ''}`}>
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
          {rowTracks.map((slot, position) => {
            if (typeof slot !== 'number') return <tr key={'gap-' + position} aria-hidden style={{ height: slot.gap }} />
            const row = rows[slot - view.offset]
            const cells = view.width ? undefined : row.getAllCells()
            return (
              <tr key={row.id} ref={virtual ? view.measure : undefined} data-index={virtual ? slot : undefined}
                aria-rowindex={virtual ? pageStart + slot + groups.length + 1 : undefined}
                tabIndex={onRowOpen ? 0 : undefined} aria-keyshortcuts={onRowOpen ? 'Enter' : undefined}
                onKeyDown={onRowOpen && (event => {
                  if (event.key === 'Enter' && event.target === event.currentTarget) onRowOpen(row.original)
                })}
                onClick={onRowOpen && (event => {
                  if (event.defaultPrevented || !(event.target instanceof Element) ||
                    event.target.closest('a,button,input,textarea,select,[role=button],[contenteditable=true]')) return
                  onRowOpen(row.original)
                })}
                style={virtual ? { height: view.height } : undefined}
                className={`border-t border-record-divider bg-record-row text-record-ink hover:bg-record-hover/60 focus-within:bg-record-hover/60 ${colorTransition} ${onRowOpen ? 'cursor-pointer' : ''}`}>
                {columnTracks.map((col, index) => {
                  if (typeof col !== 'number') return <td key={'gap-' + index} aria-hidden />
                  const cell = cells?.[col] ?? constructCell(leaves[col], row, table)
                  return (
                    <td key={cell.id} aria-colindex={view.width ? col + 1 : undefined}
                      onFocus={virtual ? () => view.setFocus({ row: row.id, column: cell.column.id }) : undefined}
                      className={`px-3 py-2 ${alignment(cell.column.id)} ${view.width ? 'truncate' : ''}`}>
                      <table.FlexRender cell={cell} />
                    </td>
                  )
                })}
              </tr>
            )
          })}
          {!view.total && (
            <tr><td className="p-6 text-center text-muted" colSpan={columnTracks.length}>{emptyLabel}</td></tr>
          )}
        </tbody>
      </table>
    </div>
  )
}
