import { IconArrowDown, IconArrowUp, IconSettings, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import type { LiveQuery } from '../record-live'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { VisibleFields } from '../ui/VisibleFields'
import { CheckboxControl } from '../ui/ValueControls'
import type { ColumnLayout } from '../ui/records/table-window'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import { columnTotal, maxTableMeasures, tableMeasures, type ViewKind, type ViewSettings } from './record-view-settings'
import type { Appearance } from './RecordListRows'
import { useLabels, type Screen } from './runtime'
import { label, type Schema } from './schema'

type Props = { dark: boolean; close: () => void }

export function SearchDialog({ dark, value, close, apply }: Props & { value?: string; apply: (search?: string) => void }) {
  const { t, primary } = useLabels(dark)
  const [term, change] = useState(value ?? '')
  return <Modal open onClose={close} title={t('search')}>
    <FieldSet usage="admin">
      <form className="grid w-96 max-w-full gap-3 p-3" onSubmit={event => { event.preventDefault(); apply(term.trim() || undefined) }}>
        <TextEntry dark={dark} label={t('search')} required={false} value={term} change={change} />
        <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} type="submit" />
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
      </form>
    </FieldSet>
  </Modal>
}

export function RenameView({ dark, initial, pending, error, close, rename }: Props & {
  initial: string
  pending: boolean
  error: unknown
  rename: (name: string) => void
}) {
  const { t, primary, problem } = useLabels(dark)
  const [name, setName] = useState(initial)
  const next = name.trim()
  const disabled = pending || !next || next === initial || Array.from(next).length > 128
  return <Modal open onClose={close} title={t('renameView')}>
    <FieldSet usage="admin">
      <form className="grid w-96 max-w-full gap-3 p-3" onSubmit={event => {
        event.preventDefault()
        if (!disabled) rename(next)
      }}>
        <TextEntry dark={dark} label={t('viewName')} value={name} change={setName} disabled={pending} />
        {!!error && <Alert tone="error" dark={dark} title={problem(error)} />}
        <ButtonControl label={t('renameView')} appearance={{ ...primary, size: 'md' }} type="submit" disabled={disabled} />
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} disabled={pending} />
      </form>
    </FieldSet>
  </Modal>
}

export type ViewSubmission = { name: string; scope: string; filterOnly: boolean; mode: ViewKind; groupBy?: string }

export function ViewDialog({ dark, active, save, close, personal, shared, sharedFilter, pending, disabled, error, hasFilter, preset,
  schema, modes, presentation, groups, group }: Props & {
  active?: { name: string; scope: string }
  personal: boolean
  shared: boolean
  sharedFilter: boolean
  pending: boolean
  disabled: boolean
  error: unknown
  hasFilter: boolean
  preset: boolean
  schema: Schema
  modes: ViewKind[]
  presentation: ViewKind
  groups: string[]
  group?: string
  save: (value: ViewSubmission) => void
}) {
  const { t, i18n, primary, problem } = useLabels(dark)
  const [name, setName] = useState(active?.name ?? '')
  const [scope, setScope] = useState(active?.scope ?? (personal ? 'personal' : 'shared'))
  const [mode, setMode] = useState(presentation)
  const [groupBy, setGroup] = useState(group ?? groups[0])
  const [chosenFilterOnly, setFilterOnly] = useState(hasFilter && preset)
  const canShare = shared || sharedFilter && hasFilter
  const requireFilter = scope === 'shared' && !shared
  const filterOnly = requireFilter || chosenFilterOnly
  const allowed = scope === 'personal' ? personal : canShare
  const title = t(active ? 'updateView' : 'saveView')
  return <Modal open onClose={close} title={title}>
    <FieldSet usage="admin">
      <div className="grid w-96 max-w-full gap-3 p-3">
        <TextEntry dark={dark} label={t('viewName')} value={name} change={setName} disabled={pending} />
        {!active && !filterOnly && <>
          <Choice dark={dark} label={t('viewType')} items={modes} display={t} value={mode}
            change={key => setMode(modes.find(mode => mode === key) ?? 'table')} disabled={pending} />
          {mode === 'board' && <Choice dark={dark} label={i18n._('board.group')} items={groups}
            display={key => label(key, schema.fields[key])} value={groupBy} change={setGroup} disabled={pending} />}
        </>}
        {!active && personal && canShare && <Choice dark={dark} label={t('visibility')} items={['personal', 'shared']}
          value={scope} display={key => t(key + 'View')} change={setScope} disabled={pending} />}
        {hasFilter && <Toggle dark={dark} label={t('filterOnly')} checked={filterOnly} disabled={pending || requireFilter} change={setFilterOnly} />}
        <p className="text-sm text-muted">{t(filterOnly ? 'filterStorage' : 'viewStorage')}</p>
        {!!error && <Alert tone="error" dark={dark} title={problem(error)} />}
        <ButtonControl label={title} appearance={{ ...primary, size: 'md' }}
          disabled={disabled || pending || !allowed || !name.trim() || Array.from(name.trim()).length > 128 ||
            !filterOnly && (!modes.includes(mode) || mode === 'board' && !groups.includes(groupBy))}
          onClick={() => save({ name: name.trim(), scope, filterOnly, mode, groupBy: mode === 'board' ? groupBy : undefined })} />
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} disabled={pending} />
      </div>
    </FieldSet>
  </Modal>
}

