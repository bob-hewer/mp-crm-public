import { Field } from '@base-ui/react/field'
import { IconPlus, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useRef, type ReactNode, type Ref } from 'react'
import type { RecordValues } from '../records'
import { ButtonControl, segmentButtonAppearance } from './ActionControls'
import { ControlGroup } from './ControlGroup'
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

type CollectionProps<T> = FieldControl & {
  initial: readonly T[]
  blank: T
  filled: (item: T) => boolean
  display?: (item: T) => string
  prepareItem?: (item: T, index: number) => PreparedDraft<T>
  addLabel: string
  clearLabel?: string
  placeholder?: string
  removeLabel: string
  encode?: (values: T[]) => RecordValues
  children: (row: RowControl<T>, entryPreview?: boolean) => ReactNode
}

export function CollectionControl<T>({
  label, appearance, disabled, initial, blank, filled, display, prepareItem, addLabel, clearLabel, removeLabel, placeholder, encode, children,
}: CollectionProps<T>) {
  const input = useRef<HTMLInputElement>(null)
  const session = useFieldSession()
  // Keep row identity independent of duplicate values and array indexes after a deletion.
  const [draft, setDraft] = useFieldDraft(
    () => ({ rows: initial.map((value, id) => ({ id, value })), pending: { id: initial.length, value: blank } }),
    encode && (({ rows }) => encode(rows.map(row => row.value))),
    undefined,
    ({ rows, pending }) => {
      const items = filled(pending.value) ? [...rows, pending] : [...rows]
      let warning: string | undefined
      if (prepareItem) {
        for (const [index, item] of items.entries()) {
          const result = prepareItem(item.value, index)
          if ('issue' in result) return result
          warning ??= result.warning
          items[index] = { ...item, value: result.value }
        }
      }
      return { warning, value: { rows: items, pending: { id: pending.id + 1, value: blank } } }
    },
  )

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
    setDraft({ ...draft, rows: draft.rows.filter(row => row.id !== id) })
  }

  return (
    <ControlGroup orientation="vertical" disabled={disabled} label={label} appearance={appearance}>
      {draft.rows.map(({ id, value }, index) => {
        const name = `${label} ${index + 1}`
        const text = display ? display(value) : typeof value === 'string' ? value : ''
        return (
          <Field.Root key={id} data-field-controls="">
            <ControlGroup appearance={appearance} growIndex={0}>
              {children({
                label: name, value,
                endContent: copy && text ? <CopyFieldValue value={text} labels={copy} /> : undefined,
                onValueChange: next => setDraft({
                  ...draft, rows: draft.rows.map(row => row.id === id ? { id, value: next } : row),
                }),
              })}
              {/* Enter editing on activation. Moving focus to the button on
                  pointer-down must not shift it before the click arrives. */}
              <ButtonControl data-field-view="" label={`${removeLabel} ${name}`} appearance={segmentButtonAppearance(appearance)}
                iconOnly leading={<IconX />} onClick={() => remove(id)} />
            </ControlGroup>
          </Field.Root>
        )
      })}
      <div data-field-controls="" data-field-enter="" onKeyDown={event => {
        if (event.key !== 'Enter' || !(event.target instanceof HTMLInputElement) || event.defaultPrevented ||
          event.nativeEvent.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
        event.preventDefault()
        add()
      }}>
        <ControlGroup appearance={appearance} growIndex={0}>
          {children({
            label, ref: input, value: draft.pending.value,
            clearLabel: hasEntry ? clearLabel : undefined,
            placeholder: disabled ? undefined : placeholder,
            onValueChange: value => setDraft({ ...draft, pending: { ...draft.pending, value } }),
          }, disabled || session?.editing === false)}
          <ButtonControl data-field-view="" label={addLabel} appearance={segmentButtonAppearance(appearance)}
            iconOnly leading={<IconPlus />} onClick={add} />
        </ControlGroup>
      </div>
    </ControlGroup>
  )
}
