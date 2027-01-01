import { EditCancelled, type ChooseEdit } from '../compare-edit'
import { useEditConflict } from './EditConflict'
import { hashKey } from '@tanstack/react-query'
import { Field } from '@base-ui/react/field'
import {
  createContext, useCallback, useContext, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState,
  type Dispatch, type ReactNode, type SetStateAction,
} from 'react'
import { previewRelatedValues, type RelationBinding, type RelationPreview } from '../relations'
import { useFieldPresentation } from './field-presentation'
import { fieldFeedback, feedbackLabels, type FieldAddress } from './feedback/messages'
import { createRecordPatcher, RecordEditCancelled, type ResolveRebooking, recordNeedsReload, RecordRequestError, type RecordProjection, type RecordRow, type RecordValues } from '../records'

export type RecordPending = false | 'field' | 'command'

type RecordEditor = {
  choose: ChooseEdit
  display?: (field: string, values: RecordValues) => string | undefined
  address: Pick<FieldAddress, 'object' | 'id' | 'fieldLabel'>
  save: ReturnType<typeof createRecordPatcher>
  snapshot?: RecordRow & { object: string }
  paused?: boolean
  checkingAccess?: boolean
  preview: (change: RelationPreview) => () => void
  previewValues?: (read: () => RecordValues | undefined, field: string) => () => void
  error: string
  conflict: string
  problem?: (reason: unknown) => string
  diagnostics: (row: RecordRow) => void
  track: (kind?: 'field' | 'command') => () => void
  onFieldEdit?: () => void
  onFieldIssue?: () => () => void
  failure: (reason: unknown) => void
}

const RecordContext = createContext<RecordEditor | null>(null)

// Compound card controls in the header share the same write queue as fields.
export function useRecordEditor() {
  return useContext(RecordContext)
}

// A dialog rendered in a saved card's React tree must not inherit its write queue.
export function DraftFields({ children }: { children: ReactNode }) {
  return <RecordContext.Provider value={null}>{children}</RecordContext.Provider>
}

type FieldProps = Pick<RecordEditor, 'error' | 'conflict' | 'problem' | 'onFieldEdit' | 'onFieldIssue'> & {
  dark?: boolean
  display?: RecordEditor['display']
  fieldLabel?: FieldAddress['fieldLabel']
  object: string
  csrfToken: string
  paused?: boolean
  access?: 'checking' | 'granted' | 'denied'
  onPendingChange?: (pending: RecordPending) => void
  onSaved?: () => void
  onReceipt?: (mounted: boolean) => void
  resolveRebooking?: ResolveRebooking
  onFailure?: (reason: unknown) => void
  previewValues?: RecordEditor['previewValues']
} & ({ snapshot: RecordRow; id?: never; version?: never; children: ReactNode | ((row: RecordRow) => ReactNode) }
  | { snapshot?: never; id: string; version: number; children: ReactNode })

