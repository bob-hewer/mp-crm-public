import { useLingui } from '@lingui/react'
import { IconRefresh, IconSearch, IconTag } from '@tabler/icons-react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { searchRecordPage } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ComboboxControl } from '../ui/ChoiceControls'
import { tagLabel } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import { SearchCombobox, SearchDialog, useSearchInput, type SettingMatch } from '../ui/shell/ShellSearch'
import { searchLabels, searchTerm } from '../ui/shell/search-data'
import { SearchResultsPage, initialSearch, searchMatch, searchRecordPath, useSearchTerms, type SearchSelection, type SearchTarget } from './SearchResultsPage'
import { useAppearanceLabels } from './appearance-labels'
import { useShellLabels } from '../ui/shell/shell-labels'
import { filterSettings, settingMatches, type Settings } from './settings-search'
import { usePersonalLabels } from './Personal'
import { useWorkspaceCard } from './card-navigation'
import { quiet, useSubject, type Screen } from './runtime'
import { useTagCatalog } from './tag-catalog'
import type { CatalogItem } from './schema'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  items: CatalogItem[]
  aclRevision?: number
  settings?: Settings
  requestLeave?: (proceed: () => void) => void
}
export const TagSearchContext = createContext<((id: string, label: string, object?: string) => void) | undefined>(undefined)

export function useWorkspaceSearch(props: Props) {
  const { locale, action } = usePersonalLabels(props.dark)
  const labels = searchLabels(locale)
  const [target, setTarget] = useState<'global' | 'tags'>()
  const navigate = useNavigate()
  const { state } = useLocation()
  // Keep search input and viewport positions in this signed-in workspace.
  // Router entries and nested card trails carry only the lookup key.
  const client = useQueryClient()
  const subject = useSubject()
  const findSettings = useSettingsSearch(props.settings, props.dark)
  const [current, remember] = useState<SearchSelection>()
  const [pending, submit] = useState<SearchSelection>()
  const key = state?.cardTrail?.[0]?.searchEntry ?? state?.searchEntry
  // The router may continue rendering the old URL while navigation is
  // blocked. Retire its selection only once the new route has committed.
  const selection = pending?.entry === key ? pending : current?.entry === key ? current : undefined
  useEffect(() => {
    if (pending && pending.entry === key) {
      remember(pending)
      submit(undefined)
    }
  }, [key, pending])
  const entry = current?.entry
  useEffect(() => () => {
    if (entry) client.removeQueries({ queryKey: ['search-snapshot', subject, props.aclRevision, entry], exact: true })
  }, [client, subject, props.aclRevision, entry])
  const close = () => setTarget(undefined)
  function show(query: SearchTarget) {
    const searchEntry = crypto.randomUUID()
    close()
    const leave = props.requestLeave ?? (proceed => proceed())
    leave(() => {
      const entry = initialSearch(searchEntry, query, props.aclRevision, findSettings(query.search)?.matches)
      submit(entry)
      void navigate('/crm/search', { state: { searchEntry } })
    })
  }
  const results = selection && <SearchResultsPage key={key} {...props} selection={selection}
    selectSetting={match => props.settings?.open(match.path)}
    change={next => remember(previous => previous?.entry === next.entry ? next : previous)} />
  const searchTag = (id: string, label: string) => show({ tag: id, label })
  const search = {
    label: labels('global'), open: () => setTarget('global'),
    field: <>
      <WorkspaceSearch {...props} sidebar initial={state?.cardTrail || !selection ? undefined : selection.search ?? ''} close={close} show={show} />
      <ButtonControl iconOnly label={labels('byTag')} appearance={{ ...action, size: 'sm' }} leading={<IconTag />}
        onClick={() => setTarget('tags')} />
    </>,
  }
  const actions = <ButtonControl appearance={action}
    leading={target === 'global' ? <IconTag /> : <IconSearch />}
    label={labels(target === 'global' ? 'byTag' : 'byTitle')}
    onClick={() => setTarget(target === 'global' ? 'tags' : 'global')} />
  const dialog = target && <SearchDialog dark={props.dark} locale={locale} title={search.label} close={close} actions={actions}>
    {target === 'tags' ? <TagPicker dark={props.dark} select={searchTag} /> :
      <WorkspaceSearch {...props} close={close} show={show} />}
  </SearchDialog>
  return { search, searchTag, dialog, results }
}

export function useTagSearch() {
  return useContext(TagSearchContext)
}

