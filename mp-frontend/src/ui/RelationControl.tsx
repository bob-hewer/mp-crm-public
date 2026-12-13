import { Combobox } from '@base-ui/react/combobox'
import { Dialog } from '@base-ui/react/dialog'
import { Field } from '@base-ui/react/field'
import { IconFilter, IconListSearch, IconPlus, IconSearch, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ButtonControl, InputControl } from './ActionControls'
import { ComboboxEntry, ComboboxPopup, itemClasses } from './ChoiceControls'
import { ControlAvatar, type AvatarValue } from './ControlAvatar'
import { ControlGroup, useControlDisabled } from './ControlGroup'
import { Modal } from './Modal'
import type { TileControl } from './TiledField'
import { CheckboxControl } from './ValueControls'
import { controlProps, defaultAppearance } from './control-appearance'
import { useFieldDraft, useFieldSession } from './field-edit'
import { textClasses } from './typography'

export type RelationRecord = { id: string; label: string; avatar?: AvatarValue }

type CreateForm = (props: {
  initialName: string
  onCreated: (record: RelationRecord) => void
  onCancel: () => void
}) => ReactNode

type Selection = {
  records: readonly RelationRecord[]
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
  value: RelationRecord | null
  onValueChange: (value: RelationRecord | null) => void
}

type Option = RelationRecord | { id: null; label: string }

// The record schema supplies the writable attribute. Titles and avatars stay local.
export function EditableRelation({ attribute, initialValue, ...props }: Options & {
  attribute: string
  initialValue: RelationRecord | null
}) {
  const [value, onValueChange] = useFieldDraft(initialValue, next => ({ [attribute]: next?.id ?? null }))
  return <RelationControl {...props} value={value} onValueChange={onValueChange} />
}

function RecordLabel({ record }: { record: RelationRecord }) {
  return (
    <>
      {record.avatar && <ControlAvatar avatar={record.avatar} className="size-control-xs text-accent" />}
      <span className="truncate">{record.label}</span>
    </>
  )
}

function RelationPicker({ records, value, labels, dark, renderCreate, onApply }: Selection & {
  dark: boolean
  renderCreate?: CreateForm
  onApply: (record: RelationRecord) => void
}) {
  // A filtered-out choice is still the draft. Only Apply replaces the field value.
  const [selected, select] = useState(value)
  const [filter, setFilter] = useState<string | null>(null)
  const [view, setView] = useState<'list' | 'create' | 'cancelled' | 'created'>('list')
  const { contains } = Combobox.useFilter()
  const matches = filter ? records.filter(record => contains(record.label, filter.trim())) : records
  const row = { ...defaultAppearance, dark, variant: 'ghost' } as const
  const button = { dark, border: row.border, radius: row.radius, tone: 'content', variant: 'ghost' } as const

  if (view === 'create' && renderCreate) {
    return renderCreate({
      initialName: filter ?? '',
      onCancel: () => setView('cancelled'),
      onCreated: record => {
        select(record)
        setFilter(null)
        setView('created')
      },
    })
  }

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
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain border-y-rule border-divider py-1.25">
        {!matches.length && <div role="status" className="p-2 text-sm text-muted">{labels.empty}</div>}
        {matches.map(record => (
          <Field.Root key={record.id}>
            <CheckboxControl appearance={row} label={record.label}
              checked={selected?.id === record.id} onCheckedChange={() => select(record)}>
              <RecordLabel record={record} />
            </CheckboxControl>
          </Field.Root>
        ))}
      </div>
      <ButtonControl className="self-end" label={labels.apply} disabled={!selected} autoFocus={view === 'created'}
        appearance={{ ...button, tone: 'accent', variant: 'solid' }}
        onClick={() => { if (selected) onApply(selected) }} />
    </div>
  )
}

export function RelationControl({
  appearance, disabled: disabledProp, label, labels, required, records, value, recordHref, onValueChange, allowCreate, renderCreate,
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
  const items: readonly Option[] = allowCreate ? [{ id: null, label: labels.create }, ...records] : records
  const button = { dark: appearance.dark, radius: appearance.radius, variant: 'ghost', border: { line: 'solid' } } as const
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
    onValueChange(record)
    field?.finish(true)
    setQuery('')
    setOpen(false)
    setDialog(null)
  }

  return (
    <>
      <ControlGroup appearance={appearance} label={label} disabled={disabled} growIndex={0}>
        {value ? (
          <div className={`${frame.className} w-full min-w-0`} style={frame.style} data-field-view="">
            {value.avatar && <ControlAvatar avatar={value.avatar} className="size-control-xs text-accent" />}
            {disabled ? <span className="truncate">{value.label}</span> : (
              <a className={`truncate text-accent ${textClasses('link', appearance.fontSize)}`}
                href={recordHref(value)} title={value.label}>{value.label}</a>
            )}
          </div>
        ) : (
          <Combobox.Root<Option> items={items} disabled={disabled} required={required}
            value={null} inputValue={query} open={open && !disabled && !dialog}
            itemToStringLabel={option => option.label} itemToStringValue={option => option.id ?? ''}
            isItemEqualToValue={(a, b) => a.id === b.id}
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
                  <Combobox.Item key={option.id ?? ''} value={option} className={row}>
                    {option.id === null
                      ? <><IconPlus aria-hidden />{option.label}</>
                      : <RecordLabel record={option} />}
                  </Combobox.Item>
                )}
              </Combobox.List>
            </ComboboxPopup>
          </Combobox.Root>
        )}
        {value && !required && <ButtonControl data-field-view="" label={labels.clear} appearance={button} iconOnly leading={<IconX />}
          onClick={() => {
            focusOnClear.current = true
            setQuery('')
            onValueChange(null)
            setOpen(true)
          }} />}
        <ButtonControl ref={search} data-field-view="" label={labels.search} iconOnly leading={<IconListSearch />}
          aria-haspopup="dialog" appearance={button} onClick={() => {
            field?.begin()
            setOpen(false)
            setQuery('')
            setDialog('picker')
          }} />
      </ControlGroup>
      <Modal open={dialog !== null && !disabled} onClose={cancel} title={label} anchor={search}>
        {dialog === 'picker'
          ? <RelationPicker records={records} value={value} labels={labels} dark={appearance.dark}
              renderCreate={allowCreate ? renderCreate : undefined} onApply={commit} />
          : dialog && allowCreate && renderCreate({ ...dialog, onCreated: commit, onCancel: cancel })}
      </Modal>
    </>
  )
}
