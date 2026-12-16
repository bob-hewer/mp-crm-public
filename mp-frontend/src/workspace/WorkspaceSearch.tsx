import { IconRefresh, IconX } from '@tabler/icons-react'
import { useQuery } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { searchRecords } from '../records'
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

type Props = Pick<Screen, 'dark' | 'csrfToken'> & {
  current?: string; items: CatalogItem[]; requestLeave?: (proceed: () => void) => void
}
type Match = { object: string; id: string; title: string }
type Selection = { title: string; groups: Map<string, Match[]>; note?: string }
const limit = 200
const path = ({ object, id }: Match) => '/crm/' + object + '/record/' + id

export function WorkspaceSearch({ dark, csrfToken, current, items, requestLeave = proceed => proceed() }: Props) {
  const { t, action, locale, problem } = usePersonalLabels(dark)
  const labels = useMemo(() => searchLabels(locale), [locale])
  const subject = useSubject()
  const navigate = useNavigate()
  const entry = useLinkedCard('search')
  const [typed, type] = useState('')
  const [settled, settle] = useState('')
  const [selection, show] = useState<Selection>()
  const text = typed.trim()
  const invalid = Array.from(text).length > 256 || text.includes('\0')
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
  const matches = useMemo(() => (results.data ?? []).map(({ object, id, values }) => {
    const title = Object.values(values)[0]
    return { object, id, title: typeof title === 'string' && title || id }
  }), [results.data])
  const objectLabel = useMemo(() => {
    const names = new Map(items.map(item => [item.object, item.label]))
    return (object: string) => names.get(object) || object
  }, [items])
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
      query={typed} setQuery={type} records={matches} objectLabel={objectLabel} empty={empty} note={note}
      onSelect={row => requestLeave(() => void navigate(path(row), { state: entry }))}
      onAll={(scope, search, rows) => {
        const name = current ? scope === 'current' ? objectLabel(current) : labels('others') : labels('everywhere')
        const groups = new Map<string, Match[]>()
        for (const row of rows) {
          const group = groups.get(row.object)
          if (group) group.push(row)
          else groups.set(row.object, [row])
        }
        show({ title: name + ' · ' + search, groups, note })
      }} />
    {selection && <Modal open onClose={close} title={selection.title}>
      <div className="flex max-h-[85dvh] w-[min(36rem,94vw)] flex-col gap-2 p-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="truncate font-semibold">{selection.title}</h2>
          <ButtonControl iconOnly label={t('close')} appearance={dialogSecondary(dark)} leading={<IconX />} onClick={close} />
        </div>
        {selection.note && <p role="status" className="text-sm text-muted">{selection.note}</p>}
        <div className="min-h-0 overflow-auto">
          {[...selection.groups].map(([object, rows]) =>
            <RecordTable key={object} label={objectLabel(object)} emptyLabel={t('noResults')} data={rows}
              rowId={row => row.id} columns={[{
                id: 'title', header: objectLabel(object), cell: ({ row }) =>
                  <Link to={path(row.original)} state={entry} onClick={close} className={textClasses('link', 'sm')}>{row.original.title}</Link>,
              }]} />)}
        </div>
      </div>
    </Modal>}
  </>
}
