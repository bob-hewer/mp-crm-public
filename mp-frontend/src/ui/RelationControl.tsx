import { ComboboxItem } from '../components/ui/combobox'
import { Button } from '@base-ui/react/button'
import { Combobox } from '@base-ui/react/combobox'
import { Field } from '@base-ui/react/field'
import { IconArrowDown, IconArrowUp, IconArrowsMaximize, IconLink, IconListSearch, IconPlus, IconX } from '@tabler/icons-react'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MemberChange, RecordValues } from '../records'
import { readRelation, readRelationMembers, type RelationBinding } from '../relations'
import { ActionMenu } from './ActionMenu'
import { ButtonControl, InputFrame, segmentButtonAppearance } from './ActionControls'
import { ComboboxEntry, ComboboxPopup, itemClasses } from './ChoiceControls'
import { ControlAvatar } from './ControlAvatar'
import { ControlGroup, FieldGroup, useControlDisabled } from './ControlGroup'
import { Hint } from './Hint'
import { Modal } from './Modal'
import { MultiChoiceEntry, singleLineTags } from './MultiChoiceControl'
import { RelationObjectSelect, type RelationObject } from './RelationObjects'
import {
  creationChoice, filterRecords, identityFor, RecordLabel, RelationPicker,
  type CreateForm, type Option, type RelationRecord, type RelationValue, type Selection,
} from './RelationPicker'
import { Tag, tagDefaults, type TagProps } from './Tag'
import type { FieldControl } from './CrmField'
import { buttonTone } from './button-preview'
import { controlProps, defaultAppearance, minimumHeight, readOnlyAppearance } from './control-appearance'
import { useCardField, useFieldDraft, useFieldSession, useRecordEditor, useRelationProjection } from './field-edit'
import { FieldSet, useFieldContent, useFieldPresentation } from './field-presentation'
import { textClasses } from './typography'

export type { RelationRecord, RelationValue } from './RelationPicker'

type Options = FieldControl & Selection & {
  recordHref: (record: RelationRecord) => string | undefined
  palette?: RelationObject['palette']
  recordAccent?: (record: RelationValue) => string | undefined
  readOnly?: boolean
} & (
  | { allowCreate: boolean; renderCreate: CreateForm }
  | { allowCreate?: false; renderCreate?: never }
)

type Single = Options & {
  presentation?: 'link' | 'tag'
  replaceDraftValue?: boolean
  value: RelationValue | null
  onValueChange: (value: RelationRecord | null) => void
}

export type RelationTableSlot = (props: {
  values: readonly RelationValue[]
  reorder?: (values: RelationValue[]) => void
  creations?: Selection['creations']
  pick?: () => void
  remove?: (record: RelationRecord) => void
}) => ReactNode

const relationHeadingSize = { size: 'xs', fontSize: 'xs' } as const

// Only the button sits above the section's stretched disclosure target.
// The count and unused space in the heading still toggle the section.
export function RelationTableCount({ count, dark, expandLabel, disabled, onExpand }: {
  count: ReactNode; dark: boolean; expandLabel: string; disabled?: boolean; onExpand: () => void
}) {
  return <span className="flex items-center gap-1">
    <span>{count}</span>
    <ButtonControl data-expand-relation="" appearance={{ ...defaultAppearance, ...relationHeadingSize, dark, variant: 'ghost', tone: 'content' }}
      className="relation-heading-action shrink-0"
      iconOnly leading={<IconArrowsMaximize className="size-full -translate-y-px" />}
      label={expandLabel} disabled={disabled} onClick={onExpand} />
  </span>
}

