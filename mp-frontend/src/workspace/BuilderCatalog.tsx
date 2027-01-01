import { Tabs } from '@base-ui/react/tabs'
import { IconArchive, IconArchiveRestore, IconPlus, IconTrash } from '@tabler/icons-react'
import { useLayoutEffect, type ReactNode } from 'react'
import { useSettingRequest, useSettingTarget } from './setting-target'
import { z } from 'zod'
import { useWorkspaceState } from './workspace-state'
import { ButtonControl } from '../ui/ActionControls'
import { Hint } from '../ui/Hint'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { RecordTable } from '../ui/records/RecordTable'
import { LocalSearch } from '../ui/shell/ShellSearch'
import { useLocalSearch } from './local-search'
import { useBuilderLabels } from './BuilderFields'
import { caption, objectValue, pluralCaption, setting, type FieldSummary, type ObjectSummary } from './builder-model'

export function filterCatalog<T extends FieldSummary>(items: T[], query: string, archived: boolean, locale: string,
  display: (item: T) => string = caption, parent?: ObjectSummary) {
  const pattern = query.trim().toLocaleLowerCase(locale)
  return items.filter(item => {
    if ((setting(item, 'archived')?.value === true) !== archived) return false
    if (!pattern) return true
    const translations = objectValue(setting(parent ?? item, 'translations')?.value)
    const names = ['en', 'ru'].flatMap(id => {
      const messages = objectValue(translations[id])
      return parent ? [objectValue(messages.fields)[item.key]] : [messages.label, messages.pluralLabel]
    })
    return [item.key, caption(item), display(item), setting(item, 'label')?.value, setting(item, 'pluralLabel')?.value, ...names]
      .some(value => typeof value === 'string' && value.toLocaleLowerCase(locale).includes(pattern))
  }).sort((a, b) => display(a).localeCompare(display(b), locale, { numeric: true }))
}

export function canArchive(item: ObjectSummary) {
  return item.open && (item.instance !== false || !!item.overrideSource) && setting(item, 'archived')?.editable === true
}

export function canDelete(item: ObjectSummary) {
  return item.open && item.instance === true && setting(item, 'deleted')?.editable === true && !setting(item, 'deleted')?.value
}

export function useBuilderSearch(dark: boolean, scope: string) {
  const { i18n } = useBuilderLabels(dark)
  const [query, search] = useLocalSearch('settings.' + scope)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  return { query, control: <LocalSearch key={scope} dark={dark} locale={locale} value={query} onSearch={search} /> }
}

const objectTabs = z.enum(['active', 'archived'])
type ObjectTab = z.infer<typeof objectTabs>

export function BuilderDirectory({ dark, label, controls, tab, select, children }: {
  dark: boolean; label: string; controls: ReactNode; children: ReactNode
  tab?: ObjectTab; select?: (tab: ObjectTab) => void
}) {
  const { b } = useBuilderLabels(dark)
  const target = useSettingTarget()
  const current = tab ?? 'directory'
  return <Tabs.Root value={current} onValueChange={next => { if (next !== 'directory') select?.(next) }}
    className="@container flex min-h-0 min-w-0 flex-1 flex-col">
    <ViewTabList label={label} dark={dark} variant="subtle-pill" reveal={current} endActions={controls}>
      {tab ? objectTabs.options.map(id => <ViewTab key={id} ref={target(id)} value={id} name={b(id)} active={tab === id} />) :
        <ViewTab value={current} name={label} active />}
    </ViewTabList>
    <Tabs.Panel value={current} className="shell-inset shell-inset-top min-h-0 flex-1 overflow-auto">
      <div className="grid min-w-0 gap-3">{children}</div>
    </Tabs.Panel>
  </Tabs.Root>
}

export function BuilderCatalog({ dark, objects, select, canManage, transfer, archive, remove }: {
  canManage: boolean; dark: boolean; objects: ObjectSummary[]; select: (key: string) => void
  transfer?: ReactNode
  archive?: (key: string) => void
  remove?: (key: string) => void
}) {
  const { b, t, i18n, primary, action } = useBuilderLabels(dark)
  const [tab, selectTab] = useWorkspaceState('settings.objects', objectTabs, 'active')
  const request = useSettingRequest()
  useLayoutEffect(() => {
    const requested = objectTabs.safeParse(request?.[0])
    if (requested.success) selectTab(requested.data)
  }, [request, selectTab])
  const { query, control } = useBuilderSearch(dark, 'objects.' + tab)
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
        <ButtonControl label={b('deleteObject') + ' · ' + caption(row)} iconOnly appearance={{ ...appearance, tone: 'danger' }}
          leading={<IconTrash />} onClick={() => remove(row.key)} />} />}
    </div>
  }
  return <BuilderDirectory dark={dark} label={b('catalog')} tab={tab} select={selectTab} controls={<>
    {control}
    {transfer}
    {canManage && <ButtonControl label={b('newObject')} appearance={primary} leading={<IconPlus />} onClick={() => select('new')} />}
  </>}>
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
  </BuilderDirectory>
}
