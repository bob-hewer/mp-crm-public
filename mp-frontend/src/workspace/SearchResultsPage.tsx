import { Tabs } from '@base-ui/react/tabs'
import { useQuery } from '@tanstack/react-query'
import { parsePhoneNumberFromString } from 'libphonenumber-js'
import { useContext, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router'
import { searchRecordPage, type RecordProjection, type SearchHit } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { Tag } from '../ui/Tag'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable, RecordTitleLink, type RecordColumns } from '../ui/records/RecordTable'
import type { TableScroll } from '../ui/records/table-window'
import { maxPageOffset, pageBefore, tablePageSize, type Pagination } from '../ui/records/TablePagination'
import { SearchSnippet } from '../ui/shell/ShellSearch'
import { searchLabels } from '../ui/shell/search-data'
import { usePersonalLabels } from './Personal'
import { useLinkedCard } from './card-navigation'
import { PreferencesContext } from './preferences'
import { quiet, useSubject, type Screen } from './runtime'
import type { CatalogItem } from './schema'
import type { SettingResults } from './settings-search'

const tabs = ['records', 'tasks', 'settings'] as const
type Tab = typeof tabs[number]
type Position = { offset: number; size: number; pages: number[]; scroll: TableScroll }
const first = (size: number = tablePageSize): Position => ({ offset: 0, size, pages: [], scroll: {} })
export type SearchTarget = { search: string; tag?: never } | { tag: string; label: string; search?: never }
export type SearchSelection = SearchTarget & {
  tab: Tab
  object?: string
  positions: Record<Tab, Position>
}

export function initialSearch(target: SearchTarget): SearchSelection {
  return { ...target, tab: 'records', positions: { records: first(), tasks: first(), settings: first() } }
}

function resultPagination(dark: boolean, locale: string, position: Position, total: number, count: number,
  move: (position: Position) => void): Pagination {
  const { offset, size, pages, scroll } = position
  const go = (start: number) => move({ ...position, offset: start,
    pages: start > offset ? [...pages, offset] : pages.filter(page => page < start) })
  const next = offset + count
  return { dark, locale, size, scroll, onSizeChange: size => move(first(size)), page: {
    total, offset, go,
    previous: offset ? () => move({ ...position, ...pageBefore(offset, size, pages) }) : undefined,
    next: count && next < total && next <= maxPageOffset ? () => go(next) : undefined,
  } }
}

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  items: CatalogItem[]
  covered: boolean
  aclRevision?: number
  selection: SearchSelection
  change: (selection: SearchSelection) => void
  requestLeave?: (proceed: () => void) => void
  found?: SettingResults
}

// Global search has no field-specific region. Keep the original text for
// names and other fields, even when a national number is recognizable.
export function useSearchTerms(target: SearchTarget) {
  const { defaultCountry } = useContext(PreferencesContext)
  if (target.tag !== undefined) return { tag: target.tag }
  const { search } = target
  if (defaultCountry && /^[0-9().\s\p{Pd}]+$/u.test(search)) {
    const number = parsePhoneNumberFromString(search, { defaultCountry, extract: false })
    if (number?.isPossible() && !number.number.endsWith(search.replace(/\D/g, ''))) {
      return { search, phone: number.number }
    }
  }
  return { search }
}

export function searchMatch({ object, id, values, snippet }: SearchHit) {
  const title = Object.entries(values).find(([key]) => key !== 'updatedAt')?.[1]
  return { object, id, snippet, title: typeof title === 'string' && title || id }
}

export function searchRecordPath(row: Pick<RecordProjection, 'object' | 'id'>) {
  return '/crm/' + row.object + '/record/' + row.id
}

