import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { quiet, useSubject } from './runtime'

// Only the two public directory projections are shared with workflow settings.
// The issue and rotation responses stay inside the integration dialogs.
export const keyPath = 'admin/api-keys'
export const hookPath = 'admin/webhooks'
export const keyInfo = z.object({
  id: z.guid(), userId: z.guid(), name: z.string(), scopes: z.string().array(),
  createdAt: z.iso.datetime({ offset: true }), revokedAt: z.iso.datetime({ offset: true }).optional(),
})
export const hook = z.object({ id: z.guid(), keyId: z.guid(), object: z.string(), origin: z.string(), actions: z.string().array() })
const keys = z.object({ items: keyInfo.array(), more: z.boolean() })
const subscriptions = z.object({ items: hook.array() })
export const invalidName = (text: string) => Array.from(text).length > 160 || /\p{Cc}/u.test(text)
export const keyPageSize = 50

export function useIntegrationDirectory(enabled = true) {
  const subject = useSubject()
  const [term, type] = useState('')
  const [selection, select] = useState({ search: '', offset: 0 })
  const { search, offset } = selection
  const invalid = invalidName(term.trim())
  useEffect(() => {
    if (invalid || term.trim() === search) return
    const timer = setTimeout(() => select({ search: term.trim(), offset: 0 }), 250)
    return () => clearTimeout(timer)
  }, [term, search, invalid])
  const result = useQuery({
    ...quiet, enabled, queryKey: ['crm', 'apiKeys', subject, search, offset],
    queryFn: async ({ signal }) => {
      const query = new URLSearchParams({ limit: String(keyPageSize), offset: String(offset) })
      if (search) query.set('search', search)
      return keys.parse(await request(keyPath + '?' + query, { method: 'GET' }, signal))
    },
  })
  return { term, type, select, search, offset, invalid, result }
}

export function useSubscriptions(id?: string) {
  const subject = useSubject()
  return useQuery({
    ...quiet, queryKey: ['crm', 'webhooks', subject, id], enabled: !!id,
    queryFn: async ({ signal }) => subscriptions.parse(await request(hookPath + '?keyId=' + id, { method: 'GET' }, signal)),
  })
}