export function RelationTableActions({ appearance, expanded, pick, create, attachLabel, createLabel, moreLabel }: {
  appearance: FieldControl['appearance']
  expanded: boolean
  pick: () => void
  create?: { pending: boolean; open: () => void }
  attachLabel: string
  createLabel: string
  moreLabel: string
}) {
  const action = expanded ? appearance : { ...appearance, ...relationHeadingSize }
  if (!create) return <ButtonControl className={expanded ? undefined : 'relation-heading-action'}
    appearance={{ ...action, variant: action.variant === 'none' ? 'ghost' : action.variant }}
    leading={<IconLink className="size-full" />} label={attachLabel} onClick={pick} />
  const segment = expanded
    ? { ...action, variant: 'subtle' as const }
    : { ...action, variant: 'ghost' as const, border: { ...action.border, alpha: 0 } }
  return <ControlGroup appearance={segment} segmentBorders={expanded ? undefined : false}>
    <ButtonControl appearance={segment} label={createLabel} leading={<IconPlus />} onClick={() => create.open()}
      disabled={create.pending} className={expanded ? 'data-disabled:opacity-100!' : 'relation-heading-action after:rounded-s-md!'} />
    <ActionMenu appearance={segment} label={moreLabel}
      className={expanded ? undefined : `relation-heading-action after:rounded-e-md! before:absolute before:-start-px
        before:inset-y-1.5 before:border-s before:border-current before:opacity-20`}
      items={[{ id: 'attach', label: attachLabel, icon: <IconLink />, onClick: pick }]} />
  </ControlGroup>
}

type PickerCollection = Options & {
  renderTable?: RelationTableSlot
  presentation: 'rows' | 'tags'
  placeholder?: string
  removeLabel: string
}

type PillCollection = FieldControl & Pick<Options, 'records' | 'readOnly' | 'palette'> & {
  presentation: 'pills'
  compact?: boolean
  polymorphic?: never
  recordHref?: Options['recordHref']
  memberIcon?: (key: string) => ReactNode
  memberAccent?: (key: string) => string | undefined
  renderMemberLabel?: (key: string, label: string) => ReactNode
  removeLabel: (name: string) => string
  renderAdd: (candidates: readonly RelationRecord[], add: (record: RelationRecord) => void) => ReactNode
}

type CollectionOptions = (PickerCollection | PillCollection) & {
  moveLabels?: { up: string; down: string }
  memberLabel?: (record: RelationRecord) => string
}
type Multiple = CollectionOptions & {
  values: readonly RelationValue[]
  onValuesChange: (values: RelationValue[]) => void
}

// The record schema supplies the writable attributes. Titles and avatars stay local.
export function EditableRelation({ binding, initialValue, fallback, ...props }: Options & {
  presentation?: Single['presentation']
  binding: RelationBinding
  fallback: string
  initialValue: RelationValue | null
}) {
  const [value, onValueChange] = useFieldDraft<RelationValue | null | undefined>(initialValue, next => {
    if (!binding.editable || !binding.id || next === undefined || (next && !next.id)) return {}
    if (!binding.parent) return { [binding.id]: next?.id ?? null }
    if (!binding.type || (next && !next.object)) throw new Error('A polymorphic relation requires the object key')
    return { [binding.id]: next?.id ?? null, [binding.type]: next?.object ?? null }
  }, row => readRelation(row, binding, fallback), undefined, { field: binding.key, display: value => value?.label ?? '' })
  useRelationProjection(binding, value, props.records)
  if (value === undefined) return null
  return <RelationControl {...props} value={value} readOnly={props.readOnly || !binding.editable} onValueChange={onValueChange} />
}

export function RelationName({ value, recordHref, appearance, disabled }: {
  value: RelationValue
  recordHref: Options['recordHref']
  appearance: FieldControl['appearance']
  disabled?: boolean
}) {
  const href = !disabled && value.canOpen && value.id ? recordHref(value) : undefined
  const edit = !disabled && value.canOpen && value.editDraft
  const link = `truncate ${textClasses('link', appearance.fontSize)}`
  return (
    <>
      {value.avatar && <ControlAvatar avatar={value.avatar} className="size-control-xs text-accent" />}
      <Hint onlyOverflow content={value.label} trigger={edit ? (
        <Button data-field-view="" className={link} onClick={edit}>{value.label}</Button>
      ) : href ? (
        <a className={link} href={href}>{value.label}</a>
      ) : <span className="truncate">{value.label}</span>} />
    </>
  )
}

// Drafts can retain an unloaded ID at its original position without granting
// navigation or allowing that member to participate in a swap.
function hasIdentity(value: RelationValue, polymorphic: Options['polymorphic']): value is RelationRecord {
  return !!value.id && (!polymorphic || !!value.object)
}

