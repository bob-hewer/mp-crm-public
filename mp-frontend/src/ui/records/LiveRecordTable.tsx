import { hashKey } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLiveRecords, type LiveQuery, type LiveRecords, type LiveRecordsOptions } from '../../record-live'
import { useLiveHighlight } from '../live-highlight'
import type { RecordRow } from '../../records'
import { RecordTable, type EditColumns, type RecordColumns, type RowActions, type TableFooter, type TableWindow, type VirtualTable } from './RecordTable'
import { maxPageOffset, pageBefore } from './TablePagination'

type Props = Pick<LiveRecordsOptions, 'object' | 'csrfToken' | 'onReset'> & {
  dark?: boolean
  label: string
  emptyLabel: string
  initialSort?: LiveQuery['sort']
  onOrderChange?: (order: LiveQuery['sort']) => void
  isSelected?: (row: RecordRow) => boolean
  selectRow?: (row: RecordRow, pending: boolean) => ReactNode
  selectAll?: (rows: RecordRow[], total: number, pending: boolean) => ReactNode
  renderCell?: (row: RecordRow, column: string, value: ReactNode) => ReactNode
  editCell?: (row: RecordRow, column: string) => (() => void) | undefined
  lineCount?: 1 | 2 | 4
  editColumns?: EditColumns
  footer?: TableFooter
  /** Use explicit server pages instead of moving a window over the entire selection. */
  pageSize?: number
  onPageSizeChange?: (size: number) => void
  initialPages?: number[]
  onPagesChange?: (starts: number[]) => void
  rowActions?: RowActions<RecordRow>
  decoration?: { fields: string[]; color: (row: RecordRow) => string | undefined }
  renderFailure?: (page: LiveRecords) => ReactNode
  onStatusChange?: (status: LiveRecords['status']) => void
  onTotalChange?: (total: number | undefined) => void
  onVisibleOrder?: (ids: string[], versions?: number[]) => void
  // Column IDs are logical field names or related display paths. Values can
  // contain several wire attributes and are decoded by the column accessor.
  // Supply an attribute marked sortable by the schema, e.g. priceValue for price.
  columns: (RecordColumns<RecordRow>[number] & { id: string; projection?: string[]; attributes?: string[]; sortAttribute?: string })[]
  viewport: Pick<VirtualTable, 'height' | 'rowHeight' | 'columnWidth' | 'columnLayout' | 'columnPane' | 'scroll'>
  query?: Pick<LiveQuery, 'search' | 'filter' | 'filterText' | 'includeAvatar' | 'includeCover'>
}

function windowOffset(range: TableWindow, offset: number, limit: number) {
  if (range.start >= offset && range.end <= offset + limit) return offset
  const free = Math.max(0, limit - (range.end - range.start))
  const backward = range.start < offset
  return Math.max(0, range.start - Math.floor(free * (backward ? 0.75 : 0.25)))
}

