import { Combobox } from '@base-ui/react/combobox'
import { Dialog } from '@base-ui/react/dialog'
import { Field } from '@base-ui/react/field'
import { IconFilter, IconPlus, IconSearch, IconX } from '@tabler/icons-react'
import { useEffect, useState, type ReactNode } from 'react'
import type { RecordValues } from '../records'
import { ButtonControl, InputControl } from './ActionControls'
import { ControlAvatar, type AvatarValue } from './ControlAvatar'
import { CrmField } from './CrmField'
import { RelationObjectTabs, type RelationObject, type RelationObjects } from './RelationObjects'
import { Hint } from './Hint'
import { Tag } from './Tag'
import { CheckboxControl } from './ValueControls'
import { buttonTone } from './button-preview'
import { defaultAppearance } from './control-appearance'

type RelationLabel = { label: string; avatar?: AvatarValue; object?: string }
export type RelationRecord = RelationLabel & {
  id: string; canOpen: boolean; preview?: RecordValues
  /** An existing member may be readable even when its link is protected. */
  removable?: boolean
}
// The server can expose the saved label without exposing a selectable identity.
export type RelationValue = RelationRecord | (RelationLabel & { id?: never; canOpen: false })

export type CreateForm = (props: {
  initialName: string
  object?: string
  onCreated: (record: RelationRecord) => void
  onCancel: () => void
}) => ReactNode

export type Selection = {
  records: readonly RelationRecord[]
  onSearch?: (text: string, object: string) => void
  polymorphic?: RelationObjects
  labels: Record<'create' | 'clear' | 'search' | 'filters' | 'close' | 'apply' | 'empty', string>
}

export type Option = RelationValue | { id: null; label: string }

// IDs are unique within an object, not across all candidates.
export function identityFor(polymorphic?: RelationObjects) {
  return (record: Option) => {
    if (!record.id) return ''
    return polymorphic ? record.object + '/' + record.id : record.id
  }
}

export function filterRecords(records: readonly RelationRecord[], object: string) {
  return object ? records.filter(record => record.object === object) : records
}

export function RecordLabel({ record, object, dark, size }: {
  record: RelationRecord
  object?: RelationObject
  dark: boolean
  size: '2xs' | 'xs'
}) {
  return (
    <>
      {record.avatar && <ControlAvatar avatar={record.avatar} className="size-control-xs text-accent" />}
      <Hint onlyOverflow content={record.label} trigger={<span className="truncate">{record.label}</span>} />
      {object && (
        <Hint onlyOverflow content={object.label} trigger={
          <span className="ms-auto flex max-w-2/5 shrink-0 *:pointer-events-none">
            <Tag shape="badge" label={object.label} appearance={{
              dark, size, variant: 'soft', tone: buttonTone(dark, object.palette), border: defaultAppearance.border,
            }} />
          </span>
        } />
      )}
    </>
  )
}

export function RelationPicker({ records, value, multiple, required, labels, dark, renderCreate, onApply, onSearch, polymorphic, initialObject }: Selection & {
  value: readonly RelationRecord[]
  multiple: boolean
  required?: boolean
  initialObject: string
  dark: boolean
  renderCreate?: CreateForm
  onApply: (records: readonly RelationRecord[]) => void
}) {
  // A filtered-out choice is still the draft. Only Apply replaces the field value.
  const [selected, select] = useState(value)
  const recordKey = identityFor(polymorphic)
  const selectedKeys = new Set(selected.map(recordKey))
  const protectedKeys = new Set(value.filter(record => record.removable === false).map(recordKey))
  function choose(record: RelationRecord) {
    if (protectedKeys.has(recordKey(record))) return
    if (!multiple) select([record])
    else if (selectedKeys.has(recordKey(record))) select(selected.filter(item => recordKey(item) !== recordKey(record)))
    else select([...selected, record])
  }
  const [object, setObject] = useState(initialObject)
  const [filter, setFilter] = useState<string | null>(null)
  useEffect(() => { onSearch?.(filter ?? '', object) }, [filter, object, onSearch])
  const [view, setView] = useState<'list' | 'create' | 'cancelled' | 'created'>('list')
  const { contains } = Combobox.useFilter()
  const candidates = filterRecords(records, object)
  const matches = filter ? candidates.filter(record => contains(record.label, filter.trim())) : candidates
  const row = { ...defaultAppearance, dark, variant: 'ghost' } as const
  const button = { ...row, tone: 'content' } as const

  if (view === 'create' && renderCreate) {
    return renderCreate({
      initialName: filter ?? '',
      object: object || undefined,
      onCancel: () => setView('cancelled'),
      onCreated: record => {
        choose(record)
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
              disabled={protectedKeys.has(recordKey(record))}
              checked={selectedKeys.has(recordKey(record))} onCheckedChange={() => choose(record)}>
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
        <CrmField label={labels.search} dark={dark} standalone hideLabel fieldType="short_text" widthUnits="full">
          {control => <InputControl {...control} leading={<IconSearch />} autoFocus
            clear={{ label: labels.clear, onClear: () => setFilter('') }}
            value={filter} onValueChange={setFilter} />}
        </CrmField>
      )}
      {polymorphic ? (
        <RelationObjectTabs config={polymorphic} value={object} onChange={setObject} dark={dark}>
          {results}
        </RelationObjectTabs>
      ) : results}
      <ButtonControl className="self-end" label={labels.apply} disabled={!selected.length && (required || !multiple || !value.length)} autoFocus={view === 'created'}
        appearance={{ ...button, tone: 'accent', variant: 'solid' }}
        onClick={() => onApply(selected)} />
    </div>
  )
}