function hasTarget(value: RelationValue, polymorphic: Options['polymorphic']): value is RelationRecord {
  return value.canOpen && hasIdentity(value, polymorphic)
}

function ReferenceTag({ value, options, remove, shape = 'badge' }: {
  value: RelationValue
  options: Options | PillCollection
  shape?: TagProps['shape']
  remove?: TagProps['trailingAction']
}) {
  const { appearance: { dark }, recordHref, disabled, polymorphic } = options
  const palette = polymorphic ? polymorphic.objects.find(item => item.key === value.object)?.palette : options.palette
  const accent = 'recordAccent' in options ? options.recordAccent?.(value) :
    'memberAccent' in options && value.id ? options.memberAccent?.(value.id) : undefined
  const tone = accent ? 'accent' : palette ? buttonTone(dark, palette) : shape === 'pill' ? 'accent' : 'content'
  const href = !disabled && hasTarget(value, polymorphic) ? recordHref?.(value) : undefined
  const edit = !disabled && hasTarget(value, polymorphic) && value.editDraft
  return <Tag shape={shape} label={value.label} avatar={value.avatar} {...edit ? { onClick: edit } : { href }} disabled={disabled}
    labelControl={!disabled && 'renderMemberLabel' in options && hasTarget(value, polymorphic)
      ? options.renderMemberLabel?.(value.id, value.label) : undefined}
    leading={'memberIcon' in options && value.id ? options.memberIcon?.(value.id) : undefined}
    accent={accent}
    appearance={{ dark, variant: shape === 'pill' ? tagDefaults.variant : 'soft', tone, border: defaultAppearance.border,
      size: 'compact' in options && options.compact ? '2xs' : undefined,
      state: options.readOnly || !hasTarget(value, polymorphic) ? 'normal' : 'auto' }} trailingAction={remove} />
}

// A collection can include members whose identity is withheld. Never send
// a replacement list built from just the IDs the editor can see.
export function EditableRelationCollection({
  field, target, fallback, initialValues, onCommitted, ...props
}: CollectionOptions & {
  field: string
  target?: string
  fallback: string
  initialValues: RelationValue[]
  onCommitted?: (version: number) => Promise<void>
}) {
  const { polymorphic } = props
  const key = identityFor(polymorphic)
  function members(values: readonly RelationValue[]) {
    const visible = new Map<string, { object: string; id: string }>()
    for (const value of values) {
      if (!hasTarget(value, polymorphic)) continue
      const object = polymorphic ? value.object : target
      if (!object) throw new Error('Missing relation target')
      visible.set(key(value), { object, id: value.id })
    }
    return visible
  }
  function sameMembers(left?: RelationValue[], right?: RelationValue[]) {
    if (!left || !right) return left === right
    const a = members(left)
    const b = members(right)
    const order = [...b.keys()]
    return a.size === b.size && [...a.keys()].every((id, i) => order[i] === id)
  }
  const [values, onValuesChange] = useFieldDraft<RelationValue[] | undefined>(initialValues, {
    sameMembers,
    write(save, previous, next) {
      if (!previous || !next) return
      const before = members(previous)
      const after = members(next)
      const changes: MemberChange[] = []
      // The server checks the final membership in one atomic delta.
      for (const [id, member] of after) if (!before.has(id)) changes.push({ ...member, add: true })
      for (const [id, member] of before) if (!after.has(id)) changes.push({ ...member, add: false })
      const retained = [...before.keys()].filter(id => after.has(id))
      const expected = [...retained, ...[...after.keys()].filter(id => !before.has(id))]
      const reordered = [...after.keys()].some((id, i) => expected[i] !== id)
      if (!changes.length && !reordered) return
      // Membership deltas cannot express a permutation. Replace only a
      // completely visible list whose ordered baseline is still current.
      if (reordered && (before.size !== previous.length || after.size !== next.length)) return
      const write = reordered
        ? save({ [field]: [...after.values()].map(({ id, object }): RecordValues => polymorphic ? { id, parentType: object } : { id }) }, row => {
          const current = readRelationMembers(row, field, polymorphic ? 'parents' : 'many', fallback)
          return current?.length === previous.length && sameMembers(current, previous)
        })
        : save.changeMembers(field, changes)
      return write.then(async saved => {
        if (saved) await onCommitted?.(saved.version)
        return saved
      })
    },
  }, row => readRelationMembers(row, field, polymorphic ? 'parents' : 'many', fallback), undefined, { field })
  if (values === undefined) return null
  // Creating a member replaces the complete saved membership. Wait for
  // the card snapshot to include any earlier, uncommitted chip edits.
  const pending = props.presentation !== 'pills' && !!props.creations?.length && !sameMembers(initialValues, values)
  return <RelationCollection {...props} values={values} onValuesChange={onValuesChange}
    {...pending && { creations: props.creations?.map(command => ({ ...command, pending: true })) }}
    readOnly={props.readOnly || (!target && !polymorphic)} />
}

