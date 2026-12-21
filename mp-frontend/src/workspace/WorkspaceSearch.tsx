import { useLingui } from '@lingui/react'
import { IconRefresh, IconSearch, IconTag } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { searchRecordPage } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ComboboxControl } from '../ui/ChoiceControls'
import { tagLabel } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { textClasses } from '../ui/typography'
import { SearchCombobox, SearchDialog, useSearchInput, type SettingMatch } from '../ui/shell/ShellSearch'
import { searchLabels, searchTerm } from '../ui/shell/search-data'
import { SearchResultsPage, initialSearch, searchMatch, searchRecordPath, useSearchTerms, type SearchSelection } from './SearchResultsPage'
import { useAppearanceLabels } from './appearance-labels'
import { useShellLabels } from '../ui/shell/shell-labels'
import { filterSettings, settingMatches, type Settings } from './settings-search'
import { usePersonalLabels } from './Personal'
import { useLinkedCard } from './card-navigation'
import { quiet, useSubject, type Screen } from './runtime'
import { useTagCatalog } from './tag-catalog'
import type { CatalogItem } from './schema'

type Workspace = Pick<Screen, 'dark' | 'csrfToken'> & {
  items: CatalogItem[]
  aclRevision?: number
}
type Props = Workspace & {
  settings?: Settings
  requestLeave?: (proceed: () => void) => void
}
type TagFilter = { id: string; label: string }
export const TagSearchContext = createContext<((id: string, label: string) => void) | undefined>(undefined)

export function useWorkspaceSearch(props: Props) {
  const { locale, t, action } = usePersonalLabels(props.dark)
  const labels = searchLabels(locale)
  const [target, setTarget] = useState<'global' | 'tags' | TagFilter>()
  const navigate = useNavigate()
  const { state } = useLocation()
  // Keep search input and viewport positions in this signed-in workspace.
  // Router entries and nested card trails carry only the lookup key.
  const [history, remember] = useState(() => new Map<string, SearchSelection>())
  const key = state?.cardTrail?.[0]?.searchEntry ?? state?.searchEntry
  const selection = history.get(key)
  const close = () => setTarget(undefined)
  function show(query: Selection) {
    const searchEntry = crypto.randomUUID()
    close()
    const leave = props.requestLeave ?? (proceed => proceed())
    leave(() => {
      remember(previous => new Map(previous).set(searchEntry, initialSearch(query.search)))
      void navigate('/crm/search', { state: { searchEntry } })
    })
  }
  const settings = useSettingResults(props.settings, selection?.search, props.dark)
  const results = selection && <SearchResultsPage covered={!!state?.cardTrail} key={key} {...props} found={settings} selection={selection}
    change={next => remember(previous => new Map(previous).set(key, next))} />
  const searchTag = (id: string, label: string) => setTarget({ id, label })
  const search = {
    label: labels('global'), open: () => setTarget('global'),
    field: <>
      <WorkspaceSearch {...props} sidebar initial={state?.cardTrail ? undefined : selection?.search} close={close} show={show} />
      <ButtonControl iconOnly label={labels('byTag')} appearance={{ ...action, size: 'sm' }} leading={<IconTag />}
        onClick={() => setTarget('tags')} />
    </>,
  }
  const title = !target || typeof target === 'string' ? search.label :
    t('tagged') + ' · ' + target.label
  const actions = typeof target === 'string' && <ButtonControl appearance={action}
    leading={target === 'global' ? <IconTag /> : <IconSearch />}
    label={labels(target === 'global' ? 'byTag' : 'byTitle')}
    onClick={() => setTarget(target === 'global' ? 'tags' : 'global')} />
  const dialog = target && <SearchDialog dark={props.dark} locale={locale} title={title} close={close} actions={actions}>
    {target === 'tags' ? <TagPicker dark={props.dark} select={searchTag} /> :
      typeof target === 'object' ? <TagResults {...props} tag={target} close={close} /> :
      <WorkspaceSearch {...props} close={close} show={show} />}
  </SearchDialog>
  return { search, searchTag, dialog, results }
}

export function useTagSearch() {
  return useContext(TagSearchContext)
}