// A session owns one queue. A new row revision must not remount editors or
// turn a second edit into a concurrent write against the old version.
export function RecordFields(props: FieldProps) {
  const { object, csrfToken, error, conflict, children, onSaved } = props
  const { choose, dialog } = useEditConflict(!!props.dark, useFieldPresentation().locale ?? 'ru')
  const { id, version } = props.snapshot ?? props
  const snapshot = useMemo(() => props.snapshot && { ...props.snapshot, object }, [props.snapshot, object])
  const [previews, setPreviews] = useState<RelationPreview[]>([])
  const [detail, setDetail] = useState<Pick<RecordRow, 'id' | 'version' | 'warnings'>>()
  const diagnostics = useCallback(({ id, version, warnings }: RecordRow) => {
    setDetail({ id, version, warnings })
    onSaved?.()
  }, [onSaved])
  const preview = useCallback((change: RelationPreview) => {
    setPreviews(previous => [...previous, change])
    return () => setPreviews(previous => previous.filter(item => item !== change))
  }, [])
  const session = useMemo(() => {
    const controller = new AbortController()
    const save = createRecordPatcher({ object, id, version, csrfToken }, controller.signal, props.resolveRebooking,
      () => session.onReceipt?.(session.mounted))
    return { controller, save, key: crypto.randomUUID(), mounted: false, field: 0, command: 0,
      onPendingChange: props.onPendingChange, onFailure: props.onFailure, onReceipt: props.onReceipt }
  }, [object, id, csrfToken, props.resolveRebooking])
  useLayoutEffect(() => {
    session.onPendingChange = props.onPendingChange
    session.onFailure = props.onFailure
    session.onReceipt = props.onReceipt
  }, [session, props.onPendingChange, props.onFailure, props.onReceipt])
  // Only field autosaves allow a deferred departure. A command such as
  // editing a related table cell owns its own Save and Cancel controls.
  function track(kind: 'field' | 'command' = 'command') {
    const status = () => session.command ? 'command' : session.field ? 'field' : false
    const update = (delta: number) => {
      const previous = status()
      session[kind] += delta
      if (session.mounted && previous !== status()) session.onPendingChange?.(status())
    }
    update(1)
    return () => update(-1)
  }
  function failure(reason: unknown) {
    if (session.mounted) session.onFailure?.(reason)
  }
  useLayoutEffect(() => {
    session.mounted = true
    return () => {
      session.mounted = false
      if (session.field || session.command) session.onPendingChange?.(false)
      // StrictMode immediately reuses the session on its second setup.
      queueMicrotask(() => { if (!session.mounted) session.controller.abort() })
    }
  }, [session])
  useLayoutEffect(() => {
    if (snapshot) session.save.observe(snapshot)
    else session.save.observeVersion(version)
    session.save.setPaused(!!props.paused || props.access === 'checking', props.access !== 'denied')
  }, [session, snapshot, version, props.paused, props.access])
  let display = props.snapshot
  if (display && detail?.id === display.id && detail.version === display.version && !display.warnings) {
    display = { ...display, warnings: detail.warnings }
  }
  if (display && previews.length) {
    display = { ...display, relatedValues: previewRelatedValues(display.relatedValues, previews) }
  }
  return (
    <RecordContext.Provider key={session.key} value={{ choose, display: props.display, save: session.save, snapshot, error, conflict, preview,
      address: { object, id, fieldLabel: props.fieldLabel },
      diagnostics, track, failure, problem: props.problem, onFieldIssue: props.onFieldIssue, onFieldEdit: props.onFieldEdit,
      previewValues: props.previewValues, paused: props.paused || props.access === 'checking',
      checkingAccess: !props.paused && props.access === 'checking' }}>
      {typeof children === 'function' ? display && children(display) : children}
      {dialog}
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
  field?: string
  attributes?: string[]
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

// Card controls also appear in administrative dialogs and primitive previews.
export function useCardField() {
  const session = useFieldSession()
  const { admin } = useFieldPresentation()
  return !!session && !admin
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
  options?: { field?: string; display?: (value: T) => string | undefined; local?: { row: RecordProjection; onChange: (value: T) => void } },
): [T, Dispatch<SetStateAction<T>>] {
  const session = useFieldSession()
  const { admin } = useFieldPresentation()
  const record = useContext(RecordContext)
  const local = options?.local
  const snapshot = local?.row ?? (admin ? undefined : record?.snapshot)
  const version = local ? 0 : record?.snapshot?.version ?? 0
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
  const seenVersion = useRef(version)
  // The field decoder reads one complete projection, even for an unchanged
  // version (a related record can be renamed independently). Never splice
  // a new identity into an older label, avatar or permission.
  useLayoutEffect(() => {
    // Local forms echo their own values on each keystroke. Accept computed
    // changes for clean fields, keeping the original Escape baseline while typing.
    if (!snapshot || !readSaved || version < seenVersion.current || (local && dirty.current)) return
    seenVersion.current = version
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
  }, [snapshot, version])
  const prepareNow = useRef(prepare)
  useLayoutEffect(() => { prepareNow.current = prepare }, [prepare])
  const releasePreview = useRef<(() => void) | undefined>(undefined)
  function clearPreview() {
    releasePreview.current?.()
    releasePreview.current = undefined
  }
  useLayoutEffect(() => clearPreview, [])

  function setValue(next: SetStateAction<T>) {
    const input = typeof next === 'function' ? (next as (value: T) => T)(current.current) : next
    if (!dirty.current) editOrigin.current = baseline.current
    dirty.current = true
    current.current = input
    setDraft(input)
    local?.onChange(input)
    // Keep unsaved input out of the accepted snapshot and the PATCH queue.
    // Membership deltas cannot be represented by replacing a partial list.
    clearPreview()
    if (!admin && !local && record?.previewValues && options?.field && typeof writer === 'function') {
      const original = baseline.current
      releasePreview.current = record.previewValues(() => {
        const prepared = prepare?.(input)
        if (prepared && 'issue' in prepared) return
        const values = writer(prepared ? prepared.value : input)
        if (hashKey([values]) !== hashKey([writer(original)])) return values
      }, options.field)
    }
    let draft = input
    const change: Change = {
      field: options?.field,
      check: prepare && (() => {
        const result = (prepareNow.current ?? prepare)(input)
        if ('issue' in result) return result
        draft = result.value
        return { warning: result.warning }
      }),
      cancel() {
        clearPreview()
        dirty.current = false
        current.current = baseline.current
        setDraft(baseline.current)
        local?.onChange(baseline.current)
      },
      save(record) {
        clearPreview()
        // Only a commit promotes unfinished collection input to a saved row.
        if (!Object.is(draft, input) && Object.is(current.current, input)) {
          current.current = draft
          setDraft(draft)
        }
        if (Object.is(baseline.current, draft)) {
          dirty.current = false
          return
        }
        if (!record || local) {
          dirty.current = false
          accepted.current = baseline.current = draft
          return
        }
        // A second blur may arrive while the first write's live version is
        // being authorized. Queue it behind that check, not a disconnection.
        if (record.paused && !record.checkingAccess) throw new RecordRequestError(503)
        if (!writer) throw new Error('A record field needs a writable attribute mapping')
        let operation
        if (typeof writer === 'function') {
          const values = writer(draft)
          change.attributes = Object.keys(values)
          // A compound CRM field is one write unit. The Go codec requires
          // all stored roles together, including both keys of a parent link.
          const confirmed = hashKey([writer(baseline.current)])
          if (hashKey([values]) === confirmed) {
            dirty.current = false
            current.current = baseline.current
            setDraft(baseline.current)
            return
          }
          // Decode and encode the entire field so that display-only attributes
          // and harmless formatting differences cannot trigger a conflict.
          const field = options?.field
          operation = record.save(values, readSaved && {
            base: writer(editOrigin.current), read: row => writer(readSaved(row)),
            field, label: field && record.address.fieldLabel?.(field), choose: record.choose,
            display: (values, row) => options?.display?.(row ? readSaved(row) : draft) ??
              (field ? record.display?.(field, values) : undefined),
          })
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
        const origin = editOrigin.current
        baseline.current = draft
        return operation.then(row => {
          if (row) {
            record.diagnostics(row)
            seenVersion.current = Math.max(seenVersion.current, row.version)
          }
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
            // A rejected write never established the optimistic baseline.
            // Escape may restore a newer server value but sending a correction
            // must still detect a concurrent edit against our original value.
            editOrigin.current = origin
          }
          throw error
        })
      },
    }
    session?.stage(change)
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
  const [diagnostic, setDiagnostic] = useState<Diagnostic & {
    failure?: string
    rejected?: { issues: RecordRequestError['issues']; field: Change }
  }>({})
  // Keep only the rejection descriptor across renders. The field may be
  // renamed or become hidden while the rejected edit is still visible.
  const warning = diagnostic.failure ?? diagnostic.warning
  const error = diagnostic.rejected && record
    ? rejection(diagnostic.rejected.issues, diagnostic.rejected.field, record).issue
    : diagnostic.issue
  // Local validation can finish before the click that moved focus. Keep
  // the rejection visible to the host until correction or cancellation.
  const reportIssue = !admin && (error || diagnostic.failure) ? record?.onFieldIssue : undefined
  useLayoutEffect(() => reportIssue?.(), [reportIssue])
  // Keep the accepted advisory across Escape and retranslate it on locale changes.
  const acceptedWarning = useRef<Change['check']>(undefined)
  const active = useRef(false)
  const correcting = useRef(false)
  const change = useRef<Change | null>(null)
  const generation = useRef(0)
  const leave = useRef<ReturnType<typeof setTimeout>>(undefined)
  const releaseBlur = useRef<() => void>(undefined)
  const optionKey = useRef<ReturnType<typeof setTimeout>>(undefined)
  function cancelLeave() {
    clearTimeout(leave.current)
    releaseBlur.current?.()
    releaseBlur.current = undefined
  }
  useEffect(() => () => {
    cancelLeave()
    clearTimeout(optionKey.current)
  }, [])

  // Reformat a visible local issue without staging the value or retrying a save.
  useEffect(() => {
    if (diagnostic.rejected) return
    if (correcting.current && change.current) setDiagnostic(change.current.check?.() ?? {})
    else if (acceptedWarning.current) setDiagnostic(acceptedWarning.current())
  }, [locale])

  function rejection(issues: RecordRequestError['issues'], field: Change, editor: RecordEditor) {
    const address = { ...editor.address, field: field.field, attributes: field.attributes }
    return fieldFeedback(issues, address, feedbackLabels(locale === 'en' ? 'en' : 'ru'))
  }

  function begin() {
    if (disabled) return
    active.current = true
    setEditing(true)
  }

  function finish(save: boolean) {
    if (!active.current) return
    cancelLeave()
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
      if (!record || !pending) return
      record.failure(reason)
      if (reason instanceof RecordEditCancelled) return pending.cancel()
      change.current ??= pending
      if (reason instanceof EditCancelled) return
      if (reason instanceof RecordRequestError && reason.status === 400 &&
        rejection(reason.issues, pending, record).issue) {
        correcting.current = true
        setDiagnostic({ rejected: { issues: reason.issues, field: change.current } })
        return
      }
      // Keep the draft and close guard, but only addressed validation marks a control invalid.
      correcting.current = true
      setDiagnostic({ failure: record.problem?.(reason) ?? (recordNeedsReload(reason) ? record.conflict : record.error) })
    }
    try {
      // Administrative values belong to the enclosing form. Finalize local
      // collection entries without ever dispatching a record PATCH.
      const request = pending.save(admin ? null : record)
      if (!request) return
      const edit = ++generation.current
      const release = record?.track('field')
      void request.catch(reason => {
        if (edit === generation.current) failed(reason)
        else record?.failure(reason)
      }).finally(release)
    } catch (reason) {
      failed(reason)
    }
  }

  const session: FieldSession = {
    editing: admin || editing, begin, finish,
    stage(next) {
      if (!admin) record?.onFieldEdit?.()
      begin()
      generation.current++
      change.current = next
      if (correcting.current) setDiagnostic(next.check?.() ?? {})
    },
  }

  return (
    <Field.Root disabled={disabled} invalid={!!(issue || error)} className={className} data-field-type={fieldType}
      data-field-layout={linear ? 'linear' : 'tile'} data-field-usage={admin ? 'admin' : 'card'}
      data-field-mode={session.editing ? 'edit' : 'view'}
      onFocusCapture={event => {
        if (releaseBlur.current) record?.onFieldEdit?.()
        cancelLeave()
        if (!event.target.closest('[data-field-view]')) begin()
      }}
      onBlurCapture={event => {
        if (event.currentTarget.contains(event.relatedTarget)) return
        cancelLeave()
        // A click can close the card before the deferred blur commits.
        // Keep the guard until the submitted command takes ownership.
        if (!admin && active.current && change.current) releaseBlur.current = record?.track('field')
        leave.current = setTimeout(() => {
          const release = releaseBlur.current
          releaseBlur.current = undefined
          finish(true)
          release?.()
        }, 0)
      }}
      onKeyDownCapture={event => {
        if (admin || !active.current || event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key !== 'Escape' && event.key !== 'Enter') return
        const target = event.target as HTMLElement
        const field = event.currentTarget
        // An embedded form (for example a related table cell) owns its keyboard.
        if (target.closest('[data-field-usage="admin"], [data-document-code]')) return
        const enter = event.key === 'Enter'
        if (!field.contains(target) && target.closest('[role="dialog"], [role="alertdialog"]')) return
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
