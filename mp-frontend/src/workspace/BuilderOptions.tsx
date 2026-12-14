import { IconArrowDown, IconArrowUp, IconPlus } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { RecordTable } from '../ui/records/RecordTable'
import { CrmValue } from '../ui/CrmField'
import { Choice, TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { caption, setting, type Definition, type ObjectSummary } from './builder-model'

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
  const owners = objects.filter(item => item.instance && !setting(item, 'archived')?.value && setting(item, 'optionCatalogs')?.editable)
  const visible = create ? owners : objects.filter(item => item.open && !setting(item, 'archived')?.value)
  const rows = visible.flatMap(item => {
    const lists = catalogs.safeParse(setting(item, 'optionCatalogs')?.value).data ?? {}
    return Object.entries(lists).map(([id, entries]) => ({
      object: item.key, id, label: caption(item), names: entries.map(entry => optionRecord(entry)?.label).join(', '),
      active: entries.filter(entry => optionRecord(entry)?.active).length,
    }))
  }).filter(row => [row.object, row.label, row.id, row.names].join(' ').toLocaleLowerCase(i18n.locale)
    .includes(query.trim().toLocaleLowerCase(i18n.locale)))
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
        { id: 'active', header: b('active'), accessorFn: row => row.active },
        { id: 'id', header: b('listKey'), accessorFn: row => row.id },
      ]} />
  </section>
}

export function SharedOptions({ dark, draft, update, catalogId }: {
  catalogId?: string
  dark: boolean; draft: Definition; update: (next: Definition) => void
}) {
  const { action, b } = useBuilderLabels(dark)
  const [selected, select] = useState(catalogId ?? '')
  const [key, setKey] = useState('')
  const [label, setLabel] = useState('')
  const lists = catalogs.parse(draft.settings?.optionCatalogs ?? {})
  const current = Object.hasOwn(lists, selected) ? selected : catalogId === '' ? undefined : Object.keys(lists)[0]
  function save(id: string, options: Value[]) {
    const optionCatalogs = { ...lists, [id]: options }
    update({ ...draft, settings: { ...draft.settings, optionCatalogs } })
    select(id)
  }
  return <section className="grid gap-3">
    <h2 className="font-semibold">{b('optionCatalogs')}</h2>
    <p className="text-sm text-muted">{b('optionCatalogHint')}</p>
    {current && <>
      <Choice dark={dark} label={b('sharedList')} items={Object.keys(lists)} value={current} change={select}
        display={id => listName(id, lists[id])} />
      <BuilderOptions key={current} dark={dark} options={lists[current]} update={v => save(current, v)} />
    </>}
    <h3 className="font-semibold">{b('firstValue')}</h3>
    <div className="grid items-end gap-3 sm:grid-cols-[1fr_2fr_auto]">
      <TextEntry dark={dark} label={b('valueKey')} value={key} change={setKey} required={false} />
      <TextEntry dark={dark} label={b('valueName')} value={label} change={setLabel} required={false} />
      <ButtonControl label={b('addCatalog')} appearance={action} leading={<IconPlus />} disabled={!key.trim()} onClick={() => {
        save(crypto.randomUUID(), [{ key: key.trim(), label: label.trim() || key.trim() }])
        setKey('')
        setLabel('')
      }} />
    </div>
  </section>
}

export function optionRecord(value: Value) {
  if (typeof value === 'string') return { key: value, label: value, active: true }
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.key === 'string') {
    return { key: value.key, label: typeof value.label === 'string' ? value.label : value.key, active: value.active !== false }
  }
}

export function BuilderOptions({ dark, options, update }: {
  dark: boolean; options: Value[]; update: (values: Value[]) => void
}) {
  const { action, b } = useBuilderLabels(dark)
  const [key, setKey] = useState('')
  const [name, setName] = useState('')
  const rows = options.map(optionRecord)
  const invalid = !key.trim() || rows.some(row => row?.key === key.trim())
  function move(from: number, to: number) {
    const next = [...options]
    next.splice(to, 0, ...next.splice(from, 1))
    update(next)
  }
  return <section className="grid gap-3">
    <h3 className="font-semibold">{b('values')}</h3>
    {rows.map((row, i) => {
      if (!row) return null
      function change(patch: { label?: string; active?: boolean }) {
        const value = options[i]
        const base = value && typeof value === 'object' && !Array.isArray(value) ? value : row
        update(options.map((v, index) => index === i ? { ...base, ...patch } : v))
      }
      return <div key={row.key} className="grid items-end gap-2 sm:grid-cols-[1fr_2fr_1fr_auto]">
        <CrmValue widthUnits="full" fieldType="text" label={b('valueKey')} value={row.key} framed />
        <TextEntry dark={dark} label={b('valueName')} value={row.label} change={label => change({ label })} />
        <Toggle dark={dark} label={b('active')} checked={row.active} change={active => change({ active })} />
        <div className="flex items-center">
          <ButtonControl label={b('moveUp') + ' · ' + row.key} appearance={action} iconOnly leading={<IconArrowUp />}
            disabled={!i} onClick={() => move(i, i - 1)} />
          <ButtonControl label={b('moveDown') + ' · ' + row.key} appearance={action} iconOnly leading={<IconArrowDown />}
            disabled={i === options.length - 1} onClick={() => move(i, i + 1)} />
        </div>
      </div>
    })}
    <div className="grid items-end gap-2 sm:grid-cols-[1fr_2fr_auto]">
      <TextEntry dark={dark} label={b('valueKey')} value={key} change={setKey} required={false}
        issue={key.trim() && invalid ? b('duplicate') : undefined} />
      <TextEntry dark={dark} label={b('valueName')} value={name} change={setName} required={false} />
      <ButtonControl label={b('addValue')} appearance={action} leading={<IconPlus />} disabled={invalid} onClick={() => {
        update([...options, { key: key.trim(), label: name.trim() || key.trim() }])
        setKey('')
        setName('')
      }} />
    </div>
  </section>
}
