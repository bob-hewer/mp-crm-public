import { createContext, useCallback, useContext, useEffect, useEffectEvent, useState, type ReactNode } from 'react'
import type { z } from 'zod'
import { RecordRequestError } from '../records'
import { type scope, usePresentationUpdates } from './presentation'

type Scope = z.infer<typeof scope>
type Subscriber = { scope: Scope; reload: () => void }
const Subscriptions = createContext<((entry: Subscriber) => () => void) | null>(null)

// A dashboard shares the browser's connection budget with open cards.
// Follow the earliest snapshot, then reread only affected sources on a push.
// The presentation timer also refreshes dependencies beyond the socket limit.
export function DashboardSubscriptions({ csrfToken, children }: { csrfToken: string; children: ReactNode }) {
  const [entries, update] = useState<Subscriber[]>([])
  const subscribe = useCallback((entry: Subscriber) => {
    update(current => [...current, entry])
    return () => update(current => current.filter(item => item !== entry))
  }, [])
  const current = entries.length ? {
    revision: entries[0].scope.revision,
    acl: Math.max(...entries.map(item => item.scope.acl)),
    cursor: Math.min(...entries.map(item => item.scope.cursor)),
    objects: Array.from(new Set(entries.flatMap(item => item.scope.objects))).sort(),
  } : undefined
  usePresentationUpdates(current, csrfToken, object => {
    for (const entry of entries) if (!object || entry.scope.objects.includes(object)) entry.reload()
  })
  return <Subscriptions.Provider value={subscribe}>{children}</Subscriptions.Provider>
}

export function useDatasetUpdates(current: Scope | undefined, csrfToken: string, refresh: () => void) {
  const subscribe = useContext(Subscriptions)
  const reload = useEffectEvent(refresh)
  useEffect(() => {
    if (subscribe && current) return subscribe({ scope: current, reload: () => reload() })
  }, [current, subscribe])
  // The same drilldown is also available on the object's Analytics tab.
  usePresentationUpdates(subscribe ? undefined : current, csrfToken, refresh)
}

// Infinite queries retain earlier pages when a later request fails. Never
// display those rows under new grants or keep following a refused source.
export function useDatasetPages(result: {
  data?: { pages: { scope: Scope }[] }
  error: unknown
  refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>
}, csrfToken: string) {
  const pages = result.data?.pages
  const current = pages?.[0]?.scope
  const stale = pages?.some(page => page.scope.acl !== current?.acl)
  const error = result.error ?? (stale ? new RecordRequestError(409) : undefined)
  const reload = () => void result.refetch({ cancelRefetch: false })
  useDatasetUpdates(error ? undefined : current, csrfToken, reload)
  return { error, reload }
}