function useObjectLabel(items: CatalogItem[]) {
  return useMemo(() => {
    const names = new Map(items.map(item => [item.object, item.label]))
    return (object: string) => names.get(object) || object
  }, [items])
}

function focusTagPicker(input: HTMLInputElement | null) {
  input?.focus({ preventScroll: true })
}

function TagPicker({ dark, select }: { dark: boolean; select: (id: string, label: string) => void }) {
  const { input, action, t, problem, locale } = usePersonalLabels(dark)
  const labels = searchLabels(locale)
  const catalog = useTagCatalog()
  if (catalog.isPending) return <p role="status">{t('loading')}</p>
  if (catalog.isError) return <>
    <Alert tone="error" dark={dark} title={problem(catalog.error)} />
    <ButtonControl label={t('retry')} appearance={action} disabled={catalog.isFetching}
      onClick={() => void catalog.refetch()} />
  </>
  const names = new Map(catalog.data.items.map(item => [item.key, tagLabel(item, locale)]))
  if (!names.size) return <p role="status">{labels('empty')}</p>
  return <ComboboxControl appearance={input} label={labels('byTag')} placeholder={labels('byTag')}
    ref={focusTagPicker} emptyLabel={labels('empty')} items={[...names.keys()]}
    itemToStringLabel={key => names.get(key) ?? key}
    onValueChange={key => { if (key) select(key, names.get(key) ?? key) }} />
}

function WorkspaceSearch({ dark, csrfToken, items, aclRevision, requestLeave = proceed => proceed(), close, show, settings, initial, sidebar = false }: Props & {
  sidebar?: boolean
  initial?: string
  close: () => void; show: (selection: SearchTarget) => void
}) {
  const { t, action, locale, problem } = usePersonalLabels(dark)
  const labels = useMemo(() => searchLabels(locale), [locale])
  const subject = useSubject()
  const navigate = useNavigate()
  const entry = useWorkspaceCard('search')
  const input = useSearchInput(sidebar, initial)
  const [settled, settle] = useState('')
  const term = input.popup && !input.popup.open ? '' : searchTerm(input.query)
  const invalid = term === undefined
  const text = term ?? ''
  useEffect(() => {
    const timer = setTimeout(() => settle(text), 220)
    return () => clearTimeout(timer)
  }, [text])
  // Switch away from the previous query immediately so its matches cannot
  // be opened while the next search is waiting for the debounce timer.
  const query = !invalid && text === settled ? text : ''
  const terms = useSearchTerms({ search: query })
  const results = useQuery({
    ...quiet, queryKey: ['crm', 'search', subject, aclRevision, terms], enabled: !!query,
    queryFn: ({ signal }) => searchRecordPage({ ...terms, group: 'all', limit: 10, includeAvatar: false, includeCover: false }, csrfToken, signal),
  })
  const page = results.isSuccess ? results.data : undefined
  const matches = useMemo(() => (page?.items ?? []).map(searchMatch), [page])
  const total = page?.totals && page.totals.records + page.totals.tasks
  const objectLabel = useObjectLabel(items)
  const pending = !invalid && (!query || results.isPending)
  const empty = invalid ? labels('limit') : results.isError ?
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Alert tone="error" dark={dark} title={problem(results.error)} />
      <ButtonControl label={t('retry')} leading={<IconRefresh />} appearance={{ ...action, size: 'md' }}
        disabled={results.isFetching} onClick={() => void results.refetch()} />
    </div> : undefined
  const found = useSettingsSearch(settings, dark, close)(query)
  return <SearchCombobox {...input} settings={found} locale={locale} dark={dark} pendingLabel={pending ? t('loading') : undefined}
    records={matches} objectLabel={objectLabel} empty={empty} total={total} placeholder={sidebar ? undefined : t('start')}
    onSelect={row => {
      close()
      requestLeave(() => void navigate(searchRecordPath(row), entry))
    }}
    onAll={search => show({ search })} />
}

function useSettingsSearch(settings: Settings | undefined, dark: boolean, close?: () => void) {
  const { t, locale } = usePersonalLabels(dark)
  const shell = useShellLabels(locale)
  const { i18n } = useLingui()
  const interfaceLabels = useAppearanceLabels(locale)
  return (query?: string) => settings && query ? filterSettings({
    label: shell('settings'),
    matches: settingMatches(settings, key => i18n._(key), interfaceLabels, t),
    select: ({ path }: SettingMatch) => { close?.(); settings.open(path) },
  }, query) : undefined
}