export function SortDialog({ dark, schema, order, available, apply, close }: Props & Screen & {
  order: LiveQuery['sort']
  available: string[]
  apply: (next: LiveQuery['sort']) => void
}) {
  const { t, primary, action } = useLabels(dark)
  const [sort, change] = useState([...(order ?? [])])
  const attrs = new Map(available.flatMap(name => {
    const field = schema.fields[name]
    return field.attributes.filter(attr => attr.sortable).map(attr =>
      [attr.key, label(name, field) + (field.attributes.length === 1 ? '' : ' · ' + attr.key)] as const)
  }))
  const unused = [...attrs.keys()].filter(key => !sort.some(term => term.field === key))
  const button = { ...action, size: 'md' } as const
  function move(index: number, step: number) {
    const next = [...sort]
    next.splice(index + step, 0, ...next.splice(index, 1))
    change(next)
  }
  return <Modal open onClose={close} title={t('sortOrder')}>
    <FieldSet usage="admin">
      <div className="grid w-[34rem] max-w-full grid-cols-1 gap-3 p-3">
        <h2 className="font-semibold">{t('sortOrder')}</h2>
        {sort.map(({ field, desc }, index) => {
          const caption = attrs.get(field) ?? field
          return <div key={field} className="flex flex-wrap items-end gap-1">
            <div className="min-w-32 flex-1">
              <Choice dark={dark} label={t('field')} value={field} items={[field, ...unused]} display={key => attrs.get(key) ?? key}
                change={key => change(sort.map((term, i) => i === index ? { field: key, desc } : term))} />
            </div>
            <div className="min-w-32 flex-1">
              <Choice dark={dark} label={t('direction')} items={['ascending', 'descending']} value={desc ? 'descending' : 'ascending'}
                display={t} change={key => change(sort.map((term, i) => i === index ? { field, desc: key === 'descending' } : term))} />
            </div>
            <ButtonControl label={t('up') + ' · ' + caption} iconOnly leading={<IconArrowUp />} appearance={button}
              disabled={!index} onClick={() => move(index, -1)} />
            <ButtonControl label={t('down') + ' · ' + caption} iconOnly leading={<IconArrowDown />} appearance={button}
              disabled={index === sort.length - 1} onClick={() => move(index, 1)} />
            <ButtonControl label={t('remove') + ' · ' + caption} iconOnly leading={<IconTrash />} appearance={button}
              onClick={() => change(sort.filter((_, i) => i !== index))} />
          </div>
        })}
        <ButtonControl label={t('addField')} appearance={dialogSecondary(dark)} disabled={!unused.length || sort.length >= 5}
          onClick={() => change([...sort, { field: unused[0] }])} />
        <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }}
          onClick={() => apply(sort.length ? sort : undefined)} />
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
      </div>
    </FieldSet>
  </Modal>
}

