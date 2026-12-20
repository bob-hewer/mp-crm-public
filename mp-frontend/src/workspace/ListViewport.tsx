import { useEffectEvent, useLayoutEffect, useRef, type ReactNode } from 'react'
import { RecordRequestError } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { ListPosition } from './local-search'
import { useLabels } from './runtime'

export function listAccessLost(error: unknown) {
  return error instanceof RecordRequestError && [401, 403, 404].includes(error.status)
}

// Several short responses or collapsed branches can leave the end in view
// without another scroll event. Recheck after each accepted page and resize.
export function ListViewport({ dark, pages, more, loading, error, scroll, criteria, children }: {
  dark: boolean
  pages: number
  scroll?: ListPosition
  criteria: string
  more?: () => void
  loading: boolean
  error?: unknown
  children: ReactNode
}) {
  const { t, action, problem } = useLabels(dark)
  const viewport = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  // Back from another screen can remount the list. Restore only its
  // geometry, fetching fresh pages until the saved position fits.
  const saved = scroll?.position
  const target = useRef(saved?.criteria === criteria ? saved.top : 0)
  useLayoutEffect(() => {
    if (!scroll) return
    const element = viewport.current!
    const remember = () => {
      scroll.position = { criteria, top: element.scrollTop, left: 0 }
    }
    if (target.current && (element.scrollHeight - element.clientHeight >= target.current || !more)) {
      element.scrollTop = target.current
      target.current = 0
    }
    if (!target.current) remember()
    element.addEventListener('scroll', remember)
    return () => element.removeEventListener('scroll', remember)
  }, [scroll, criteria, pages, !!more])
  const ready = !!more && !loading && !error
  const advance = useEffectEvent(() => { if (ready) more?.() })
  useLayoutEffect(() => {
    if (!ready) return
    const element = viewport.current!
    function check() {
      if (element.clientHeight && (target.current || element.scrollHeight - element.clientHeight - element.scrollTop <= 240)) advance()
    }
    const observer = new ResizeObserver(check)
    observer.observe(element)
    observer.observe(content.current!)
    element.addEventListener('scroll', check)
    check()
    return () => {
      observer.disconnect()
      element.removeEventListener('scroll', check)
    }
  }, [ready, pages])
  return <div ref={viewport} data-list-scroll="" className="min-h-0 flex-1 overflow-auto">
    <div ref={content}>{children}</div>
    {loading && <ShellLoading>{t('loading')}</ShellLoading>}
    {!!error && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(error)} />
      <ButtonControl label={t('retry')} appearance={action} disabled={loading} onClick={more} />
    </div>}
  </div>
}
