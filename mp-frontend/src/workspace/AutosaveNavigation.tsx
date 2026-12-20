import { createContext, useContext, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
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
  const blocker = useBlocker(pending)
  function defer(next: Destination) {
    if (blocker.state === 'blocked') blocker.reset()
    setAction(next)
  }
  useEffect(() => {
    if (blocker.state === 'blocked') {
      setAction(undefined)
      if (failed) blocker.reset()
      else if (!pending) blocker.proceed()
    } else if (action && (failed || !pending)) {
      setAction(undefined)
      if (!failed) action.run()
    }
  }, [action, blocker, failed, pending])
  return <PageAutosave value={report}>
    <AfterAutosave value={pending ? { page, defer } : undefined}>{children}</AfterAutosave>
  </PageAutosave>
}
