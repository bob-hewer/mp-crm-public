import { hashKey } from '@tanstack/react-query'
import { Field } from '@base-ui/react/field'
import {
  createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
  type Dispatch, type ReactNode, type SetStateAction,
} from 'react'
import { previewRelatedValues, type RelationBinding, type RelationPreview } from '../relations'
import { useFieldPresentation } from './field-presentation'
import { createRecordPatcher, recordNeedsReload, RecordRequestError, type RecordProjection, type RecordRow, type RecordValues } from '../records'

type RecordEditor = {
  save: ReturnType<typeof createRecordPatcher>
  snapshot?: RecordRow & { object: string }
  paused?: boolean
  preview: (change: RelationPreview) => () => void
  error: string
  conflict: string
}

const RecordContext = createContext<RecordEditor | null>(null)

type FieldProps = Pick<RecordEditor, 'error' | 'conflict'> & {
  object: string
  csrfToken: string
  paused?: boolean
} & ({ snapshot: RecordRow; id?: never; version?: never; children: ReactNode | ((row: RecordRow) => ReactNode) }
  | { snapshot?: never; id: string; version: number; children: ReactNode })

// A session owns one queue. A new row revision must not remount editors or
// turn a second edit into a concurrent write against the old version.
export function RecordFields(props: FieldProps) {
  const { object, csrfToken, error, conflict, children } = props
  const { id, version } = props.snapshot ?? props
  const snapshot = useMemo(() => props.snapshot && { ...props.snapshot, object }, [props.snapshot, object])
  const [previews, setPreviews] = useState<RelationPreview[]>([])
  const preview = useCallback((change: RelationPreview) => {
    setPreviews(previous => [...previous, change])
    return () => setPreviews(previous => previous.filter(item => item !== change))
  }, [])
  const session = useMemo(() => {
    const controller = new AbortController()
    const save = createRecordPatcher({ object, id, version, csrfToken }, controller.signal)
    return { controller, save, key: crypto.randomUUID(), mounted: false }
  }, [object, id, csrfToken])
  useLayoutEffect(() => {
    session.mounted = true
    return () => {
      session.mounted = false
      // StrictMode immediately reuses the session on its second setup.
      queueMicrotask(() => { if (!session.mounted) session.controller.abort() })
    }
  }, [session])
  useLayoutEffect(() => {
    if (snapshot) session.save.observe(snapshot)
    else session.save.observeVersion(version)
  }, [session, snapshot, version])
  let display = props.snapshot
  if (display && previews.length) {
    display = { ...display, relatedValues: previewRelatedValues(display.relatedValues, previews) }
  }
  return (
    <RecordContext.Provider key={session.key} value={{ save: session.save, snapshot, error, conflict, preview, paused: props.paused }}>
      {typeof children === 'function' ? display && children(display) : children}
    </RecordContext.Provider>
  )
}

// While the visible target differs from the server row, none of the old
// target's dependent values belong next to the newly selected title.
type Target = { id?: string; object?: string; canOpen: boolean; preview?: RecordValues }
export function useRelationProjection(binding: RelationBinding, value: Target | null | undefined, records: readonly Target[]) {
  const record = useContext(RecordContext)
  const values = record?.snapshot?.values
  const preview = record?.preview
  const mismatch = !!values && (
    (binding.id && (values[binding.id] ?? undefined) !== value?.id) ||
    (binding.type && (values[binding.type] ?? undefined) !== value?.object)
  )
  const object = binding.parent ? value?.object : undefined
  const projected = mismatch && value?.canOpen && value.id
    ? value.preview ?? records.find(item => item.canOpen && item.id === value.id && (!binding.parent || item.object === object))?.preview
    : undefined
  // Candidate lists can be rebuilt on render with identical attributes.
  const key = hashKey([projected])
  const attributes = useEffectEvent(() => projected)
  useLayoutEffect(() => {
    if (mismatch && preview) return preview({ field: binding.key, object, values: attributes() })
  }, [mismatch, preview, binding.key, object, key])
}

export type PreparedDraft<T> = { value: T; warning?: string } | { issue: string }
type Diagnostic = { issue?: string; warning?: string }

type Change = {
  check?: () => Diagnostic
  cancel: () => void
  save: (record: RecordEditor | null) => Promise<void> | undefined
}

type FieldSession = {
  editing: boolean
  begin: () => void
  finish: (save: boolean) => void
  stage: (change: Change) => void
}

const Session = createContext<FieldSession | null>(null)
export function useFieldSession() {
  return useContext(Session)
}

// Collections with partially visible members must write only the changes
// relative to the submitted baseline. Plain fields encode one PATCH payload.
type FieldWriter<T> = ((value: T) => RecordValues) | {
  sameMembers: (left: T, right: T) => boolean
  write: (save: RecordEditor['save'], previous: T, next: T) => Promise<(RecordProjection & { version: number }) | undefined> | undefined
}

