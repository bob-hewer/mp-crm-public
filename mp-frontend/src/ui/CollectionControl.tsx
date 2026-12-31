import { Field } from '@base-ui/react/field'
import { IconPlus, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react'
import type { RecordProjection, RecordValues } from '../records'
import { ButtonControl, segmentButtonAppearance } from './ActionControls'
import { FieldGroup } from './ControlGroup'
import type { FieldControl } from './CrmField'
import { useFieldDraft, useFieldSession, type PreparedDraft } from './field-edit'
import { CopyFieldValue } from './FieldActions'
import { useFieldContent } from './field-presentation'

type RowControl<T> = {
  label: string
  endContent?: ReactNode
  clearLabel?: string
  placeholder?: string
  ref?: Ref<HTMLInputElement>
  value: T
  onValueChange: (value: T) => void
}

type Binding<T> = {
  encode?: (values: T[]) => RecordValues
  field?: string
  readSaved?: (row: RecordProjection) => T[]
  local?: { row: RecordProjection; onChange: (values: T[]) => void }
  onValuesChange?: never
} | {
  // An administrative form can own a local draft without a record or a writer.
  onValuesChange: (values: T[]) => void
  readSaved?: never
  encode?: never
  field?: never
  local?: never
}

export type CollectionEditorProps<T> = FieldControl & Binding<T> & {
  initial: readonly T[]
  prepareItem?: (item: T, index: number) => PreparedDraft<T>
  addLabel: string
  clearLabel?: string
  placeholder?: string
  removeLabel: string
  checkCount?: (count: number) => string | undefined
}

type CollectionProps<T> = CollectionEditorProps<T> & {
  blank: T
  filled: (item: T) => boolean
  display?: (item: T) => string
  readOnly?: boolean
  children: (row: RowControl<T>, entryPreview?: boolean, commit?: (value: T) => void) => ReactNode
}

export function CollectionControl<T>({
  label, appearance, disabled, initial, blank, filled, display, prepareItem, addLabel, clearLabel, removeLabel, placeholder,
  encode, field, readSaved, local, onValuesChange, checkCount, readOnly, children,
}: CollectionProps<T>) {
  const input = useRef<HTMLInputElement>(null)
  const session = useFieldSession()
  // Keep row identity independent of duplicate values and array indexes after a deletion.
  const entries = (values: readonly T[]) => ({ rows: values.map((value, id) => ({ id, value })), pending: { id: values.length, value: blank } })
  function values({ rows, pending }: ReturnType<typeof entries>) {
    const items = filled(pending.value) ? [...rows, pending] : rows
    return items.map(row => row.value)
  }
  const [draft, setDraft] = useFieldDraft(
    () => entries(initial),
    encode && (({ rows }) => encode(rows.map(row => row.value))),
    readSaved && (row => entries(readSaved(row))),
    ({ rows, pending }) => {
      const items = filled(pending.value) ? [...rows, pending] : [...rows]
      const issue = checkCount?.(items.length)
      if (issue) return { issue }
      let warning: string | undefined
      if (prepareItem) {
        const issues: string[] = []
        for (const [index, item] of items.entries()) {
          const result = prepareItem(item.value, index)
          if ('issue' in result) {
            issues.push(result.issue)
            continue
          }
          warning ??= result.warning
          items[index] = { ...item, value: result.value }
        }
        if (issues.length) return { issue: issues.join('\n') }
      }
      return { warning, value: { rows: items, pending: { id: pending.id + 1, value: blank } } }
    },
    { field, local: local && { row: local.row, onChange: draft => local.onChange(values(draft)) } },
  )

  function change(next: typeof draft) {
    setDraft(next)
    onValuesChange?.(values(next))
  }
  const action = { ...segmentButtonAppearance(appearance), size: onValuesChange ? appearance.size : undefined }
  const hasEntry = filled(draft.pending.value)
  const copy = useFieldContent({ filled: draft.rows.length > 0 || hasEntry })

  // A compound entry may mount a different input after a commit (phone → email).
  const focusNext = useRef(false)
  useLayoutEffect(() => {
    if (!focusNext.current) return
    focusNext.current = false
    input.current?.focus()
  }, [draft.pending.id])

  // Each added row becomes the baseline for Escape while the entry stays focused.
  function add() {
    focusNext.current = filled(draft.pending.value)
    session?.finish(true)
    session?.begin()
    input.current?.focus()
  }

  function remove(id: number) {
    // Removing the focused button does not dispatch blur in every browser.
    input.current?.focus()
    change({ ...draft, rows: draft.rows.filter(row => row.id !== id) })
  }

  return (
    <FieldGroup orientation="vertical" disabled={disabled || readOnly} label={label} appearance={appearance}>
      {draft.rows.map(({ id, value }, index) => {
        const name = `${label} ${index + 1}`
        const text = display ? display(value) : typeof value === 'string' ? value : ''
        function update(next: T) {
          change({ ...draft, rows: draft.rows.map(row => row.id === id ? { id, value: next } : row) })
        }
        // An independent action such as a checkmark must save on activation,
        // even if focus stays within the collection.
        function commit(next: T) {
          update(next)
          session?.finish(true)
        }
        return (
          <Field.Root key={id} data-field-controls="">
            <FieldGroup appearance={appearance} growIndex={0}>
              {children({
                label: name, value,
                endContent: copy && text ? <CopyFieldValue value={text} labels={copy} /> : undefined,
                onValueChange: update,
              }, false, commit)}
              {/* Enter editing on activation. Moving focus to the button on
                  pointer-down must not shift it before the click arrives. */}
              {!readOnly && <ButtonControl data-field-view="" label={`${removeLabel} ${name}`} appearance={action}
                iconOnly leading={<IconX />} onClick={() => remove(id)} />}
            </FieldGroup>
          </Field.Root>
        )
      })}
      {!readOnly && <div data-field-controls="" data-field-enter="" onKeyDown={event => {
        if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement) || event.defaultPrevented ||
          event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
        event.preventDefault()
        add()
      }}>
        <FieldGroup appearance={appearance} growIndex={0}>
          {children({
            label, ref: input, value: draft.pending.value,
            clearLabel: hasEntry ? clearLabel : undefined,
            placeholder: disabled ? undefined : placeholder,
            onValueChange: value => change({ ...draft, pending: { ...draft.pending, value } }),
          }, disabled || session?.editing === false)}
          <ButtonControl data-field-view="" label={addLabel} appearance={action}
            iconOnly leading={<IconPlus />} onClick={add} />
        </FieldGroup>
      </div>}
    </FieldGroup>
  )
}
