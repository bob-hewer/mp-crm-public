import { useQueryClient, type QueryFilters } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import type { LiveRecords } from '../record-live'
import { readRelationMembers } from '../relations'
import type { Schema } from './schema'

// One card subscription covers every placement, including collapsed tables.
// Refresh each active query once, even when two placements show the same field.
export function useCardRelations(schema: Schema, live: LiveRecords) {
  const client = useQueryClient()
  const last = useRef<LiveRecords>(undefined)
  const disconnected = useRef(false)
  useEffect(() => {
    if (live.status === 'reconnecting') disconnected.current = true
    const row = live.rows[0]
    if (!row || live.status !== 'ready') return
    const previous = last.current
    last.current = live
    const reconnect = disconnected.current
    disconnected.current = false
    if (!previous) return
    const old = previous.rows[0]
    if (!reconnect && old === row && previous.relationCursors === live.relationCursors) return

    function refresh(filters: QueryFilters) {
      // An event can race the initial HTTP request. Invalidating alone would
      // reuse that pending request, whose snapshot may predate the change.
      void client.cancelQueries({ ...filters, fetchStatus: 'fetching' })
      void client.invalidateQueries(filters)
    }

    const ids = new Set<string>()
    for (const [field, { relation, targets }] of Object.entries(schema.fields)) {
      if (relation !== 'many' && relation !== 'parents') continue
      const changed = previous.relationCursors?.get(field) !== live.relationCursors?.get(field)
      // The authorized set can shrink without changing the source version
      // or identifying the member that just became inaccessible.
      const replaced = old.version === row.version && old !== row &&
        JSON.stringify(old.values[field]) !== JSON.stringify(row.values[field])
      if (!reconnect && !changed && !replaced) continue
      // A new source version already selects fresh query keys on render.
      if (old.version === row.version) {
        const membersOf = { object: schema.object, id: row.id, version: row.version, field }
        for (const target of targets ?? []) {
          refresh({ queryKey: ['crm', 'analytics', target, schema.revision, { membersOf }] })
        }
      }
      for (const member of readRelationMembers({ ...row, object: schema.object }, field, relation, '') ?? []) {
        if (member.canOpen && member.id) ids.add(member.id)
      }
    }
    if (ids.size) refresh({ queryKey: ['crm', 'relation'], predicate: query => {
      const id = query.meta?.memberId
      return typeof id === 'string' && ids.has(id)
    } })
  }, [client, live, schema])
}