// Bind one logical value per field. A compound control supplies its whole tuple
// and serializes the writable attributes together at the end of the edit.
export function useFieldDraft<T>(
  initial: T | (() => T),
  writer?: FieldWriter<T>,
  readSaved?: (row: RecordProjection) => T,
  prepare?: (draft: T) => PreparedDraft<T>,
): [T, Dispatch<SetStateAction<T>>] {
  const session = useFieldSession()
  const { admin } = useFieldPresentation()
  const record = useContext(RecordContext)
  const snapshot = admin ? undefined : record?.snapshot
  const [value, setDraft] = useState<T>(() => {
    if (snapshot && readSaved) return readSaved(snapshot)
    return typeof initial === 'function' ? (initial as () => T)() : initial
  })
  // A picker can stage and finish in the same event, before React renders.
  const current = useRef(value)
  // While a PATCH is pending, a second edit starts from the submitted value.
  // A rejection restores the last acknowledged baseline without replacing newer input.
  const accepted = useRef(value)
  const baseline = useRef(value)
  const submitted = useRef(0)
  const dirty = useRef(false)
  const editOrigin = useRef(value)
  const sending = useRef(false)
  const seenVersion = useRef(snapshot?.version ?? 0)
  // The field decoder reads one complete projection, even for an unchanged
  // version (a related record can be renamed independently). Never splice
  // a new identity into an older label, avatar or permission.
  useLayoutEffect(() => {
    if (!snapshot || !readSaved || snapshot.version < seenVersion.current) return
    seenVersion.current = snapshot.version
    const saved = readSaved(snapshot)
    accepted.current = saved
    if (sending.current) {
      // A matching socket update can carry a newer title, avatar or access
      // decision before the response to our write arrives.
      const matches = typeof writer === 'function'
        ? hashKey([writer(saved)]) === hashKey([writer(baseline.current)])
        : writer?.sameMembers(saved, baseline.current)
      if (!matches) return
    }
    baseline.current = saved
    if (!dirty.current) {
      current.current = saved
      setDraft(saved)
    }
  }, [snapshot])
  const prepareNow = useRef(prepare)
  useLayoutEffect(() => { prepareNow.current = prepare }, [prepare])

  function setValue(next: SetStateAction<T>) {
    const input = typeof next === 'function' ? (next as (value: T) => T)(current.current) : next
    if (!dirty.current) editOrigin.current = baseline.current
    dirty.current = true
    current.current = input
    setDraft(input)
    let draft = input
    session?.stage({
      check: prepare && (() => {
        const result = (prepareNow.current ?? prepare)(input)
        if ('issue' in result) return result
        draft = result.value
        return { warning: result.warning }
      }),
      cancel() {
        dirty.current = false
        current.current = baseline.current
        setDraft(baseline.current)
      },
      save(record) {
        // Only a commit promotes unfinished collection input to a saved row.
        if (!Object.is(draft, input) && Object.is(current.current, input)) {
          current.current = draft
          setDraft(draft)
        }
        if (Object.is(baseline.current, draft)) {
          dirty.current = false
          return
        }
        if (!record) {
          dirty.current = false
          accepted.current = baseline.current = draft
          return
        }
        if (record.paused) throw new RecordRequestError(503)
        if (!writer) throw new Error('A record field needs a writable attribute mapping')
        let operation
        if (typeof writer === 'function') {
          const values = writer(draft)
          // A compound CRM field is one write unit. The Go codec requires
          // all stored roles together, including both keys of a parent link.
          const confirmed = hashKey([writer(baseline.current)])
          if (hashKey([values]) === confirmed) {
            dirty.current = false
            current.current = baseline.current
            setDraft(baseline.current)
            return
          }
          // A remote change of this same field must not silently win or
          // be overwritten by sending our draft with its newer version.
          if (snapshot && hashKey([writer(editOrigin.current)]) !== confirmed) {
            throw new RecordRequestError(409)
          }
          // Another field may still be saving. Recheck our own baseline
          // when this command reaches the front of the queue.
          operation = record.save(values, readSaved && (row => hashKey([writer(readSaved(row))]) === confirmed))
        } else {
          // Diff from what the user actually edited. Other users may have
          // added members while the picker was open.
          operation = writer.write(record.save, editOrigin.current, draft)
          if (!operation) {
            dirty.current = false
            current.current = baseline.current
            setDraft(baseline.current)
            return
          }
        }
        dirty.current = false
        sending.current = true
        const request = ++submitted.current
        baseline.current = draft
        return operation.then(row => {
          if (row) seenVersion.current = Math.max(seenVersion.current, row.version)
          const saved = row && readSaved ? readSaved(row) : draft
          accepted.current = saved
          // Keep the new baseline for Escape without overwriting a newer edit.
          if (request !== submitted.current) return
          sending.current = false
          baseline.current = saved
          if (!dirty.current && !Object.is(current.current, saved)) {
            current.current = saved
            setDraft(saved)
          }
        }, error => {
          if (request === submitted.current) {
            sending.current = false
            dirty.current = true
            baseline.current = accepted.current
            if (!recordNeedsReload(error)) editOrigin.current = accepted.current
          }
          throw error
        })
      },
    })
  }
  return [value, setValue]
}

