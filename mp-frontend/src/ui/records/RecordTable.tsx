import { Button } from '@base-ui/react/button'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  constructCell, createSortedRowModel, functionalUpdate, rowSortingFeature, sortFns, tableFeatures, useTable,
  type SortingState, type TableOptions,
} from '@tanstack/react-table'
import { useMemo, useRef, useState, type ReactNode } from 'react'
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

export type TableFooter = { label: string; cells: ReadonlyMap<string, string> }
export type RowActions<T> = { label: string; render: (row: T, page: T[]) => ReactNode }

export type EditColumns = {
  move: (id: string, target: string, after: boolean) => void
  resize?: (id: string, width: number) => void
  resizeLabel: (id: string) => string
}

function ResizeHandle({ id, size, edit }: { id: string; size: number; edit: EditColumns }) {
  const drag = useRef<{ start: number; width: number }>(undefined)
  const clamp = (width: number) => Math.min(4096, Math.max(40, Math.round(width)))
  return <span role="separator" aria-label={edit.resizeLabel(id)} tabIndex={0} aria-orientation="vertical"
    aria-valuemin={40} aria-valuemax={4096} aria-valuenow={size}
    className="absolute inset-y-0 end-0 w-1.5 cursor-col-resize touch-none hover:bg-record-selection focus-visible:bg-record-selection"
    onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return
      event.preventDefault()
      event.stopPropagation()
      edit.resize?.(id, clamp(size + (event.key === 'ArrowLeft' ? -10 : 10)))
    }}
    onPointerDown={event => {
      if (event.button !== 0) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { start: event.clientX, width: event.currentTarget.closest('th')?.offsetWidth || size }
    }}
    onPointerMove={event => {
      if (drag.current && event.currentTarget.hasPointerCapture(event.pointerId)) {
        edit.resize?.(id, clamp(drag.current.width + event.clientX - drag.current.start))
      }
    }}
    onLostPointerCapture={() => { drag.current = undefined }} />
}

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
  selectRow?: (row: T) => ReactNode
  lineCount?: 1 | 2 | 4
  editColumns?: EditColumns
  rowColor?: (row: T) => string | undefined
  rowActions?: RowActions<T>
  footer?: TableFooter
}

