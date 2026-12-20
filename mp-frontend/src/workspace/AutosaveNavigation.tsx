import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useBlocker } from 'react-router'
import type { useEntryPreferences } from '../entry-preferences'
import { useDraftGuard } from '../unsaved'

type Status = 'idle' | 'saving' | 'failed'
type Action = () => void
type Destination = { run: Action; discardPage?: boolean }
const PageAutosave = createContext<((status: Status) => void) | undefined>(undefined)
const AfterAutosave = createContext<{
  page: Status
  defer: (action: Destination) => void
} | undefined>(undefined)

export function useAfterAutosave(confirmDiscard?: (next: Action) => void) {
  const guard = useContext(AfterAutosave)
  if (!guard || confirmDiscard && guard.page === 'idle') return
  return (run: Action) => {
    if (confirmDiscard && guard.page === 'failed') {
      confirmDiscard(() => guard.defer({ run, discardPage: true }))
    } else guard.defer({ run })
  }
}

export function usePageAutosave(pending: boolean, failed: boolean) {
  const report = useContext(PageAutosave)
  useDraftGuard(pending)
  useLayoutEffect(() => {
    report?.(!pending ? 'idle' : failed ? 'failed' : 'saving')
    return () => report?.('idle')
  }, [report, pending, failed])
}

// One blocker owns links, programmatic navigation and Back/Forward. Keep
// the editor mounted until it has accepted the last edit in the queue.
export function AutosaveNavigation({ theme, children }: {
  theme: ReturnType<typeof useEntryPreferences>['autosave']; children: ReactNode
}) {
  const [page, report] = useState<Status>('idle')
  // Some actions (the Permissions tab, sign-out) replace the editor
  // without changing the URL. Keep only the last requested destination.
  const [action, setAction] = useState<Destination>()
  // Confirming an object discard never waives a pending account write.
  const discarded = action?.discardPage && page === 'failed'
  const failed = !!theme.draft?.failure || page === 'failed' && !discarded
  const pending = theme.pending || page !== 'idle' && !discarded
  // The router changes state synchronously, but React can still render an
  // older blocker. Match the latest request and consume it before reset or
  // proceed so a correction cannot resume a cancelled navigation.
  const route = useRef<{ key: string; cancelled: boolean }>(undefined)
  const blocker = useBlocker(({ nextLocation }) => {
    route.current = pending ? { key: nextLocation.key, cancelled: failed } : undefined
    setAction(undefined)
    return pending
  })
  function defer(next: Destination) {
    if (route.current) route.current.cancelled = true
    setAction(next)
  }
  useEffect(() => {
    const request = route.current
    if (request && failed) request.cancelled = true
    if (request && blocker.state === 'blocked' && blocker.location.key === request.key && (request.cancelled || !pending)) {
      route.current = undefined
      if (request.cancelled) blocker.reset()
      else blocker.proceed()
    }
    if (action && (failed || !pending)) {
      setAction(undefined)
      if (!failed) action.run()
    }
  }, [action, blocker, failed, pending])
  return <PageAutosave value={report}>
    <AfterAutosave value={pending ? { page, defer } : undefined}>{children}</AfterAutosave>
  </PageAutosave>
}
