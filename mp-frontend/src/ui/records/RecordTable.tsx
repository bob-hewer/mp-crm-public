import { Button } from '@base-ui/react/button'
import { DragDropProvider, DragOverlay, PointerSensor } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { setupI18n } from '@lingui/core'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  constructCell, createSortedRowModel, functionalUpdate, rowSortingFeature, sortFns, tableFeatures, useTable,
  type SortingState, type TableOptions,
} from '@tanstack/react-table'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import en from '../../../resources/i18n/en/fields.json'
import ru from '../../../resources/i18n/ru/fields.json'
import { useFieldPresentation } from '../field-presentation'
import { colorTransition } from '../button-preview'
import { textClasses } from '../typography'
import { compactPageSize, TablePagination, tablePageSize, type Pagination } from './TablePagination'
import { useRowClick } from './record-row'
import { useColumnResize } from './table-resize'
import { useTableScroll, useTableWindow, type VirtualTable } from './table-window'

export type { VirtualTable, TableWindow } from './table-window'

const features = tableFeatures({
  rowSortingFeature,
  sortedRowModel: createSortedRowModel(),
  sortFns,
})

export type RecordColumns<T extends object> = TableOptions<typeof features, T>['columns']

export type TableFooter = { label: string; cells: ReadonlyMap<string, string> }
export type RowActions<T> = { label: string; header?: ReactNode; render: (row: T, page: T[]) => ReactNode }

// Scrolling changes the virtual tracks on every row boundary. Reuse mounted
// menus and checkboxes until their record, page or host actions change.
function RowControl<T>({ row, page, render }: { row: T; page: T[]; render: RowActions<T>['render'] }) {
  return render(row, page)
}
const StableRowControl = memo(RowControl) as typeof RowControl