// The scroll viewport owns overflow at narrow widths. Only horizontal rules
// separate rows, so a table can also span a card with its own outside frame.
export function RecordTable<T extends object>({
  label, emptyLabel, data, columns, rowId, alignEnd, virtual, sort, onSortChange, onRowOpen, selectRow, lineCount, editColumns, rowColor, footer, rowActions,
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
  // The command strip stays outside the virtual field projection and its sort keys.
  const actionsWidth = rowActions ? 28 : 0
  const view = useTableWindow(virtual, rows, leaves, groups.length === 1, actionsWidth)
  const drag = useRef<string>(undefined)
  const alignment = (id: string) => alignEnd?.includes(id) ? 'text-end tabular-nums' : 'text-start'
  const columnTracks = view.columns ?? leaves.map((_, i) => i)
  const rowTracks = view.rows ?? rows.map((_, i) => i)
  const pageStart = virtual?.pageOnly ? virtual.offset ?? 0 : 0
  const rowCount = (virtual?.total ?? view.total) + groups.length + Number(!!footer)
  const wrap = lineCount === 4 ? 'line-clamp-4' : lineCount === 2 ? 'line-clamp-2' : undefined

  return (
    <div ref={view.mount} className="w-full min-w-0 overflow-auto bg-surface"
      tabIndex={virtual ? 0 : undefined} style={virtual ? { height: virtual.height } : undefined}
      onBlur={virtual ? () => view.setFocus(undefined) : undefined}>
      <table aria-label={label} aria-rowcount={virtual ? rowCount : undefined}
        aria-colcount={view.width ? leaves.length + Number(!!rowActions) : undefined}
        style={view.totalWidth !== undefined ? { width: view.totalWidth + actionsWidth } : undefined}
        className={`w-full whitespace-nowrap border-y border-record-divider ${textClasses('body', 'sm')} ${view.width ? 'table-fixed' : ''} ${view.fixedWidth ? '' : 'min-w-full'}`}>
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
                const edit = view.width && editColumns
                const size = virtual?.columnLayout?.[column.id]?.width ?? view.width
                return (
                  <th scope="col" key={header.id} colSpan={header.colSpan}
                    style={view.styles?.[slot]}
                    tabIndex={edit && !column.getCanSort() ? 0 : undefined}
                    aria-keyshortcuts={edit ? 'Alt+ArrowLeft Alt+ArrowRight' : undefined}
                    onKeyDown={event => {
                      if (!edit || !event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
                      event.preventDefault()
                      const after = event.key === 'ArrowRight'
                      const target = leaves[slot + (after ? 1 : -1)]
                      if (target) edit.move(column.id, target.id, after)
                    }}
                    draggable={!!edit}
                    onDragStart={event => {
                      if (!edit) return
                      drag.current = column.id
                      event.dataTransfer.effectAllowed = 'move'
                    }}
                    onDragOver={event => { if (drag.current) event.preventDefault() }}
                    onDragEnd={() => { drag.current = undefined }}
                    onDrop={event => {
                      if (!drag.current || !edit) return
                      event.preventDefault()
                      const rect = event.currentTarget.getBoundingClientRect()
                      edit.move(drag.current, column.id, event.clientX > rect.left + rect.width / 2)
                      drag.current = undefined
                    }}
                    onFocus={view.width ? () => view.setFocus({ column: column.id }) : undefined}
                    aria-colindex={view.width ? slot + 1 : undefined}
                    aria-sort={sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined}
                    className={`px-3 py-1 font-semibold ${alignment(column.id)} ${view.width ? 'truncate' : ''} ${view.styles?.[slot]?.position ? 'bg-record-header' : edit ? 'relative' : ''}`}>
                    {!header.isPlaceholder && (column.getCanSort() ? (
                      <Button type="button" onClick={column.getToggleSortingHandler()}
                        className={`inline-flex h-control-sm cursor-pointer items-center gap-gutter-sm hover:text-record-ink ${colorTransition}`}>
                        {content}
                        <Arrow aria-hidden className={`size-icon-xs ${sorted ? 'text-record-sort' : 'opacity-60'}`} />
                      </Button>
                    ) : content)}
                    {!!size && edit && edit.resize && <ResizeHandle id={column.id} size={size} edit={edit} />}
                  </th>
                )
              })}
              {rowActions && <th scope="col" aria-label={rowActions.label} aria-colindex={leaves.length + 1}
                className="sticky right-0 z-2 bg-record-header" style={{ width: actionsWidth }} />}
            </tr>
          ))}
        </thead>
        <tbody>
          {rowTracks.map((slot, position) => {
            if (typeof slot !== 'number') return <tr key={'gap-' + position} aria-hidden style={{ height: slot.gap }} />
            const row = rows[slot - view.offset]
            const cells = view.width ? undefined : row.getAllCells()
            const color = rowColor?.(row.original)
            // Pinned cells inherit the same opaque tint as the full row.
            // Keep the normal hover and focus styles in control of the fill.
            const tint = color && { '--color-record-row': 'color-mix(in srgb, ' + color + ' 12%, var(--color-surface))' }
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
                style={{ height: virtual ? view.height : undefined, ...tint }}
                className={`group/row border-t border-record-divider bg-record-row text-record-ink hover:bg-record-hover/60 focus-within:bg-record-hover/60 ${colorTransition} ${onRowOpen ? 'cursor-pointer' : ''}`}>
                {columnTracks.map((col, index) => {
                  if (typeof col !== 'number') return <td key={'gap-' + index} aria-hidden />
                  const cell = cells?.[col] ?? constructCell(leaves[col], row, table)
                  return (
                    <td key={cell.id} aria-colindex={view.width ? col + 1 : undefined}
                      style={view.styles?.[col]}
                      onFocus={virtual ? () => view.setFocus({ row: row.id, column: cell.column.id }) : undefined}
                      className={`px-3 py-2 ${alignment(cell.column.id)} ${view.width ? 'truncate' : ''} ${view.styles?.[col]?.position ? 'bg-record-row' : ''}`}>
                      {wrap || selectRow && col === 0 ? <div className="flex items-center gap-1">
                        {col === 0 && selectRow?.(row.original)}
                        <div className={wrap ? wrap + ' min-w-0 whitespace-normal wrap-anywhere' : 'min-w-0 truncate'}>
                          <table.FlexRender cell={cell} />
                        </div>
                      </div> : <table.FlexRender cell={cell} />}
                    </td>
                  )
                })}
                {rowActions && <td aria-colindex={leaves.length + 1} className="sticky right-0 z-2 cursor-default bg-record-row text-center"
                  onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
                  onFocus={virtual ? () => view.setFocus({ row: row.id, column: '' }) : undefined}>
                  <span className="inline-flex group-hover/row:opacity-100 focus-within:opacity-100 has-aria-expanded:opacity-100 [@media(hover:hover)]:opacity-0">
                    {rowActions.render(row.original, data)}
                  </span>
                </td>}
              </tr>
            )
          })}
          {!view.total && (
            <tr><td className="p-6 text-center text-muted" colSpan={columnTracks.length + Number(!!rowActions)}>{emptyLabel}</td></tr>
          )}
        </tbody>
        {footer && <tfoot aria-label={footer.label} className="sticky bottom-0 z-10 bg-record-header text-record-header-ink">
          <tr aria-rowindex={virtual ? rowCount : undefined} className="border-t border-record-divider">
            {columnTracks.map((col, index) => {
              if (typeof col !== 'number') return <td key={'gap-' + index} aria-hidden />
              const id = leaves[col].id
              const text = footer.cells.get(id)
              return <td key={id} aria-colindex={view.width ? col + 1 : undefined} title={text} style={view.styles?.[col]}
                className="truncate bg-record-header px-3 py-2 font-semibold tabular-nums">{text}</td>
            })}
            {rowActions && <td aria-colindex={leaves.length + 1} className="sticky right-0 z-2 bg-record-header" />}
          </tr>
        </tfoot>}
      </table>
    </div>
  )
}