export function RelationCollection(props: Multiple) {
  const { memberLabel, values } = props
  // Additional display data must never supply an identity for a withheld link.
  const shown = memberLabel ? values.map(member =>
    member.canOpen ? { ...member, label: memberLabel(member) } : member) : values
  return <RelationEditor {...props} values={shown} />
}

// Detached actions still count towards the quarter-width limit of the type
// selector. Avoid inline-size containment on content-sized linear fields.
function useTypeSegment() {
  const { linear, stretch } = useFieldPresentation()
  const card = useCardField()
  const compact = linear && !stretch
  return card && !compact
    ? { linear, compact, className: '@container', segmentClasses: ['min-w-0 max-w-[25cqi]'] }
    : { linear, compact, className: undefined, segmentClasses: ['min-w-0 max-w-1/4'] }
}

// The object selector identifies the value. Only actions detach from it on cards.
function RelationRow({ appearance, label, disabled, prefix, className, segmentClasses, content, children }: {
  appearance: FieldControl['appearance']
  label: string
  disabled?: boolean
  prefix?: ReactNode
  className?: string
  segmentClasses?: string[]
  content: ReactNode
  children: ReactNode
}) {
  const card = useCardField()
  return (
    <FieldGroup appearance={appearance} label={label} disabled={disabled} growIndex={1} className={className}
      segmentClasses={card ? undefined : segmentClasses} sharePopupAnchor={card}>
      {!card && prefix}
      {card && prefix ? (
        <ControlGroup appearance={appearance} growIndex={1} segmentClasses={segmentClasses}>
          {prefix}
          {content}
        </ControlGroup>
      ) : content}
      {children}
    </FieldGroup>
  )
}

// Each saved row owns its clear action. The surrounding group owns a single picker.
function moveButton(options: Multiple, index: number, offset: number) {
  const { values, moveLabels, readOnly, disabled, polymorphic } = options
  const other = index + offset
  if (!moveLabels || readOnly || disabled || !values[other] ||
    !values.every(member => hasIdentity(member, polymorphic))) return
  if (!values[index].canOpen || values[index].removable === false ||
    !values[other].canOpen || values[other].removable === false) return
  return <ButtonControl data-field-view="" iconOnly leading={offset < 0 ? <IconArrowUp /> : <IconArrowDown />}
    label={(offset < 0 ? moveLabels.up : moveLabels.down) + ' ' + values[index].label}
    appearance={options.presentation === 'tags'
      ? { ...segmentButtonAppearance(options.appearance), size: tagDefaults.size, variant: 'ghost' }
      : segmentButtonAppearance(options.appearance)}
    onClick={() => {
      const next = [...values]
      next[index] = values[other]
      next[other] = values[index]
      options.onValuesChange(next)
    }} />
}

