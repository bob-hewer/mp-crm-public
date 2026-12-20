import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { useBlocker } from 'react-router'
import type { useEntryPreferences } from '../entry-preferences'
import { SettingsDialogGuard } from '../ui/SettingsDialog'
import { MessageDialog } from '../ui/feedback/Feedback'
import { useLabels } from './runtime'
import { useDraftGuard } from '../unsaved'

type Status = 'idle' | 'saving' | 'failed'
type Action = () => void
type Destination = { run: Action; discardPage?: boolean }
type Forms = { dirty: number; saving: number }
const FormStatus = createContext<((change: Forms) => void) | undefined>(undefined)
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

// General settings can contain more than one form with a Save button.
// Count them separately so saving one does not clear another's warning.
export function useSettingsDraft(dirty: boolean, saving = false) {
  const report = useContext(FormStatus)
  useDraftGuard(dirty || saving)
  useLayoutEffect(() => {
    if (!report || !dirty && !saving) return
    report({ dirty: Number(dirty), saving: Number(saving) })
    return () => report({ dirty: -Number(dirty), saving: -Number(saving) })
  }, [report, dirty, saving])
}

function ConfirmLeave({ dark, decide }: { dark: boolean; decide: (leave: boolean) => void }) {
  const { t } = useLabels(dark)
  return <MessageDialog open tone="warning" dark={dark} title={t('unsaved')} onClose={() => decide(false)}
    confirm={{ label: t('leave'), onClick: () => decide(true) }} cancelLabel={t('cancel')} />
}

// One blocker owns links, programmatic navigation and Back/Forward. Keep
// the editor mounted until it has accepted the last edit in the queue.
export function AutosaveNavigation({ theme, dark = false, children }: {
  dark?: boolean; theme: ReturnType<typeof useEntryPreferences>['autosave']; children: ReactNode
}) {
  const [forms, update] = useReducer((current: Forms, change: Forms) => ({
    dirty: current.dirty + change.dirty, saving: current.saving + change.saving,
  }), { dirty: 0, saving: 0 })
  const [dialogs, countDialogs] = useReducer((count: number, change: number) => count + change, 0)
  const registerDialog = useCallback(() => {
    countDialogs(1)
    return () => countDialogs(-1)
  }, [])
  const [page, report] = useState<Status>('idle')
  // Some actions (the Permissions tab, sign-out) replace the editor
  // without changing the URL. Keep only the last requested destination.
  const [action, setAction] = useState<Destination>()
  // Confirming an object discard never waives a pending account write.
  const discarded = action?.discardPage && page === 'failed'
  // A protected dialog can open while Back or sign-out is waiting for
  // another write. Cancel that destination even if the write succeeds.
  const protectedDialog = dialogs > 0 && !discarded
  const failed = protectedDialog || !!theme.draft?.failure || page === 'failed' && !discarded
  const waiting = protectedDialog || theme.pending || page !== 'idle' && !discarded || forms.saving > 0
  const pending = waiting || forms.dirty > 0
  // The router changes state synchronously, but React can still render an
  // older blocker. Match the latest request and consume it before reset or
  // proceed so a correction cannot resume a cancelled navigation.
  const route = useRef<{ key: string; cancelled: boolean }>(undefined)
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    // A setting anchor on this same form does not unmount its inputs.
    const blocked = waiting || forms.dirty > 0 &&
      (currentLocation.pathname !== nextLocation.pathname || currentLocation.search !== nextLocation.search)
    route.current = blocked ? { key: nextLocation.key, cancelled: failed } : undefined
    setAction(undefined)
    return blocked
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
  function decide(leave: boolean) {
    if (action) {
      setAction(undefined)
      if (leave) action.run()
    } else if (blocker.state === 'blocked' && route.current?.key === blocker.location.key) {
      route.current = undefined
      if (leave) blocker.proceed()
      else blocker.reset()
    }
  }
  return <PageAutosave value={report}>
    <FormStatus value={update}>
      <SettingsDialogGuard value={registerDialog}>
        <AfterAutosave value={pending ? { page, defer } : undefined}>{children}</AfterAutosave>
      </SettingsDialogGuard>
      {!failed && !waiting && forms.dirty > 0 && (action || blocker.state === 'blocked' && !route.current?.cancelled) &&
        <ConfirmLeave dark={dark} decide={decide} />}
    </FormStatus>
  </PageAutosave>
}
