import { IconRefresh, IconX } from '@tabler/icons-react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router'
import { searchRecordPage, searchRecords, type RecordProjection } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { RecordTable } from '../ui/records/RecordTable'
import { textClasses } from '../ui/typography'
import { SearchCombobox } from '../ui/shell/ShellSearch'
import { searchLabels } from '../ui/shell/search-data'
import { usePersonalLabels } from './Personal'
import { useLinkedCard } from './card-navigation'
import { quiet, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'

type Workspace = Pick<Screen, 'dark' | 'csrfToken'> & {
  items: CatalogItem[]
}
type Props = Workspace & {
  current?: string
  requestLeave?: (proceed: () => void) => void
  value?: string
  onSearch?: (value: string) => void
}
type TagFilter = { id: string; label: string }
type Host = Pick<Props, 'items' | 'requestLeave'> & { searchTag?: (id: string, label: string) => void }
export const SearchContext = createContext<Host | null>(null)

export function SearchProvider({ children, items, requestLeave, dark, csrfToken }: Workspace & Pick<Props, 'requestLeave'> & {
  children: ReactNode
}) {
  const [tag, setTag] = useState<TagFilter>()
  return <SearchContext value={{ items, requestLeave, searchTag: (id, label) => setTag({ id, label }) }}>
    {children}
    {tag && <TagResults tag={tag} items={items} dark={dark} csrfToken={csrfToken} close={() => setTag(undefined)} />}
  </SearchContext>
}

export function useTagSearch() {
  return useContext(SearchContext)?.searchTag
}

export function ViewSearch(props: Omit<Props, 'items' | 'requestLeave'>) {
  const host = useContext(SearchContext)
  return host && <WorkspaceSearch {...host} {...props} />
}

export function searchTerm(value: string) {
  const text = value.trim()
  return text.includes('\0') || Array.from(text).length > 256 ? undefined : text
}

type Match = { object: string; id: string; title: string }
type Selection = { title: string; rows: Match[]; note?: string }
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
  return <SearchResults title={t('tagged') + ' · ' + tag.label} dark={dark} objectLabel={objectLabel}
    close={close} rows={rows} note={note}>
    {results.isError && <Alert tone="error" dark={dark} title={problem(results.error)} />}
    {(results.isError || results.hasNextPage) && <ButtonControl label={results.isError ? t('retry') : t('more')}
      appearance={action} disabled={results.isFetching}
      onClick={() => results.isError && !results.isFetchNextPageError ? void results.refetch() : void results.fetchNextPage()} />}
  </SearchResults>
}

export function WorkspaceSearch({ dark, csrfToken, current, items, value, onSearch, requestLeave = proceed => proceed() }: Props) {
  const { t, action, locale, problem } = usePersonalLabels(dark)
  const labels = useMemo(() => searchLabels(locale), [locale])
  const subject = useSubject()
  const navigate = useNavigate()
  const entry = useLinkedCard('search')
  const [local, type] = useState('')
  const typed = value ?? local
  const [settled, settle] = useState('')
  const [selection, show] = useState<Selection>()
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
  const empty = invalid ? t('limit') : results.isError ?
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Alert tone="error" dark={dark} title={problem(results.error)} />
      <ButtonControl label={t('retry')} leading={<IconRefresh />} appearance={{ ...action, size: 'md' }}
        disabled={results.isFetching} onClick={() => void results.refetch()} />
    </div> : undefined
  const note = matches.length === limit ? t('narrow') : undefined
  const close = () => show(undefined)

  return <>
    <SearchCombobox locale={locale} dark={dark} current={current}
      pendingLabel={pending ? t('loading') : undefined}
      query={typed} setQuery={onSearch ?? type} records={matches} objectLabel={objectLabel} empty={empty} note={note}
      onSelect={row => requestLeave(() => void navigate(path(row), { state: entry }))}
      onAll={(search, rows) => show({ title: labels('all') + ' · ' + search, rows, note })} />
    {selection && <SearchResults {...selection} dark={dark} objectLabel={objectLabel} close={close} />}
  </>
}

function SearchResults({ title, rows, note, dark, objectLabel, close, children }: Selection & {
  dark: boolean; objectLabel: (object: string) => string; close: () => void; children?: ReactNode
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
  return <Modal open onClose={close} title={title}>
    <div className="flex max-h-[85dvh] w-[min(36rem,94vw)] flex-col gap-2 p-3">
      <div className="flex items-center justify-between gap-2">
        <h2 className="truncate font-semibold">{title}</h2>
        <ButtonControl iconOnly label={t('close')} appearance={dialogSecondary(dark)} leading={<IconX />} onClick={close} />
      </div>
      {note && <p role="status" className="text-sm text-muted">{note}</p>}
      <div className="min-h-0 overflow-auto">
        {[...groups].map(([object, rows]) =>
          <RecordTable key={object} label={objectLabel(object)} emptyLabel={t('noResults')} data={rows}
            rowId={row => row.id} columns={[{
              id: 'title', header: objectLabel(object), cell: ({ row }) =>
                <Link to={path(row.original)} state={entry} onClick={close} className={textClasses('link', 'sm')}>{row.original.title}</Link>,
            }]} />)}
      </div>
      {children}
    </div>
  </Modal>
}
