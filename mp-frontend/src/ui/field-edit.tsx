import { Field } from '@base-ui/react/field'
import {
  createContext, useContext, useEffect, useMemo, useRef, useState,
  type Dispatch, type ReactNode, type SetStateAction,
} from 'react'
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

type Change = {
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
  normalize?: (draft: T) => T,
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

  function setValue(next: SetStateAction<T>) {
    const input = typeof next === 'function' ? (next as (value: T) => T)(current.current) : next
    current.current = input
    setDraft(input)
    session?.stage({
      cancel() {
        current.current = baseline.current
        setDraft(baseline.current)
      },
      save(record) {
        // Only a commit promotes unfinished collection input to a saved row.
        const draft = normalize ? normalize(input) : input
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
  children: (editing: boolean) => ReactNode
}

// The focus boundary includes React portals. Moving between segments or into
// a popup can dispatch blur before the destination receives its focus event.
export function EditableField({ fieldType, className, disabled, children }: Props) {
  const record = useContext(RecordContext)
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string>()
  const active = useRef(false)
  const change = useRef<Change | null>(null)
  const generation = useRef(0)
  const leave = useRef<ReturnType<typeof setTimeout>>(undefined)
  const optionKey = useRef<ReturnType<typeof setTimeout>>(undefined)
  useEffect(() => () => {
    clearTimeout(leave.current)
    clearTimeout(optionKey.current)
  }, [])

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
    change.current = null
    setError(undefined)
    if (!save) return pending.cancel()
    function failed(reason: unknown) {
      if (!record) return
      change.current ??= pending
      setError(recordNeedsReload(reason) ? record.conflict : record.error)
    }
    try {
      const request = pending.save(record)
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
    editing, begin, finish,
    stage(next) {
      begin()
      change.current = next
    },
  }

  return (
    <Field.Root disabled={disabled} className={className} data-field-type={fieldType}
      data-field-mode={editing ? 'edit' : 'view'}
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
        if (!active.current || event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
        if (event.key !== 'Escape' && event.key !== 'Enter') return
        const target = event.target as HTMLElement
        const field = event.currentTarget
        const enter = event.key === 'Enter'
        if (!field.contains(target) && target.closest('[role="dialog"]')) return
        // Some option lists continue the same edit by focusing another segment.
        if (enter && target.closest('[data-field-enter]')) return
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
      <Session.Provider value={session}>{children(editing)}</Session.Provider>
      {error && <div role="alert" className="px-inset-md text-xs text-red-500">{error}</div>}
    </Field.Root>
  )
}
