import { hashKey } from '@tanstack/react-query'
import { useLayoutEffect, useMemo } from 'react'
import type { LiveRecords, MemberVersions } from '../record-live'
import { observeRecordWrites, type RecordWrite } from '../record-writes'
import type { RecordRow } from '../records'
import { highlight } from './highlight'

type Value = {
  row: RecordRow
  field: string
  attributes: readonly string[]
  cursor?: number
  write?: RecordWrite
  members?: Set<RecordWrite>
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

// A single hint may cover several local saves and a later edit by a peer.
// Match the latest confirmed revision of each edited member, then check the
// other visible members against their versions before the same refresh.
async function changedByPeer(writes: Set<RecordWrite>, field: string, row: RecordRow, reads?: Promise<MemberVersions>) {
  const saved = await Promise.all([...writes].map(write => write.confirmed))
  const own = new Map<string, number>()
  for (const member of saved) {
    if (member) own.set(member.id, Math.max(own.get(member.id) ?? 0, member.version))
  }
  if (!own.size) return true
  const versions = await reads
  const links = row.values[field]
  return Array.isArray(links) && links.some(link => {
    if (!link || typeof link !== 'object' || Array.isArray(link) || !link.canOpen || typeof link.id !== 'string') return false
    const current = versions?.get(link.id)
    const baseline = own.get(link.id) ?? current?.before
    return current && baseline !== undefined && current.after > baseline
  })
}

// A mounted cell compares only confirmed projections of the same record.
// A new selection, reconnect or virtualized remount starts a fresh baseline.
export function useLiveHighlight(live: LiveRecords | undefined, object: string, reads?: Promise<MemberVersions>) {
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
        !Array.isArray(link) && link.canOpen && link.id === write.id)) {
        const writes = value.members ??= new Set()
        writes.add(write)
        void write.confirmed.then(saved => { if (!saved) writes.delete(write) })
      }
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
      if (!memberChanged) value.members = previous.members
      if (previous.write && previous.write.version >= row.version) value.write = previous.write
      if (previous.row.ruleStates?.[field]?.visible !== false && row.ruleStates?.[field]?.visible !== false &&
          (memberChanged || changed(previous.row, value))) {
        const show = () => {
          const current = seen.get(node)
          if (node.isConnected && current?.row === row && current.field === field && mounted.has(current)) highlight(node)
        }
        if (memberChanged && previous.members?.size) {
          void changedByPeer(previous.members, field, row, reads).then(external => { if (external) show() })
        } else if (previous.write && previous.write.version < row.version) {
          void previous.write.confirmed.then(saved => {
            if (!saved || saved.version !== row.version && changed(saved, value)) show()
          })
        } else highlight(node)
      }
    }
    return () => { mounted.delete(value) }
  }
}
