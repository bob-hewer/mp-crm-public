import { useMutation } from '@tanstack/react-query'
import { useMemo, useState, type Ref } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { Tag } from '../ui/Tag'
import { Alert } from '../ui/feedback/Feedback'
import { searchLabels, searchTerm } from '../ui/shell/search-data'
import { FilterTags } from './Filter'
import type { TaskSmartSelection } from './TaskSmartMenu'
import { combineFilter, conjunction, filterPresets, type Preset } from './filter-model'
import { useLocalSearch } from './local-search'
import { adjustViews, saveSmartFilter, SmartFilters, toggleFavorite, type SmartFilterWrite } from './RecordListFilters'
import { useLabels, type Screen } from './runtime'
import type { Saved, useSavedViews, Views } from './saved-views'
import { ViewQueryToolbar } from './ViewQueryToolbar'

const path = 'records/Task/views'
type Change = { smart: SmartFilterWrite } | { remove: Saved } | { preferences: Views['preferences'] }

export function useTaskFilterWrites({ csrfToken, catalog, schema, delegate, onChange }: {
  csrfToken: string; catalog: ReturnType<typeof useSavedViews>; schema?: Screen['schema']; delegate: boolean
  onChange?: (id: string, next?: Preset) => void
}) {
  const { refetch, data } = catalog
  const mutation = useMutation({
    mutationFn: async (change: Change) => {
      if ('smart' in change) return saveSmartFilter(path, csrfToken, change.smart)
      await adjustViews(path, csrfToken, change)
    },
    onSuccess: (saved, change) => {
      if ('remove' in change) onChange?.(change.remove.id)
      if (saved && schema) {
        const [updated] = filterPresets(schema, [saved])
        if (updated) onChange?.(updated.id, updated)
      }
    },
    onSettled: async () => { await refetch() },
  })
  const busy = mutation.isPending || catalog.isFetching
  const personal = !!data?.canCreatePersonal
  const shared = !!data?.canCreateShared || personal && delegate
  function dialog(close: () => void, props: Pick<React.ComponentProps<typeof SmartFilters>, 'dark' | 'value' | 'active' | 'baseFilter' | 'apply' | 'manage'>) {
    return data && schema && <SmartFilters {...props} csrfToken={csrfToken} schema={schema} path={path} reload={refetch}
      items={data.items.filter(item => item.smartFilter)} favorites={data.preferences.favorites}
      personal={personal} shared={shared} busy={busy} error={mutation.error}
      favorite={id => mutation.mutate({ preferences: toggleFavorite(data.preferences, id) })}
      remove={(remove, done) => mutation.mutate({ remove }, { onSuccess: done })}
      save={(smart, done) => mutation.mutate({ smart }, { onSuccess: saved => { if (saved) done(saved) } })}
      close={() => { if (!mutation.isPending) { mutation.reset(); close() } }} />
  }
  return { dialog, personal, shared, pending: mutation.isPending }
}

export function useTaskFilters({ dark, csrfToken, schema, catalog, view, calendarRef, delegate, baseFilter, smart }: Omit<Screen, 'schema'> & {
  smart?: TaskSmartSelection
  schema?: Screen['schema']; catalog: ReturnType<typeof useSavedViews>
  view: string; baseFilter?: object; calendarRef?: Ref<HTMLDivElement>; delegate: boolean
}) {
  const { t, action, i18n, problem } = useLabels(dark)
  const [text, type] = useLocalSearch('tasks.' + view)
  const [invalid, warn] = useState<string>()
  const [open, show] = useState(false)
  const [manual, setManual] = useState<object>()
  const [active, setActive] = useState<Preset[]>([])
  const { data, refetch } = catalog
  const presets = useMemo(() => schema && data ? filterPresets(schema, data.items.filter(item => !item.builtin && !item.taskBoard)) : [], [schema, data])
  const favorites = data?.preferences.favorites.flatMap(id => presets.filter(item => item.id === id && 'filter-' + id !== smart?.id)) ?? []
  const writes = useTaskFilterWrites({ csrfToken, schema, catalog, delegate, onChange(id, next) {
    setActive(items => items.flatMap(item => item.id !== id ? [item] : next ? [next] : []))
  } })
  // A remote edit must not silently remove or change the user's conditions.
  const stale = !writes.pending && active.some(item =>
    !presets.some(next => next.id === item.id && next.version === item.version))
  const blocked = stale && <div className="flex flex-wrap items-center gap-2 shell-inset">
    <Alert dark={dark} tone="warning" title={t('missingFilter')} />
    <ButtonControl label={t('resetFilters')} appearance={action} onClick={() => setActive([])} />
  </div>
  const selection = smart?.filter && baseFilter ? conjunction([smart.filter, baseFilter]) : smart?.filter ?? baseFilter
  const criteria = { filter: combineFilter(manual, active, selection), search: text.trim() || undefined }
  const toolbar = schema && <>
    <ViewQueryToolbar dark={dark} calendarRef={calendarRef}
      query={{ key: view, filtered: !!criteria.filter, open: data ? () => show(true) : undefined, search: text,
        onSearch: value => {
          if (searchTerm(value) === undefined) return warn(view)
          warn(undefined)
          type(value)
        } }}>
      {smart?.filter && <Tag shape="badge" appearance={{ ...action, variant: 'soft', tone: 'accent' }} label={smart.label} />}
      <FilterTags toolbar dark={dark} schema={schema} value={manual} active={active} baseFilter={baseFilter} favorites={favorites}
        edit={() => show(true)} change={patch => patch.quick ? setActive(patch.quick) : setManual(patch.filter)} />
    </ViewQueryToolbar>
    {invalid === view && <Alert tone="warning" dark={dark} title={searchLabels(i18n.locale === 'ru' ? 'ru' : 'en')('limit')}
      dismiss={{ label: t('close'), onClick: () => warn(undefined) }} />}
    {catalog.isError && <div className="flex items-center gap-2">
      <Alert dark={dark} tone="error" title={problem(catalog.error)} />
      <ButtonControl label={t('retry')} appearance={action} onClick={() => void refetch()} />
    </div>}
    {open && writes.dialog(() => show(false), { dark, value: manual, active, baseFilter: selection,
      apply: (value, quick) => { setManual(value); setActive(quick ?? []); show(false) } })}
  </>
  return { criteria, toolbar, blocked }
}
