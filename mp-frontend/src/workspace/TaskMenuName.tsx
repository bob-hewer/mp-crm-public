import { Alert } from '../components/ui/alert'
import { useEffect, useRef, useState, type RefObject } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { RecordRequestError } from '../records'
import { useLabels } from './runtime'
import { taskIssueText } from './TaskPlanReview'

type Props = {
  ref: RefObject<HTMLInputElement | null>
  dark: boolean
  initial?: string
  placeholder?: string
  conflict?: string
  save: (name: string, key: string) => Promise<string | void> | void
  finish: (open?: string) => void
}

export function TaskMenuName({ ref, dark, initial = '', placeholder, conflict, save, finish }: Props) {
  const { i18n, problem, action } = useLabels(dark)
  const attempt = useRef<{ name: string; key: string }>(undefined)
  const [error, report] = useState<string>()
  const [busy, setBusy] = useState(false)
  // A new row changes the position of everything below it. Wait for the
  // original pointer target to receive its click before replacing that row.
  const pointer = useRef(false)
  const deferred = useRef<(() => void) | undefined>(undefined)
  useEffect(() => {
    const controller = new AbortController()
    const options = { capture: true, signal: controller.signal }
    function release() {
      pointer.current = false
      const apply = deferred.current
      deferred.current = undefined
      if (apply) setTimeout(apply, 0)
    }
    document.addEventListener('pointerdown', () => { pointer.current = true }, options)
    document.addEventListener('pointerup', release, options)
    document.addEventListener('pointercancel', release, options)
    window.addEventListener('blur', release, { signal: controller.signal })
    return () => controller.abort()
  }, [])
  async function commit(input: HTMLInputElement, enter: boolean) {
    if (busy || (error || conflict !== undefined) && !enter) return
    const name = input.value.trim()
    if (!name || name === initial) return finish()
    if (attempt.current?.name !== name) attempt.current = { name, key: crypto.randomUUID() }
    setBusy(true)
    report(undefined)
    try {
      const id = await save(name, attempt.current.key)
      // A blur or another selection while saving owns the next destination.
      finish(enter && id && input === document.activeElement ? id : undefined)
    } catch (error) {
      if (initial && error instanceof RecordRequestError && error.status === 409) attempt.current = undefined
      report(error instanceof RecordRequestError && error.issues.length ? taskIssueText(error.issues, i18n) : problem(error))
      setBusy(false)
    }
  }
  return <div className="min-w-0 flex-1">
    <input ref={ref} autoFocus defaultValue={initial} placeholder={placeholder} aria-label={i18n._('navigation.label')}
      className="w-full min-w-0 cursor-text bg-transparent p-0 text-inherit outline-none selection:bg-accent/40"
      style={{ font: 'inherit' }} maxLength={128} readOnly={busy} aria-invalid={!!error}
      onFocus={event => event.currentTarget.select()} onChange={() => report(undefined)}
      onBlur={event => {
        const input = event.currentTarget
        if (pointer.current) deferred.current = () => void commit(input, false)
        else void commit(input, false)
      }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.nativeEvent.isComposing || event.key !== 'Enter' && event.key !== 'Escape') return
        event.preventDefault()
        if (busy) return
        if (event.key === 'Escape') finish()
        else void commit(event.currentTarget, true)
      }} />
    {(error || conflict !== undefined) && <Alert variant="destructive" className="wrap-anywhere">
      {error}
      {conflict !== undefined && <>
        <p>{i18n._('builder.serverValue')} · {conflict}</p>
        <ButtonControl label={i18n._('settings.retry')} appearance={{ ...action, size: 'xs' }} disabled={busy}
          onClick={() => ref.current && void commit(ref.current, true)} />
      </>}
    </Alert>}
  </div>
}
