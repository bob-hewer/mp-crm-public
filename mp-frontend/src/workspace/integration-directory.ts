import { useQuery } from '@tanstack/react-query'
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ListQueries, useLocalSearch } from './local-search'
import { quiet, useSubject } from './runtime'

// Only safe directory projections are shared with workflow settings.
// The issue and rotation responses stay inside the integration dialogs.
export const keyPath = 'admin/api-keys'
export const hookPath = 'admin/webhooks'
export const outgoingPath = 'admin/outgoing'
export const outgoingSummary = z.object({
  activeVersion: z.int().nonnegative().optional(),
  id: z.guid(), label: z.string(), object: z.string(), active: z.boolean(), revision: z.int().positive(),
  primaryDisabled: z.boolean().optional(), additionalActive: z.boolean().optional(),
})
export const keyInfo = z.object({
  id: z.guid(), userId: z.guid(), name: z.string(), scopes: z.string().array(),
  createdAt: z.iso.datetime({ offset: true }), revokedAt: z.iso.datetime({ offset: true }).optional(),
})
export const hook = z.object({ id: z.guid(), keyId: z.guid(), object: z.string(), origin: z.string(), actions: z.string().array() })
export const keys = z.object({ items: keyInfo.array(), more: z.boolean() })
const subscriptions = z.object({ items: hook.array() })
export const invalidName = (text: string) => Array.from(text).length > 160 || /\p{Cc}/u.test(text)
export const keyPageSize = 50

export function useIntegrationDirectory(term: string) {
  return useDirectory(term, keyPath, keys, true)
}

export function useDirectoryPage<T>(scope: string, path: string, schema: z.ZodType<T>, enabled = true) {
  const [term, type] = useLocalSearch(scope)
  const memory = useContext(ListQueries)?.directories
  const page = useDirectory(term, path, schema, enabled, memory?.get(scope))
  const { search, offset, invalid, result } = page
  const viewport = useRef<HTMLElement>(null)
  const ready = enabled && result.isSuccess && !invalid && term.trim() === search
  useLayoutEffect(() => {
    const element = viewport.current
    if (!ready || !memory || !element) return
    const previous = memory.get(scope)
    element.scrollTop = previous?.search === search && previous.offset === offset ? previous.top : 0
    const remember = () => memory.set(scope, { search, offset, top: element.scrollTop })
    remember()
    element.addEventListener('scroll', remember)
    return () => element.removeEventListener('scroll', remember)
  }, [ready, memory, scope, search, offset])
  return { ...page, term, type, viewport }
}

function useDirectory<T>(term: string, path: string, schema: z.ZodType<T>, enabled: boolean, initial?: { search: string; offset: number }) {
  const subject = useSubject()
  const invalid = invalidName(term.trim())
  const [selection, select] = useState(() => ({
    search: invalid ? '' : term.trim(), offset: !invalid && initial?.search === term.trim() ? initial.offset : 0,
  }))
  const { search, offset } = selection
  useEffect(() => {
    if (invalid || term.trim() === search) return
    const timer = setTimeout(() => select({ search: term.trim(), offset: 0 }), 250)
    return () => clearTimeout(timer)
  }, [term, search, invalid])
  const result = useQuery({
    ...quiet, enabled, queryKey: ['crm', path === keyPath ? 'apiKeys' : path, subject, search, offset],
    queryFn: async ({ signal }) => {
      const query = new URLSearchParams({ limit: String(keyPageSize), offset: String(offset) })
      if (search) query.set('search', search)
      return schema.parse(await request(path + '?' + query, { method: 'GET' }, signal))
    },
  })
  return { select, search, offset, invalid, result }
}

export function useSubscriptions(id?: string) {
  const subject = useSubject()
  return useQuery({
    ...quiet, queryKey: ['crm', 'webhooks', subject, id], enabled: !!id,
    queryFn: async ({ signal }) => subscriptions.parse(await request(hookPath + '?keyId=' + id, { method: 'GET' }, signal)),
  })
}
