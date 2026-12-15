import { useLingui } from '@lingui/react'
import { IconGripVertical, IconPlus, IconRefresh, IconTrash, IconX } from '@tabler/icons-react'
import { useLayoutEffect, useRef, useState } from 'react'
import { ButtonControl, dialogSecondary, InputControl } from './ActionControls'
import { SelectControl } from './ChoiceControls'
import { CatalogIcon, ColorIconField } from './ColorIconField'
import { CrmField } from './CrmField'
import { Hint } from './Hint'
import { Modal } from './Modal'
import { Tag } from './Tag'
import {
  catalogKey, cleanOption, optionIssues, optionLabel, translatedLabel,
  type CatalogOption, type CatalogRow, type CatalogValue, type LabelLanguage,
} from './catalog-model'
import { defaultAppearance } from './control-appearance'
import { Alert, MessageDialog } from './feedback/Feedback'
import { FieldSet } from './field-presentation'
import { RecordList } from './records/RecordList'

export type { CatalogValue } from './catalog-model'
const previews = ['listText', 'badgeSoft', 'badgeSubtle', 'pillSoft', 'pillSubtle'] as const
const languages = { base: 'baseLabels', ru: 'ruLabels', en: 'enLabels' }
type Preview = typeof previews[number]

function ChoicePreview({ item, language, mode, dark }: {
  item: CatalogOption; language: LabelLanguage; mode: Preview; dark: boolean
}) {
  const name = optionLabel(item, language)
  if (!name) return null
  const leading = item.icon ? <CatalogIcon name={item.icon} /> : undefined
  if (mode === 'listText') return <span className="flex min-w-0 items-center gap-1">
    {leading && <span aria-hidden className="size-icon-sm shrink-0 [&_svg]:size-full">{leading}</span>}
    <span className="truncate">{name}</span>
  </span>
  return <Tag label={name} shape={mode.startsWith('pill') ? 'pill' : 'badge'} leading={leading}
    accent={item.color || 'neutral'} appearance={{ dark, tone: 'accent', border: defaultAppearance.border,
      variant: mode.endsWith('Soft') ? 'soft' : 'subtle', state: 'normal' }} />
}

function Preference<T extends string>({ dark, label, value, items, names, select }: {
  dark: boolean; label: string; value: T; items: readonly T[]; names: Record<string, string>; select: (value: T) => void
}) {
  return <CrmField widthUnits="full" standalone dark={dark} label={label} fieldType="enum">
    {control => <SelectControl {...control} width="full" items={items} itemLabels={names} emptyLabel={label}
      value={value} onValueChange={next => { const item = items.find(item => item === next); if (item) select(item) }} />}
  </CrmField>
}

