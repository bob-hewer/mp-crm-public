import { Button } from '@base-ui/react/button'
import { DragDropProvider, DragOverlay, PointerSensor } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { setupI18n } from '@lingui/core'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  constructCell, createSortedRowModel, functionalUpdate, rowSortingFeature, sortFns, tableFeatures, useTable,
  type SortingState, type TableOptions,
} from '@tanstack/react-table'
import { useId, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import en from '../../../resources/i18n/en/fields.json'
import ru from '../../../resources/i18n/ru/fields.json'
import { useFieldPresentation } from '../field-presentation'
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

const columnSensors = [PointerSensor.configure({
  preventActivation(event, source) {
    if (event.target instanceof Element) {
      if (event.target.closest('[role=separator]')) return true
      if (event.target.closest('[data-sort-column]')) return false
    }
    return PointerSensor.defaults.preventActivation?.(event, source) ?? false
  },
})]

// The same header owns the sensor and its independent resize separator.
function ColumnHeader({ id, size, edit, index, children, ...header }: ComponentProps<'th'> & {
  id: string; size: number; edit: EditColumns; index: number
}) {
  const column = useSortable({ id, index, transition: null })
  const drag = useRef<{ start: number; width: number }>(undefined)
  const clamp = (width: number) => Math.min(4096, Math.max(40, Math.round(width)))
  const separator = edit.resize && <span role="separator" aria-label={edit.resizeLabel(id)} tabIndex={0} aria-orientation="vertical"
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
  return <th {...header} ref={column.ref} role="columnheader" tabIndex={header.tabIndex ?? -1}>
    {children}
    {separator}
  </th>
}

type ColumnDrag = {
  source: HTMLTableCellElement; id: string; start: number; scroll: number; x: number; y: number
}
type Preview = { from: number; to: number; width: number }

function restoreHeaderFocus(element: Element | null) {
  if (!(element instanceof HTMLElement)) return
  requestAnimationFrame(() => {
    if (element.isConnected && element.ownerDocument.activeElement === element.ownerDocument.body) {
      element.focus({ preventScroll: true })
    }
  })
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
  renderCell?: (row: T, column: string, value: ReactNode) => ReactNode
  lineCount?: 1 | 2 | 4
  editColumns?: EditColumns
  rowColor?: (row: T) => string | undefined
  rowActions?: RowActions<T>
  footer?: TableFooter
}

// The scroll viewport owns overflow at narrow widths. Only horizontal rules
// separate rows, so a table can also span a card with its own outside frame.
export function RecordTable<T extends object>({
  label, emptyLabel, data, columns, rowId, alignEnd, virtual, sort, onSortChange, onRowOpen, selectRow, renderCell, lineCount, editColumns, rowColor, footer, rowActions,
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
  const hint = useId()
  const { locale } = useFieldPresentation()
  const labels = useMemo(() => setupI18n({ locale: locale === 'en' ? 'en' : 'ru', messages: { en, ru } }), [locale])
  const gesture = useRef<ColumnDrag>(undefined)
  const [preview, show] = useState<Preview>()
  const pin = (id: string) => virtual?.columnLayout?.[id]?.pinned
  const editable = view.width && editColumns

  // Read layout coordinates, independent of the translated preview. Keep the
  // virtual projection stable until the host commits one move on release.
  function track(drag: ColumnDrag, x: number, y: number): Preview | undefined {
    const viewport = view.viewport.current
    const { source, id } = drag
    if (!viewport || !source.isConnected) return
    drag.x = x
    drag.y = y
    const from = Number(source.getAttribute('aria-colindex')) - 1
    if (leaves[from]?.id !== id) return
    const bounds = viewport.getBoundingClientRect()
    const width = source.offsetWidth
    const start = source.offsetLeft
    const delta = x - drag.start + (view.styles?.[from]?.position ? 0 : viewport.scrollLeft - drag.scroll)
    const offset = Math.max(-start, Math.min(delta, source.parentElement!.offsetWidth - start - width))
    const center = start + width / 2 + offset
    let to = from
    if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
      for (const cell of source.parentElement!.querySelectorAll<HTMLTableCellElement>('th[aria-colindex]')) {
        const index = Number(cell.getAttribute('aria-colindex')) - 1
        if (!leaves[index] || pin(id) !== pin(leaves[index].id)) continue
        const midpoint = cell.offsetLeft + cell.offsetWidth / 2
        if (index > from && center >= midpoint) to = Math.max(to, index)
        if (index < from && center <= midpoint) to = Math.min(to, index)
      }
    }
    // Pointer moves only change one CSS property. Re-render the table when
    // an adjacent column changes slot, never for every pointer coordinate.
    viewport.style.setProperty('--column-offset', offset + 'px')
    show(previous => previous?.from === from && previous.to === to && previous.width === width ? previous : { from, to, width })
    return { from, to, width }
  }

  function cellStyle(index: number): CSSProperties | undefined {
    const style = view.styles?.[index]
    if (!preview) return style
    const { from, to, width } = preview
    if (index === from) return { ...style, position: style?.position ?? 'relative', zIndex: 2,
      transform: 'translateX(var(--column-offset, 0px))' }
    if (index < Math.min(from, to) || index > Math.max(from, to)) return style
    return { ...style, transform: 'translateX(' + (from < to ? -width : width) + 'px)' }
  }
  const alignment = (id: string) => alignEnd?.includes(id) ? 'text-end tabular-nums' : 'text-start'
  const columnTracks = view.columns ?? leaves.map((_, i) => i)
  const rowTracks = view.rows ?? rows.map((_, i) => i)
  const pageStart = virtual?.pageOnly ? virtual.offset ?? 0 : 0
  const rowCount = (virtual?.total ?? view.total) + groups.length + Number(!!footer)
  const wrap = lineCount === 4 ? 'line-clamp-4' : lineCount === 2 ? 'line-clamp-2' : undefined

  const content = (
    <div ref={view.mount} className="w-full min-w-0 overflow-auto bg-surface"
      tabIndex={virtual ? 0 : undefined} style={virtual ? { height: virtual.height } : undefined}
      onScroll={editable ? () => {
        const current = gesture.current
        if (current) track(current, current.x, current.y)
      } : undefined}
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
                const props: ComponentProps<'th'> = {
                  scope: 'col', colSpan: header.colSpan, style: cellStyle(slot),
                  onFocus: view.width ? () => view.setFocus({ column: column.id }) : undefined,
                  'aria-colindex': view.width ? slot + 1 : undefined,
                  'aria-sort': sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined,
                  className: `px-3 py-1 font-semibold ${alignment(column.id)} ${view.width ? 'truncate' : ''} ${view.styles?.[slot]?.position || preview?.from === slot ? 'bg-record-header' : editable ? 'relative' : ''}`,
                }
                const title = !header.isPlaceholder && (column.getCanSort() ?
                  <Button type="button" data-sort-column="" onClick={column.getToggleSortingHandler()}
                    className={`inline-flex h-control-sm cursor-pointer items-center gap-gutter-sm hover:text-record-ink ${colorTransition}`}>
                    {content}
                    <Arrow aria-hidden className={`size-icon-xs ${sorted ? 'text-record-sort' : 'opacity-60'}`} />
                  </Button> : content)
                if (!editable || !view.width) return <th key={header.id} {...props}>{title}</th>
                return <ColumnHeader key={header.id} {...props} id={column.id} edit={editable} index={slot}
                  size={virtual?.columnLayout?.[column.id]?.width ?? view.width}
                  tabIndex={column.getCanSort() ? -1 : 0} aria-roledescription={labels._('columnHeading')} aria-describedby={hint}
                  aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" onKeyDown={event => {
                    if (!event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
                    event.preventDefault()
                    const after = event.key === 'ArrowRight'
                    const target = leaves[slot + (after ? 1 : -1)]
                    if (!target || pin(target.id) !== pin(column.id)) return
                    editable.move(column.id, target.id, after)
                    restoreHeaderFocus(event.target instanceof Element ? event.target : null)
                  }}>{title}</ColumnHeader>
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
                  const value = <table.FlexRender cell={cell} />
                  const content = renderCell ? renderCell(row.original, cell.column.id, value) : value
                  return (
                    <td key={cell.id} aria-colindex={view.width ? col + 1 : undefined}
                      style={cellStyle(col)}
                      onFocus={virtual ? () => view.setFocus({ row: row.id, column: cell.column.id }) : undefined}
                      className={`px-3 py-2 ${alignment(cell.column.id)} ${view.width ? 'truncate' : ''} ${view.styles?.[col]?.position || preview?.from === col ? 'bg-record-row' : ''}`}>
                      {wrap || selectRow && col === 0 ? <div className="flex items-center gap-1">
                        {col === 0 && selectRow?.(row.original)}
                        <div className={wrap ? wrap + ' min-w-0 whitespace-normal wrap-anywhere' : 'min-w-0 truncate'}>
                          {content}
                        </div>
                      </div> : content}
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
              return <td key={id} aria-colindex={view.width ? col + 1 : undefined} title={text} style={cellStyle(col)}
                className="truncate bg-record-header px-3 py-2 font-semibold tabular-nums">{text}</td>
            })}
            {rowActions && <td aria-colindex={leaves.length + 1} className="sticky right-0 z-2 bg-record-header" />}
          </tr>
        </tfoot>}
      </table>
      {editable && <span hidden id={hint}>{labels._('columnMoveHint')}</span>}
    </div>
  )
  if (!editable) return content
  return <DragDropProvider sensors={columnSensors} onCollision={event => event.preventDefault()} onDragOver={event => event.preventDefault()}
    onDragStart={({ operation: { source, activatorEvent } }) => {
      const viewport = view.viewport.current
      if (!viewport || !(source?.element instanceof HTMLTableCellElement) || !(activatorEvent instanceof PointerEvent)) return
      const id = String(source.id)
      view.setFocus({ column: id })
      gesture.current = { source: source.element, id, start: activatorEvent.clientX, scroll: viewport.scrollLeft,
        x: activatorEvent.clientX, y: activatorEvent.clientY }
    }}
    onDragMove={({ to }) => {
      if (gesture.current && to) track(gesture.current, to.x, to.y)
    }}
    onDragEnd={({ canceled, nativeEvent }) => {
      const current = gesture.current
      if (!current) return
      const slot = !canceled && nativeEvent instanceof PointerEvent ? track(current, nativeEvent.clientX, nativeEvent.clientY) : undefined
      gesture.current = undefined
      show(undefined)
      view.viewport.current?.style.removeProperty('--column-offset')
      if (slot && slot.from !== slot.to) editable.move(current.id, leaves[slot.to].id, slot.to > slot.from)
      restoreHeaderFocus(current.source.querySelector('[data-sort-column]') ?? current.source)
    }}>
    {content}
    {/* Keep the real header in its table. The cells render the entire column preview. */}
    <DragOverlay dropAnimation={null}>{null}</DragOverlay>
  </DragDropProvider>
}
