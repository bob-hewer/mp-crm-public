import { hashKey } from '@tanstack/react-query'
import { useLayoutEffect, useMemo } from 'react'
import type { LiveRecords } from '../record-live'
import { observeRecordWrites, type RecordWrite } from '../record-writes'
import type { RecordRow } from '../records'
import { highlight } from './highlight'

type Value = {
  row: RecordRow
  field: string
  attributes: readonly string[]
  cursor?: number
  write?: RecordWrite
  member?: RecordWrite
}

function changed(previous: RecordRow, { row, field, attributes }: Value) {
  if (previous === row) return false
  const related = field.includes('.')
  const before = related ? previous.relatedValues : previous.values
  const after = related ? row.relatedValues : row.values
  return attributes.some(key => {
    const left = before?.[key]
    const right = after?.[key]
    return left !== right && hashKey([left]) !== hashKey([right])
  })
}

// A mounted cell compares only confirmed projections of the same record.
// A new selection, reconnect or virtualized remount starts a fresh baseline.
export function useLiveHighlight(live: LiveRecords | undefined, object: string) {
  const { seen, mounted } = useMemo(() => ({
    seen: new WeakMap<HTMLElement, Value>(), mounted: new Set<Value>(),
  }), [object, live?.status, live?.query, live?.selection])

  useLayoutEffect(() => observeRecordWrites(write => {
    for (const value of mounted) {
      const { row, field, attributes } = value
      if (write.object === object && write.id === row.id && write.attributes.some(key => attributes.includes(key))) {
        value.write = write
      }
      // A member hint names only the affected field. Acknowledge it once,
      // and only if this field actually included the member we edited.
      const links = row.values[field]
      if (Array.isArray(links) && links.some(link => link && typeof link === 'object' &&
        !Array.isArray(link) && link.canOpen && link.id === write.id)) value.member = write
    }
  }), [object, mounted])

  return (row: RecordRow, field: string, attributes: readonly string[] = [field]) => (node: HTMLElement | null) => {
    if (!node || live?.status !== 'ready') return
    const previous = seen.get(node)
    const cursor = live.relationCursors?.get(field)
    const value: Value = { row, field, attributes, cursor }
    seen.set(node, value)
    mounted.add(value)
    if (previous?.row.id === row.id && previous.field === field) {
      const memberChanged = previous.cursor !== cursor
      if (!memberChanged) value.member = previous.member
      if (previous.write && previous.write.version >= row.version) value.write = previous.write
      if (previous.row.ruleStates?.[field]?.visible !== false && row.ruleStates?.[field]?.visible !== false &&
          (memberChanged || changed(previous.row, value))) {
        const own = previous.write && previous.write.version < row.version ? previous.write :
          memberChanged ? previous.member : undefined
        if (!own) highlight(node)
        else void own.confirmed.then(saved => {
          // Several commits can arrive together. A later revision still
          // confirms our field if the saved attributes have not changed.
          if (saved && (own === previous.member || saved.version === row.version || !changed(saved, value))) return
          if (node.isConnected && seen.get(node)?.row === row) highlight(node)
        })
      }
    }
    return () => { mounted.delete(value) }
  }
}