export function SearchResultsPage({ dark, csrfToken, items, selection, change, found, covered, aclRevision, requestLeave = proceed => proceed() }: Props) {
  const { locale, t, action, problem, input } = usePersonalLabels(dark)
  const labels = searchLabels(locale)
  const { timeZone } = useContext(PreferencesContext)
  const subject = useSubject()
  const navigate = useNavigate()
  const entry = useLinkedCard('search')
  const { tab, positions, object } = selection
  const position = positions[tab]
  const group = tab === 'tasks' ? 'tasks' : 'records'
  const { offset, size } = positions[group]
  const query = { group, ...useSearchTerms(selection), object: group === 'records' ? object : undefined, offset, limit: size,
    includeAvatar: false, includeCover: false } as const
  const results = useQuery({
    ...quiet, queryKey: ['crm', 'search', subject, aclRevision, query],
    queryFn: ({ signal }) => searchRecordPage(query, csrfToken, signal),
  })
  const { refetch } = results
  const wasCovered = useRef(covered)
  useEffect(() => {
    if (wasCovered.current && !covered) void refetch()
    wasCovered.current = covered
  }, [covered, refetch])
  const totals = results.isSuccess ? results.data.totals : undefined
  const counts = { records: object && group === 'tasks' ? undefined : totals?.records, tasks: totals?.tasks,
    settings: found?.matches.length ?? 0 }
  // Exact tags can also match records in dedicated workspaces.
  const choices = Object.fromEntries(items.filter(item => item.object !== 'Task' && item.actions.includes('read') &&
    (!item.serviceOnly || selection.tag !== undefined))
    .map(item => [item.object, item.label ?? item.object]))
  const settings = found?.matches ?? []
  const rows = settings.slice(position.offset, position.offset + position.size)
  const total = tab === 'settings' ? settings.length : totals?.[tab]
  const move = (next: Position) => change({ ...selection, positions: { ...positions, [tab]: next } })
  const count = tab === 'settings' ? rows.length : results.data?.items.length ?? 0
  const pagination = resultPagination(dark, locale, position, total ?? count, count, move)
  useEffect(() => {
    // A revoked grant or a deletion can empty a previously valid page.
    if (total !== undefined && position.offset && position.offset >= total) move(first(position.size))
  }, [total, position])
  const open = (row: RecordProjection) => requestLeave(() => void navigate(searchRecordPath(row), { state: entry }))
  const columns: RecordColumns<SearchHit>[number][] = [{
    id: 'title', header: labels('name'), cell: ({ row: { original } }) =>
      <>
        <RecordTitleLink href={searchRecordPath(original)} onOpen={() => open(original)}>
          {searchMatch(original).title}
        </RecordTitleLink>
        {original.snippet && <SearchSnippet {...original.snippet} />}
      </>,
  }]
  if (tab === 'records') columns.push({
    id: 'object', header: labels('object'), cell: ({ row: { original } }) => {
      const item = items.find(item => item.object === original.object)
      return <Tag label={item?.label ?? original.object} shape="badge" accent={item?.color}
        appearance={{ ...input, size: 'xs', variant: 'soft', tone: 'accent' }} />
    },
  })
  columns.push({
    id: 'modified', header: labels('modified'), cell: ({ row: { original } }) => {
      const at = original.values.updatedAt
      return typeof at === 'string' ? <time dateTime={at}>{new Date(at).toLocaleString(locale, { timeZone })}</time> : '—'
    },
  })
  return <Tabs.Root value={tab} className="@container flex min-h-0 min-w-0 flex-1 flex-col"
    onValueChange={tab => change({ ...selection, tab })}>
    <ViewTabList label={labels('all')} dark={dark} variant="subtle-pill" reveal={tab}>
      {tabs.map(key => <ViewTab key={key} name={labels(key)} value={key} active={key === tab}
        badge={counts[key]} />)}
    </ViewTabList>
    <Tabs.Panel value={tab} className="shell-inset shell-inset-top flex min-h-0 min-w-0 flex-1 flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h1 aria-current="page" className="min-w-0 flex-auto truncate font-semibold">
          {selection.tag !== undefined ? <>{labels('byTag')} · {selection.label}</> : <>{labels('all')} · {selection.search}</>}
        </h1>
        {tab === 'records' && <SelectControl appearance={{ ...input, size: 'sm' }} width="auto"
          label={labels('object')} emptyLabel={labels('empty')} items={['all', ...Object.keys(choices)]}
          itemLabels={{ all: labels('everywhere'), ...choices }} value={object ?? 'all'}
          onValueChange={value => {
            if (value) change({ ...selection, object: value === 'all' ? undefined : value,
              positions: { ...positions, records: first(positions.records.size) } })
          }} />}
      </div>
      {tab === 'settings' ? <RecordTable label={labels(tab)} emptyLabel={labels('empty')} data={rows} pagination={pagination}
        rowId={row => row.id} onRowOpen={found?.select} columns={[{
          id: 'title', header: labels('name'), cell: ({ row: { original } }) =>
            original.path ? <RecordTitleLink href={'/crm' + original.path} onOpen={() => found?.select(original)}>
              {original.title}
            </RecordTitleLink> : <ButtonControl appearance={action} label={original.title} onClick={() => found?.select(original)} />,
        }, { id: 'detail', header: labels('settings'), cell: ({ row }) => row.original.detail }]} /> :
        results.isPending ? <p role="status">{t('loading')}</p> :
        results.isError ? <div className="flex flex-wrap items-center gap-2">
          <Alert tone="error" dark={dark} title={problem(results.error)} />
          <ButtonControl appearance={action} label={t('retry')} disabled={results.isFetching} onClick={() => void results.refetch()} />
        </div> : <RecordTable label={labels(tab)} emptyLabel={labels('empty')} data={results.data.items} pagination={pagination}
          rowId={row => row.object + ':' + row.id} onRowOpen={open} columns={columns} />}
    </Tabs.Panel>
  </Tabs.Root>
}
