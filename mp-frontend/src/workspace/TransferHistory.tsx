import { useInfiniteQuery } from '@tanstack/react-query'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { searchLabels } from '../ui/shell/search-data'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { restoreConflict } from './Backup'
import { useLocalSearch } from './local-search'
import { useOperations } from './Operations'
import { quiet, useSubject } from './runtime'

const count = z.int().nonnegative()
const receipt = z.object({
  id: z.guid(), kind: z.enum(['import', 'export', 'legacy', 'restore']),
  state: z.enum(['running', 'succeeded', 'failed', 'unknown']),
  startedAt: z.iso.datetime({ offset: true }), finishedAt: z.iso.datetime({ offset: true }).optional(),
  objects: count, catalogs: count, records: count, warnings: count, error: z.string().optional(),
})
type Receipt = z.infer<typeof receipt>
const pageSize = 50

function failure({ kind, error }: Receipt) {
  if (error === 'metadata_unavailable') return 'backup.unavailable'
  if (kind === 'export') return 'transfer.exportFailed'
  if (error === 'invalid_archive') return 'backup.invalidArchive'
  if (error === 'request_too_large') return 'backup.invalidFile'
  if (error === 'metadata_forbidden') return 'backup.denied'
  if (error === 'missing_import_dependency') return 'builder.missingImport'
  if (kind === 'restore' && error?.startsWith('restore_')) return 'backup.' + restoreConflict(error)
  if (error === 'import_conflict') return kind === 'import' ? 'builder.stalePackage' : 'backup.conflict'
  return kind === 'import' ? 'builder.invalidImport' : 'backup.invalidImport'
}

export function TransferHistory({ dark }: { dark: boolean }) {
  const subject = useSubject()
  const { i18n, date, t, op, action, problem } = useOperations(dark)
  const [query] = useLocalSearch('transfer-history')
  const term = query.trim().toLocaleLowerCase(i18n.locale)
  const history = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'transferHistory', subject], initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => receipt.array().parse(await request(
      'admin/configuration/history?limit=' + (pageSize + 1) + '&offset=' + pageParam, { method: 'GET' }, signal)),
    getNextPageParam: (page, _, offset) => page.length > pageSize && offset < 1_000_000 ? offset + pageSize : undefined,
    refetchInterval: query => query.state.data?.pages.some(page => page.some(item => item.state === 'running')) ? 2000 : false,
  })
  if (history.isPending) return <ShellLoading>{t('loading')}</ShellLoading>
  if (history.isError) return <div className="grid gap-2">
    <Alert dark={dark} tone="error" title={problem(history.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void history.refetch()} />
  </div>
  const label = (key: string) => i18n._('transfer.' + key)
  function outcome(item: Receipt) {
    if (item.state === 'running') return '—'
    if (item.state === 'unknown') return label('unconfirmed')
    if (item.state === 'failed') return i18n._(failure(item))
    return [
      i18n._('backup.changedObjects') + ' · ' + item.objects,
      item.catalogs && i18n._('settings.catalogs') + ' · ' + item.catalogs,
      i18n._('backup.records') + ' · ' + item.records,
      item.warnings && i18n._('backup.warnings') + ' · ' + item.warnings,
    ].filter(Boolean).join(', ')
  }
  // A transfer started in another tab may shift an offset between pages.
  const entries = new Map(history.data.pages.flatMap(page => page.slice(0, pageSize).map(item => [item.id, item] as const)))
  const rows = Array.from(entries.values(), item => ({
    id: item.id, kind: label(item.kind), started: date(item.startedAt), result: outcome(item),
    state: item.state === 'unknown' ? label('unknown') : op(item.state),
  })).filter(row => [row.kind, row.started, row.state, row.result].some(text => text.toLocaleLowerCase(i18n.locale).includes(term)))
  const empty = history.hasNextPage ? t('trashPartial') : searchLabels(i18n.locale === 'ru' ? 'ru' : 'en')('empty')
  return <div className="grid min-w-0 gap-2">
    <RecordTable data={rows} label={i18n._('settings.transferHistory')} rowId={row => row.id}
      pagination={{ dark, locale: i18n.locale, criteria: term, incomplete: history.hasNextPage }}
      emptyLabel={term ? empty : label('empty')} columns={[
        { id: 'kind', header: label('operation'), cell: ({ row }) => row.original.kind },
        { id: 'started', header: label('started'), cell: ({ row }) => row.original.started },
        { id: 'state', header: op('state'), cell: ({ row }) => row.original.state },
        { id: 'result', header: label('result'), cell: ({ row }) =>
          <span className="block min-w-48 whitespace-normal">{row.original.result}</span> },
      ]} />
    {history.hasNextPage && <ButtonControl appearance={action} label={term ? t('searchMoreTrash') : t('more')}
      disabled={history.isFetching} onClick={() => void history.fetchNextPage()} />}
  </div>
}
