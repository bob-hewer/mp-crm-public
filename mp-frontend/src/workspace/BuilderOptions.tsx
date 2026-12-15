import { IconArrowDown, IconArrowUp, IconPencil, IconPlus, IconTrash } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { CrmField, CrmValue } from '../ui/CrmField'
import { CatalogDialog } from '../ui/CatalogDialog'
import { optionLabel, type CatalogOption, type CatalogValue } from '../ui/catalog-model'
import { Hint } from '../ui/Hint'
import { Modal } from '../ui/Modal'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable } from '../ui/records/RecordTable'
import { TextareaControl } from '../ui/ValueControls'
import { TextEntry, Toggle, useBuilderLabels } from './BuilderFields'
import { objectValue, receipt, setting, withSetting, type Manager, type Settings } from './builder-model'
import { quiet, useSubject } from './runtime'
import { storeTagCatalog, tagCatalog, type TagCatalog } from './tag-catalog'

type Value = Settings[string]

function catalogOptions(entries: Value[]): CatalogOption[] {
  return entries.flatMap(value => {
    const row = optionRecord(value)
    if (!row) return []
    const { id, order, color, icon, labels, description, active } = objectValue(value)
    const { ru, en } = objectValue(labels)
    return [{
      key: row.key, label: row.label,
      ...typeof id === 'string' && { id }, ...typeof order === 'number' && { order },
      ...typeof color === 'string' && { color }, ...typeof icon === 'string' && { icon },
      ...typeof description === 'string' && { description }, ...typeof active === 'boolean' && { active },
      ...labels && { labels: { ...typeof ru === 'string' && { ru }, ...typeof en === 'string' && { en } } },
    }]
  })
}

function catalogSummary(entries: Value[], locale: string) {
  const options = catalogOptions(entries)
  return {
    names: options.map(entry => optionLabel(entry, locale)).join(', '), keys: options.map(entry => entry.key),
    active: options.filter(entry => entry.active !== false).length, total: entries.length,
  }
}

