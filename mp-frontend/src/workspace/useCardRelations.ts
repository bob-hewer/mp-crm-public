import { hashKey, useQueryClient, type QueryFilters } from '@tanstack/react-query'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { LiveRecords } from '../record-live'
import { readRelationMembers } from '../relations'
import { useSubject } from './runtime'
import type { Schema } from './schema'

// A card save changes the versioned query keys even for unchanged widgets.
// Only bridge the pending interval within the same authorized view. The
// retained value is for rendering only, never a cache hit or a write source.
export function useCardDisplay<T>(scope: unknown[] | undefined, data: T | undefined, pending: boolean) {
  const subject = useSubject()
  const key = scope && hashKey([subject, ...scope])
  const [last, remember] = useState<{ key: string; data: T }>()
  useLayoutEffect(() => {
    if (!pending || !key) remember(key && data !== undefined ? { key, data } : undefined)
    else remember(previous => previous?.key === key ? previous : undefined)
  }, [key, data, pending])
  return data === undefined && pending && key && last?.key === key ? last.data : data
}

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
    if (!previous || previous.rows[0]?.id !== row.id) return
    const old = previous.rows[0]
    if (!reconnect && old === row && previous.relationCursors === live.relationCursors) return

    function refresh(filters: QueryFilters) {
      // An event can race the initial HTTP request. Invalidating alone would
      // reuse that pending request, whose snapshot may predate the change.
      void client.cancelQueries({ ...filters, fetchStatus: 'fetching' })
      void client.invalidateQueries(filters)
    }

    // Counts and open activity panels share unversioned page keys. Refresh
    // them on a new snapshot without dropping the previous display in flight.
    if (reconnect || old.version !== row.version) {
      refresh({ queryKey: ['crm', 'activity', 'records/' + schema.object + '/' + row.id + '/history'] })
      refresh({ queryKey: ['crm', 'files', schema.object, row.id] })
      refresh({ queryKey: ['crm', 'tasks', schema.object, row.id] })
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
