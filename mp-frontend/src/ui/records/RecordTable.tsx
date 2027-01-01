import { Table, TableBody, TableCell, TableFooter as TableFoot, TableHead, TableHeader, TableRow } from '../../components/ui/table'
import { Button } from '../../components/ui/button'
import { DragDropProvider, DragOverlay, PointerSensor } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { componentI18n, useTranslationRevision } from '../../i18n'
import { IconArrowDown, IconArrowsSort, IconArrowUp } from '@tabler/icons-react'
import {
  constructCell, createSortedRowModel, functionalUpdate, rowSortingFeature, sortFns, tableFeatures, useTable,
  type SortingState, type TableOptions,
} from '@tanstack/react-table'
import { memo, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from 'react'
import { useFieldPresentation } from '../field-presentation'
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
export type RowActions<T> = { label: string; header?: ReactNode; floating?: boolean; render: (row: T, page: T[]) => ReactNode }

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
function ColumnHeader({ id, index, children, ...header }: ComponentProps<typeof TableHead> & {
  id: string; index: number
}) {
  const column = useSortable({ id, index, transition: null })
  return <TableHead {...header} ref={column.ref} role="columnheader" tabIndex={header.tabIndex ?? -1}>
    {children}
  </TableHead>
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
  failure?: ReactNode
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
  isSelected?: (row: T) => boolean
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
  label, emptyLabel, failure, busy, foreground, data, columns, rowId, alignEnd, virtual: viewport, sort, onSortChange, onRowOpen, isSelected, selectRow, selectAll, cellRef, renderCell, editCell, lineCount, editColumns, rowColor, footer, rowActions, pagination,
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
    total: pagination?.incomplete ? undefined : ordered.length, reachable: ordered.length, offset, go,
    previous: offset ? () => go(offset - size) : undefined,
    next: offset + rows.length < ordered.length ? () => go(offset + rows.length) : undefined,
  }
  const virtual = viewport && local ? { ...viewport, pageOnly: true, offset, total: page.total } : viewport
  const leaves = table.getAllLeafColumns()
  const groups = table.getHeaderGroups()
  // The trailing menu floats over the visible edge and takes no field width.
  // Direct actions (such as unlink) keep a dedicated leading cell.
  const floating = rowActions?.floating
  const pickWidth = selectRow ? 32 : 0
  const actionsWidth = rowActions && !floating ? 28 : 0
  const inset = pickWidth + actionsWidth
  const leading = Number(!!selectRow) + Number(!!actionsWidth)
  const columnCount = leaves.length + leading + Number(!!floating)
  const actionIndex = floating ? columnCount : leading
  const actionPosition = floating ? { right: 0, width: 0 } : { left: pickWidth, width: actionsWidth, minWidth: actionsWidth }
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
  useTranslationRevision()
  const labels = componentI18n(locale === 'en' ? 'en' : 'ru', 'fields')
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
  const framed = !!pagination || virtual?.pageOnly || !!failure
  const emptyWindow = virtual && !framed && !view.total
  // Separate borders stay visible under sticky cells. Paint each rule once.
  const separator = framed ? '[&>td]:border-b [&>td]:border-record-divider last:[&>td]:border-b-transparent' : 'border-record-divider'
  const actionHeader = rowActions && <TableHead scope="col" rowSpan={groups.length} aria-label={rowActions.label}
    aria-colindex={actionIndex} className="sticky z-3 bg-inherit p-0" style={actionPosition}>{rowActions.header}</TableHead>
  const navigation = pagination && <TablePagination {...pagination} labels={labels} page={page} count={rows.length} busy={busy}
    size={local ? size : pagination.size} onSizeChange={local ? next => { setSize(next); go(0) } : pagination.onSizeChange} />

  const content = (
    <div ref={view.mount} className={`min-h-0 w-full min-w-0 overflow-auto ${framed ? 'bg-transparent' : 'bg-surface'} ${emptyWindow ? '@container' : ''}`}
      tabIndex={virtual || framed ? 0 : undefined} style={virtual && !framed ? { [emptyWindow ? 'minHeight' : 'height']: virtual.height } : undefined}
      onScroll={editable ? () => {
        const current = gesture.current
        if (current) track(current, current.x, current.y)
      } : undefined}
      onBlur={virtual ? () => view.setFocus(undefined) : undefined}>
      <Table aria-label={label} aria-busy={busy} data-workspace-progress={foreground || undefined} aria-rowcount={virtual ? rowCount : undefined}
        aria-colcount={view.width ? columnCount : undefined}
        style={view.totalWidth !== undefined ? { width: view.totalWidth + inset } : undefined}
        className={`min-w-full whitespace-nowrap bg-record-row text-record-ink ${framed ? 'border-separate border-spacing-0' : 'border-y border-record-divider'} ${view.width ? 'table-fixed' : ''}`}>
        <TableHeader ref={virtual ? view.header : undefined}
          className={`bg-[var(--table-header,var(--color-record-row))] ${virtual || framed ? 'sticky top-0 z-10' : ''}`}>
          {groups.map((group, depth) => (
            <TableRow key={group.id} className={`border-record-divider bg-inherit hover:bg-inherit [&>th]:text-[color:var(--table-header-ink,var(--foreground))]
              ${framed ? '[&>th]:border-b [&>th]:border-record-divider' : ''}`}>
              {!depth && selectRow && <TableHead scope="col" rowSpan={groups.length} aria-colindex={1}
                className="sticky left-0 z-3 bg-inherit p-0" style={{ width: pickWidth, minWidth: pickWidth }}>
                <div className="flex justify-center">{selectAll?.(data, virtual?.total ?? view.total)}</div>
              </TableHead>}
              {!depth && !floating && actionHeader}
              {(view.columns ?? group.headers.map((_, i) => i)).map((slot, position) => {
                if (typeof slot !== 'number') return <TableHead key={'gap-' + position} className="p-0" aria-hidden style={{ width: slot.gap }} />
                const header = group.headers[slot]
                const { column } = header
                const sorted = column.getIsSorted()
                const Arrow = sorted === 'asc' ? IconArrowUp : sorted === 'desc' ? IconArrowDown : IconArrowsSort
                const content = <table.FlexRender header={header} />
                const props: ComponentProps<typeof TableHead> = {
                  scope: 'col', colSpan: header.colSpan, style: cellStyle(slot),
                  onFocus: view.width ? () => view.setFocus({ column: column.id }) : undefined,
                  'aria-colindex': view.width ? slot + 1 + leading : undefined,
                  'aria-sort': sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : undefined,
                  className: `relative bg-inherit px-2
                    ${slot < group.headers.length - 1 ? 'after:pointer-events-none after:absolute after:inset-y-2 after:end-0 after:w-px after:bg-record-divider' : ''} ${alignment(column.id)} ${view.width ? 'truncate' : ''}`,
                }
                // Move only the caption and icon on press. Translating the button
                // would shrink its absolute hit area from the header to the caption.
                const title = !header.isPlaceholder && (column.getCanSort() ?
                  <Button type="button" variant="ghost" size="sm" data-sort-column="" onClick={column.getToggleSortingHandler()}
                    className="max-w-full translate-none! cursor-pointer border-0 [--button-border:0px] [--button-icon:var(--spacing-icon-xs)] after:absolute after:inset-0 motion-safe:active:*:translate-y-px">
                    <span className="truncate">{content}</span>
                    <Arrow data-icon="inline-end" aria-hidden className={`size-icon-xs ${sorted ? 'text-record-sort' : 'opacity-60'}`} />
                  </Button> : content)
                if (!editable || !view.width) return <TableHead key={header.id} {...props}>{title}</TableHead>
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
                    className="absolute inset-y-0 end-0 z-1 w-1.5 cursor-col-resize touch-none"
                    {...resize.separator(column.id, size, view.viewport, slot === leaves.length - 1 ? view.overflow : undefined)} />}
                </ColumnHeader>
              })}
              {!depth && floating && actionHeader}
            </TableRow>
          ))}
        </TableHeader>
        <TableBody>
          {rowTracks.map((slot, position) => {
            if (typeof slot !== 'number') return <TableRow key={'gap-' + position} className="border-0" aria-hidden style={{ height: slot.gap }} />
            const row = rows[slot - view.offset]
            const cells = view.width ? undefined : row.getAllCells()
            const actions = rowActions && <TableCell aria-colindex={actionIndex} className="sticky z-3 cursor-default p-0 text-center"
              style={actionPosition} onClick={event => event.stopPropagation()} onKeyDown={event => event.stopPropagation()}
              onFocus={virtual ? () => view.setFocus({ row: row.id, column: '' }) : undefined}>
              <div className={floating ? `absolute right-1.5 top-1/2 -translate-y-1/2 flex
                [@media(hover:hover)]:*:opacity-0 group-hover/record:*:opacity-100 group-focus-visible/record:*:opacity-100
                group-has-focus-visible/record:*:opacity-100 *:data-popup-open:opacity-100` : 'flex justify-center'}>
                <StableRowControl row={row.original} page={data} render={rowActions.render} />
              </div>
            </TableCell>
            const color = rowColor?.(row.original)
            // Pinned cells inherit the same opaque tint as the full row.
            // Keep the normal hover and focus styles in control of the fill.
            const tint = color && { '--color-record-row': 'color-mix(in srgb, ' + color + ' 12%, var(--color-surface))' }
            return (
              <TableRow key={row.id} ref={virtual ? view.measure : undefined} data-index={virtual ? slot : undefined}
                data-state={isSelected?.(row.original) ? 'selected' : undefined}
                aria-rowindex={virtual ? pageStart + slot + groups.length + 1 : undefined}
                tabIndex={onRowOpen ? 0 : undefined} aria-keyshortcuts={onRowOpen ? 'Enter' : undefined}
                onKeyDown={onRowOpen && (event => {
                  if (event.key === 'Enter' && event.target === event.currentTarget) onRowOpen(row.original)
                })}
                {...rowClick(onRowOpen && (() => onRowOpen(row.original)))}
                style={{ height: virtual ? view.height : undefined, ...tint }}
                className={`group/record ${separator} bg-record-row [&>td]:bg-inherit
                  [--row-hover:var(--table-hover,color-mix(in_oklab,var(--muted)_50%,var(--color-record-row)))]
                  hover:bg-(--row-hover) focus-within:bg-(--row-hover) has-aria-expanded:bg-(--row-hover)
                  data-[state=selected]:bg-[var(--table-selected,var(--muted))] ${onRowOpen ? 'cursor-pointer' : ''}`}>
                {selectRow && <TableCell aria-colindex={1} className="sticky left-0 z-3 cursor-default p-0"
                  onClick={event => event.stopPropagation()}
                  onFocus={virtual ? () => view.setFocus({ row: row.id, column: '' }) : undefined}>
                  <div className="flex justify-center"><StableRowControl row={row.original} page={data} render={selectRow} /></div>
                </TableCell>}
                {!floating && actions}
                {columnTracks.map((col, index) => {
                  if (typeof col !== 'number') return <TableCell key={'gap-' + index} className="p-0" aria-hidden />
                  const cell = cells?.[col] ?? constructCell(leaves[col], row, table)
                  const value = <table.FlexRender cell={cell} />
                  const content = renderCell ? renderCell(row.original, cell.column.id, value) : value
                  const edit = !busy && editCell?.(row.original, cell.column.id)
                  return (
                    <TableCell key={cell.id} ref={cellRef?.(row.original, cell.column.id)} aria-colindex={view.width ? col + 1 + leading : undefined}
                      style={cellStyle(col)}
                      tabIndex={edit ? 0 : undefined} aria-keyshortcuts={edit ? 'F2 Enter' : undefined}
                      onDoubleClick={edit || undefined}
                      onKeyDown={edit ? event => {
                        if (event.target !== event.currentTarget || !['F2', 'Enter'].includes(event.key)) return
                        event.preventDefault()
                        edit()
                      } : undefined}
                      onFocus={virtual ? () => view.setFocus({ row: row.id, column: cell.column.id }) : undefined}
                      className={`${alignment(cell.column.id)} ${view.width ? 'truncate' : ''}`}>
                      {wrap ? <div className={wrap + ' min-w-0 whitespace-normal wrap-anywhere'}>{content}</div> : content}
                    </TableCell>
                  )
                })}
                {floating && actions}
              </TableRow>
            )
          })}
          {!failure && !view.total && !!emptyLabel && (
            <TableRow className="hover:bg-transparent">
              {/* A compact virtual table reserves one row below its header. */}
              <TableCell className={`text-center text-muted ${emptyWindow ? 'h-10 p-0' : 'p-6'}`}
                colSpan={columnTracks.length + leading + Number(!!floating)}>
                {emptyWindow ? <div className="sticky start-0 w-[100cqi] max-w-full">{emptyLabel}</div> : emptyLabel}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
        {footer && <TableFoot aria-label={footer.label} className="sticky bottom-0 z-10 border-record-divider bg-[color-mix(in_oklab,var(--muted)_50%,var(--color-record-row))]">
          <TableRow aria-rowindex={virtual ? rowCount : undefined} className={`bg-inherit hover:bg-inherit [&>td]:bg-inherit ${framed ? '[&>td]:border-t [&>td]:border-record-divider' : ''}`}>
            {leading > 0 && <TableCell aria-colindex={1} colSpan={leading} className="sticky left-0 z-3 bg-inherit p-0" />}
            {columnTracks.map((col, index) => {
              if (typeof col !== 'number') return <TableCell key={'gap-' + index} className="p-0" aria-hidden />
              const id = leaves[col].id
              const text = footer.cells.get(id)
              return <TableCell key={id} aria-colindex={view.width ? col + 1 + leading : undefined} style={cellStyle(col)}
                className={`truncate tabular-nums`}>{text}</TableCell>
            })}
            {floating && <TableCell aria-colindex={actionIndex} className="p-0" />}
          </TableRow>
        </TableFoot>}
      </Table>
      {editable && <span hidden id={hint}>{labels._('columnMoveHint')}</span>}
    </div>
  )
  // Keep the focused page button outside the scrolling rows so Tab cannot undo a scroll reset.
  // Compact tables share their top edge with the widget heading.
  const body = framed ? <div data-table-frame="" style={{ maxHeight: virtual?.height }}
    className={`relative isolate flex min-h-0 min-w-0 flex-col overflow-hidden ${failure ? 'flex-1 bg-record-row' : ''} ${pagination?.compact ? 'rounded-b-lg after:border-x after:border-b' : 'rounded-lg after:border'}
      after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-[inherit] after:border-record-divider`}>
    {content}
    {/* Keep recovery actions in the viewport even on a horizontally scrolled table. */}
    {failure}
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
