import { Tabs } from '@base-ui/react/tabs'
import { IconArchive, IconArchiveRestore, IconPlus, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { ButtonControl } from '../ui/ActionControls'
import { Hint } from '../ui/Hint'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { RecordTable } from '../ui/records/RecordTable'
import { TextEntry, useBuilderLabels } from './BuilderFields'
import { caption, pluralCaption, setting, type FieldSummary, type ObjectSummary } from './builder-model'

export function filterCatalog<T extends FieldSummary>(items: T[], query: string, archived: boolean, locale: string,
  display: (item: T) => string = caption) {
  const pattern = query.trim().toLocaleLowerCase(locale)
  return items.filter(item => (setting(item, 'archived')?.value === true) === archived &&
    [item.key, caption(item), display(item)].some(value => value.toLocaleLowerCase(locale).includes(pattern)))
    .sort((a, b) => display(a).localeCompare(display(b), locale, { numeric: true }))
}

export function canArchive(item: ObjectSummary) {
  return item.open && item.instance !== false && setting(item, 'archived')?.editable === true
}

export function canDelete(item: ObjectSummary) {
  return item.open && item.instance === true && setting(item, 'deleted')?.editable === true && !setting(item, 'deleted')?.value
}

export function BuilderCatalog({ dark, objects, select, canManage, archive, remove }: {
  canManage: boolean; dark: boolean; objects: ObjectSummary[]; select: (key: string) => void
  archive?: (key: string) => void
  remove?: (key: string) => void
}) {
  const { b, t, i18n, primary, action } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const [tab, selectTab] = useWorkspaceState('settings.objects', z.enum(['active', 'archived']), 'active')
  const rows = filterCatalog(objects, query, tab === 'archived', i18n.locale, pluralCaption)
  const command = b(tab === 'archived' ? 'restoreObject' : 'archiveObject')
  const appearance = { ...action, variant: 'ghost', size: 'sm' } as const
  const showActions = archive && rows.some(canArchive) || remove && rows.some(canDelete)
  function actions(row: ObjectSummary) {
    return <div className="flex min-h-control-sm justify-end gap-1">
      {archive && canArchive(row) && <Hint content={command} trigger={
        <ButtonControl label={command + ' · ' + caption(row)} iconOnly appearance={appearance}
          leading={tab === 'archived' ? <IconArchiveRestore /> : <IconArchive />} onClick={() => archive(row.key)} />} />}
      {remove && canDelete(row) && <Hint content={b('deleteObject')} trigger={
        <ButtonControl label={b('deleteObject') + ' · ' + caption(row)} iconOnly appearance={appearance}
          leading={<IconTrash />} onClick={() => remove(row.key)} />} />}
    </div>
  }
  return <Tabs.Root value={tab} onValueChange={selectTab} className="grid min-w-0 gap-3">
    <div className="flex flex-wrap items-end gap-3">
      <div className="min-w-48 flex-1">
        <TextEntry dark={dark} label={b('findObject')} value={query} change={search} required={false} />
      </div>
      {canManage && <ButtonControl label={b('newObject')} appearance={primary} leading={<IconPlus />} onClick={() => select('new')} />}
    </div>
    <ViewTabList label={b('catalog')} dark={dark} variant="pill" tone="neutral">
      {['active', 'archived'].map(id => <ViewTab key={id} value={id} name={b(id)} active={tab === id} />)}
    </ViewTabList>
    <Tabs.Panel value={tab}>
      <RecordTable label={b('catalog')} emptyLabel={t('empty')} data={rows} rowId={row => row.key}
        onRowOpen={row => select(row.key)} columns={[
          { id: 'name', header: b('name'), accessorFn: row => pluralCaption(row) },
          { id: 'key', header: b('key'), accessorFn: row => row.key },
          { id: 'title', header: b('titleField'), accessorFn: row => {
            const key = setting(row, 'titleField')?.value
            const field = row.fields?.find(field => field.key === key)
            return field ? caption(field) : key ?? '—'
          } },
          { id: 'count', header: b('count'), accessorFn: row =>
            row.fields?.filter(f => !setting(f, 'archived')?.value && !setting(f, 'deleted')?.value).length ?? 0 },
          { id: 'origin', header: b('origin'), accessorFn: row => b(row.instance === false ? 'factory' : 'instance') },
          ...(showActions ? [{ id: 'actions', header: b('objectActions'),
            cell: ({ row }: { row: { original: ObjectSummary } }) => actions(row.original) }] : []),
        ]} />
    </Tabs.Panel>
  </Tabs.Root>
}