type Props = {
  source: CatalogValue
  dark: boolean
  creating?: boolean
  tags?: boolean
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

export function CatalogDialog({ source, dark, creating, tags = false, readOnly, saving, keys, usages,
  multiUse, error, onReload, onDirty, onClose, onSave }: Props) {
  const { i18n } = useLingui()
  const b = (key: string) => i18n._('builder.' + key)
  const t = (key: string) => i18n._('crm.' + key)
  const [name, rename] = useState(source.name)
  const [key, setKey] = useState(source.key)
  const [rows, setRows] = useState<CatalogRow[]>(() => source.options.map(option => ({ option, rowId: option.key, fixed: true })))
  const [preview, setPreview] = useState<Preview>(tags ? 'pillSoft' : 'listText')
  const [language, setLanguage] = useState<LabelLanguage>('base')
  const [removing, confirm] = useState<CatalogRow>()
  const [edited, edit] = useState(false)
  const listArea = useRef<HTMLDivElement>(null)
  const focusNew = useRef(false)
  useLayoutEffect(() => {
    if (!focusNew.current) return
    focusNew.current = false
    const row = listArea.current?.querySelector('[data-record]:last-child')
    const inputs = row?.querySelectorAll('input')
    inputs?.[tags ? 1 : 0]?.focus()
  }, [rows, tags])
  const title = b(creating ? 'addCatalog' : tags ? 'tagCatalog' : 'editList')
  const input = { ...defaultAppearance, dark }
  const action = { ...input, variant: 'ghost', tone: 'content' } as const
  const primary = { ...input, variant: 'solid', tone: 'accent' } as const
  const errors = optionIssues(rows, tags)
  const invalidName = !name.trim() || Array.from(name.trim()).length > 128 || name.includes('\0')
  const keyRequired = creating || Boolean(source.key)
  const keyIssue = tags ? undefined : ((keyRequired || key.trim()) && !catalogKey.test(key.trim()) ? b('listKeyHint')
    : key.trim() && (key.trim() === 'tags' || keys?.includes(key.trim())) ? b('duplicate') : undefined)
  const cannotSave = !edited || invalidName || !!keyIssue || !!errors.size || !!onReload || saving
  function dirty() {
    if (!edited) { edit(true); onDirty?.() }
  }
  function update(next: CatalogRow[]) {
    setRows(next)
    dirty()
  }
  function move(row: CatalogRow, index: number) {
    const from = rows.findIndex(item => item.rowId === row.rowId)
    if (from === index || from < 0 || index < 0 || index >= rows.length) return
    const next = [...rows]
    next.splice(index, 0, ...next.splice(from, 1))
    update(next)
  }
  function add() {
    const rowId = crypto.randomUUID()
    const option = { key: '', label: '', active: true, color: 'neutral', ...(!tags && { id: rowId, order: rows.length }) }
    focusNew.current = true
    setLanguage('base')
    update([...rows, { rowId, option, fixed: false }])
  }
  function remove(row: CatalogRow) {
    update(rows.filter(entry => entry.rowId !== row.rowId))
    confirm(undefined)
  }
  function submit() {
    // Deleting and re-adding the same key before Save is an edit to the
    // published choice. Preserve its optional external identity.
    const originals = new Map(source.options.map(option => [option.key, option]))
    const options = rows.map(({ option, fixed }, index) => {
      const next = cleanOption(option, index)
      const prior = originals.get(next.key)
      if (!fixed && prior) next.id = prior.id
      return next
    })
    onSave({ key: key.trim(), name: name.trim(), options })
  }
  function content(row: CatalogRow) {
    const { option, fixed, rowId } = row
    const suffix = ' · ' + (option.key || option.label)
    const issue = errors.get(rowId)
    function change(next: CatalogOption) {
      update(rows.map(item => item.rowId === rowId ? { ...item, option: next } : item))
    }
    const display = language === 'base' ? option.label : option.labels?.[language] ?? ''
    return <div data-field-usage="admin" className="flex min-w-0 flex-1 items-center gap-1">
      {!readOnly && <IconGripVertical data-record-title="" aria-hidden
        className="size-icon-sm shrink-0 cursor-grab touch-none text-muted active:cursor-grabbing" />}
      <ColorIconField label={b('appearance') + suffix} dark={dark} disabled={readOnly || saving}
        color={option.color || 'neutral'} icon={option.icon} onChange={next => change({ ...option, ...next })} />
      <div className="grid min-w-0 flex-1 grid-cols-1 items-center gap-1 @min-[26rem]:grid-cols-[minmax(0,0.8fr)_minmax(0,1.2fr)] @min-[33rem]:grid-cols-[minmax(0,0.9fr)_minmax(0,1.25fr)_minmax(0,1fr)]">
        <InputControl label={b('valueKey')} appearance={input} value={option.key} readOnly={fixed || readOnly}
          placeholder={tags ? b('generatedKey') : b('keyInList')} autoComplete="off"
          aria-invalid={issue === 'optionKeyHint' || issue === 'duplicateOption'}
          onValueChange={key => change({ ...option, key })} />
        <InputControl label={b('valueName')} appearance={input} value={display} readOnly={readOnly}
          placeholder={language === 'base' ? b('labelInList') : option.label} autoComplete="off"
          aria-invalid={!!issue && issue !== 'optionKeyHint' && issue !== 'duplicateOption'}
          onValueChange={text => change(translatedLabel(option, language, text))} />
        <div className="hidden min-w-0 items-center overflow-hidden ps-1 @min-[33rem]:flex">
          <ChoicePreview item={option} language={language} mode={preview} dark={dark} />
        </div>
      </div>
      {!readOnly && option.active === false && <Hint content={b('activateChoice')} trigger={
        <ButtonControl label={b('activateChoice') + suffix} appearance={action} iconOnly leading={<IconRefresh />}
          onClick={() => change({ ...option, active: true })} />
      } />}
      {!readOnly && <Hint content={b('removeValue')} trigger={
        <ButtonControl label={b('removeValue') + suffix} appearance={action} iconOnly leading={<IconTrash />}
          onClick={() => fixed && (tags || multiUse || usages.length > 1) ? confirm(row) : remove(row)} />
      } />}
    </div>
  }
  const list = { label: b('values'), emptyLabel: b('noChoices'), data: rows, rowId: (row: CatalogRow) => row.rowId }
  const cells = 'grid min-w-0 grid-cols-1 gap-2.5 @min-[26rem]:grid-cols-2'
  return <Modal open onClose={() => { if (!saving) onClose() }} title={title} initialFocus="dialog">
    <FieldSet usage="admin" locale={i18n.locale}>
      {/* Modal provides 5px insets on both sides. The outside width is two 320px field units. */}
      <div className="@container flex max-h-[calc(100dvh-20px)] w-[630px] max-w-full flex-col gap-2.5 p-1.25">
        <header className="flex items-center justify-between gap-2">
          <h2 className="truncate px-1 font-semibold">{title}</h2>
          <ButtonControl appearance={action} iconOnly leading={<IconX />} label={t('close')} disabled={saving} onClick={onClose} />
        </header>
        <fieldset disabled={saving} className="flex min-h-0 min-w-0 flex-col gap-2.5 overflow-y-auto overscroll-contain [&>*]:shrink-0">
          <div className={cells}>
            <CrmField standalone dark={dark} widthUnits="full" label={b('listName')} fieldType="text" required={!tags}
              issue={invalidName && (name || source.name) ? b('listNameHint') : undefined}>
              {control => <InputControl {...control} value={name} readOnly={tags || readOnly}
                onValueChange={value => { rename(value); dirty() }} />}
            </CrmField>
            <CrmField standalone dark={dark} widthUnits="full" label={b('listKey')} fieldType="text" required={keyRequired && !tags}
              issue={key || source.key ? keyIssue : undefined}>
              {control => <InputControl {...control} value={key} readOnly={tags || readOnly}
                onValueChange={value => { setKey(value); dirty() }} />}
            </CrmField>
          </div>
          <div className={cells}>
            <Preference dark={dark} label={b('listPreview')} items={previews} value={preview}
              names={Object.fromEntries(previews.map(id => [id, b(id)]))} select={setPreview} />
            <Preference dark={dark} label={b('editLabels')} items={['base', 'ru', 'en'] as const} value={language}
              names={Object.fromEntries(Object.entries(languages).map(([id, label]) => [id, b(label)]))} select={setLanguage} />
          </div>
          <div className="flex items-center justify-between gap-2">
            <h3 className="ps-1 text-sm font-semibold">{b('values')}</h3>
            {!readOnly && <ButtonControl label={b('addValue')} appearance={dialogSecondary(dark)}
              disabled={rows.length >= 1000} leading={<IconPlus />} onClick={add} />}
          </div>
          <div ref={listArea} className="min-w-0">
            {readOnly ? <RecordList {...list} readOnly>{content}</RecordList> :
              <RecordList {...list} moveLabel={row => b('moveValue') + ' · ' + (row.option.key || row.option.label)}
                onReorder={(row, _, to) => move(row, to)}>{content}</RecordList>}
          </div>
          {rows.length >= 1000 && <p className="text-sm text-muted">{b('optionLimit')}</p>}
        </fieldset>
        {edited && errors.size > 0 && <p role="status" className="text-sm text-danger">{b([...errors.values()][0])}</p>}
        {error && <Alert dark={dark} tone="error" title={error} />}
        {!readOnly && <footer className="flex flex-wrap justify-end gap-2">
          {onReload && <ButtonControl label={t('reload')} appearance={action} onClick={onReload} />}
          <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={saving} onClick={onClose} />
          <ButtonControl label={b('saveList')} appearance={primary} disabled={cannotSave}
            onClick={submit} />
        </footer>}
        {removing && <MessageDialog open dark={dark} tone="error" title={i18n._('builder.removeChoiceTitle', {
          name: optionLabel(removing.option, language) || removing.option.key,
        })} description={[b('removeChoiceInfo'), usages.join(', ')].filter(Boolean).join(' ')}
          cancelLabel={t('cancel')} onClose={() => confirm(undefined)}
          confirm={{ label: b('removeChoiceConfirm'), onClick: () => remove(removing) }} />}
      </div>
    </FieldSet>
  </Modal>
}
