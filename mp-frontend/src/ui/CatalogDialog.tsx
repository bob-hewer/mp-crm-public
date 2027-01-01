import { useLingui } from '@lingui/react'
import { IconGripVertical, IconPlus, IconRefresh, IconTrash } from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from 'react'
import { ButtonControl, InputControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { CatalogIcon, ColorIconField, type ColorIconValue } from './ColorIconField'
import { CrmField } from './CrmField'
import { Hint } from './Hint'
import { SettingsDialog } from './SettingsDialog'
import { Tag } from './Tag'
import {
  catalogKey, cleanOption, legacyPriority, optionIssues, optionLabel, tagLabel,
  type CatalogOption, type CatalogRow, type CatalogValue, type LabelLanguage,
} from './catalog-model'
import { chromatic } from './catalog-colors'
import { defaultAppearance } from './control-appearance'
import { Alert, MessageDialog } from './feedback/Feedback'
import { RecordList, rowContent } from './records/RecordList'

export type { CatalogValue } from './catalog-model'
const previews = ['listText', 'badgeSoft', 'badgeSubtle', 'pillSoft', 'pillSubtle'] as const
type Preview = typeof previews[number]
const blank: CatalogOption = { key: '', label: '', active: true, color: 'neutral' }
const blankPriority = { ...blank, icon: 'flag-filled' }
const optionLayout = 'color-icon-picker relative grid min-w-0 flex-1 grid-cols-[calc(2*var(--segment-width))_minmax(0,1fr)_auto] items-center gap-1'
const valueColumns = 'grid min-w-0 grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] items-center gap-1 @min-[33rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)_minmax(0,0.9fr)]'

const tagColumns = 'grid min-w-0 grid-cols-1 items-center gap-1 @min-[33rem]:grid-cols-2'

export function CatalogOptionRow({ dark, option, display, label, appearance, change, rename, preview = 'pillSoft',
  readOnly, saving, invalid, onKeyDown, autoFocus, grip, keyField, children }: {
  dark: boolean; option: ColorIconValue; display: string; label: string; appearance: string; preview?: Preview
  readOnly?: boolean; saving?: boolean; invalid?: boolean; autoFocus?: boolean; grip?: boolean
  onKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
  change: (value: ColorIconValue) => void; rename: (name: string) => void
  keyField?: ReactNode; children?: ReactNode
}) {
  return <div data-field-usage="admin" className={optionLayout}>
    {grip && <IconGripVertical aria-hidden
      className="absolute -left-3.5 top-1/2 size-3.5 -translate-y-1/2 touch-none text-muted opacity-0 in-[li:hover]:opacity-100" />}
    <ColorIconField label={appearance} dark={dark} disabled={readOnly || saving}
      color={option.color || 'neutral'} icon={option.icon} onChange={change} />
    <div className={keyField ? valueColumns : tagColumns}>
      {keyField}
      <CrmField standalone hideLabel outline="underline" widthUnits="full" dark={dark} fieldType="text" label={label}>
        {control => <InputControl {...control} value={display} readOnly={readOnly} autoFocus={autoFocus}
          autoComplete="off" onKeyDown={onKeyDown} aria-invalid={invalid} onValueChange={rename} />}
      </CrmField>
      <div className="pointer-events-none hidden min-w-0 items-center overflow-hidden ps-1 @min-[33rem]:flex">
        <ChoicePreview name={display.trim()} icon={option.icon} color={option.color} mode={preview} dark={dark} />
      </div>
    </div>
    {children}
  </div>
}

function ChoicePreview({ name, icon, color, mode, dark }: {
  name: string; icon?: string; color?: string; mode: Preview; dark: boolean
}) {
  if (!name) return null
  const leading = icon ? <CatalogIcon name={icon} /> : undefined
  if (mode === 'listText') return <span className="flex min-w-0 items-center gap-1">
    {leading && <span aria-hidden className="size-icon-sm shrink-0 [&_svg]:size-full">{leading}</span>}
    <span className="truncate">{name}</span>
  </span>
  return <Tag label={name} shape={mode.startsWith('pill') ? 'pill' : 'badge'} leading={leading}
    accent={color || 'neutral'} appearance={{ dark, tone: 'accent', border: defaultAppearance.border,
      variant: mode.endsWith('Soft') ? 'soft' : 'subtle', state: 'normal' }} />
}

function Appearance({ dark, value, select }: {
  dark: boolean; value: Preview; select: (value: Preview) => void
}) {
  const { i18n } = useLingui()
  const label = i18n._('builder.listPreview')
  const names = Object.fromEntries(previews.map(id => [id, i18n._('builder.' + id)]))
  const [colors] = useState(() => {
    const palette = [...chromatic]
    return Object.fromEntries(previews.slice(1).map(id => [id, palette.splice(Math.floor(Math.random() * palette.length), 1)[0]]))
  })
  return <CrmField widthUnits="full" standalone dark={dark} label={label} fieldType="enum">
    {control => <SelectControl {...control} width="full" items={previews} itemLabels={names} emptyLabel={label}
      renderItem={id => <ChoicePreview mode={previews.find(mode => mode === id) ?? 'listText'}
        name={names[id]} color={colors[id]} dark={dark} />}
      value={value} onValueChange={next => {
        const mode = previews.find(item => item === next)
        if (mode) select(mode)
      }} />}
  </CrmField>
}

type Props = {
  identityRef?: Ref<HTMLDivElement>
  source: CatalogValue
  dark: boolean
  creating?: boolean
  system?: 'tags' | 'priority'
  readOnly?: boolean
  saving?: boolean
  keys?: string[]
  usages: string[]
  multiUse?: boolean
  error?: string
  onReload?: () => void
  onDirty?: () => void
  onClose: () => void
  onSave: (value: CatalogValue) => void
}

function savedChoices(source: CatalogOption[], rows: CatalogRow[]) {
  // Deleting and re-adding the same key before Save is an edit to the
  // published choice. Preserve its optional external identity.
  const originals = new Map(source.map(option => [option.key, option]))
  return rows.map(({ option, fixed }, index) => {
    const next = cleanOption(option, index)
    const prior = originals.get(next.key)
    if (!fixed && prior) next.id = prior.id
    return next
  })
}

type ChoicesProps = Pick<Props, 'dark' | 'system' | 'readOnly' | 'saving' | 'usages' | 'multiUse' | 'onDirty'> & {
  options: CatalogOption[]
  sourcePicker?: ReactNode
  onChange: (options: CatalogOption[]) => void
  onBlocked: (blocked: boolean) => void
}

// A different source gets a fresh editor via its catalog key. Unconfirmed input
// stays in the entry row and never becomes part of a field definition.
export function CatalogChoices({ options, sourcePicker, dark, system, readOnly, saving, usages, multiUse,
  onChange, onBlocked, onDirty }: ChoicesProps) {
  const { i18n } = useLingui()
  const b = (key: string) => i18n._('builder.' + key)
  const t = (key: string) => i18n._('crm.' + key)
  const tags = system === 'tags'
  const priority = system === 'priority'
  const [original] = useState(options)
  const [rows, setRows] = useState<CatalogRow[]>(() => options.filter(option => !priority || !legacyPriority(option))
    .map(option => ({ option, rowId: option.key, fixed: true })))
  const [preview, setPreview] = useState<Preview>(system ? 'pillSoft' : 'listText')
  const language: LabelLanguage = i18n.locale === 'ru' ? 'ru' : 'en'
  const caption = tags ? tagLabel : optionLabel
  const rowName = (option: CatalogOption) => tags ? tagLabel(option, language) : option.key || option.label
  const columns = tags ? tagColumns : valueColumns
  const empty = priority ? blankPriority : blank
  const [entry, setEntry] = useState<CatalogOption>(empty)
  const draft: CatalogRow = { rowId: '$entry', option: entry, fixed: false }
  const [removing, confirm] = useState<CatalogRow>()
  const addRow = useRef<HTMLDivElement>(null)
  const focusNew = useRef(false)
  useLayoutEffect(() => {
    if (!focusNew.current) return
    focusNew.current = false
    const target = addRow.current?.querySelector('input') ?? addRow.current
    target?.focus()
  }, [rows])
  const input = { ...defaultAppearance, dark }
  const action = { ...input, variant: 'ghost', tone: 'content' } as const
  const pending = !!(entry.key.trim() || entry.label.trim())
  const complete = !!entry.label.trim() && (tags || !!entry.key.trim())
  const errors = optionIssues(complete ? [...rows, draft] : rows, tags)
  // Old priority keys still describe historical values. Keep them out of the
  // picker but count them towards the limit until explicitly added again.
  function hiddenOptions(current: CatalogRow[]) {
    return priority ? original.filter(option => legacyPriority(option) && !current.some(row => row.option.key === option.key)) : []
  }
  const full = rows.length + hiddenOptions(rows).length >= 1000
  const canAdd = complete && !readOnly && !saving && !full && !errors.has(draft.rowId)
  const blocked = pending || errors.size > 0
  useLayoutEffect(() => { onBlocked(blocked) }, [blocked, onBlocked])
  function update(next: CatalogRow[]) {
    setRows(next)
    const values = savedChoices(original, next)
    for (const option of hiddenOptions(next)) values.push(cleanOption(option, values.length))
    onChange(values)
  }
  function move(row: CatalogRow, index: number) {
    const from = rows.findIndex(item => item.rowId === row.rowId)
    if (from === index || from < 0 || index < 0 || index >= rows.length) return
    const next = [...rows]
    next.splice(index, 0, ...next.splice(from, 1))
    update(next)
  }
  function add() {
    if (!canAdd) return
    const rowId = crypto.randomUUID()
    const option = cleanOption({ ...entry, labels: { [language]: entry.label },
      ...(!tags && { id: rowId, order: rows.length }) }, rows.length)
    focusNew.current = true
    setEntry(empty)
    update([...rows, { rowId, option, fixed: false }])
  }
  function addOnEnter(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
    event.preventDefault()
    add()
  }
  function remove(row: CatalogRow) {
    update(rows.filter(entry => entry.rowId !== row.rowId))
    confirm(undefined)
  }
  // Reserve the same trailing column in every row, including lists with an activation action.
  const actions = rows.some(row => row.option.active === false)
    ? 'w-[calc(2*var(--spacing-control-md)+var(--spacing))]' : 'w-control-md'
  function content(row: CatalogRow) {
    const { option, fixed, rowId } = row
    const adding = row === draft
    const suffix = adding ? '' : ' · ' + rowName(option)
    const issue = errors.get(rowId)
    function change(next: CatalogOption) {
      if (adding) {
        if (!pending && (next.key.trim() || next.label.trim())) onDirty?.()
        setEntry(next)
        return
      }
      update(rows.map(item => item.rowId === rowId ? { ...item, option: next } : item))
    }
    const display = adding ? option.label : option.labels?.[language] ?? caption(option, language)
    return <CatalogOptionRow dark={dark} option={option} display={display} preview={preview}
      label={b('valueInList')} appearance={b('appearance') + suffix} readOnly={readOnly} saving={saving}
      grip={!readOnly && !adding} onKeyDown={adding ? addOnEnter : undefined}
      invalid={!!issue && issue !== 'optionKeyHint' && issue !== 'duplicateOption'}
      change={next => change({ ...option, ...next })}
      rename={text => change(adding ? { ...option, label: text }
        : { ...option, ...(tags && { label: text }), labels: { ...option.labels, [language]: text } })}
      keyField={!tags && <div data-option-key="" className={!adding && !readOnly ? '[&>*]:pointer-events-none' : undefined}>
        <CrmField standalone hideLabel outline="underline" widthUnits="full" dark={dark} fieldType="text" label={b('valueKey')}>
          {control => <InputControl {...control} value={option.key} readOnly={!adding}
            tabIndex={!adding && !readOnly ? -1 : undefined} onKeyDown={adding ? addOnEnter : undefined}
            autoComplete="off" aria-invalid={issue === 'optionKeyHint' || issue === 'duplicateOption'}
            onValueChange={adding ? key => change({ ...option, key }) : undefined} />}
        </CrmField>
      </div>}>
      {!readOnly && <div className={`flex justify-end gap-1 ${actions}`}>
        {option.active === false && <Hint content={b('activateChoice')} trigger={
          <ButtonControl label={b('activateChoice') + suffix} appearance={action} iconOnly leading={<IconRefresh />}
            onClick={() => change({ ...option, active: true })} />
        } />}
        {adding ? <Hint content={b('addValue')} trigger={
          <ButtonControl label={b('addValue')} appearance={action} iconOnly leading={<IconPlus />} disabled={!canAdd} onClick={add} />
        } /> : !(priority && option.key === 'normal') && <Hint content={b('removeValue')} trigger={
          <ButtonControl label={b('removeValue') + suffix} appearance={{ ...action, tone: 'danger' }} iconOnly leading={<IconTrash />}
            onClick={() => fixed && (tags || multiUse || usages.length > 1) ? confirm(row) : remove(row)} />
        } />}
      </div>}
    </CatalogOptionRow>
  }
  const list = { label: b('values'), emptyLabel: b('noChoices'), data: rows, rowId: (row: CatalogRow) => row.rowId }
  const cells = 'grid min-w-0 grid-cols-1 gap-2.5 @min-[26rem]:grid-cols-2'
  return <>
    <div className={cells}>
      {sourcePicker}
      <Appearance dark={dark} value={preview} select={setPreview} />
    </div>
    <div className="flex min-w-0 items-center justify-between gap-2 ps-1">
      <h3 className="shrink-0 text-sm font-semibold">{b('values')}</h3>
      <div role="status" className="min-w-0 truncate text-xs">
        {errors.size ? <span className="text-danger">{b([...errors.values()][0])}</span>
          : complete && <span className="text-muted">{b('pendingChoice')}</span>}
      </div>
    </div>
    <div className="flex min-w-0 flex-col gap-1">
      {(!readOnly || rows.length > 0) && <div aria-hidden className={`sticky top-0 z-10 border-card border-transparent bg-surface py-0.5! text-xs font-medium text-muted ${rowContent(true)}`}>
        <div className={optionLayout}>
          <span className="ps-1">{b('colorInList')}</span>
          <div className={columns}>
            {!tags && <span className="ps-1">{b('keyInList')}</span>}
            <span className="ps-1">{b('valueInList')}</span>
            <span className="hidden ps-1 @min-[33rem]:block">{b('preview')}</span>
          </div>
          {!readOnly && <span className={actions} />}
        </div>
      </div>}
      {readOnly ? <RecordList {...list} dragSurface readOnly>{content}</RecordList> : rows.length > 0 &&
        <RecordList {...list} dragSurface canMove={() => !saving}
          moveLabel={row => b('moveValue') + ' · ' + rowName(row.option)}
          onReorder={(row, _, to) => move(row, to)}>{content}</RecordList>}
      {!readOnly && <div ref={addRow} tabIndex={full ? -1 : undefined}
        className={`sticky bottom-0 rounded-lg border-card border-record-divider bg-record-row ${rowContent(true)}`}>
        {full ? <p role="status" className="text-sm text-danger">{b('optionLimit')}</p> : content(draft)}
      </div>}
    </div>
    {removing && <MessageDialog open dark={dark} tone="error" title={i18n._('builder.removeChoiceTitle', {
      name: caption(removing.option, language) || removing.option.key,
    })} description={[b('removeChoiceInfo'), usages.join(', ')].filter(Boolean).join(' ')}
      cancelLabel={t('cancel')} onClose={() => confirm(undefined)}
      confirm={{ label: b('removeChoiceConfirm'), onClick: () => remove(removing) }} />}
  </>
}

export function CatalogDialog({ identityRef, source, dark, creating, system, readOnly, saving, keys, usages,
  multiUse, error, onReload, onDirty, onClose, onSave }: Props) {
  const { i18n } = useLingui()
  const b = (key: string) => i18n._('builder.' + key)
  const t = (key: string) => i18n._('crm.' + key)
  const [name, rename] = useState(source.name)
  const [key, setKey] = useState(source.key)
  const [options, setOptions] = useState(source.options)
  const [blocked, setBlocked] = useState(false)
  const [edited, edit] = useState(false)
  const title = system ? source.name : b(creating ? 'addCatalog' : 'editList')
  const input = { ...defaultAppearance, dark }
  const action = { ...input, variant: 'ghost', tone: 'content' } as const
  const primary = { ...input, variant: 'solid', tone: 'accent', size: 'md' } as const
  const invalidName = !name.trim() || Array.from(name.trim()).length > 128 || name.includes('\0')
  const keyRequired = creating || Boolean(source.key)
  const keyIssue = system ? undefined : ((keyRequired || key.trim()) && !catalogKey.test(key.trim()) ? b('listKeyHint')
    : key.trim() && (key.trim() === 'tags' || keys?.includes(key.trim())) ? b('duplicate') : undefined)
  const cannotSave = !edited || blocked || invalidName || !!keyIssue || !!onReload || saving
  function dirty() {
    if (!edited) { edit(true); onDirty?.() }
  }
  function submit() {
    onSave({ key: key.trim(), name: name.trim(), options })
  }
  const cells = 'grid min-w-0 grid-cols-1 gap-2.5 @min-[26rem]:grid-cols-2'
  return <SettingsDialog dark={dark} title={title} dirty={!readOnly && (edited || blocked)} busy={saving} onClose={onClose}
    onSave={readOnly || onReload ? undefined : submit} saveDisabled={cannotSave}
    cancelLabel={readOnly ? undefined : t('cancel')} actions={!readOnly && <>
      {onReload && <ButtonControl label={t('reload')} appearance={{ ...action, size: 'md' }} onClick={onReload} />}
      <ButtonControl label={b('saveList')} appearance={primary} disabled={cannotSave} onClick={submit} />
    </>}>
    <div ref={identityRef} className={cells}>
      <CrmField standalone dark={dark} widthUnits="full" label={b('listName')} fieldType="text" required={!system}
        issue={invalidName && (name || source.name) ? b('listNameHint') : undefined}>
        {control => <InputControl {...control} value={name} readOnly={!!system || readOnly}
          onValueChange={value => { rename(value); dirty() }} />}
      </CrmField>
      <CrmField standalone dark={dark} widthUnits="full" label={b('listKey')} fieldType="text" required={keyRequired && !system}
        issue={key || source.key ? keyIssue : undefined}>
        {control => <InputControl {...control} value={key} readOnly={!!system || readOnly}
          onValueChange={value => { setKey(value); dirty() }} />}
      </CrmField>
    </div>
    <CatalogChoices options={source.options} dark={dark} system={system} readOnly={readOnly} saving={saving}
      usages={usages} multiUse={multiUse} onDirty={onDirty} onBlocked={setBlocked}
      onChange={next => { setOptions(next); dirty() }} />
    {error && <Alert dark={dark} tone="error" title={error} />}
  </SettingsDialog>
}
