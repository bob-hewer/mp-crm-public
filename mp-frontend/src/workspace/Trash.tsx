import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { RecordRequestError, recordRow, request, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { buttonTone } from '../ui/button-preview'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { RecordTable, type RecordColumns } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { searchLabels } from '../ui/shell/search-data'
import { RecordInput } from './RecordInput'
import { TrashToolbar } from './TrashToolbar'
import { states } from './jobs-model'
import { PreferencesContext } from './preferences'
import { quiet, type Screen, useCapabilities, useLabels } from './runtime'
import { display, type CatalogItem } from './schema'

export function Lifecycle({ dark, schema, csrfToken, row, operation, done, onDismiss, trigger }: Screen & {
  row: RecordRow; operation: 'delete' | 'archive' | 'restore'; done: () => void
  trigger?: (start: () => void, pending: boolean) => ReactNode
  /** A host that already received an explicit command mounts the confirmation directly. */
  onDismiss?: () => void
}) {
  const { t, problem, action, primary, i18n } = useLabels(dark)
  const path = 'records/' + schema.object + '/' + row.id
  const [fields, show] = useState<string[]>([])
  const [values, edit] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState<Record<string, string | undefined>>({})
  const feedback = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  const repair = (error: unknown) => {
    if (operation !== 'restore' || !(error instanceof RecordRequestError) || error.status !== 400) return
    // Only the root can be corrected. A dependent, a link or an omitted
    // attribute must never be treated as an empty editable value.
    const names = error.issues.flatMap(issue => {
      const name = issue.field
      if (issue.code !== 'required' || !name || issue.object !== schema.object || issue.id !== row.id) return []
      const field = schema.fields[name]
      if (!field?.update || field.relation || ['image', 'attachments'].includes(field.component ?? field.type) ||
          !field.attributes.every(attr => Object.hasOwn(row.values, field.multiple ? name : attr.key))) return []
      return [name]
    })
    if (names.length) show(previous => [...new Set([...previous, ...names])])
  }
  const preview = useMutation({
    ...quiet,
    mutationFn: async (correction?: RecordValues) => {
      const version = row.version
      const body = correction ? { version, values: correction } : { version }
      const result = await request(path + '/lifecycle-preview', {
        method: 'POST', csrfToken, body: { ...body, action: operation },
      })
      return { body, key: crypto.randomUUID(), ...z.object({ total: z.int(), counts: z.record(z.string(), z.int()) }).parse(result) }
    },
    onError: repair,
  })
  function reset() {
    preview.reset()
    edit({})
    setInvalid({})
    show([])
  }
  const submit = useMutation({
    ...quiet,
    mutationFn: async () => {
      const { body, key: idempotencyKey } = preview.data!
      if (operation === 'delete') return request(path + '?version=' + body.version, { method: 'DELETE', csrfToken, idempotencyKey })
      return request(operation === 'restore' ? 'records/' + schema.object + '/trash/' + row.id + '/restore' : path + '/archive',
        { method: 'POST', csrfToken, idempotencyKey, body })
    },
    onError(error) { preview.reset(); repair(error) },
    onSuccess() { reset(); done() },
  })
  const error = submit.error ?? preview.error
  const started = useRef(false)
  useEffect(() => {
    if (!onDismiss || started.current) return
    started.current = true
    preview.mutate(undefined)
  }, [onDismiss, preview.mutate])
  const issues = error instanceof RecordRequestError ? error.issues : []
  const correcting = fields.length > 0 && !preview.data
  const cancel = () => {
    if (preview.isPending || submit.isPending) return
    reset()
    submit.reset()
    onDismiss?.()
  }
  function start() {
    submit.reset()
    preview.mutate(undefined)
  }
  const pending = preview.isPending || submit.isPending
  return <>
    {onDismiss
      ? preview.isPending && <ShellLoading>{t('loading')}</ShellLoading>
      : trigger ? trigger(start, pending)
        : <ButtonControl label={t(operation)} appearance={operation === 'restore' ? { ...action, size: 'md' } : action}
          disabled={pending} onClick={start} />}
    {correcting && <Modal open onClose={cancel} title={t('restore')}>
      <FieldSet usage="admin" locale={i18n.locale}>
        <form className="grid w-md max-w-full gap-3 p-3" noValidate onSubmit={event => {
          event.preventDefault()
          if (preview.isPending || !Object.keys(values).length || Object.values(invalid).some(Boolean)) return
          submit.reset()
          preview.mutate(values)
        }}>
          <h2 className="font-semibold">{t('restore')}</h2>
          <p className="text-sm text-muted">{i18n._('trash.correction')}</p>
          <fieldset className="grid min-w-0 gap-2" disabled={preview.isPending}>
            {fields.map(name => {
              const issue = issues.find(item => item.field === name && (!item.id || item.id === row.id) &&
                (!item.object || item.object === schema.object))
              return <RecordInput key={name} name={name} field={schema.fields[name]} dark={dark} csrfToken={csrfToken}
                mode="admin" row={{ ...row, object: schema.object, values: { ...row.values, ...values } }}
                issue={invalid[name] ?? (issue && describeIssue(issue, feedback))}
                onInvalid={(key, message) => setInvalid(old => ({ ...old, [key]: message }))}
                onChange={patch => { preview.reset(); submit.reset(); edit(old => ({ ...old, ...patch })) }} />
            })}
          </fieldset>
          {!!error && !issues.some(issue => issue.field && fields.includes(issue.field)) &&
            <Alert tone="error" title={problem(error)} dark={dark} />}
          <footer className="flex flex-wrap justify-end gap-2">
            <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={cancel} disabled={preview.isPending} />
            <ButtonControl label={i18n._('builder.preview')} appearance={{ ...primary, size: 'md' }} type="submit"
              disabled={preview.isPending || !Object.keys(values).length || Object.values(invalid).some(Boolean)} />
          </footer>
        </form>
      </FieldSet>
    </Modal>}
    {preview.data && <MessageDialog open dark={dark} size={operation === 'restore' ? 'md' : undefined} tone="warning" title={t(operation)}
      description={t('affected') + ' · ' + preview.data.total + ' (' + Object.entries(preview.data.counts).map(pair => pair.join(' × ')).join(', ') + ')'}
      confirm={{ label: t('confirm'), onClick: () => { if (!submit.isPending) submit.mutate() } }}
      cancelLabel={t('cancel')} onClose={cancel} />}
    {!correcting && !!error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {onDismiss && !correcting && !!error && <ButtonControl label={t('close')} appearance={action} onClick={cancel} />}
  </>
}

const purgeReport = z.object({
  action: z.literal('purge'), mode: z.literal('chunked'), state: z.enum(states),
  jobId: z.guid().optional(), total: z.int().nonnegative(), processed: z.int().nonnegative(),
}).refine(result => result.jobId || result.state === 'succeeded' && !result.total && !result.processed)

type PurgeTarget = RecordRow | 'all'
type PurgeReport = z.infer<typeof purgeReport>
const running = (report?: PurgeReport) => report?.state === 'queued' || report?.state === 'running'

function PurgeProgress({ dark, report }: { dark: boolean; report: PurgeReport }) {
  const { t } = useLabels(dark)
  if (!report.jobId) return <Alert dark={dark} tone="success" title={t('trashAlreadyEmpty')} />
  const progress = ' · ' + report.processed + ' / ' + report.total
  if (running(report)) return <Alert dark={dark} tone="info" title={t('emptyingTrash') + progress} />
  if (report.state === 'succeeded') return <Alert dark={dark} tone="success" title={t('purged') + progress} />
  return <Alert dark={dark} tone="error" title={t('emptyTrashStopped')} description={t('purged') + progress} />
}

const trashPage = z.object({ items: recordRow.extend({ deletedAt: z.string() }).array() })
const pageSize = 50
const searchBatch = 200

export function Trash(props: Screen & { item: CatalogItem; admin: boolean }) {
  const { schema, dark, csrfToken, admin, item } = props
  const { t, action, problem, i18n } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const client = useQueryClient()
  const [offset, setOffset] = useState(0)
  const [query, setQuery] = useState('')
  const [target, confirm] = useState<PurgeTarget>()
  const path = 'records/' + schema.object
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const term = query.trim().toLocaleLowerCase(locale)
  // The trash endpoint only accepts pagination. Search starts at the most
  // recent deletion and reuses the loaded batches across changes to the text.
  const first = term ? 0 : offset
  const limit = term ? searchBatch : pageSize
  const page = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'trash', schema.object, first, limit], initialPageParam: first,
    queryFn: async ({ signal, pageParam }) => trashPage.parse(
      await request(path + '/trash?limit=' + limit + '&offset=' + pageParam, { method: 'GET' }, signal)).items,
    getNextPageParam: (rows, _, start) => rows.length === limit ? start + limit : undefined,
  })
  const title = schema.titleField && schema.fields[schema.titleField]
  const caption = useCallback((row: RecordRow) => title && display(title, row.values) || row.id, [title])
  const { rows, next } = useMemo(() => {
    if (!term) return { rows: page.data?.pages[0] ?? [], next: page.hasNextPage }
    // Concurrent deletions can shift offsets and repeat a row between pages.
    const records = new Map(page.data?.pages.flat().map(row => [row.id, row] as const))
    const matches = [...records.values()].filter(row => caption(row).toLocaleLowerCase(locale).includes(term))
    return { rows: matches.slice(offset, offset + pageSize), next: offset + pageSize < matches.length }
  }, [page.data, page.hasNextPage, term, caption, locale, offset])
  const permissions = useCapabilities(props, rows.map(r => r.id), true, rows.map(r => r.version))
  const grants = permissions.isError || page.isError ? undefined : permissions.data
  const canEmpty = admin && item.object === schema.object && item.actions.includes('purge')
  // Deletion and restoration shift every later offset, even when a job
  // stops after committing just one batch. Always read the first page again.
  const refresh = useCallback(() => {
    setOffset(0)
    void client.resetQueries({ queryKey: ['crm', 'trash', schema.object, 0] })
    void client.invalidateQueries({ queryKey: ['crm', 'trash-overview'] })
    if (item.serviceOnly) {
      for (const key of ['task-lists', 'task-workspace', 'task-catalog', 'planning', 'workspace-calendar']) {
        void client.invalidateQueries({ queryKey: ['crm', key] })
      }
    }
  }, [client, schema.object, item.serviceOnly])
  const purge = useMutation({
    ...quiet,
    mutationFn: async (target: PurgeTarget) => {
      const options = { method: 'POST', csrfToken, idempotencyKey: crypto.randomUUID() } as const
      if (target === 'all') return purgeReport.parse(await request(path + '/trash/empty', { ...options, body: { confirm: true } }))
      await request(path + '/trash/' + target.id + '/purge', { ...options, body: { version: target.version, confirm: true } })
    },
    onSettled: result => { if (!running(result)) refresh() },
  })
  const job = purge.data?.jobId
  const status = useQuery({
    ...quiet, queryKey: ['crm', 'trash-job', schema.object, job], enabled: !!job && running(purge.data),
    queryFn: async ({ signal }) => {
      const report = purgeReport.parse(await request(path + '/bulk/' + job, { method: 'GET' }, signal))
      if (report.jobId !== job) throw new RecordRequestError(409)
      return report
    },
    refetchInterval: query => query.state.status !== 'error' && running(query.state.data) ? 1000 : false,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
  })
  useEffect(() => {
    if (status.isError || status.data && !running(status.data)) refresh()
  }, [refresh, status.data, status.isError])
  const current = status.data ?? purge.data
  const busy = purge.isPending || running(current)
  const destructive = useMemo(() => ({ ...dialogSecondary(dark), variant: 'ghost' as const, tone: buttonTone(dark, 'red') }), [dark])
  const permanent = t('purge')
  const record = t('record')
  const deleted = t('deleted')
  const actions = t('recordActions')
  // Keep the correction form mounted across parent renders. The command needs a
  // visible column because the compact row menu only appears on focus or hover.
  const columns = useMemo<RecordColumns<RecordRow & { deletedAt: string }>>(() => [
    { id: 'record', header: record, enableSorting: false, accessorFn: caption },
    { id: 'deleted', header: deleted, enableSorting: false, cell: ({ row: { original } }) =>
      <time dateTime={original.deletedAt}>{new Date(original.deletedAt).toLocaleString(locale, { timeZone })}</time> },
    { id: 'actions', header: actions, enableSorting: false, cell: ({ row: { original } }) => {
      const allowed = grants?.find(r => r.id === original.id && r.version === original.version)?.actions
      return <fieldset disabled={busy} className="flex items-center gap-1">
        {allowed?.includes('restore') && <Lifecycle key={original.version} schema={schema} dark={dark} csrfToken={csrfToken}
          row={original} operation="restore" done={refresh} />}
        {canEmpty && allowed?.includes('purge') &&
          <ButtonControl label={permanent} appearance={destructive} onClick={() => confirm(original)} />}
      </fieldset>
    } },
  ], [record, caption, deleted, locale, timeZone, actions, grants, schema, dark, csrfToken, refresh, busy, permanent, canEmpty, destructive])
  const confirmedTarget = canEmpty && target && !page.isError && (target === 'all' ||
    grants?.some(r => r.id === target.id && r.version === target.version && r.actions.includes('purge')))
  return <section className="flex min-h-0 flex-1 flex-col shell-inset">
    <TrashToolbar dark={dark} value={query} onSearch={value => { setOffset(0); setQuery(value) }}>
      {canEmpty && <ButtonControl label={t('emptyTrash')} appearance={{ ...destructive, size: 'sm', fontSize: 'sm' }} disabled={busy || page.isError || !rows.length}
        onClick={() => confirm('all')} />}
    </TrashToolbar>
    <p className="my-2 text-sm text-muted">{t('retention')}</p>
    {target && confirmedTarget && <MessageDialog open dark={dark} tone="error" title={target === 'all' ? t('emptyTrash') : permanent}
      description={target === 'all' ? i18n._('crm.emptyTrashWarning', { object: item.pluralLabel || item.label || schema.object }) :
        i18n._('crm.purgeWarning', { record: caption(target) })}
      cancelLabel={t('cancel')} onClose={() => confirm(undefined)}
      confirm={{ label: t('confirm'), onClick: () => {
        if (busy) return
        confirm(undefined)
        purge.mutate(target)
      } }} />}
    {purge.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
    {purge.isError && <Alert dark={dark} tone="error" title={purge.error instanceof RecordRequestError &&
      purge.error.code === 'record_in_use' ? t('trashInUse') : problem(purge.error)} />}
    {status.isError ? <>
      <Alert dark={dark} tone="error" title={t('trashStatusError')} />
      <ButtonControl label={t('retry')} appearance={action} disabled={status.isFetching} onClick={() => void status.refetch()} />
    </> : current ? <PurgeProgress dark={dark} report={current} /> :
      purge.isSuccess && <Alert dark={dark} tone="success" title={t('purged')} />}
    {(page.isError || permissions.isError) && <Alert dark={dark} title={problem(page.error ?? permissions.error)} tone="error" />}
    <div className="min-h-0 overflow-auto">
      {page.data && <RecordTable data={rows} rowId={row => row.id} columns={columns} label={t('trash')}
        emptyLabel={!term ? t('empty') : page.hasNextPage ? t('trashPartial') : searchLabels(locale)('empty')} />}
    </div>
    <div className="flex shrink-0 flex-wrap items-center gap-1">
      <ButtonControl label={t('back')} appearance={{ ...action, size: 'md' }} disabled={busy || !offset} onClick={() => setOffset(offset - pageSize)} />
      <ButtonControl label={t('forward')} appearance={{ ...action, size: 'md' }} disabled={busy || !next} onClick={() => setOffset(offset + pageSize)} />
      {term && !next && page.hasNextPage && <ButtonControl label={t('searchMoreTrash')} appearance={dialogSecondary(dark)}
        disabled={busy || page.isFetching} onClick={() => void page.fetchNextPage()} />}
    </div>
  </section>
}
