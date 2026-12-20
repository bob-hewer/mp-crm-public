import { useLingui } from '@lingui/react'
import { IconRefresh, IconSearch, IconTag } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { searchRecordPage, searchRecords, type RecordProjection } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { ComboboxControl } from '../ui/ChoiceControls'
import { tagLabel } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { textClasses } from '../ui/typography'
import { SearchCombobox, SearchDialog, type SettingMatch } from '../ui/shell/ShellSearch'
import { searchLabels, searchTerm } from '../ui/shell/search-data'
import { useAppearanceLabels } from './appearance-labels'
import { categories } from './personal-data'
import { useShellLabels } from '../ui/shell/shell-labels'
import { settingHash } from './setting-target'
import type { settingsNavigation } from './settings-navigation'
import { usePersonalLabels } from './Personal'
import { useLinkedCard } from './card-navigation'
import { quiet, useSubject, type Screen } from './runtime'
import { useTagCatalog } from './tag-catalog'
import type { CatalogItem } from './schema'

type Workspace = Pick<Screen, 'dark' | 'csrfToken'> & {
  items: CatalogItem[]
}
type Settings = {
  groups: ReturnType<typeof settingsNavigation>['groups']
  defaults: boolean
  email: boolean
  theme?: 'personal' | 'shared'
  open: (path?: string) => void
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
  const [target, setTarget] = useState<'global' | 'tags' | TagFilter | Selection>()
  const close = () => setTarget(undefined)
  const searchTag = (id: string, label: string) => setTarget({ id, label })
  const search = { label: labels('global'), open: () => setTarget('global') }
  const title = !target || typeof target === 'string' ? search.label :
    'rows' in target ? target.title : t('tagged') + ' · ' + target.label
  const actions = typeof target === 'string' && <ButtonControl appearance={action}
    leading={target === 'global' ? <IconTag /> : <IconSearch />}
    label={labels(target === 'global' ? 'byTag' : 'byTitle')}
    onClick={() => setTarget(target === 'global' ? 'tags' : 'global')} />
  const objectLabel = useObjectLabel(props.items)
  const shell = useShellLabels(locale)
  const { i18n } = useLingui()
  const interfaceLabels = useAppearanceLabels(locale)
  const settings = props.settings && target ? {
    label: shell('settings'),
    matches: settingMatches(props.settings, key => i18n._(key), interfaceLabels, t),
    select: ({ path }: SettingMatch) => { close(); props.settings?.open(path) },
  } : undefined
  const dialog = target && <SearchDialog dark={props.dark} locale={locale} title={title} close={close} actions={actions}>
    {target === 'global' ? <WorkspaceSearch {...props} settings={settings} close={close} show={setTarget} /> :
      target === 'tags' ? <TagPicker dark={props.dark} select={searchTag} /> :
      'rows' in target ? <SearchResults {...target} settings={settings} dark={props.dark} objectLabel={objectLabel} close={close} /> :
      <TagResults {...props} tag={target} close={close} />}
  </SearchDialog>
  return { search, searchTag, dialog }
}

export function useTagSearch() {
  return useContext(TagSearchContext)
}

type Match = { object: string; id: string; title: string }
type Selection = { title: string; rows: Match[]; note?: string; search: string }
type SettingResults = { label: string; matches: SettingMatch[]; select: (match: SettingMatch) => void }

function settingMatches({ groups, defaults, email, theme }: Settings, label: (key: string) => string,
  ui: ReturnType<typeof useAppearanceLabels>, personal: ReturnType<typeof usePersonalLabels>['t']) {
  const text = (key: string) => label('settings.' + key)
  const results: SettingMatch[] = []
  for (const group of groups) {
    for (const item of group.items) {
      results.push({ id: item.id, title: item.label, detail: group.label, path: item.tabs[0]?.path })
      for (const tab of item.tabs) {
        const detail = group.label + ' › ' + item.label
        if (tab.label !== item.label) results.push({ id: item.id + '.' + tab.id, title: tab.label, detail, path: tab.path })
        function parameter(key: string, title: string) {
          const path = tab.path + settingHash(key)
          results.push({ id: path, title, detail, path })
        }
        if (tab.id === 'profile') {
          for (const key of ['avatar', 'security', 'change', 'revoke']) parameter(key, text(key))
          for (const key of ['name', 'login']) parameter(key, label('auth.' + key))
          if (email) parameter('email', label('auth.email'))
        }
        if (tab.id === 'notifications') {
          parameter('badge', personal('badge'))
          for (const category of categories) {
            for (const channel of ['popup', 'push'] as const) {
              parameter(category + '.' + channel, personal(channel) + ' · ' + personal(category))
            }
          }
        }
        if (tab.id === 'preferences' || tab.id === 'general' && theme === 'shared') {
          for (const key of ['appearance', 'languageRegion']) parameter(key, text(key))
          parameter('mode', ui('themeChoice'))
          parameter('locale', ui('languageChoice'))
          if (theme) parameter('customize', text('customize'))
        }
        if (tab.id === 'preferences') {
          for (const key of ['dateFormat', 'work']) parameter(key, text(key))
          parameter('timeZone', text('zone'))
          parameter('kanbanColumnWidth', text('kanbanWidth'))
          parameter('taskDayStart', text('taskStart'))
        }
        if (tab.id === 'general' && defaults) {
          for (const key of ['crmZone', 'phones', 'region', 'displayFormat', 'currencies']) parameter(key, text(key))
        }
      }
    }
  }
  return results
}

