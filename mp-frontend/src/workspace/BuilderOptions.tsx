import { IconArrowDown, IconArrowUp, IconPencil, IconPlus, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { Hint } from '../ui/Hint'
import { Modal } from '../ui/Modal'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable } from '../ui/records/RecordTable'
import { TextareaControl } from '../ui/ValueControls'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { caption, objectValue, setting, withSetting, type Definition, type ObjectSummary } from './builder-model'

type Value = NonNullable<Definition['settings']>[string]
const catalogs = z.record(z.guid(), z.json().array())

function listName(id: string, values: Value[]) {
  return [...values.slice(0, 3).map(v => optionRecord(v)?.label), id].filter(Boolean).join(' · ')
}

export function sharedCatalogs(objects: ObjectSummary[], key: string, draft: Definition) {
  const labels = new Map<string, string>()
  const values: Record<string, Value[]> = {}
  for (const item of objects) {
    if (setting(item, 'archived')?.value) continue
    const prop = setting(item, 'optionCatalogs')
    if (!prop) continue
    const value = item.key === key ? draft.settings?.optionCatalogs ?? prop.value : prop.value
    const lists = catalogs.safeParse(value).data ?? {}
    for (const [id, entries] of Object.entries(lists)) {
      labels.set(id, caption(item) + ' · ' + listName(id, entries))
      values[id] = entries
    }
  }
  return { labels, values }
}

export type CatalogSelection = { object: string; id: string }

export function CatalogDirectory({ dark, objects, open, create }: {
  dark: boolean; objects: ObjectSummary[]; open: (target: CatalogSelection) => void; create?: () => void
}) {
  const { action, b, t, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const [owner, select] = useState('')
  // Only projected fields are available to delegated readers.
  const usages = new Map<string, string[]>()
  for (const object of objects) {
    if (!object.open || setting(object, 'archived')?.value) continue
    for (const field of object.fields ?? []) {
      if (!field.open || setting(field, 'archived')?.value || setting(field, 'deleted')?.value) continue
      const { kind, catalogId } = objectValue(setting(field, 'optionSource')?.value)
      if (kind !== 'catalog' || typeof catalogId !== 'string') continue
      const names = usages.get(catalogId) ?? []
      names.push(object.key + '.' + field.key)
      usages.set(catalogId, names)
    }
  }
  const owners = objects.filter(item => item.open && item.instance && !setting(item, 'archived')?.value && setting(item, 'optionCatalogs')?.editable)
  const visible = create ? owners : objects.filter(item => item.open && !setting(item, 'archived')?.value)
  const rows = visible.flatMap(item => {
    const lists = catalogs.safeParse(setting(item, 'optionCatalogs')?.value).data ?? {}
    return Object.entries(lists).map(([id, entries]) => {
      const options = entries.map(optionRecord)
      return {
        object: item.key, id, label: caption(item), names: options.map(entry => entry?.label).join(', '),
        keys: options.map(entry => entry?.key), usages: usages.get(id) ?? [],
        active: options.filter(entry => entry?.active).length, total: entries.length,
      }
    })
  }).filter(row => [row.object, row.label, row.id, row.names, ...row.keys, ...row.usages].join(' ').toLocaleLowerCase(i18n.locale)
    .includes(query.trim().toLocaleLowerCase(i18n.locale)))
    .sort((a, b) => a.label.localeCompare(b.label, i18n.locale) || a.names.localeCompare(b.names, i18n.locale))
  return <section className="grid gap-3">
    <p className="text-sm text-muted">{b(create ? 'optionCatalogHint' : 'readOnly')}</p>
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-52 flex-1"><TextEntry dark={dark} label={b('findList')} required={false} value={query} change={search} /></div>
      {create && (owners.length ? <>
        <div className="min-w-40 flex-1"><Choice dark={dark} label={b('listOwner')} items={owners.map(o => o.key)}
          value={owner} display={key => caption(owners.find(o => o.key === key)!)} change={select} /></div>
        <ButtonControl label={b('addCatalog')} appearance={action} leading={<IconPlus />} disabled={!owner}
          onClick={() => open({ object: owner, id: '' })} />
      </> : <ButtonControl label={b('newObject')} appearance={action} leading={<IconPlus />} onClick={create} />)}
    </div>
    <RecordTable data={rows} label={b('optionCatalogs')} emptyLabel={t('empty')} rowId={row => row.id}
      onRowOpen={row => open({ object: row.object, id: row.id })} columns={[
        { id: 'owner', header: b('listOwner'), accessorFn: row => row.label },
        { id: 'values', header: b('values'), accessorFn: row => row.names },
        { id: 'active', header: b('active'), accessorFn: row => row.active, cell: ({ row }) => row.original.active + ' / ' + row.original.total },
        { id: 'usages', header: b('listUsages'), accessorFn: row => row.usages.length, cell: ({ row }) =>
          row.original.usages.length > 0 ? <Hint immediate content={row.original.usages.join(', ')}
            trigger={<span tabIndex={0}>{row.original.usages.length}</span>} /> : 0 },
        { id: 'id', header: b('listKey'), accessorFn: row => row.id },
      ]} />
  </section>
}

export function SharedOptions({ dark, source, draft, update, catalogId }: {
  catalogId?: string
  dark: boolean; source: Definition; draft: Definition; update: (next: Definition) => void
}) {
  const { action, b } = useBuilderLabels(dark)
  const [selected, select] = useState(catalogId ?? '')
  const lists = catalogs.parse(draft.settings?.optionCatalogs ?? {})
  const saved = objectValue(source.settings?.optionCatalogs)
  // Reopening the tab from the new-list route must recover a list created
  // in this draft without silently editing a previously published list.
  const current = Object.hasOwn(lists, selected) ? selected : catalogId === ''
    ? Object.keys(lists).find(id => !Object.hasOwn(saved, id)) : Object.keys(lists)[0]
  const published = current && saved[current]
  function save(id: string, options: Value[]) {
    const optionCatalogs = { ...lists, [id]: options }
    update({ ...draft, settings: { ...draft.settings, optionCatalogs } })
    select(id)
  }
  return <section className="grid min-w-0 gap-3">
    <h2 className="font-semibold">{b('optionCatalogs')}</h2>
    <p className="text-sm text-muted">{b('optionCatalogHint')}</p>
    <div className="flex flex-wrap items-end gap-2">
      {current && <div className="min-w-0 flex-1">
        <Choice dark={dark} label={b('sharedList')} items={Object.keys(lists)} value={current} change={select}
          display={id => listName(id, lists[id])} />
      </div>}
      <ButtonControl label={b('addEmptyList')} appearance={action} leading={<IconPlus />} onClick={() => save(crypto.randomUUID(), [])} />
    </div>
    <BuilderOptions key={current ?? 'new'} dark={dark} options={current ? lists[current] : []}
      published={Array.isArray(published) ? published : []} update={v => save(current ?? crypto.randomUUID(), v)} />
  </section>
}

export function optionRecord(value: Value) {
  if (typeof value === 'string') return { key: value, label: value, active: true }
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.key === 'string') {
    return { key: value.key, label: typeof value.label === 'string' ? value.label : value.key, active: value.active !== false }
  }
}

