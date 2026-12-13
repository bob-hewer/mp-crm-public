import { Field } from '@base-ui/react/field'
import {
  createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type Dispatch, type ReactNode, type SetStateAction,
} from 'react'
import { useFieldPresentation } from './field-presentation'
import { createRecordPatcher, recordNeedsReload, type RecordProjection, type RecordValues } from '../records'

type RecordEditor = {
  save: ReturnType<typeof createRecordPatcher>
  error: string
  conflict: string
}

const RecordContext = createContext<RecordEditor | null>(null)

// One queue per loaded record. Storybook previews leave the provider out.
export function RecordFields({ object, id, version, csrfToken, error, conflict, children }:
  Parameters<typeof createRecordPatcher>[0] & Pick<RecordEditor, 'error' | 'conflict'> & { children: ReactNode }) {
  const save = useMemo(() => createRecordPatcher({ object, id, version, csrfToken }), [object, id, version, csrfToken])
  return (
    <RecordContext.Provider key={object + '/' + id} value={{ save, error, conflict }}>
      {children}
    </RecordContext.Provider>
  )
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
  write: (save: RecordEditor['save'], previous: T, next: T) => Promise<RecordProjection | undefined> | undefined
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
  const [value, setDraft] = useState(initial)
  // A picker can stage and finish in the same event, before React renders.
  const current = useRef(value)
  // While a PATCH is pending, a second edit starts from the submitted value.
  // A rejection restores the last acknowledged baseline without replacing newer input.
  const accepted = useRef(value)
  const baseline = useRef(value)
  const submitted = useRef(0)
  const prepareNow = useRef(prepare)
  useLayoutEffect(() => { prepareNow.current = prepare }, [prepare])

  function setValue(next: SetStateAction<T>) {
    const input = typeof next === 'function' ? (next as (value: T) => T)(current.current) : next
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
        current.current = baseline.current
        setDraft(baseline.current)
      },
      save(record) {
        // Only a commit promotes unfinished collection input to a saved row.
        if (!Object.is(draft, input) && Object.is(current.current, input)) {
          current.current = draft
          setDraft(draft)
        }
        if (Object.is(baseline.current, draft)) return
        if (!record) {
          accepted.current = baseline.current = draft
          return
        }
        if (!writer) throw new Error('A record field needs a writable attribute mapping')
        let operation
        if (typeof writer === 'function') {
          const values = writer(draft)
          if (JSON.stringify(values) === JSON.stringify(writer(baseline.current))) return
          operation = record.save(values)
        } else {
          operation = writer.write(record.save, baseline.current, draft)
          if (!operation) return
        }
        const request = ++submitted.current
        baseline.current = draft
        return operation.then(row => {
          const saved = row && readSaved ? readSaved(row) : draft
          accepted.current = saved
          // Keep the new baseline for Escape without overwriting a newer edit.
          if (request !== submitted.current) return
          baseline.current = saved
          if (Object.is(current.current, draft) && !Object.is(saved, draft)) {
            current.current = saved
            setDraft(saved)
          }
        }, error => {
          if (request === submitted.current) baseline.current = accepted.current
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