// A virtual table owns one subscription regardless of how often the viewport
// moves. The visible page keeps its own offset until the server confirms a move.
export function LiveRecordTable({ dark = false, object, csrfToken, onReset, label, emptyLabel, columns, viewport, query, initialPages, onPagesChange,
  initialSort, onOrderChange, renderFailure, onStatusChange, onTotalChange, onVisibleOrder, isSelected, selectRow, selectAll, renderCell, editCell, lineCount, editColumns, decoration, footer, rowActions, pageSize, onPageSizeChange }: Props) {
  const pageLimit = pageSize === undefined ? undefined : Math.min(200, Math.max(1, Math.floor(pageSize)))
  const filters = hashKey([query?.search, query?.filter, query?.filterText])
  const criteria = hashKey([object, filters, pageLimit])
  const [position, setPosition] = useState<{ criteria: string; offset: number; pages?: number[] }>(() =>
    pageLimit && initialPages?.length
      ? { criteria, offset: initialPages.at(-1)!, pages: initialPages.slice(0, -1) }
      : { criteria, offset: 0 })
  const offset = position.criteria === criteria ? position.offset : 0
  if (position.criteria !== criteria) setPosition({ criteria, offset })
  // Only the most recent window receives live updates. On a short response,
  // request the remainder separately, stopping at the next numbered boundary.
  const limit = pageLimit ? pageLimit - offset % pageLimit
    : Math.min(200, Math.max(50, Math.ceil(viewport.height / (viewport.rowHeight ?? 41)) * 3 + 12))
  const [visible, setVisible] = useState<string[]>()
  const [sort, setSort] = useState<LiveQuery['sort']>(initialSort)
  const tableColumns = useMemo(() => columns.map(column => ({
    ...column, enableSorting: !!column.sortAttribute && !column.id.includes('.') && column.enableSorting !== false,
  })), [columns])
  // For a small page projection, request all selected values once. On wide
  // tables prefetch in groups so crossing one column rarely replaces the query.
  const windowed = !!viewport.columnWidth && (!pageLimit || columns.length > 12)
  const keys = useMemo(() => {
    const project = (selected: typeof columns) => [...new Set(selected.flatMap(column => column.projection ?? [column.id]))]
    if (!windowed) return project(columns)
    if (!visible) return
    if (!pageLimit) return project(columns.filter(column => visible.includes(column.id)))
    const mounted = new Set(visible)
    const groups = new Set<number>()
    columns.forEach(({ id }, index) => {
      if (mounted.has(id)) groups.add(Math.floor(index / 4))
    })
    return project(columns.filter((_, index) => groups.has(Math.floor(index / 4))))
  }, [windowed, visible, pageLimit, columns])
  const relatedFields = keys?.filter(key => key.includes('.'))
  const direct = keys?.filter(key => !key.includes('.')) ?? []
  const projection = decoration ? [...new Set([...direct, ...decoration.fields])] : direct
  const fits = projection.length <= 1000
  const selection = keys && {
    ...query, sort, fields: fits ? projection : direct,
    relatedFields: relatedFields?.length ? relatedFields : undefined,
    includeTotal: true, offset, limit,
  }
  const live = useLiveRecords(selection ? { object, csrfToken, query: selection, onReset } : null)
  const highlight = useLiveHighlight(live, object)
  const attributes = useMemo(() => new Map(columns.map(col => [col.id, col.attributes])), [columns])
  // The stream keeps the previous page visible until the new query arrives.
  // Selection and totals must refer to the same set of matching records.
  const current = filters === hashKey([live.query?.search, live.query?.filter, live.query?.filterText]) &&
    (!pageLimit || live.query?.limit === limit)
  const status = live.status === 'ready' && !current ? 'connecting' : live.status
  const reportStatus = useEffectEvent(() => onStatusChange?.(status))
  const reportTotal = useEffectEvent(() => onTotalChange?.(live.total))
  useEffect(() => { reportStatus() }, [status])
  useEffect(() => { reportTotal() }, [live.total])
  useLayoutEffect(() => {
    if (status === 'ready') onVisibleOrder?.(live.rows.map(row => row.id), live.rows.map(row => row.version))
    else onVisibleOrder?.([])
  }, [live.rows, status, onVisibleOrder])

  // The byte limit can end a page before the requested row count. Never
  // count these missing rows as prefetched or leave a distant jump empty.
  const rangeRef = useRef<TableWindow>(undefined)
  // A short first page can arrive before the browser reports the scroll back to the top.
  // Never use the last visible row of the previous selection to request another page.
  useLayoutEffect(() => { rangeRef.current = undefined }, [criteria, sort])

  const short = live.nextCursor && live.query?.offset === offset && live.rows.length < limit
  // When the server's byte cap is smaller than the viewport, scrolling
  // cannot reveal the next offset. Keep exactly one live page at a time.
  const pageOnly = !!pageLimit || !!position.pages || !!short && live.rows.length * (viewport.rowHeight ?? 41) < viewport.height
  useLayoutEffect(() => {
    const range = rangeRef.current
    if (!pageOnly && short && range && range.firstVisible > offset && range.end > offset + live.rows.length) {
      setPosition({ criteria, offset: range.firstVisible })
    }
  }, [short, pageOnly, offset, criteria, live.rows.length])

  function onWindowChange(range: TableWindow) {
    rangeRef.current = range
    if (windowed) {
      const keys = range.columnIds
      setVisible(previous => previous?.length === keys.length && keys.every((key, i) => previous[i] === key)
        ? previous : keys)
    }
    if (range.end && !pageOnly && live.status === 'ready') {
      const next = short
        ? range.firstVisible < offset || range.end > offset + live.rows.length ? range.firstVisible : offset
        : windowOffset(range, offset, limit)
      if (next !== offset) setPosition({ criteria, offset: next })
    }
  }

  const pages = position.pages ?? []
  const pending = status !== 'ready' || hashKey([live.query]) !== hashKey([selection])
  // The accepted wire limit may cover just a fragment. Keep its logical size
  // with the displayed offset while a different size is awaiting confirmation.
  const [confirmedSize, setConfirmedSize] = useState(pageLimit)
  const reportPage = useEffectEvent(() => onPagesChange?.([...pages, offset]))
  useLayoutEffect(() => {
    if (!pageLimit || pending) return
    // The last page may have disappeared while another section was open.
    if (offset > 0 && live.total !== undefined && offset >= live.total) {
      setPosition({ criteria, ...pageBefore(live.total, pageLimit, pages) })
    } else {
      setConfirmedSize(pageLimit)
      reportPage()
    }
  }, [pageLimit, pending, offset, live.total, position.pages, criteria])
  // The byte cap can cut a page short. Retain the actual starts for back
  // navigation, and show only the range acknowledged by this snapshot.
  function go(start: number) {
    const earlier = start > offset ? [...pages, offset] : pages.filter(previous => previous < start)
    setPosition({ criteria, offset: start, pages: earlier })
  }
  const nextOffset = offset + live.rows.length
  const pagination = pageOnly && live.status === 'ready' && live.total !== undefined ? {
    dark, size: pageLimit && pending ? confirmedSize : pageLimit, onSizeChange: pageLimit ? onPageSizeChange : undefined,
    page: {
      total: live.total, offset: live.query?.offset ?? 0,
      go: pending || !pageLimit ? undefined : go,
      previous: pending || !offset ? undefined : () => setPosition(pageLimit
        ? { criteria, ...pageBefore(offset, pageLimit, pages) }
        : { criteria, offset: pages.at(-1) ?? offset - 1, pages: pages.slice(0, -1) }),
      next: pending || !live.nextCursor || !live.rows.length || nextOffset > maxPageOffset ? undefined : () => go(nextOffset),
    },
  } : undefined
  const busy = status === 'idle' || status === 'connecting' || status === 'reconnecting' || status === 'ready' && pending
  // Updating a virtual window or reconnecting leaves the user's selection in place.
  const foreground = busy && status !== 'reconnecting' && (!live.query || !current ||
    hashKey([sort]) !== hashKey([live.query.sort]) || pageOnly && offset !== (live.query.offset ?? 0))
  // The schema still describes the columns if the row request failed.
  const failure = renderFailure?.(live)
  return <RecordTable label={label} failure={failure} busy={busy && !failure} foreground={foreground} emptyLabel={live.status === 'ready' ? emptyLabel : ''}
    columns={tableColumns} data={live.rows} rowId={row => row.id} lineCount={lineCount}
    isSelected={isSelected} selectRow={selectRow && (row => selectRow(row, pending))}
    selectAll={selectAll && ((rows, total) => selectAll(rows, total, pending))}
    editColumns={editColumns} rowColor={fits ? decoration?.color : undefined}
    cellRef={(row, field) => highlight(row, field, attributes.get(field))}
    rowActions={rowActions} renderCell={renderCell} editCell={editCell}
    footer={status === 'ready' ? footer : undefined} pagination={pagination}
    sort={sort?.flatMap(entry => {
      const field = columns.find(column => column.sortAttribute === entry.field)?.id
      return field ? [{ field, desc: !!entry.desc }] : []
    })}
    virtual={{ ...viewport, criteria, pageOnly, total: failure ? undefined : live.total, offset: live.query?.offset, onWindowChange }}
    onSortChange={next => {
      const field = columns.find(column => column.id === next[0]?.field)?.sortAttribute
      setPosition({ criteria, offset: 0 })
      const order = field ? [{ field, desc: next[0].desc }] : undefined
      setSort(order)
      onOrderChange?.(order)
    }} />
}