function filterSettings(settings: SettingResults | undefined, term?: string) {
  if (!settings || !term) return
  const normalize = (value: string) => value.toLowerCase().replaceAll('ё', 'е')
  const words = normalize(term).split(/\s+/)
  const matches = settings.matches.filter(item => words.every(word => normalize(item.title).includes(word)))
  if (matches.length) return { ...settings, matches }
}
const limit = 200
const path = ({ object, id }: Match) => '/crm/' + object + '/record/' + id

function match({ object, id, values }: RecordProjection): Match {
  const title = Object.values(values)[0]
  return { object, id, title: typeof title === 'string' && title || id }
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

function TagResults({ dark, csrfToken, items, tag, close }: Workspace & { tag: TagFilter; close: () => void }) {
  const { t, action, problem } = usePersonalLabels(dark)
  const objectLabel = useObjectLabel(items)
  const subject = useSubject()
  const results = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'search', subject, { tag: tag.id }], initialPageParam: '',
    queryFn: ({ pageParam, signal }) => searchRecordPage({
      tag: tag.id, cursor: pageParam || undefined, limit, includeAvatar: false, includeCover: false,
    }, csrfToken, signal),
    getNextPageParam: page => page.nextCursor || undefined,
  })
  const rows = useMemo(() => results.data?.pages.flatMap(page => page.items.map(match)) ?? [], [results.data])
  const note = results.isPending ? t('loading') : !rows.length && results.isSuccess ? t('noResults') : undefined
  return <>
    <SearchResults dark={dark} objectLabel={objectLabel} close={close} rows={rows} note={note} />
    {results.isError && <Alert tone="error" dark={dark} title={problem(results.error)} />}
    {(results.isError || results.hasNextPage) && <ButtonControl label={results.isError ? t('retry') : t('more')}
      appearance={action} disabled={results.isFetching}
      onClick={() => results.isError && !results.isFetchNextPageError ? void results.refetch() : void results.fetchNextPage()} />}
  </>
}

function WorkspaceSearch({ dark, csrfToken, items, requestLeave = proceed => proceed(), close, show, settings }: Omit<Props, 'settings'> & {
  settings?: SettingResults
  close: () => void; show: (selection: Selection) => void
}) {
  const { t, action, locale, problem } = usePersonalLabels(dark)
  const labels = useMemo(() => searchLabels(locale), [locale])
  const subject = useSubject()
  const navigate = useNavigate()
  const entry = useLinkedCard('search')
  const [typed, type] = useState('')
  const [settled, settle] = useState('')
  const term = searchTerm(typed)
  const invalid = term === undefined
  const text = term ?? ''
  useEffect(() => {
    const timer = setTimeout(() => settle(text), 220)
    return () => clearTimeout(timer)
  }, [text])
  // Switch away from the previous query immediately so its matches cannot
  // be opened while the next search is waiting for the debounce timer.
  const query = !invalid && text === settled ? text : ''
  const results = useQuery({
    ...quiet, queryKey: ['crm', 'search', subject, query], enabled: !!query,
    queryFn: ({ signal }) => searchRecords({ search: query, limit, includeAvatar: false, includeCover: false }, csrfToken, signal),
  })
  const matches = useMemo(() => (results.data ?? []).map(match), [results.data])
  const objectLabel = useObjectLabel(items)
  const pending = !invalid && (!query || results.isPending)
  const empty = invalid ? labels('limit') : results.isError ?
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Alert tone="error" dark={dark} title={problem(results.error)} />
      <ButtonControl label={t('retry')} leading={<IconRefresh />} appearance={{ ...action, size: 'md' }}
        disabled={results.isFetching} onClick={() => void results.refetch()} />
    </div> : undefined
  const note = matches.length === limit ? t('narrow') : undefined
  return <SearchCombobox settings={filterSettings(settings, query)} locale={locale} dark={dark} pendingLabel={pending ? t('loading') : undefined}
    query={typed} setQuery={type} records={matches} objectLabel={objectLabel} empty={empty} note={note} placeholder={t('start')}
    onSelect={row => {
      close()
      requestLeave(() => void navigate(path(row), { state: entry }))
    }}
    onAll={(search, rows) => show({ title: labels('all') + ' · ' + search, rows, note, search })} />
}

function SearchResults({ rows, note, dark, objectLabel, close, settings, search }: Pick<Selection, 'rows' | 'note'> & {
  settings?: SettingResults; search?: string
  dark: boolean; objectLabel: (object: string) => string; close: () => void
}) {
  const { t, action } = usePersonalLabels(dark)
  const found = filterSettings(settings, search)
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
      {found && <RecordTable label={found.label} emptyLabel={t('noResults')} data={found.matches}
        rowId={row => row.id} columns={[{
          id: 'title', header: found.label, cell: ({ row: { original } }) =>
            <div className="grid">
              {original.path ? <Link to={'/crm' + original.path} onClick={close} className={textClasses('link', 'sm')}>
                {original.title}
              </Link> : <ButtonControl appearance={action} label={original.title} onClick={() => found.select(original)} />}
              <span className="text-xs text-muted">{original.detail}</span>
            </div>,
        }]} />}
      {[...groups].map(([object, rows]) =>
        <RecordTable key={object} label={objectLabel(object)} emptyLabel={t('noResults')} data={rows}
          rowId={row => row.id} columns={[{
            id: 'title', header: objectLabel(object), cell: ({ row }) =>
              <Link to={path(row.original)} state={entry} onClick={close} className={textClasses('link', 'sm')}>{row.original.title}</Link>,
          }]} />)}
    </div>
  </>
}
