import { hashKey } from '@tanstack/react-query'
import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useLiveRecords, type LiveQuery, type LiveRecordsOptions } from '../../record-live'
import type { RecordRow } from '../../records'
import { RecordTable, type RecordColumns, type TableWindow, type VirtualTable } from './RecordTable'

type Props = Pick<LiveRecordsOptions, 'object' | 'csrfToken' | 'onReset'> & {
  label: string
  emptyLabel: string
  // Column IDs are logical field names or related display paths. Values can
  // contain several wire attributes and are decoded by the column accessor.
  // Supply an attribute marked sortable by the schema, e.g. priceValue for price.
  columns: (RecordColumns<RecordRow>[number] & { id: string; sortAttribute?: string })[]
  viewport: Pick<VirtualTable, 'height' | 'rowHeight' | 'columnWidth'>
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
export function LiveRecordTable({ object, csrfToken, onReset, label, emptyLabel, columns, viewport, query }: Props) {
  const limit = Math.min(200, Math.max(50, Math.ceil(viewport.height / (viewport.rowHeight ?? 41)) * 3 + 12))
  const criteria = hashKey([object, query?.search, query?.filter, query?.filterText])
  const [position, setPosition] = useState({ criteria, offset: 0 })
  const offset = position.criteria === criteria ? position.offset : 0
  if (position.criteria !== criteria) setPosition({ criteria, offset })
  const [visible, setVisible] = useState<string[]>()
  const [sort, setSort] = useState<LiveQuery['sort']>()
  const tableColumns = useMemo(() => columns.map(column => ({
    ...column, enableSorting: !!column.sortAttribute && !column.id.includes('.') && column.enableSorting !== false,
  })), [columns])
  const keys = viewport.columnWidth ? visible : columns.map(column => column.id)
  const relatedFields = keys?.filter(key => key.includes('.'))
  const selection = keys && {
    ...query, sort, fields: keys.filter(key => !key.includes('.')),
    relatedFields: relatedFields?.length ? relatedFields : undefined,
    includeTotal: true, offset, limit,
  }
  const live = useLiveRecords(selection ? { object, csrfToken, query: selection, onReset } : null)

  // The byte limit can end a page before the requested row count. Never
  // count these missing rows as prefetched or leave a distant jump empty.
  const rangeRef = useRef<TableWindow>(undefined)
  // A short first page can arrive before the browser reports the scroll back to the top.
  // Never use the last visible row of the previous selection to request another page.
  useLayoutEffect(() => { rangeRef.current = undefined }, [criteria, sort])

  const short = live.nextCursor && live.query?.offset === offset && live.rows.length < limit
  useLayoutEffect(() => {
    const range = rangeRef.current
    if (short && range && range.firstVisible > offset && range.end > offset + live.rows.length) {
      setPosition({ criteria, offset: range.firstVisible })
    }
  }, [short, offset, criteria, live.rows.length])

  function onWindowChange(range: TableWindow) {
    rangeRef.current = range
    if (viewport.columnWidth) {
      const keys = range.columnIds
      setVisible(previous => previous?.length === keys.length && keys.every((key, i) => previous[i] === key)
        ? previous : keys)
    }
    if (range.end) {
      const next = short
        ? range.firstVisible < offset || range.end > offset + live.rows.length ? range.firstVisible : offset
        : windowOffset(range, offset, limit)
      if (next !== offset) setPosition({ criteria, offset: next })
    }
  }

  return <RecordTable label={label} emptyLabel={live.status === 'ready' ? emptyLabel : ''}
    columns={tableColumns} data={live.rows} rowId={row => row.id}
    virtual={{ ...viewport, criteria, total: live.total, offset: live.query?.offset, onWindowChange }}
    onSortChange={next => {
      const field = columns.find(column => column.id === next[0]?.field)?.sortAttribute
      setPosition({ criteria, offset: 0 })
      setSort(field ? [{ field, desc: next[0].desc }] : undefined)
    }} />
}
