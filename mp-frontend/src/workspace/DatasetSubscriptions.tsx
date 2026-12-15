import { createContext, useCallback, useContext, useEffect, useEffectEvent, useMemo, useState, type ReactNode } from 'react'
import type { z } from 'zod'
import { RecordRequestError } from '../records'
import { type scope, usePresentationUpdates } from './presentation'

type Scope = z.infer<typeof scope>
type MembershipObjects = { source: string; target: string }
type Subscriber = { scope: Scope; reload: () => void }
const Subscriptions = createContext<((entry: Subscriber) => () => void) | null>(null)

// A card or dashboard follows each dependency once, from the earliest snapshot.
export function DatasetSubscriptions({ csrfToken, children, mode }: {
  csrfToken: string; children: ReactNode; mode: 'periodic' | 'changes'
}) {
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
  }, mode)
  return <Subscriptions.Provider value={subscribe}>{children}</Subscriptions.Provider>
}

export function useDatasetUpdates(current: Scope | undefined, csrfToken: string, refresh: () => void, membership?: MembershipObjects) {
  const subscribe = useContext(Subscriptions)
  const reload = useEffectEvent(refresh)
  // The card socket covers its own version and direct member edits. A
  // virtual measure or filter can also read a third object, such as a rate.
  const { source, target } = membership ?? {}
  const scope = useMemo(() => {
    if (!current || !source) return current
    const objects = current.objects.filter(object => object !== source && object !== target)
    return objects.length ? { ...current, objects } : undefined
  }, [current, source, target])
  useEffect(() => {
    if (subscribe && scope) return subscribe({ scope, reload: () => reload() })
  }, [scope, subscribe])
  // The same drilldown is also available on the object's Analytics tab.
  usePresentationUpdates(subscribe ? undefined : scope, csrfToken, refresh, membership ? 'changes' : 'periodic')
}

// Infinite queries retain earlier pages when a later request fails. Never
// display those rows under new grants or keep following a refused source.
export function useDatasetPages(result: {
  data?: { pages: { scope: Scope }[] }
  error: unknown
  refetch: (options: { cancelRefetch: boolean }) => Promise<unknown>
}, csrfToken: string, membership?: MembershipObjects) {
  const pages = result.data?.pages
  const current = pages?.[0]?.scope
  const stale = pages?.some(page => page.scope.acl !== current?.acl)
  const error = result.error ?? (stale ? new RecordRequestError(409) : undefined)
  const reload = () => void result.refetch({ cancelRefetch: !!membership })
  useDatasetUpdates(error ? undefined : current, csrfToken, reload, membership)
  return { error, reload }
}