export function RecordTitleLink({ href, onOpen, children }: { href: string; onOpen: () => void; children: ReactNode }) {
  return <a href={href} data-record-open="" className={textClasses('link', 'sm')} onClick={event => {
    if (event.defaultPrevented || event.button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    event.preventDefault()
    onOpen()
  }}>{children}</a>
}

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
function ColumnHeader({ id, index, children, ...header }: ComponentProps<'th'> & {
  id: string; index: number
}) {
  const column = useSortable({ id, index, transition: null })
  return <th {...header} ref={column.ref} role="columnheader" tabIndex={header.tabIndex ?? -1}>
    {children}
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
  emptyLabel: ReactNode
  busy?: boolean
  foreground?: boolean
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
  selectAll?: (rows: T[], total: number) => ReactNode
  cellRef?: (row: T, column: string) => (node: HTMLTableCellElement | null) => void
  renderCell?: (row: T, column: string, value: ReactNode) => ReactNode
  editCell?: (row: T, column: string) => (() => void) | undefined
  lineCount?: 1 | 2 | 4
  editColumns?: EditColumns
  rowColor?: (row: T) => string | undefined
  rowActions?: RowActions<T>
  footer?: TableFooter
  /** Local pages follow sorting. A remote host supplies the exact page boundaries. */
  pagination?: Pagination
}

// The scroll viewport owns overflow at narrow widths. Only horizontal rules
// separate rows, so a table can also span a card with its own outside frame.
export function RecordTable<T extends object>({
  label, emptyLabel, busy, foreground, data, columns, rowId, alignEnd, virtual: viewport, sort, onSortChange, onRowOpen, selectRow, selectAll, cellRef, renderCell, editCell, lineCount, editColumns, rowColor, footer, rowActions, pagination,
}: TableProps<T>) {
  const rowClick = useRowClick()
  const [localSort, setSorting] = useState<SortingState>([])
  const [size, setSize] = useState<number>(pagination?.compact ? compactPageSize : tablePageSize)
  const local = !!pagination && !pagination.page
  const criteria = pagination?.criteria ?? viewport?.criteria
  const [start, setStart] = useState({ offset: 0, criteria })
  const go = (offset: number) => setStart({ offset, criteria })
  const sorting = useMemo(() => sort?.map(({ field, desc }) => ({ id: field, desc })) ?? localSort, [sort, localSort])
  const table = useTable({
    features, columns, data, getRowId: rowId, enableMultiSort: false, sortDescFirst: false,
    manualSorting: !!onSortChange, state: { sorting },
    onSortingChange: update => {
      const next = functionalUpdate(update, sorting)
      if (!sort) setSorting(next)
      if (start.offset) go(0)
      if ((viewport || local) && view.viewport.current) view.viewport.current.scrollTop = 0
      onSortChange?.(next.map(({ id, desc }) => ({ field: id, desc })))
    },
  })
  const ordered = table.getRowModel().rows
  const offset = start.criteria === criteria && start.offset < ordered.length ? start.offset : 0
  if (start.offset !== offset) go(0)
  const rows = local ? ordered.slice(offset, offset + size) : ordered
  const page = pagination?.page ?? {
    total: ordered.length, offset, go,
    previous: offset ? () => go(offset - size) : undefined,
    next: offset + rows.length < ordered.length ? () => go(offset + rows.length) : undefined,
  }
  const virtual = viewport && local ? { ...viewport, pageOnly: true, offset, total: page.total } : viewport
  const leaves = table.getAllLeafColumns()
  const groups = table.getHeaderGroups()
  // Leading controls never participate in the field projection, sort keys or drag positions.
  // Keep the ellipsis midway between the checkbox and the first field.
  // Standalone actions such as unlink and archive need a full button width.
  const paired = !!selectRow && !!rowActions
  const pickClass = paired ? 'flex justify-center ps-2' : 'flex justify-center'
  const pickWidth = paired ? 28 : selectRow ? 32 : 0
  const actionsWidth = paired ? 16 : rowActions ? 28 : 0
  const cellPadding = (index: number) => paired && index === 0 ? 'ps-0.5 pe-3' : 'px-3'
  const menuVisibility = paired ? `[@media(hover:hover)]:*:opacity-0 group-hover/record:*:opacity-100
    group-focus-visible/record:*:opacity-100 group-has-focus-visible/record:*:opacity-100 *:data-popup-open:opacity-100` : ''
  const inset = pickWidth + actionsWidth
  const leading = Number(!!selectRow) + Number(!!rowActions)
  const resize = useColumnResize(virtual, editColumns?.resize)
  const view = useTableWindow(resize.virtual, rows, leaves, groups.length === 1, inset)
  useLayoutEffect(() => {
    if ((local || !viewport) && view.viewport.current) view.viewport.current.scrollTop = 0
  }, [page.offset, size, pagination?.size, criteria])
  useTableScroll(view.viewport, rows.length > 0, virtual?.scroll ?? pagination?.scroll, virtual?.criteria ?? criteria,
    virtual ? virtual.pageOnly ? virtual.offset : undefined : page.offset)
  const hint = useId()
  const { locale: fieldLocale } = useFieldPresentation()
  const locale = pagination?.locale ?? fieldLocale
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
    const from = Number(source.getAttribute('aria-colindex')) - 1 - leading
    if (leaves[from]?.id !== id) return
    const bounds = viewport.getBoundingClientRect()
    const width = source.offsetWidth
    const start = source.offsetLeft
    const delta = x - drag.start + (view.styles?.[from]?.position ? 0 : viewport.scrollLeft - drag.scroll)
    const offset = Math.max(inset - start, Math.min(delta, source.parentElement!.offsetWidth - start - width))
    const center = start + width / 2 + offset
    let to = from
    if (x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom) {
      for (const cell of source.parentElement!.querySelectorAll<HTMLTableCellElement>('th[aria-colindex]')) {
        const index = Number(cell.getAttribute('aria-colindex')) - 1 - leading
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
  const framed = !!pagination || virtual?.pageOnly
  // Collapsed row borders can disappear under sticky selection cells.
  const separator = framed ? '[&>td]:border-t [&>td]:border-record-divider' : 'border-t border-record-divider'
  const navigation = pagination && <TablePagination {...pagination} labels={labels} page={page} count={rows.length} busy={busy}
    size={local ? size : pagination.size} onSizeChange={local ? next => { setSize(next); go(0) } : pagination.onSizeChange} />

  const content = (
    <div ref={view.mount} className={`min-h-0 w-full min-w-0 overflow-auto ${framed ? 'bg-transparent' : 'bg-surface'}`}
      tabIndex={virtual ? 0 : undefined} style={virtual && !framed ? { height: virtual.height } : undefined}
      onScroll={editable ? () => {
        const current = gesture.current
        if (current) track(current, current.x, current.y)
      } : undefined}
      onBlur={virtual ? () => view.setFocus(undefined) : undefined}>
      <table aria-label={label} aria-busy={busy} data-workspace-progress={foreground || undefined} aria-rowcount={virtual ? rowCount : undefined}
        aria-colcount={view.width ? leaves.length + leading : undefined}
        style={view.totalWidth !== undefined ? { width: view.totalWidth + inset } : undefined}
        className={`w-full min-w-full whitespace-nowrap bg-surface ${framed ? 'border-separate border-spacing-0' : 'border-y border-record-divider'} ${textClasses('body', 'sm')} ${view.width ? 'table-fixed' : ''}`}>
        <thead ref={virtual ? view.header : undefined}
          className={`text-record-header-ink ${virtual || local ? 'sticky top-0 z-10 bg-record-header' : 'bg-record-header/60'}`}>
          {groups.map((group, depth) => (
            <tr key={group.id}>
              {!depth && selectRow && <th scope="col" rowSpan={groups.length} aria-colindex={1}
                className="sticky left-0 z-3 bg-record-header" style={{ width: pickWidth, minWidth: pickWidth }}>
                <div className={pickClass}>{selectAll?.(data, virtual?.total ?? view.total)}</div>
              </th>}
              {!depth && rowActions && <th scope="col" rowSpan={groups.length} aria-label={rowActions.label} aria-colindex={leading}
                className="sticky z-3 bg-record-header" style={{ left: pickWidth, width: actionsWidth, minWidth: actionsWidth }}>
                {rowActions.header}
              </th>}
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
                  'aria-colindex': view.width ? slot + 1 + leading : undefined,
                  'aria-sort': sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined,
                  className: `group/column relative ${cellPadding(slot)} py-1 font-semibold ${alignment(column.id)} ${view.width ? 'truncate' : ''} ${view.styles?.[slot]?.position || preview?.from === slot ? 'bg-record-header' : ''}`,
                }
                // Extend the button's hit area through the cell padding, below the resize grip.
                const title = !header.isPlaceholder && (column.getCanSort() ?
                  <Button type="button" data-sort-column="" onClick={column.getToggleSortingHandler()}
                    className={`inline-flex h-control-sm cursor-pointer items-center gap-gutter-sm after:absolute after:inset-0 hover:text-record-ink ${colorTransition}`}>
                    {content}
                    <Arrow aria-hidden className={`size-icon-xs ${sorted ? 'text-record-sort' : 'opacity-60'}`} />
                  </Button> : content)
                if (!editable || !view.width) return <th key={header.id} {...props}>{title}</th>
                const size = view.styles?.[slot].width ?? view.width
                return <ColumnHeader key={header.id} {...props} id={column.id} index={slot}
                  tabIndex={column.getCanSort() ? -1 : 0} aria-roledescription={labels._('columnHeading')} aria-describedby={hint}
                  aria-keyshortcuts="Alt+ArrowLeft Alt+ArrowRight" onKeyDown={event => {
                    if (!event.altKey || !['ArrowLeft', 'ArrowRight'].includes(event.key)) return
                    event.preventDefault()
                    const after = event.key === 'ArrowRight'
                    const target = leaves[slot + (after ? 1 : -1)]
                    if (!target || pin(target.id) !== pin(column.id)) return
                    editable.move(column.id, target.id, after)
                    restoreHeaderFocus(event.target instanceof Element ? event.target : null)
                  }}>
                  {title}
                  {editable.resize && <span role="separator" aria-label={editable.resizeLabel(column.id)} tabIndex={0} aria-orientation="vertical"
                    className="absolute inset-y-0 end-0 z-1 w-1.5 cursor-col-resize touch-none
                      after:absolute after:inset-y-0 after:end-0 after:w-px after:bg-neutral-ink after:opacity-0
                      group-hover/column:after:opacity-35 hover:after:opacity-65 focus-visible:after:opacity-65 active:after:opacity-65"
                    {...resize.separator(column.id, size, view.viewport, slot === leaves.length - 1 ? view.overflow : undefined)} />}
                </ColumnHeader>
              })}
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
                {...rowClick(onRowOpen && (() => onRowOpen(row.original)))}
                style={{ height: virtual ? view.height : undefined, ...tint }}
                className={`group/record ${separator} bg-record-row text-record-ink hover:bg-record-hover focus-within:bg-record-hover [&>td]:bg-inherit ${colorTransition} ${onRowOpen ? 'cursor-pointer' : ''}`}>
                {selectRow && <td aria-colindex={1} className="sticky left-0 z-3 cursor-default"
                  onClick={event => event.stopPropagation()}
                  onFocus={virtual ? () => view.setFocus({ row: row.id, column: '' }) : undefined}>
                  <div className={pickClass}><StableRowControl row={row.original} page={data} render={selectRow} /></div>
                </td>}
                {rowActions && <td aria-colindex={leading} className="sticky z-3 cursor-default text-center" style={{ left: pickWidth }}
                  onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
                  onFocus={virtual ? () => view.setFocus({ row: row.id, column: '' }) : undefined}>
                  <div className={`flex justify-center ${menuVisibility}`}><StableRowControl row={row.original} page={data} render={rowActions.render} /></div>
                </td>}
                {columnTracks.map((col, index) => {
                  if (typeof col !== 'number') return <td key={'gap-' + index} aria-hidden />
                  const cell = cells?.[col] ?? constructCell(leaves[col], row, table)
                  const value = <table.FlexRender cell={cell} />
                  const content = renderCell ? renderCell(row.original, cell.column.id, value) : value
                  const edit = !busy && editCell?.(row.original, cell.column.id)
                  return (
                    <td key={cell.id} ref={cellRef?.(row.original, cell.column.id)} aria-colindex={view.width ? col + 1 + leading : undefined}
                      style={cellStyle(col)}
                      tabIndex={edit ? 0 : undefined} aria-keyshortcuts={edit ? 'F2 Enter' : undefined}
                      onDoubleClick={edit || undefined}
                      onKeyDown={edit ? event => {
                        if (event.target !== event.currentTarget || !['F2', 'Enter'].includes(event.key)) return
                        event.preventDefault()
                        edit()
                      } : undefined}
                      onFocus={virtual ? () => view.setFocus({ row: row.id, column: cell.column.id }) : undefined}
                      className={`${cellPadding(col)} py-2 ${alignment(cell.column.id)} ${view.width ? 'truncate' : ''}`}>
                      {wrap ? <div className={wrap + ' min-w-0 whitespace-normal wrap-anywhere'}>{content}</div> : content}
                    </td>
                  )
                })}
              </tr>
            )
          })}
          {!view.total && !!emptyLabel && (
            <tr className={framed ? separator : undefined}><td className="p-6 text-center text-muted" colSpan={columnTracks.length + leading}>{emptyLabel}</td></tr>
          )}
        </tbody>
        {footer && <tfoot aria-label={footer.label} className="sticky bottom-0 z-10 bg-record-header text-record-header-ink">
          <tr aria-rowindex={virtual ? rowCount : undefined} className={separator}>
            {leading > 0 && <td aria-colindex={1} colSpan={leading} className="sticky left-0 z-3 bg-record-header" />}
            {columnTracks.map((col, index) => {
              if (typeof col !== 'number') return <td key={'gap-' + index} aria-hidden />
              const id = leaves[col].id
              const text = footer.cells.get(id)
              return <td key={id} aria-colindex={view.width ? col + 1 + leading : undefined} title={text} style={cellStyle(col)}
                className={`truncate bg-record-header ${cellPadding(col)} py-2 font-semibold tabular-nums`}>{text}</td>
            })}
          </tr>
        </tfoot>}
      </table>
      {editable && <span hidden id={hint}>{labels._('columnMoveHint')}</span>}
    </div>
  )
  // Keep the focused page button outside the scrolling rows so Tab cannot undo a scroll reset.
  // Compact tables join the widget heading. Clip the standalone header to
  // the same radius as the footer without adding a rule below the view tabs.
  const body = framed ? <div data-table-frame="" style={{ maxHeight: virtual?.height }}
    className={`relative isolate flex min-h-0 min-w-0 flex-col overflow-hidden ${pagination?.compact ? 'rounded-b-lg' : 'rounded-lg'}
      after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-[inherit] after:border-x after:border-b after:border-record-divider`}>
    {content}
    {navigation}
  </div> : content
  if (!editable) return body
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
    {body}
    {/* Keep the real header in its table. The cells render the entire column preview. */}
    <DragOverlay dropAnimation={null}>{null}</DragOverlay>
  </DragDropProvider>
}
