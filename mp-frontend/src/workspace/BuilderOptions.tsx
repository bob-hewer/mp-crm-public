import { IconPlus } from '@tabler/icons-react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request } from '../records'
import { EditCancelled } from '../compare-edit'
import { useEditConflict } from '../ui/EditConflict'
import { saveSettings } from './save-settings'
import { ButtonControl } from '../ui/ActionControls'
import { useSettingTarget } from './setting-target'
import { CatalogChoices, CatalogDialog } from '../ui/CatalogDialog'
import { legacyPriority, optionLabel, tagLabel, type CatalogOption, type CatalogValue } from '../ui/catalog-model'
import { Hint } from '../ui/Hint'
import { RecordTable } from '../ui/records/RecordTable'
import { BuilderDirectory, useBuilderSearch } from './BuilderCatalog'
import { Choice, useBuilderLabels } from './BuilderFields'
import { catalogLabels, manager, objectValue, priorityCatalog, saveOptionCatalog, setting, type Manager, type Settings } from './builder-model'
import { quiet, useSubject } from './runtime'
import { tagCatalog, saveTagCatalog, storeTagCatalog, type TagCatalog } from './tag-catalog'
import { catalogWrite } from './catalog-updates'

type Value = Settings[string]

export function catalogOptions(entries: Value[]): CatalogOption[] {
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

function catalogSummary(entries: Value[], locale: string, priority = false, caption = optionLabel) {
  const options = catalogOptions(entries).filter(option => !priority || !legacyPriority(option))
  return {
    names: options.map(entry => caption(entry, locale)).join(', '),
    terms: options.flatMap(entry => [entry.key, entry.label, ...Object.values(entry.labels ?? {})]),
    active: options.filter(entry => entry.active !== false).length, total: options.length,
  }
}

function catalogUsages(data: Pick<Manager, 'objects'>) {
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
  const { primary, b, t, i18n } = useBuilderLabels(dark)
  const { query, control } = useBuilderSearch(dark, 'catalogs')
  const usages = catalogUsages(data)
  const lists = Object.entries(data.optionCatalogs).map(([id, catalog]) => ({
    id, key: catalog.key ?? '', label: catalog.displayName || catalog.name, usages: usages.get(id) ?? [],
    ...catalogSummary(catalog.options, i18n.locale, priorityCatalog(catalog)),
  }))
  if (tags) lists.unshift({ id: 'tags', key: 'tags', label: b('tagCatalog'), usages: [b('allObjects')], ...catalogSummary(tags.items, i18n.locale, false, tagLabel) })
  const pattern = query.trim().toLocaleLowerCase(i18n.locale)
  const rows = lists.filter(row => {
    const catalog = data.optionCatalogs[row.id]
    return [row.label, row.id, row.key, catalog?.name, ...Object.values(catalog?.names ?? {}), row.names, ...row.terms, ...row.usages]
      .join(' ').toLocaleLowerCase(i18n.locale).includes(pattern)
  })
    .sort((a, b) => a.label.localeCompare(b.label, i18n.locale) || a.names.localeCompare(b.names, i18n.locale))
  return <BuilderDirectory dark={dark} label={i18n._('settings.catalogs')} controls={<>
    {control}
    {canManage && <ButtonControl label={b('addCatalog')} appearance={primary} leading={<IconPlus />} onClick={() => open('new')} />}
  </>}>
    <p className="text-sm text-muted">{b(canManage ? 'optionCatalogHint' : 'readOnly')}</p>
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
  </BuilderDirectory>
}

type CatalogEditor = {
  dark: boolean; csrfToken: string; editable: boolean
  onDirty: () => void; cancel: () => void; saved: () => void; reload: () => void
}

function useCatalogStatus(dark: boolean, error: Error | null, reload: () => void) {
  const { t, problem } = useBuilderLabels(dark)
  if (error instanceof EditCancelled) return {}
  const conflict = error instanceof RecordRequestError && error.status === 409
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
  const { i18n } = useBuilderLabels(dark)
  const conflict = useEditConflict(dark, i18n.locale)
  const save = useMutation({
    ...quiet, mutationKey: catalogWrite('options'),
    mutationFn: async (value: CatalogValue) => {
      const renamed = value.name !== source.value.name
      const options = serializeOptions(list?.options ?? [], value.options)
      const body = { revision: source.revision, id: source.id, key: value.key || undefined,
        name: renamed ? value.name : list?.name ?? value.name, names: renamed ? undefined : list?.names, options }
      const document = (revision: string, entry?: typeof list) => ({
        revision, id: source.id, name: entry?.name ?? '', names: entry?.names, key: entry?.key, options: entry?.options ?? [],
      })
      return saveSettings(document(source.revision, list), body, conflict.choose, async () => {
        const latest = manager.parse(await request('admin/metadata/catalogs', { method: 'GET' }))
        const current = latest.optionCatalogs[source.id]
        if (current?.readOnly || !current && list) throw new RecordRequestError(403)
        return document(latest.revision, current)
      }, next => saveOptionCatalog(csrfToken, next), latest => ({ revision: latest.revision }))
    },
    onSuccess: () => client.invalidateQueries({ queryKey: ['crm'] }),
  })
  const status = useCatalogStatus(dark, save.error, reload)
  const keys = Object.entries(data.optionCatalogs).flatMap(([id, entry]) => id !== selected && entry.key ? [entry.key] : [])
  return <><CatalogDialog {...status} dark={dark} creating={selected === 'new'} readOnly={!editable || list?.readOnly}
    system={priorityCatalog(list) ? 'priority' : undefined}
    source={source.value} keys={keys} multiUse={list?.multiUse} usages={catalogUsages(data).get(selected) ?? []}
    onClose={cancel} onDirty={onDirty} saving={save.isPending} onSave={value => save.mutate(value, { onSuccess: saved })} />{conflict.dialog}</>
}

export function TagOptions({ dark, csrfToken, data, editable, onDirty, cancel, saved, reload }: CatalogEditor & { data: TagCatalog }) {
  const { b } = useBuilderLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [source] = useState(data)
  const { i18n } = useBuilderLabels(dark)
  const conflict = useEditConflict(dark, i18n.locale)
  const target = useSettingTarget()
  const save = useMutation({
    ...quiet, mutationKey: catalogWrite('tags'),
    mutationFn: async (value: CatalogValue) => {
      const items = value.options.map(option => ({ ...option, color: option.color || 'neutral', active: option.active !== false }))
      return saveSettings(source, { version: source.version, items }, conflict.choose,
        async () => tagCatalog.parse(await request('tags', { method: 'GET' })),
        next => saveTagCatalog(csrfToken, next.version, next.items), latest => latest)
    },
    onSuccess: async next => {
      await storeTagCatalog(client, subject, next)
      // Refresh layouts that embed the choices, even if a record still has the same keys.
      await client.invalidateQueries({ queryKey: ['crm'], predicate: query => query.queryKey[1] !== 'tags' })
    },
  })
  const status = useCatalogStatus(dark, save.error, reload)
  return <><CatalogDialog {...status} dark={dark} system="tags" identityRef={target('tags')} readOnly={!editable} usages={[b('allObjects')]}
    source={{ name: b('tagCatalog'), key: 'tags', options: source.items }} onClose={cancel} onDirty={onDirty}
    saving={save.isPending} onSave={value => save.mutate(value, { onSuccess: saved })} />{conflict.dialog}</>
}

export function optionRecord(value: Value) {
  if (typeof value === 'string') return { key: value, label: value, active: true }
  if (value && typeof value === 'object' && !Array.isArray(value) && typeof value.key === 'string') {
    return { key: value.key, label: typeof value.label === 'string' ? value.label : value.key, active: value.active !== false }
  }
}

export function serializeOptions(source: Value[], options: CatalogOption[]): Value[] {
  const literals = new Set(source.filter(item => typeof item === 'string'))
  return options.map(option => literals.has(option.key) && option.key === option.label &&
    !option.labels && !option.color && !option.icon ? option.key : option)
}

export function FieldCatalog({ dark, catalogs, objects, id, options, select, update, onBlocked, readOnly }: {
  dark: boolean
  catalogs: Manager['optionCatalogs']
  objects: Manager['objects']
  id: string
  options: CatalogOption[]
  select?: (id: string) => void
  update: (next: CatalogOption[]) => void
  onBlocked: (blocked: boolean) => void
  readOnly?: boolean
}) {
  const { b } = useBuilderLabels(dark)
  const lists = catalogLabels(catalogs)
  const list = catalogs[id]
  const usages = id ? catalogUsages({ objects }).get(id) ?? [] : []
  return <>
    <CatalogChoices key={id} dark={dark} options={options} usages={usages} multiUse={list?.multiUse}
      system={priorityCatalog(list) ? 'priority' : undefined}
      readOnly={readOnly || Boolean(id && (!list || list.readOnly))} onChange={update} onBlocked={onBlocked}
      sourcePicker={<Choice dark={dark} label={b('optionSource')} disabled={!select}
        value={id || '$local'} items={['$local', ...lists.keys()]} display={key => lists.get(key) ?? b('localOptions')}
        change={key => select?.(key === '$local' ? '' : key)} />} />
    {list?.readOnly && <p className="text-sm text-muted">{b('catalogReadOnly')}</p>}
    {!list?.readOnly && list?.pipelineBound && <p className="text-sm text-muted">{b('catalogPipeline')}</p>}
  </>
}