function ordered(options: Value[]) {
  // Physical array order is authoritative. Keep explicit positions in imported lists in sync.
  return options.map((value, order) => value && typeof value === 'object' && !Array.isArray(value) &&
    Object.hasOwn(value, 'order') ? { ...value, order } : value)
}

export function BuilderOptions({ dark, options, published, update }: {
  dark: boolean; options: Value[]; published?: Value[]; update: (values: Value[]) => void
}) {
  const { action, primary, b, t } = useBuilderLabels(dark)
  const [key, setKey] = useState('')
  const [name, setName] = useState('')
  const [detail, edit] = useState<{ index: number; color?: string; description: string }>()
  const rows = options.flatMap((value, index) => {
    const row = optionRecord(value)
    return row ? [{ ...row, index }] : []
  })
  // Inline lists opened in a field dialog keep all original keys. Shared lists
  // compare with the authored definition even after switching tabs or lists.
  const [initial] = useState(options)
  const fixed = new Set((published ?? initial).map(value => optionRecord(value)?.key))
  const nextKey = key.trim() || name.trim()
  const keyIssue = !nextKey ? undefined : !/^[a-z][a-z0-9_]{0,62}$/.test(nextKey) ? b('optionKeyHint') :
    rows.some(row => row.key === nextKey) ? b('duplicateOption') : undefined
  const label = name.trim() || nextKey
  const tooLong = (value: string) => Array.from(value).length > 120
  const invalid = !!keyIssue || !nextKey || tooLong(label) || options.length >= 1000
  function move(from: number, to: number) {
    if (from === to || to < 0 || to >= options.length) return
    const next = [...options]
    next.splice(to, 0, ...next.splice(from, 1))
    update(ordered(next))
  }
  function change(index: number, patch: { label?: string; active?: boolean; color?: string; description?: string }) {
    const value = options[index]
    const base = typeof value === 'string' ? { key: value, label: value } : objectValue(value)
    let next = base
    if (patch.label != null) next = { ...next, label: patch.label }
    if (patch.active != null) next = { ...next, active: patch.active }
    if ('color' in patch) next = withSetting(next, 'color', patch.color)
    if ('description' in patch) next = withSetting(next, 'description', patch.description)
    update(options.map((v, i) => i === index ? next : v))
  }
  const detailsTitle = detail && b('optionDetails') + ' · ' + optionRecord(options[detail.index])?.key
  const longDescription = !!detail && Array.from(detail.description).length > 1000
  return <section className="grid min-w-0 gap-3">
    <h3 className="font-semibold">{b('values')}</h3>
    <p className="text-sm text-muted">{b('inactiveHint')}</p>
    <RecordList label={b('values')} emptyLabel={t('empty')} data={rows} rowId={row => row.key}
      moveLabel={row => b('moveValue') + ' · ' + row.key}
      onReorder={(row, _, to) => move(row.index, to)}>
      {row => {
        const { index } = row
        const { color, description } = objectValue(options[index])
        const suffix = ' · ' + row.key
        return <div className="grid min-w-0 flex-1 items-end gap-2 sm:grid-cols-[1fr_2fr_auto_auto]">
          <CrmValue widthUnits="full" fieldType="text" label={b('valueKey')} value={row.key} framed />
          <TextEntry dark={dark} label={b('valueName')} value={row.label} change={label => change(index, { label })}
            issue={!row.label.trim() || tooLong(row.label) ? b('optionLabelHint') : undefined} />
          <Toggle dark={dark} label={b('optionActive')} checked={row.active} change={active => change(index, { active })} />
          <div className="flex items-center gap-1">
            <ButtonControl label={b('optionDetails') + suffix} appearance={action} iconOnly leading={<IconPencil />}
              onClick={() => edit({ index, color: typeof color === 'string' ? color : undefined,
                description: typeof description === 'string' ? description : '' })} />
            <ButtonControl label={b('moveUp') + suffix} appearance={action} iconOnly leading={<IconArrowUp />}
              disabled={!index} onClick={() => move(index, index - 1)} />
            <ButtonControl label={b('moveDown') + suffix} appearance={action} iconOnly leading={<IconArrowDown />}
              disabled={index === options.length - 1} onClick={() => move(index, index + 1)} />
            {!fixed.has(row.key) && <ButtonControl label={b('removeValue') + suffix} appearance={action}
              iconOnly leading={<IconTrash />} onClick={() => update(ordered(options.filter((_, i) => i !== index)))} />}
          </div>
        </div>
      }}
    </RecordList>
    <form className="grid items-end gap-2 sm:grid-cols-[1fr_2fr_auto]" onSubmit={event => {
      event.preventDefault()
      if (invalid) return
      update([...options, { id: crypto.randomUUID(), key: nextKey, label, order: options.length, active: true }])
      setKey('')
      setName('')
    }}>
      <TextEntry dark={dark} label={b('valueKey')} value={key} change={setKey} required={false} issue={keyIssue} />
      <TextEntry dark={dark} label={b('valueName')} value={name} change={setName} required={false}
        issue={tooLong(label) ? b('optionLabelHint') : undefined} />
      <ButtonControl label={b('addValue')} appearance={action} leading={<IconPlus />} type="submit" disabled={invalid} />
    </form>
    {options.length >= 1000 && <p className="text-sm text-muted">{b('optionLimit')}</p>}
    {detail && detailsTitle && <Modal open title={detailsTitle} onClose={() => edit(undefined)}>
      <form className="grid w-md max-w-full grid-cols-1 gap-3 p-4" onSubmit={event => {
        event.preventDefault()
        if (longDescription) return
        change(detail.index, { color: detail.color, description: detail.description })
        edit(undefined)
      }}>
        <h2 className="font-semibold">{detailsTitle}</h2>
        <div className="flex items-end gap-2">
          <CrmField dark={dark} standalone widthUnits="full" fieldType="text" label={b('optionColor')}>
            {control => <InputControl {...control} type="color" value={detail.color && /^#[0-9a-f]{6}$/i.test(detail.color) ? detail.color : '#64748b'}
              onValueChange={color => edit({ ...detail, color })} />}
          </CrmField>
          <ButtonControl label={b('clearColor')} appearance={dialogSecondary(dark)} disabled={!detail.color}
            onClick={() => edit({ ...detail, color: undefined })} />
        </div>
        <CrmField dark={dark} standalone widthUnits="full" fieldType="long_text" label={b('description')}
          issue={longDescription ? b('optionDescriptionHint') : undefined}>
          {control => <TextareaControl {...control} autoRows={3} value={detail.description}
            onValueChange={description => edit({ ...detail, description })} />}
        </CrmField>
        <footer className="flex justify-end gap-2">
          <ButtonControl appearance={dialogSecondary(dark)} label={t('cancel')} onClick={() => edit(undefined)} />
          <ButtonControl appearance={primary} label={t('apply')} type="submit" disabled={longDescription} />
        </footer>
      </form>
    </Modal>}
  </section>
}