type Match = ReturnType<typeof searchMatch>
type Selection = { search: string }
const limit = 200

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

function TagResults({ dark, csrfToken, items, aclRevision, tag, close }: Workspace & { tag: TagFilter; close: () => void }) {
  const { t, action, problem } = usePersonalLabels(dark)
  const objectLabel = useObjectLabel(items)
  const subject = useSubject()
  const results = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'search', subject, aclRevision, { tag: tag.id }], initialPageParam: '',
    queryFn: ({ pageParam, signal }) => searchRecordPage({
      tag: tag.id, cursor: pageParam || undefined, limit, includeAvatar: false, includeCover: false,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const rows = useMemo(() => results.data?.pages.flatMap(page => page.items.map(searchMatch)) ?? [], [results.data])
  const note = results.isPending ? t('loading') : !rows.length && results.isSuccess ? t('noResults') : undefined
  return <>
    <SearchResults dark={dark} objectLabel={objectLabel} close={close} rows={rows} note={note} />
    {results.isError && <Alert tone="error" dark={dark} title={problem(results.error)} />}
    {(results.isError || results.hasNextPage) && <ButtonControl label={results.isError ? t('retry') : t('more')}
      appearance={action} disabled={results.isFetching}
      onClick={() => results.isError && !results.isFetchNextPageError ? void results.refetch() : void results.fetchNextPage()} />}
  </>
}

function WorkspaceSearch({ dark, csrfToken, items, aclRevision, requestLeave = proceed => proceed(), close, show, settings, initial, sidebar = false }: Props & {
  sidebar?: boolean
  initial?: string
  close: () => void; show: (selection: Selection) => void
}) {
  const { t, action, locale, problem } = usePersonalLabels(dark)
  const labels = useMemo(() => searchLabels(locale), [locale])
  const subject = useSubject()
  const navigate = useNavigate()
  const entry = useLinkedCard('search')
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
  const terms = useSearchTerms(query)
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
  const found = useSettingResults(settings, query, dark, close)
  return <SearchCombobox {...input} settings={found} locale={locale} dark={dark} pendingLabel={pending ? t('loading') : undefined}
    records={matches} objectLabel={objectLabel} empty={empty} total={total} placeholder={sidebar ? undefined : t('start')}
    onSelect={row => {
      close()
      requestLeave(() => void navigate(searchRecordPath(row), { state: entry }))
    }}
    onAll={search => show({ search })} />
}

function useSettingResults(settings: Settings | undefined, query: string | undefined, dark: boolean, close?: () => void) {
  const { t, locale } = usePersonalLabels(dark)
  const shell = useShellLabels(locale)
  const { i18n } = useLingui()
  const interfaceLabels = useAppearanceLabels(locale)
  return settings && query ? filterSettings({
    label: shell('settings'),
    matches: settingMatches(settings, key => i18n._(key), interfaceLabels, t),
    select: ({ path }: SettingMatch) => { close?.(); settings.open(path) },
  }, query) : undefined
}

function SearchResults({ rows, note, dark, objectLabel, close }: {
  rows: Match[]; note?: string
  dark: boolean; objectLabel: (object: string) => string; close: () => void
}) {
  const { t } = usePersonalLabels(dark)
  const entry = useLinkedCard('search')
  const groups = useMemo(() => {
    const groups = new Map<string, Match[]>()
    for (const row of rows) {
      const group = groups.get(row.object)
      if (group) group.push(row)
      else groups.set(row.object, [row])
    }
    return groups
  }, [rows])
  return <>
    {note && <p role="status" className="text-sm text-muted">{note}</p>}
    <div className="min-h-0 overflow-auto">
      {[...groups].map(([object, rows]) =>
        <RecordTable key={object} label={objectLabel(object)} emptyLabel={t('noResults')} data={rows}
          rowId={row => row.id} columns={[{
            id: 'title', header: objectLabel(object), cell: ({ row }) =>
              <Link to={searchRecordPath(row.original)} state={entry} onClick={close} className={textClasses('link', 'sm')}>{row.original.title}</Link>,
          }]} />)}
    </div>
  </>
}