function RelationRows({ options, focusEntry, children }: {
  options: Multiple & PickerCollection; focusEntry?: () => void; children?: ReactNode
}) {
  const { values, onValuesChange, appearance, label, labels, disabled, readOnly, polymorphic, required, recordHref } = options
  const card = useCardField()
  const type = useTypeSegment()
  const recordKey = identityFor(polymorphic)
  const group = readOnly ? readOnlyAppearance(appearance) : appearance
  return (
    <FieldGroup orientation="vertical" disabled={disabled} appearance={group} label={card ? label : undefined}>
      {values.map((member, index) => {
        const accessible = hasTarget(member, polymorphic)
        const typeKey = polymorphic && accessible && member.object
        const row = accessible ? group : readOnlyAppearance(appearance)
        const frame = controlProps(row)
        return (
          <Field.Root key={recordKey(member) || index} data-field-controls="">
            <RelationRow appearance={row} label={label + ' ' + (index + 1)}
              prefix={typeKey && <RelationObjectSelect config={polymorphic} appearance={row} value={typeKey} locked />}
              className={typeKey ? type.className : undefined}
              segmentClasses={typeKey ? type.segmentClasses : undefined}
              content={
                <div className={`${frame.className} w-full min-w-0`} style={frame.style} data-field-view="">
                  <RelationName value={member} appearance={appearance} recordHref={recordHref} disabled={disabled || !accessible} />
                </div>
              }>
              {moveButton(options, index, -1)}
              {moveButton(options, index, 1)}
              {accessible && member.removable !== false && !readOnly && (!required || values.length > 1) && (
                <ButtonControl data-field-view="" label={labels.clear} iconOnly leading={<IconX />}
                  appearance={segmentButtonAppearance(appearance)} onClick={() => {
                    onValuesChange(values.filter((_, position) => position !== index))
                    // The removed button loses focus with its row. Continue
                    // the same edit in the entry until blur or Enter.
                    focusEntry?.()
                  }} />
              )}
            </RelationRow>
          </Field.Root>
        )
      })}
      {children && <div data-field-controls="">{children}</div>}
    </FieldGroup>
  )
}

export function RelationControl(props: Single) {
  return <RelationEditor {...props} />
}

