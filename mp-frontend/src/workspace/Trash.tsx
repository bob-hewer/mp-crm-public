import { RowActionMenu } from '../ui/ActionMenu'
import { IconRestore, IconTrash } from '@tabler/icons-react'
import { RetireCard } from './card-navigation'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { z } from 'zod'
import { refreshLiveRecords } from '../record-live'
import { RecordRequestError, request, type RecordRow, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { Modal } from '../ui/Modal'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { FieldSet } from '../ui/field-presentation'
import { RecordTable, type RecordColumns } from '../ui/records/RecordTable'
import { tablePageSize } from '../ui/records/TablePagination'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { searchLabels } from '../ui/shell/search-data'
import { RecordInput } from './RecordInput'
import { TrashToolbar } from './TrashToolbar'
import { useTrashPage } from './useTrashPage'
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
  const retire = useContext(RetireCard)
  const path = 'records/' + schema.object + '/' + row.id
  const cancellation = operation !== 'restore' && schema.object === 'Task' && row.workflowTask
  const client = useQueryClient()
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
    mutationFn: async (_retire: typeof retire) => {
      const { body, key: idempotencyKey } = preview.data!
      if (cancellation) return request('workflow-tasks/' + row.id + '/cancel', {
        method: 'POST', csrfToken, body: { confirm: true, version: body.version },
      })
      if (operation === 'delete') return request(path + '?version=' + body.version, { method: 'DELETE', csrfToken, idempotencyKey })
      return request(operation === 'restore' ? 'records/' + schema.object + '/trash/' + row.id + '/restore' : path + '/archive',
        { method: 'POST', csrfToken, idempotencyKey, body })
    },
    onError(error) { preview.reset(); repair(error) },
    onSuccess(_, retireAtSubmission) {
      reset()
      refreshLiveRecords({ object: schema.object, csrfToken })
      if (cancellation) {
        for (const key of ['workflowAssignments', 'task-workspace', 'tasks', 'trash-overview']) {
          void client.invalidateQueries({ queryKey: ['crm', key] })
        }
      }
      if (operation !== 'restore') retireAtSubmission(schema.object, row.id, true)
      done()
    },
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
  // Both delete and archive move the record to the trash.
  const restoring = operation === 'restore'
  return <>
    {onDismiss
      ? preview.isPending && <ShellLoading>{t('loading')}</ShellLoading>
      : trigger ? trigger(start, pending)
        : <ButtonControl label={t(operation)} appearance={restoring ? { ...action, size: 'md' } : { ...action, tone: 'danger' }}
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
    {preview.data && <MessageDialog open dark={dark} tone={restoring ? 'warning' : 'error'} title={t(operation)}
      busy={submit.isPending} icon={restoring ? undefined : IconTrash}
      description={(cancellation ? i18n._('tasks.cancelRunWarning') + ' ' : '') + t('affected') + ' · ' + preview.data.total + ' (' + Object.entries(preview.data.counts).map(pair => pair.join('\u00a0×\u00a0')).join(', ') + ')'}
      confirm={{ label: cancellation ? i18n._('tasks.cancelRun') : t('confirm'), disabled: !!cancellation && (!cancellation.canCancel || operation !== 'delete'), onClick: () => { if (!submit.isPending) submit.mutate(retire) } }}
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

const searchBatch = 200

export function Trash(props: Screen & { item: CatalogItem; admin: boolean }) {
  const { schema, dark, csrfToken, admin, item } = props
  const { t, action, problem, i18n } = useLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const client = useQueryClient()
  const [offset, setOffset] = useState(0)
  const [pageSize, setPageSize] = useState<number>(tablePageSize)
  const [query, setQuery] = useState('')
  const [target, confirm] = useState<PurgeTarget>()
  const path = 'records/' + schema.object
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const term = query.trim().toLocaleLowerCase(locale)
  // The trash endpoint only accepts pagination. Search starts at the most
  // recent deletion and reuses the loaded batches across changes to the text.
  const first = term ? 0 : offset
  const limit = term ? searchBatch : pageSize
  const page = useTrashPage(schema.object, first, limit)
  const title = schema.titleField && schema.fields[schema.titleField]
  const caption = useCallback((row: RecordRow) => title && display(title, row.values) || row.id, [title])
  const { rows, next, reachable } = useMemo(() => {
    if (!term) {
      const rows = page.data?.pages[0] ?? []
      // A 200-row page can share a cached query with a multi-batch search.
      // Only its first batch belongs to the current page.
      return { rows, next: rows.length === pageSize, reachable: offset + rows.length }
    }
    // Concurrent deletions can shift offsets and repeat a row between pages.
    const records = new Map(page.data?.pages.flat().map(row => [row.id, row] as const))
    const matches = [...records.values()].filter(row => caption(row).toLocaleLowerCase(locale).includes(term))
    return { rows: matches.slice(offset, offset + pageSize), next: offset + pageSize < matches.length, reachable: matches.length }
  }, [page.data, term, caption, locale, offset, pageSize])
  const complete = page.isSuccess && (term ? !page.hasNextPage : !next) && (!offset || rows.length > 0)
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
  const destructive = useMemo(() => ({ ...dialogSecondary(dark), variant: 'ghost' as const, tone: 'danger' as const }), [dark])
  const permanent = t('purge')
  const record = t('record')
  const deleted = t('deleted')
  const actions = t('recordActions')
  const [restoring, restore] = useState<RecordRow>()
  const columns = useMemo<RecordColumns<RecordRow & { deletedAt: string }>>(() => [
    { id: 'record', header: record, enableSorting: false, accessorFn: caption },
    { id: 'deleted', header: deleted, enableSorting: false, cell: ({ row: { original } }) =>
      <time dateTime={original.deletedAt}>{new Date(original.deletedAt).toLocaleString(locale, { timeZone })}</time> },
  ], [record, caption, deleted, locale, timeZone])
  const confirmedTarget = canEmpty && target && !page.isError && (target === 'all' ||
    grants?.some(r => r.id === target.id && r.version === target.version && r.actions.includes('purge')))
  return <section className="flex min-h-0 flex-1 flex-col shell-inset">
    <TrashToolbar dark={dark} value={query} onSearch={value => { setOffset(0); setQuery(value) }}>
      {canEmpty && <ButtonControl label={t('emptyTrash')} appearance={{ ...destructive, size: 'sm', fontSize: 'sm' }} disabled={busy || page.isError || !rows.length}
        onClick={() => confirm('all')} />}
    </TrashToolbar>
    {target && confirmedTarget && <MessageDialog open dark={dark} tone="error" icon={IconTrash} title={target === 'all' ? t('emptyTrash') : permanent}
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
    {restoring && <Lifecycle schema={schema} dark={dark} csrfToken={csrfToken} row={restoring} operation="restore"
      onDismiss={() => restore(undefined)} done={() => { restore(undefined); refresh() }} />}
    <RecordTable data={rows} rowId={row => row.id} columns={columns} label={t('trash')}
      rowActions={{ label: actions, floating: true, render: row => {
        const allowed = grants?.find(r => r.id === row.id && r.version === row.version)?.actions
        const items = []
        if (allowed?.includes('restore')) items.push({ id: 'restore', label: t('restore'), icon: <IconRestore />, onClick: () => restore(row) })
        if (canEmpty && allowed?.includes('purge')) items.push({
          id: 'purge', label: permanent, icon: <IconTrash />, tone: 'danger' as const, onClick: () => confirm(row),
        })
        return items.length ? <RowActionMenu label={actions + ' · ' + caption(row)} items={items} disabled={busy || !!restoring} /> : null
      } }}
      busy={busy || page.isFetching} foreground={page.isPending}
      emptyLabel={!page.data ? '' : !term ? t('empty') : page.hasNextPage ? t('trashPartial') : searchLabels(locale)('empty')}
      pagination={{ dark, locale, criteria: term, size: pageSize, onSizeChange: size => { setPageSize(size); setOffset(0) },
        page: {
          offset, go: setOffset, reachable,
          total: complete ? reachable : undefined,
          previous: offset ? () => setOffset(offset - pageSize) : undefined,
          next: next ? () => setOffset(offset + pageSize) : undefined,
        } }} />
    {term && !next && page.hasNextPage && <ButtonControl label={t('searchMoreTrash')} appearance={dialogSecondary(dark)}
      className="shrink-0 self-start" disabled={busy || page.isFetching} onClick={() => void page.fetchNextPage()} />}
  </section>
}
