import { IconArrowDown, IconArrowUp, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import type { LiveQuery } from '../record-live'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { VisibleFields } from '../ui/VisibleFields'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import type { ViewKind } from './record-view-settings'
import { relatedTargets, useRelatedFields } from './useRelationColumns'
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

type FieldMenuProps = {
  dark: boolean
  schema: Schema
  inMenu?: boolean
  keepOne?: boolean
  max?: number
  exclude?: ReadonlySet<string>
  allowRelated?: (source: Schema, key: string) => boolean
  disabled?: boolean
  localOnly?: boolean
}

export function RelatedVisibleFields({ dark, schema, inMenu = true, keepOne, max, disabled, localOnly, exclude, allowRelated, items, change }: FieldMenuProps & {
  items: readonly { key: string; label: string; visible: boolean }[]
  change: (key: string, show: boolean) => void
}) {
  const { t } = useLabels(dark)
  const [active, expand] = useState<string>()
  const groups = localOnly ? [] : [...relatedTargets(schema).keys()].map(key => ({ key, label: label(key, schema.fields[key]) }))
  const group = groups.find(item => item.key === active)
  const visible = new Set(items.filter(item => item.visible).map(item => item.key))
  const source = useRelatedFields(schema, [...visible].filter(key => !schema.fields[key]), group?.key)
  const fields = source.schema.fields
  const children = group ? Object.keys(fields).filter(key => key.startsWith(group.key + '.') &&
    (visible.has(key) || !exclude?.has(key) && (!allowRelated || allowRelated(source.schema, key)))).map(key => ({
    key, label: label(key, fields[key]).slice(group.label.length + 1), visible: visible.has(key),
  })) : []
  return <VisibleFields inMenu={inMenu} keepOne={keepOne} max={max} dark={dark} disabled={disabled}
    label={t('visibleFields')} searchLabel={t('findField')} emptyLabel={t('noFields')}
    items={items.flatMap(item => {
      if (!item.key.includes('.')) return [item]
      if (!item.visible || !fields[item.key]) return []
      return [{ ...item, label: label(item.key, fields[item.key]) }]
    })}
    relations={!groups.length ? undefined : {
      groups, active, expand, children,
      status: source.loading ? t('loading') : source.failed ? t('relationColumnsUnavailable') : undefined,
      retry: source.failed ? { label: t('retry'), run: source.retry } : undefined,
    }} change={change} />
}

export function VisibleColumns({ available, fields, change, ...props }: FieldMenuProps & {
  available: readonly string[]
  fields: readonly string[]
  change: (fields: string[]) => void
}) {
  const permitted = new Set(available)
  const visible = new Set(fields.filter(key => permitted.has(key) || key.includes('.')))
  const order = new Set([...visible, ...permitted])
  return <RelatedVisibleFields keepOne max={1000} {...props}
    items={[...order].map(key => ({
      key, label: props.schema.fields[key] ? label(key, props.schema.fields[key]) : key, visible: visible.has(key),
    }))}
    change={(key, show) => change(show ? [...visible, key] : [...visible].filter(field => field !== key))} />
}
