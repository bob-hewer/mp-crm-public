import { Combobox } from '@base-ui/react/combobox'
import { Dialog } from '@base-ui/react/dialog'
import { Field } from '@base-ui/react/field'
import { IconFilter, IconListSearch, IconPlus, IconSearch, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { readRelation, type RelationBinding } from '../relations'
import { ButtonControl, InputControl, segmentButtonAppearance } from './ActionControls'
import { ComboboxEntry, ComboboxPopup, itemClasses } from './ChoiceControls'
import { ControlAvatar, type AvatarValue } from './ControlAvatar'
import { ControlGroup, useControlDisabled } from './ControlGroup'
import { Modal } from './Modal'
import { RelationObjectSelect, RelationObjectTabs, type RelationObject, type RelationObjects } from './RelationObjects'
import { Tag } from './Tag'
import type { TileControl } from './TiledField'
import { CheckboxControl } from './ValueControls'
import { buttonTone } from './button-preview'
import { controlProps, defaultAppearance } from './control-appearance'
import { useFieldDraft, useFieldSession } from './field-edit'
import { textClasses } from './typography'

type RelationLabel = { label: string; avatar?: AvatarValue; object?: string }
export type RelationRecord = RelationLabel & { id: string; canOpen: boolean }
// The server can expose the saved label without exposing a selectable identity.
export type RelationValue = RelationRecord | (RelationLabel & { id?: never; canOpen: false })

type CreateForm = (props: {
  initialName: string
  object?: string
  onCreated: (record: RelationRecord) => void
  onCancel: () => void
}) => ReactNode

type Selection = {
  records: readonly RelationRecord[]
  polymorphic?: RelationObjects
  value: RelationRecord | null
  labels: Record<'create' | 'clear' | 'search' | 'filters' | 'close' | 'apply' | 'empty', string>
}

type Options = TileControl & Omit<Selection, 'value'> & {
  recordHref: (record: RelationRecord) => string
} & (
  | { allowCreate: boolean; renderCreate: CreateForm }
  | { allowCreate?: false; renderCreate?: never }
)

type Props = Options & {
  value: RelationValue | null
  readOnly?: boolean
  onValueChange: (value: RelationRecord | null) => void
}

type Option = RelationRecord | { id: null; label: string }

// IDs are unique within an object, not across all candidates.
function recordKey(record: Option) {
  if (record.id === null) return ''
  return record.object ? record.object + '/' + record.id : record.id
}

function filterRecords(records: readonly RelationRecord[], object: string) {
  return object ? records.filter(record => record.object === object) : records
}

// The record schema supplies the writable attributes. Titles and avatars stay local.
export function EditableRelation({ binding, initialValue, fallback, ...props }: Options & {
  binding: RelationBinding
  fallback: string
  initialValue: RelationValue | null
}) {
  const [value, onValueChange] = useFieldDraft<RelationValue | null | undefined>(initialValue, next => {
    if (!binding.editable || !binding.id || next === undefined || (next && !next.id)) return {}
    if (!binding.parent) return { [binding.id]: next?.id ?? null }
    if (!binding.type || (next && !next.object)) throw new Error('A polymorphic relation requires the object key')
    return { [binding.id]: next?.id ?? null, [binding.type]: next?.object ?? null }
  }, row => readRelation(row, binding, fallback))
  if (value === undefined) return null
  return <RelationControl {...props} value={value} readOnly={!binding.editable} onValueChange={onValueChange} />
}

export function RelationName({ value, recordHref, appearance, disabled }: {
  value: RelationValue
  recordHref: Options['recordHref']
  appearance: TileControl['appearance']
  disabled?: boolean
}) {
  return (
    <>
      {value.avatar && <ControlAvatar avatar={value.avatar} className="size-control-xs text-accent" />}
      {!disabled && value.canOpen === true && value.id ? (
        <a className={`truncate text-accent ${textClasses('link', appearance.fontSize)}`}
          href={recordHref(value)} title={value.label}>{value.label}</a>
      ) : <span className="truncate" title={value.label}>{value.label}</span>}
    </>
  )
}

function RecordLabel({ record, object, dark, size }: {
  record: RelationRecord
  object?: RelationObject
  dark: boolean
  size: '2xs' | 'xs'
}) {
  return (
    <>
      {record.avatar && <ControlAvatar avatar={record.avatar} className="size-control-xs text-accent" />}
      <span className="truncate" title={record.label}>{record.label}</span>
      {object && (
        <span className="pointer-events-none ms-auto flex max-w-2/5 shrink-0" title={object.label}>
          <Tag shape="badge" label={object.label} appearance={{
            dark, size, variant: 'soft', tone: buttonTone(dark, object.palette), border: defaultAppearance.border,
          }} />
        </span>
      )}
    </>
  )
}

function RelationPicker({ records, value, labels, dark, renderCreate, onApply, polymorphic, initialObject }: Selection & {
  initialObject: string
  dark: boolean
  renderCreate?: CreateForm
  onApply: (record: RelationRecord) => void
}) {
  // A filtered-out choice is still the draft. Only Apply replaces the field value.
  const [selected, select] = useState(value)
  const [object, setObject] = useState(initialObject)
  const [filter, setFilter] = useState<string | null>(null)
  const [view, setView] = useState<'list' | 'create' | 'cancelled' | 'created'>('list')
  const { contains } = Combobox.useFilter()
  const candidates = filterRecords(records, object)
  const matches = filter ? candidates.filter(record => contains(record.label, filter.trim())) : candidates
  const row = { ...defaultAppearance, dark, variant: 'ghost' } as const
  const button = { dark, border: row.border, radius: row.radius, tone: 'content', variant: 'ghost' } as const

  if (view === 'create' && renderCreate) {
    return renderCreate({
      initialName: filter ?? '',
      object: object || undefined,
      onCancel: () => setView('cancelled'),
      onCreated: record => {
        select(record)
        if (object) setObject(record.object ?? '')
        setFilter(null)
        setView('created')
      },
    })
  }

  const results = (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-y-rule border-divider py-1.25">
      {!matches.length && <div role="status" className="p-2 text-sm text-muted">{labels.empty}</div>}
      {matches.map(record => {
        const type = polymorphic?.objects.find(item => item.key === record.object)
        return (
          <Field.Root key={recordKey(record)}>
            <CheckboxControl appearance={row} label={type ? record.label + ', ' + type.label : record.label}
              checked={!!selected && recordKey(selected) === recordKey(record)} onCheckedChange={() => select(record)}>
              <RecordLabel record={record} object={type} dark={dark} size="xs" />
            </CheckboxControl>
          </Field.Root>
        )
      })}
    </div>
  )

  return (
    <div className="flex h-100 w-125 min-h-0 min-w-0 max-h-full max-w-full flex-col gap-1.25">
      <div className="flex flex-wrap items-center gap-1.25">
        <ButtonControl label={labels.filters} leading={<IconFilter />} aria-expanded={filter !== null}
          appearance={{ ...button, variant: filter === null ? 'subtle' : 'solid' }}
          onClick={() => setFilter(filter === null ? '' : null)} />
        <div className="ms-auto flex items-center gap-1.25">
          {renderCreate && <ButtonControl label={labels.create} leading={<IconPlus />} autoFocus={view === 'cancelled'}
            appearance={{ ...button, tone: 'accent', variant: 'subtle' }} onClick={() => setView('create')} />}
          <Dialog.Close render={<ButtonControl label={labels.close} iconOnly leading={<IconX />} appearance={button} />} />
        </div>
      </div>
      {filter !== null && (
        <Field.Root>
          <InputControl label={labels.search} placeholder={labels.search} leading={<IconSearch />} autoFocus
            appearance={{ ...defaultAppearance, dark }} value={filter} onValueChange={setFilter} />
        </Field.Root>
      )}
      {polymorphic ? (
        <RelationObjectTabs config={polymorphic} value={object} onChange={setObject} dark={dark}>
          {results}
        </RelationObjectTabs>
      ) : results}
      <ButtonControl className="self-end" label={labels.apply} disabled={!selected} autoFocus={view === 'created'}
        appearance={{ ...button, tone: 'accent', variant: 'solid' }}
        onClick={() => { if (selected) onApply(selected) }} />
    </div>
  )
}

export function RelationControl({
  appearance, disabled: disabledProp, label, labels, required, records, polymorphic, value, recordHref, onValueChange, allowCreate, renderCreate, readOnly,
}: Props) {
  const disabled = useControlDisabled(disabledProp)
  const field = useFieldSession()
  const frame = controlProps(appearance)
  const focusOnClear = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const search = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState<'picker' | { initialName: string } | null>(null)
  const { contains } = Combobox.useFilter()
  const [object, setObject] = useState('')
  const sorted = useMemo(() => {
    if (!polymorphic) return records
    const collator = new Intl.Collator(polymorphic.locale, { numeric: true, sensitivity: 'base' })
    return records.filter(record => polymorphic.objects.some(item => item.key === record.object))
      .sort((a, b) => collator.compare(a.label, b.label))
  }, [records, polymorphic])
  const candidates = filterRecords(sorted, object)
  const items: readonly Option[] = allowCreate ? [{ id: null, label: labels.create }, ...candidates] : candidates
  const row = itemClasses(appearance)

  useLayoutEffect(() => {
    if (!value && focusOnClear.current) {
      focusOnClear.current = false
      input.current?.focus()
    }
  }, [value])

  function cancel() {
    setDialog(null)
    field?.finish(false)
  }

  function commit(record: RelationRecord) {
    setObject('')
    onValueChange(record)
    field?.finish(true)
    setQuery('')
    setOpen(false)
    setDialog(null)
  }

  const missingIdentity = value && (!value.id || (polymorphic && !value.object))
  const display = (value || readOnly) && (
    <div className={`${frame.className} w-full min-w-0`} style={frame.style} data-field-view="">
      {value && <RelationName value={value} appearance={appearance} recordHref={recordHref} disabled={disabled || !!missingIdentity} />}
    </div>
  )
  // Replacing a relation also removes its old target. This requires a readable identity.
  if (readOnly || missingIdentity) return display

  return (
    <>
      {/* Children.map counts the optional selector slot even when it is empty. */}
      <ControlGroup appearance={appearance} label={label} disabled={disabled} growIndex={1}
        segmentClasses={polymorphic ? ['min-w-0 max-w-1/4'] : undefined}>
        {polymorphic && <RelationObjectSelect config={polymorphic} appearance={appearance}
          value={value?.object ?? object} locked={!!value} onChange={setObject} />}
        {display || (
          <Combobox.Root<Option> items={items} disabled={disabled} required={required}
            value={null} inputValue={query} open={open && !disabled && !dialog}
            itemToStringLabel={option => option.label} itemToStringValue={recordKey}
            isItemEqualToValue={(a, b) => recordKey(a) === recordKey(b)}
            filter={(option, text) => option.id === null || contains(option.label, text.trim())}
            onOpenChange={next => {
              setOpen(next)
              if (!next) setQuery('')
            }}
            onInputValueChange={(text, details) => { if (details.reason === 'input-change') setQuery(text) }}
            onValueChange={option => {
              if (!option) return
              if (option.id !== null) commit(option)
              else if (allowCreate) {
                setDialog({ initialName: query.trim() })
                setOpen(false)
                setQuery('')
              }
            }}>
            <ComboboxEntry ref={input} label={label} appearance={appearance} items={[]} arrow="none" width="full"
              emptyLabel={labels.empty} placeholder={labels.search} onFocus={() => setOpen(true)} />
            <ComboboxPopup emptyLabel={labels.empty}>
              <Combobox.List className="max-h-64 overflow-y-auto overscroll-contain">
                {(option: Option) => (
                  <Combobox.Item key={recordKey(option)} value={option} className={row}>
                    {option.id === null
                      ? <><IconPlus aria-hidden />{option.label}</>
                      : <RecordLabel record={option} dark={appearance.dark} size="2xs"
                          object={polymorphic?.objects.find(item => item.key === option.object)} />}
                  </Combobox.Item>
                )}
              </Combobox.List>
            </ComboboxPopup>
          </Combobox.Root>
        )}
        {value && !required && <ButtonControl data-field-view="" label={labels.clear}
          appearance={segmentButtonAppearance(appearance, 'remove')} iconOnly leading={<IconX />}
          onClick={() => {
            focusOnClear.current = true
            setObject('')
            setQuery('')
            onValueChange(null)
            setOpen(true)
          }} />}
        <ButtonControl ref={search} data-field-view="" label={labels.search} iconOnly leading={<IconListSearch />}
          aria-haspopup="dialog" appearance={segmentButtonAppearance(appearance)} onClick={() => {
            field?.begin()
            setOpen(false)
            setQuery('')
            setDialog('picker')
          }} />
      </ControlGroup>
      <Modal open={dialog !== null && !disabled} onClose={cancel} title={label} anchor={search}>
        {dialog === 'picker'
          ? <RelationPicker records={sorted} polymorphic={polymorphic} initialObject={object} value={value?.id ? value : null} labels={labels} dark={appearance.dark}
              renderCreate={allowCreate ? renderCreate : undefined} onApply={commit} />
          : dialog && allowCreate && renderCreate({ ...dialog, object: object || undefined, onCreated: commit, onCancel: cancel })}
      </Modal>
    </>
  )
}