function RelationEditor(props: Single | Multiple) {
  const { appearance, disabled: disabledProp, label, required, records, polymorphic, readOnly } = props
  const multiple = 'values' in props
  const chips = props.presentation === 'tags'
  const value = multiple ? null : props.value
  const tag = props.presentation === 'tag' && !!value
  const recordKey = identityFor(polymorphic)
  const selected = multiple ? props.values : value ? [value] : []
  const type = useTypeSegment()
  const card = useCardField()
  useFieldContent({ filled: selected.length > 0 })
  const editable = selected.filter(item => hasTarget(item, polymorphic))
  const selectedKeys = new Set(editable.map(recordKey))
  const disabled = useControlDisabled(disabledProp)
  const field = useFieldSession()
  const savedCard = !!useRecordEditor() && card
  const missingIdentity = value && !hasTarget(value, polymorphic)
  const staticValue = readOnly || missingIdentity && (multiple || !props.replaceDraftValue)
  const frame = controlProps(staticValue ? readOnlyAppearance(appearance) : appearance)
  const focusOnClear = useRef(false)
  const restoringFocus = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const search = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [dialog, setDialog] = useState<'picker' | { initialName: string } | null>(null)
  const { contains } = Combobox.useFilter()
  const [object, setObject] = useState('')
  const searchRecords = props.presentation === 'pills' ? undefined : props.onSearch
  useEffect(() => {
    if (open && !dialog) searchRecords?.(query, object)
  }, [open, query, object, dialog, searchRecords])
  const sorted = useMemo(() => {
    if (!polymorphic) return records
    const collator = new Intl.Collator(polymorphic.locale, { numeric: true, sensitivity: 'base' })
    return records.filter(record => polymorphic.objects.some(item => item.key === record.object))
      .sort((a, b) => collator.compare(a.label, b.label))
  }, [records, polymorphic])
  const candidates = filterRecords(sorted, object).filter(record => !multiple || !selectedKeys.has(recordKey(record)))

  useLayoutEffect(() => {
    if (!value && focusOnClear.current) {
      focusOnClear.current = false
      input.current?.focus()
    }
  }, [value])

  function dismiss() {
    // The dialog owns its pending choices. Closing it ends the outer edit
    // like blur, preserving any clear or chip removal made before opening it.
    setDialog(null)
    field?.finish(true)
  }

  function accept(next: readonly RelationRecord[]) {
    if (multiple) {
      // Preserve inaccessible members, including anonymous entries with identical labels.
      const keep = new Set(next.map(recordKey))
      const retained = props.values.filter(item => !hasTarget(item, polymorphic) || item.removable === false || keep.has(recordKey(item)))
      props.onValuesChange([...retained, ...next.filter(item => !selectedKeys.has(recordKey(item)))])
    } else {
      props.onValueChange(next[0])
    }
    setObject('')
    field?.finish(true)
    input.current?.blur()
    setQuery('')
    setOpen(false)
    setDialog(null)
  }

  function add(record: RelationRecord) {
    accept(multiple ? [...editable, record] : [record])
  }

  if (props.presentation === 'pills') {
    // The host supplies only the inline entry. Selecting and removing still
    // reconcile the readable members against the entire saved collection.
    const writable = !disabled && !readOnly
    const members = selected.map((member, index) => {
      const canRemove = writable && hasTarget(member, polymorphic) && member.removable !== false && (!required || selected.length > 1)
      return <ReferenceTag key={recordKey(member) || index} shape="pill" options={props} value={member}
        remove={canRemove ? {
          label: props.removeLabel(member.label), icon: <IconX />,
          onClick: () => accept(editable.filter(item => recordKey(item) !== recordKey(member))),
        } : undefined} />
    })
    return (
      <div role="group" aria-label={label} className={`flex min-w-0 items-center gap-1 ${props.compact ? 'h-control-2xs' : 'flex-wrap'}`}>
        {props.compact ? <div className={`flex min-w-0 items-center empty:hidden ${singleLineTags}`}>{members}</div> : members}
        {writable && props.renderAdd(candidates, add)}
      </div>
    )
  }

  const { labels, recordHref, allowCreate, renderCreate } = props
  const creations = props.creations?.map(command => ({ ...command, open(initialName: string) {
    if (command.pending || disabled || readOnly) return
    setOpen(false)
    setQuery('')
    setObject('')
    setDialog(null)
    // Clearing a single reference can open these suggestions. Keep the
    // previous link until the card commits the replacement in one write.
    field?.finish(multiple)
    // Restore focus to the lookup button when the modal closes. Returning
    // to the entry would immediately reopen its list of suggestions.
    search.current?.focus({ preventScroll: true })
    command.open(initialName)
  } }))
  const command = creationChoice(creations, object)
  const items: readonly Option[] = allowCreate || command ? [{ id: null, label: labels.create, command }, ...candidates] : candidates

  function create(option: Extract<Option, { id: null }>) {
    if (option.command) return option.command.open(query.trim())
    setDialog({ initialName: query.trim() })
    setOpen(false)
    setQuery('')
  }

  function clear() {
    if (multiple) return
    focusOnClear.current = true
    setObject('')
    setQuery('')
    props.onValueChange(null)
    setOpen(true)
  }

  const removable = value && !staticValue && !required
  const chipLayout = type.linear ? singleLineTags : `h-auto! ${minimumHeight[appearance.size]} flex-wrap gap-1 py-1`
  const name = value && !tag && (
    <RelationName value={value} appearance={appearance} recordHref={recordHref} disabled={disabled || !!missingIdentity} />
  )
  const display = card && removable && !tag ? (
    <div className="w-full min-w-0" data-field-view="">
      <InputFrame appearance={appearance} disabled={disabled} frameClassName="cursor-default! [&>button]:ms-auto"
        trailingAction={{ label: labels.clear, icon: <IconX />, onClick: clear }}>
        {name}
      </InputFrame>
    </div>
  ) : (value || readOnly) && (
    <div className={`${frame.className} w-full min-w-0 ${chips ? chipLayout : ''}`}
      style={frame.style} data-field-view="">
      {chips && props.values.map((member, index) => (
        <ReferenceTag key={recordKey(member) || index} options={props} value={member} />
      ))}
      {value && tag ? <ReferenceTag value={value} options={props}
        remove={removable ? { label: labels.clear, icon: <IconX />, onClick: clear } : undefined} /> : name}
    </div>
  )
  const table = props.presentation === 'rows' && props.renderTable
  const picker = (
    <Modal open={dialog !== null && !disabled && !readOnly} onClose={dismiss} title={label} anchor={table ? undefined : search}>
      <FieldSet usage="admin" layout="tile">
      {dialog === 'picker'
        ? <RelationPicker records={sorted} polymorphic={polymorphic} initialObject={object} value={editable}
            onSearch={searchRecords} renderFilter={props.renderFilter}
            multiple={multiple} labels={labels} dark={appearance.dark} required={required && editable.length === selected.length}
            renderCreate={allowCreate ? renderCreate : undefined} creations={table ? undefined : creations} onApply={accept} />
        : dialog && allowCreate && renderCreate({ ...dialog, object: object || undefined, onCreated: add, onCancel: dismiss })}
      </FieldSet>
    </Modal>
  )
  if (table) {
    const writable = !disabled && !readOnly
    return <>
      {table({
        values: selected, creations: props.creations,
        reorder: writable && selected.every(member => hasIdentity(member, polymorphic)) ? props.onValuesChange : undefined,
        pick: writable ? () => { field?.begin(); setDialog('picker') } : undefined,
        remove: writable && (!required || selected.length > 1) ? record => {
          field?.begin()
          accept(editable.filter(item => recordKey(item) !== recordKey(record)))
        } : undefined,
      })}
      {picker}
    </>
  }
  if (readOnly && props.presentation === 'rows') return <RelationRows options={props} />
  if (staticValue) return display

  const chooser = {
    items, disabled, required: required && !selected.length, inputValue: query, open: open && !disabled && !dialog,
    itemToStringLabel: (option: Option) => option.label, itemToStringValue: recordKey,
    isItemEqualToValue: (a: Option, b: Option) => a === b || (!!a.id && recordKey(a) === recordKey(b)),
    filter: (option: Option, text: string) => option.id === null || contains(option.label, text.trim()),
    onOpenChange(next: boolean) {
      setOpen(next)
      if (!next) setQuery('')
    },
    onInputValueChange(text: string, details: Combobox.Root.ChangeEventDetails) {
      if (details.reason === 'input-change') setQuery(text)
    },
  }
  const popup = (
    <ComboboxPopup emptyLabel={labels.empty}>
      <Combobox.List className="max-h-64 overflow-y-auto overscroll-contain">
        {(option: Option) => (
          <ComboboxItem key={recordKey(option)} value={option} disabled={option.id === null && option.command?.pending}
            className={itemClasses(appearance)}>
            {option.id === null
              ? <><IconPlus aria-hidden />{option.label}</>
              : option.id && <RecordLabel record={option} dark={appearance.dark} size="2xs"
                  object={polymorphic?.objects.find(item => item.key === option.object)} />}
          </ComboboxItem>
        )}
      </Combobox.List>
    </ComboboxPopup>
  )
  const entry = {
    ref: input, label, appearance, items: [], arrow: 'none', width: 'full',
    emptyLabel: labels.empty, onFocus: () => { if (!restoringFocus.current) setOpen(true) },
  } as const
  const idleRow = props.presentation === 'rows' && (disabled || field?.editing === false)
  const editor = chips ? (
    <Combobox.Root<Option, true> {...chooser} multiple autoHighlight={!allowCreate && !command} value={selected}
      onValueChange={(next, details) => {
        // Base UI focuses the input synchronously after ChipRemove. Preserve
        // focus without opening a chooser the user did not ask for.
        if (details.reason === 'chip-remove-press') {
          restoringFocus.current = true
          queueMicrotask(() => { restoringFocus.current = false })
        }
        const command = next.find(item => item.id === null)
        if (command) {
          details.cancel()
          create(command)
          return
        }
        // ChipRemove, Backspace and Delete all arrive here. A missing ID cannot be reconstructed.
        if (details.reason === 'escape-key' || (required && !next.length) ||
          selected.some(item => (!hasTarget(item, polymorphic) || item.removable === false) && !next.includes(item))) {
          details.cancel()
          return
        }
        props.onValuesChange(next.filter(item => item.id !== null))
        setQuery('')
      }}>
      <MultiChoiceEntry {...entry}>
        {selected.map((member, index) => {
          const canRemove = hasTarget(member, polymorphic) && member.removable !== false && (!required || selected.length > 1)
          return (
            <Combobox.Chip key={recordKey(member) || index} data-field-enter=""
              className="inline-flex min-h-lh max-w-full items-center rounded-md"
              onKeyDown={event => {
                if (event.key === 'Enter' && event.target === event.currentTarget) {
                  if (!disabled && hasTarget(member, polymorphic) && member.editDraft) {
                    event.preventBaseUIHandler()
                    member.editDraft()
                    return
                  }
                  const link = event.currentTarget.querySelector('a')
                  if (link) {
                    event.preventBaseUIHandler()
                    link.click()
                  }
                }
              }}>
              {moveButton(props, index, -1)}
              {moveButton(props, index, 1)}
              <ReferenceTag value={member} options={props}
                remove={canRemove ? { label: props.removeLabel + ' ' + member.label, icon: <IconX />, component: Combobox.ChipRemove } : undefined} />
            </Combobox.Chip>
          )
        })}
      </MultiChoiceEntry>
      {popup}
    </Combobox.Root>
  ) : (
    <Combobox.Root<Option> {...chooser} value={null} onValueChange={option => {
      if (option?.id && multiple && savedCard) {
        props.onValuesChange([...props.values, option])
        setObject('')
        setQuery('')
      } else if (option?.id) add(option)
      else if (option?.id === null) create(option)
    }}>
      <ComboboxEntry {...entry} addHint={idleRow} placeholder={idleRow && !disabled ? props.placeholder : undefined} />
      {popup}
    </Combobox.Root>
  )

  const typeSelector = polymorphic && !chips && !idleRow && (
    <RelationObjectSelect config={polymorphic} appearance={appearance}
      value={value?.object ?? object} locked={!!value} onChange={setObject} />
  )
  // A quarter of an empty compact line clips even the All label. Once
  // selected, let both segments shrink in proportion to their contents.
  const typeSegments = type.compact
    ? ['min-w-control-md shrink! max-w-[min(var(--spacing-choice-limit),50%)]', value ? 'basis-auto' : '']
    : type.segmentClasses
  const segmentClasses = typeSelector ? typeSegments : undefined
  const searchButton = !tag && (
    <ButtonControl ref={search} data-field-view="" label={labels.search} iconOnly leading={<IconListSearch />}
      aria-haspopup="dialog" appearance={segmentButtonAppearance(appearance)} onClick={() => {
        field?.begin()
        setOpen(false)
        setQuery('')
        setDialog('picker')
      }} />
  )

  if (props.presentation === 'rows') {
    // Keep the polymorphic input mounted when focusing it reveals its type selector.
    const entry = polymorphic || !card ? (
      <ControlGroup appearance={appearance} growIndex={1} segmentClasses={segmentClasses}>
        {typeSelector}
        {editor}
      </ControlGroup>
    ) : editor
    const rows = (
      <RelationRows options={props} focusEntry={() => {
        if (!savedCard) return field?.finish(true)
        restoringFocus.current = true
        input.current?.focus({ preventScroll: true })
        restoringFocus.current = false
      }}>
        {card ? (
          <FieldGroup appearance={appearance} growIndex={0} sharePopupAnchor className={typeSelector ? type.className : undefined}>
            {entry}
            {searchButton}
          </FieldGroup>
        ) : entry}
      </RelationRows>
    )
    return <>
      {card ? rows : (
        <ControlGroup appearance={appearance} label={label} disabled={disabled} growIndex={0} sharePopupAnchor>
          {rows}
          {searchButton}
        </ControlGroup>
      )}
      {picker}
    </>
  }
  return (
    <>
      <RelationRow appearance={appearance} label={label} disabled={disabled} prefix={typeSelector}
        className={typeSelector ? type.className : undefined} segmentClasses={segmentClasses} content={display || editor}>
        {!card && removable && !tag && <ButtonControl data-field-view="" label={labels.clear} onClick={clear}
          appearance={segmentButtonAppearance(appearance, 'remove')} iconOnly leading={<IconX />} />}
        {searchButton}
      </RelationRow>
      {picker}
    </>
  )
}