export function VisibleColumns({ dark, schema, available, fields, disabled, settings, change }: {
  dark: boolean
  schema: Schema
  available: readonly string[]
  fields: readonly string[]
  disabled?: boolean
  settings?: () => void
  change: (fields: string[]) => void
}) {
  const { t } = useLabels(dark)
  const permitted = new Set(available)
  const visible = new Set(fields.filter(key => permitted.has(key)))
  const order = new Set([...visible, ...permitted])
  return <VisibleFields inMenu keepOne dark={dark}
    action={settings && { label: t('tableColumnSettings'), onClick: settings }} disabled={disabled} label={t('visibleFields')}
    searchLabel={t('findField')} emptyLabel={t('noFields')}
    items={[...order].map(key => ({ key, label: label(key, schema.fields[key]), visible: visible.has(key) }))}
    change={(key, show) => change(show ? [...visible, key] : [...visible].filter(field => field !== key))} />
}

export function ColumnSettings({ dark, schema, available, fields, lines, styles, settings, relatedTable,
  canChoose = true, canEditTotals = true, busy, apply, close }: Props & Screen & {
  available: string[]
  fields: string[]
  lines?: Appearance['lines']
  styles: ColumnLayout
  settings: ViewSettings
  relatedTable?: boolean
  canChoose?: boolean
  canEditTotals?: boolean
  busy?: boolean
  apply: (fields: string[], styles: ColumnLayout, patch: ViewSettings) => void
}) {
  const { t, input, primary, action } = useLabels(dark)
  const [draft, choose] = useState(fields)
  const [query, search] = useState('')
  const [height, resize] = useState(lines)
  const [locked, lock] = useState(settings.locked ?? false)
  const [layout, style] = useState(styles)
  const [selected, select] = useState('')
  const [totals, setTotals] = useState<ViewSettings['totals']>()
  const source = canEditTotals && selected && columnTotal(schema.fields[selected])
  const saved = totals ?? settings.totals
  const selectedTotal = saved?.[selected]
  const overLimit = (!!height || relatedTable) && Object.keys(saved ?? {}).length > maxTableMeasures
  function setTotal(value: string) {
    // Drop obsolete column choices on an explicit edit, never on a catalog refresh.
    const next = Object.fromEntries(tableMeasures(schema, available, saved).map(item => [item.column, item.op]))
    const operation = source && source.operations.find(op => op === value)
    if (operation) next[selected] = operation
    else delete next[selected]
    setTotals(next)
  }
  const [width, setWidth] = useState('')
  const valid = !width || /^\d+$/.test(width) && Number(width) >= 40 && Number(width) <= 4096
  const visible = new Set(draft)
  const order = canChoose ? [...draft, ...available.filter(key => !visible.has(key))] : draft
  const matches = order.filter(key => (key + ' ' + label(key, schema.fields[key])).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()))
  function move(index: number, step: number) {
    const next = [...draft]
    next.splice(index + step, 0, ...next.splice(index, 1))
    choose(next)
  }
  return <Modal open onClose={close} title={t('columns')}>
    <FieldSet usage="admin">
      <div className="grid w-[30rem] max-w-full min-w-0 grid-cols-1 gap-3 p-3">
        <h2 className="font-semibold">{t('columns')}</h2>
        {height && <Choice dark={dark} label={t('rowHeight')} value={height} items={['oneLine', 'twoLines', 'fourLines']}
          display={t} change={value => resize(value === 'twoLines' || value === 'fourLines' ? value : 'oneLine')} />}
        {height && <Toggle dark={dark} label={t('lockWidths')} checked={locked} change={lock} />}
        {selected && <div className="grid gap-2 rounded-lg border border-divider p-2">
          <h3 className="font-semibold">{label(selected, schema.fields[selected])}</h3>
          <TextEntry dark={dark} label={t('columnWidth')} description={t('widthHint')} required={false} value={width}
            issue={valid ? undefined : t('widthRange')} disabled={locked} change={value => {
              setWidth(value)
              style({ ...layout, [selected]: { ...layout[selected], width: value ? Number(value) : undefined } })
            }} />
          {!relatedTable && <Choice dark={dark} label={t('pinColumn')} value={layout[selected]?.pinned ?? 'unpinned'}
            items={['unpinned', 'left', 'right']} display={key => t(key === 'left' ? 'pinLeft' : key === 'right' ? 'pinRight' : key)}
            change={side => style({ ...layout, [selected]: { ...layout[selected], pinned: side === 'left' || side === 'right' ? side : undefined } })} />}
          {source && <Choice dark={dark} label={t('columnTotal')}
            value={selectedTotal && source.operations.includes(selectedTotal) ? selectedTotal : 'none'}
            items={['none', ...source.operations]} display={op => t('total.' + op)} change={setTotal} />}
          <ButtonControl appearance={dialogSecondary(dark)} label={t('resetColumn')} disabled={locked}
            onClick={() => { style({ ...layout, [selected]: {} }); setWidth(''); if (selectedTotal) setTotal('none') }} />
        </div>}
        {overLimit && <Alert dark={dark} tone="warning" title={t('totalLimit')} />}
        <TextEntry dark={dark} label={t('findField')} required={false} value={query} change={search} />
        {canChoose && <div className="flex gap-2">
          <ButtonControl label={t('selectAll')} appearance={dialogSecondary(dark)} onClick={() => choose([...new Set([...draft, ...matches])])} />
          <ButtonControl label={t('clear')} appearance={dialogSecondary(dark)} onClick={() => choose(draft.filter(key => !matches.includes(key)))} />
        </div>}
        <div className="grid max-h-[40dvh] grid-cols-1 gap-1 overflow-auto">
          {matches.map(key => {
            const name = label(key, schema.fields[key])
            const index = draft.indexOf(key)
            return <div key={key} className="flex min-w-0 items-center gap-1">
              <div className="min-w-0 flex-1 truncate">
                <CheckboxControl disabled={!canChoose} appearance={{ ...input, variant: 'none' }} label={name} checked={visible.has(key)}
                  onCheckedChange={value => choose(value ? [...draft, key] : draft.filter(field => key !== field))} />
              </div>
              {(height || relatedTable) && <ButtonControl iconOnly label={t('columnSettings') + ' · ' + name} appearance={{ ...action, size: 'md' }}
                leading={<IconSettings />} aria-expanded={key === selected} disabled={!valid} onClick={() => {
                  select(key === selected ? '' : key)
                  setWidth(String(layout[key]?.width ?? ''))
                }} />}
              {index !== -1 && !query.trim() && <>
                <ButtonControl iconOnly label={t('up') + ' · ' + name} appearance={{ ...action, size: 'md' }} leading={<IconArrowUp />}
                  disabled={!index} onClick={() => move(index, -1)} />
                <ButtonControl iconOnly label={t('down') + ' · ' + name} appearance={{ ...action, size: 'md' }} leading={<IconArrowDown />}
                  disabled={index === draft.length - 1} onClick={() => move(index, 1)} />
              </>}
            </div>
          })}
        </div>
        <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={busy || !valid || overLimit || !draft.length || draft.length > 1000}
          onClick={() => apply(draft, layout, {
            ...(totals && { totals }),
            ...(height && height !== lines && { lines: height }),
            ...(height && locked !== !!settings.locked && { locked }),
          })} />
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
      </div>
    </FieldSet>
  </Modal>
}