function catalogUsages(data: Manager) {
  // Only projected fields are available to delegated readers.
  const usages = new Map<string, string[]>()
  for (const object of data.objects) {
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
  return usages
}

export function CatalogDirectory({ dark, data, open, canManage, tags }: {
  dark: boolean; data: Manager; open: (id: string) => void; canManage: boolean; tags?: TagCatalog
}) {
  const { action, b, t, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const usages = catalogUsages(data)
  const lists = Object.entries(data.optionCatalogs).map(([id, catalog]) => ({
    id, key: catalog.key ?? '', label: catalog.displayName || catalog.name, usages: usages.get(id) ?? [],
    ...catalogSummary(catalog.options, i18n.locale),
  }))
  if (tags) lists.unshift({ id: 'tags', key: 'tags', label: b('tagCatalog'), usages: [b('allObjects')], ...catalogSummary(tags.items, i18n.locale) })
  const rows = lists.filter(row => [row.label, row.id, row.key, row.names, ...row.keys, ...row.usages].join(' ').toLocaleLowerCase(i18n.locale)
    .includes(query.trim().toLocaleLowerCase(i18n.locale)))
    .sort((a, b) => a.label.localeCompare(b.label, i18n.locale) || a.names.localeCompare(b.names, i18n.locale))
  return <section className="grid gap-3">
    <p className="text-sm text-muted">{b(canManage ? 'optionCatalogHint' : 'readOnly')}</p>
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-52 flex-1"><TextEntry dark={dark} label={b('findList')} required={false} value={query} change={search} /></div>
      {canManage && <ButtonControl label={b('addCatalog')} appearance={action} leading={<IconPlus />} onClick={() => open('new')} />}
    </div>
    <RecordTable data={rows} label={b('optionCatalogs')} emptyLabel={t('empty')} rowId={row => row.id}
      onRowOpen={row => open(row.id)} columns={[
        { id: 'name', header: b('listName'), accessorFn: row => row.label },
        { id: 'values', header: b('values'), accessorFn: row => row.names },
        { id: 'active', header: b('active'), accessorFn: row => row.active, cell: ({ row }) => row.original.active + ' / ' + row.original.total },
        { id: 'usages', header: b('listUsages'), accessorFn: row => row.usages.length, cell: ({ row }) =>
          row.original.id === 'tags' ? b('allObjects') : row.original.usages.length > 0 ? <Hint immediate content={row.original.usages.join(', ')}
            trigger={<span tabIndex={0}>{row.original.usages.length}</span>} /> : 0 },
        { id: 'key', header: b('listKey'), accessorFn: row => row.key || row.id },
      ]} />
  </section>
}

type CatalogEditor = {
  dark: boolean; csrfToken: string; editable: boolean
  onDirty: () => void; cancel: () => void; saved: () => void; reload: () => void
}

function useCatalogStatus(dark: boolean, stale: boolean, error: Error | null, reload: () => void) {
  const { t, problem } = useBuilderLabels(dark)
  const conflict = stale || error instanceof RecordRequestError && error.status === 409
  return { onReload: conflict ? reload : undefined, error: conflict ? t('conflict') : error ? problem(error) : undefined }
}

export function SharedOptions({ dark, csrfToken, data, selected, editable, onDirty, cancel, saved, reload }: CatalogEditor & {
  data: Manager; selected: string
}) {
  const client = useQueryClient()
  // Keep the original revision, localized name and UUID across background refetches and retries.
  const [source] = useState(() => {
    const list = data.optionCatalogs[selected]
    return {
      revision: data.revision, id: selected === 'new' ? crypto.randomUUID() : selected, list,
      value: { name: list?.displayName || list?.name || '', key: list?.key ?? '', options: catalogOptions(list?.options ?? []) },
    }
  })
  const { list } = source
  const save = useMutation({
    ...quiet,
    mutationFn: async (value: CatalogValue) => {
      const renamed = value.name !== source.value.name
      const literals = new Set(list?.options.filter(item => typeof item === 'string'))
      const options = value.options.map(option => literals.has(option.key) && option.key === option.label &&
        !option.labels && !option.color && !option.icon ? option.key : option)
      const body = { revision: source.revision, id: source.id, key: value.key || undefined,
        name: renamed ? value.name : list?.name ?? value.name, names: renamed ? undefined : list?.names, options }
      return receipt.parse(await request('admin/metadata/catalogs', { method: 'PUT', csrfToken, body }))
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['crm'] }),
  })
  const status = useCatalogStatus(dark, !save.isPending && source.revision !== data.revision, save.error, reload)
  const keys = Object.entries(data.optionCatalogs).flatMap(([id, entry]) => id !== selected && entry.key ? [entry.key] : [])
  return <CatalogDialog {...status} dark={dark} creating={selected === 'new'} readOnly={!editable || list?.readOnly}
    source={source.value} keys={keys} multiUse={list?.multiUse} usages={catalogUsages(data).get(selected) ?? []}
    onClose={cancel} onDirty={onDirty} saving={save.isPending} onSave={value => save.mutate(value, { onSuccess: saved })} />
}

export function TagOptions({ dark, csrfToken, data, editable, onDirty, cancel, saved, reload }: CatalogEditor & { data: TagCatalog }) {
  const { b } = useBuilderLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [source] = useState(data)
  const save = useMutation({
    ...quiet,
    mutationFn: async (value: CatalogValue) => {
      const items = value.options.map(option => ({ ...option, color: option.color || 'neutral', active: option.active !== false }))
      return tagCatalog.parse(await request('tags', { method: 'PUT', csrfToken, body: { version: source.version, items } }))
    },
    onSuccess: async next => {
      await storeTagCatalog(client, subject, next)
      // Refresh layouts that embed the choices, even if a record still has the same keys.
      await client.invalidateQueries({ queryKey: ['crm'], predicate: query => query.queryKey[1] !== 'tags' })
    },
  })
  const status = useCatalogStatus(dark, !save.isPending && source.version !== data.version, save.error, reload)
  return <CatalogDialog {...status} dark={dark} tags readOnly={!editable} usages={[b('allObjects')]}
    source={{ name: b('tagCatalog'), key: 'tags', options: source.items }} onClose={cancel} onDirty={onDirty}
    saving={save.isPending} onSave={value => save.mutate(value, { onSuccess: saved })} />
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

export function BuilderOptions({ dark, options, update }: {
  dark: boolean; options: Value[]; update: (values: Value[]) => void
}) {
  const { action, primary, b, t } = useBuilderLabels(dark)
  const [key, setKey] = useState('')
  const [name, setName] = useState('')
  const [detail, edit] = useState<{ index: number; color?: string; description: string }>()
  const rows = options.flatMap((value, index) => {
    const row = optionRecord(value)
    return row ? [{ ...row, index }] : []
  })
  // Published keys are permanent. Only rows added in this draft can be removed.
  const [initial] = useState(options)
  const fixed = new Set(initial.map(value => optionRecord(value)?.key))
  const nextKey = key.trim() || name.trim()
  const keyIssue = !nextKey ? undefined : !/^[a-z][a-z0-9_]{0,62}$/.test(nextKey) ? b('optionKeyHint') :
    rows.some(row => row.key === nextKey) ? b('duplicateOption') : undefined
  const label = name.trim() || nextKey
  function labelIssue(text: string, adding = false) {
    const value = text.trim()
    if (!value) return adding ? undefined : b('optionLabelHint')
    return Array.from(text).length > 120 ? b('optionLabelHint') : undefined
  }
  const newLabelIssue = labelIssue(label, true)
  const invalid = !!keyIssue || !label || !!newLabelIssue || options.length >= 1000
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
  const rowName = (row: { key: string; label: string }) => row.key
  const detailsTitle = detail && b('optionDetails') + ' · ' + rowName(optionRecord(options[detail.index])!)
  const longDescription = !!detail && Array.from(detail.description).length > 1000
  return <section className="grid min-w-0 gap-3">
    <h3 className="font-semibold">{b('values')}</h3>
    <p className="text-sm text-muted">{b('inactiveHint')}</p>
    <RecordList label={b('values')} emptyLabel={t('empty')} data={rows} rowId={row => row.key}
      moveLabel={row => b('moveValue') + ' · ' + rowName(row)}
      onReorder={(row, _, to) => move(row.index, to)}>
      {row => {
        const { index } = row
        const { color, description } = objectValue(options[index])
        const suffix = ' · ' + rowName(row)
        return <div className="grid min-w-0 flex-1 items-end gap-2 sm:grid-cols-[1fr_2fr_auto_auto]">
          <CrmValue widthUnits="full" fieldType="text" label={b('valueKey')}
            value={row.key} framed />
          <TextEntry dark={dark} label={b('valueName')} value={row.label} change={label => change(index, { label })}
            issue={labelIssue(row.label)} />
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
        issue={newLabelIssue} />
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