type Props = {
  fieldType: string
  className: string
  disabled: boolean
  issue?: string
  children: (editing: boolean, error?: string, warning?: string) => ReactNode
}

// The focus boundary includes React portals. Moving between segments or into
// a popup can dispatch blur before the destination receives its focus event.
export function EditableField({ fieldType, className, disabled, issue, children }: Props) {
  const { linear, admin, locale } = useFieldPresentation()
  const record = useContext(RecordContext)
  const [editing, setEditing] = useState(false)
  const [{ issue: error, warning }, setDiagnostic] = useState<Diagnostic>({})
  // Keep the accepted advisory across Escape and retranslate it on locale changes.
  const acceptedWarning = useRef<Change['check']>(undefined)
  const active = useRef(false)
  const correcting = useRef(false)
  const change = useRef<Change | null>(null)
  const generation = useRef(0)
  const leave = useRef<ReturnType<typeof setTimeout>>(undefined)
  const optionKey = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => {
    clearTimeout(leave.current)
    clearTimeout(optionKey.current)
  }, [])

  // Reformat a visible local issue without staging the value or retrying a save.
  useEffect(() => {
    if (correcting.current && change.current) setDiagnostic(change.current.check?.() ?? {})
    else if (acceptedWarning.current) setDiagnostic(acceptedWarning.current())
  }, [locale])

  function begin() {
    if (disabled) return
    active.current = true
    setEditing(true)
  }

  function finish(save: boolean) {
    if (!active.current) return
    clearTimeout(leave.current)
    active.current = false
    setEditing(false)
    const pending = change.current
    if (!pending) return
    const diagnostic = save ? pending.check?.() : acceptedWarning.current?.()
    if (diagnostic?.issue) {
      // Hold the raw input and its cancellation baseline until the user
      // corrects it or cancels. A failed check must never reach the writer.
      correcting.current = true
      setDiagnostic(diagnostic)
      return
    }
    correcting.current = !!diagnostic?.warning
    change.current = null
    setDiagnostic(diagnostic ?? {})
    if (!save) return pending.cancel()
    acceptedWarning.current = diagnostic?.warning ? pending.check : undefined
    function failed(reason: unknown) {
      if (!record) return
      change.current ??= pending
      setDiagnostic({ issue: recordNeedsReload(reason) ? record.conflict : record.error })
    }
    try {
      // Administrative values belong to the enclosing form. Finalize local
      // collection entries without ever dispatching a record PATCH.
      const request = pending.save(admin ? null : record)
      if (!request) return
      const edit = ++generation.current
      void request.catch(reason => {
        if (edit === generation.current) failed(reason)
      })
    } catch (reason) {
      failed(reason)
    }
  }

  const session: FieldSession = {
    editing: admin || editing, begin, finish,
    stage(next) {
      begin()
      change.current = next
      if (correcting.current) setDiagnostic(next.check?.() ?? {})
    },
  }

  return (
    <Field.Root disabled={disabled} invalid={!!(issue || error)} className={className} data-field-type={fieldType}
      data-field-layout={linear ? 'linear' : 'tile'} data-field-usage={admin ? 'admin' : 'card'}
      data-field-mode={session.editing ? 'edit' : 'view'}
      onFocusCapture={event => {
        clearTimeout(leave.current)
        if (!event.target.closest('[data-field-view]')) begin()
      }}
      onBlurCapture={event => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        clearTimeout(leave.current)
        leave.current = setTimeout(() => finish(true), 0)
      }}
      onKeyDownCapture={event => {
        if (admin || !active.current || event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key !== 'Escape' && event.key !== 'Enter') return
        const target = event.target as HTMLElement
        const field = event.currentTarget
        const enter = event.key === 'Enter'
        if (!field.contains(target) && target.closest('[role="dialog"]')) return
        // Some option lists continue the same edit by focusing another segment.
        if (enter && target.closest('[data-field-enter]')) return
        // The first Escape dismisses the inline command menu in a rich text editor.
        if (!enter && target.matches('[contenteditable][aria-activedescendant]')) return
        // Escape can reach the trigger before the popup has focused an option.
        // In both cases let the popup close before releasing restored focus.
        const closingSelect = !enter && target.matches('button[role="combobox"][aria-expanded="true"]')
        if (closingSelect || target.closest('[role="option"]') || (enter && target.hasAttribute('aria-activedescendant'))) {
          // Let Base UI select and restore focus first. A Create option may have
          // opened a dialog, which should retain focus and the pending edit.
          if (!enter) finish(false)
          clearTimeout(optionKey.current)
          optionKey.current = setTimeout(() => {
            const focused = field.ownerDocument.activeElement
            if (focused instanceof HTMLElement && field.contains(focused)) {
              finish(enter)
              focused.blur()
            }
          }, 0)
          return
        }
        if (enter && target.closest('a,button:not([role="switch"]),input[type="file"]')) return
        event.preventDefault()
        finish(enter)
        target.blur()
      }}>
      <Session.Provider value={session}>{children(session.editing, error, warning)}</Session.Provider>
    </Field.Root>
  )
}
