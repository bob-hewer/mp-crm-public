import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { SettingsDialog } from '../ui/SettingsDialog'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { FieldSet } from '../ui/field-presentation'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry } from './BuilderFields'
import { Navigation, projectedText, useOperations, type OperationsProps } from './Operations'
import { quiet, useSubject } from './runtime'
import { objectKey } from './schema'

const events = ['create', 'update', 'delete', 'restore'] as const
const entry = z.object({
  eventId: z.int().positive(), object: objectKey, id: z.guid(), action: z.enum(events), at: z.string(),
  version: z.int().positive(), actorId: z.guid().optional(),
  before: z.record(z.string(), z.json()), after: z.record(z.string(), z.json()),
})
const page = z.object({ items: entry.array(), nextBefore: z.int().positive().optional() })
const initial = { object: '', recordId: '', actorId: '', action: 'all' }

export function Audit({ dark }: OperationsProps) {
  const { op, action, primary, t, date, i18n, problem } = useOperations(dark)
  const subject = useSubject()
  const [detail, open] = useState<z.infer<typeof entry>>()
  const [draft, set] = useState(initial)
  const [filter, apply] = useState(initial)
  const [pages, go] = useState<number[]>([])
  const objectError = draft.object && !objectKey.safeParse(draft.object).success
  const invalid = (value: string) => !!value && !z.guid().lowercase().safeParse(value).success
  const params = new URLSearchParams({ limit: '50' })
  if (filter.object) params.set('object', filter.object)
  if (filter.recordId) params.set('recordId', filter.recordId)
  if (filter.actorId) params.set('actorId', filter.actorId)
  if (filter.action !== 'all') params.set('action', filter.action)
  if (pages.length) params.set('before', String(pages.at(-1)))
  const query = useQuery({
    ...quiet, queryKey: ['crm', 'audit', subject, params.toString()],
    queryFn: async ({ signal }) => page.parse(await request('admin/audit?' + params, { method: 'GET' }, signal)),
  })
  const next = query.data?.nextBefore
  const blocked = query.isFetching || !!objectError || invalid(draft.recordId) || invalid(draft.actorId)
  function submit(value: typeof initial) {
    if (JSON.stringify(value) === JSON.stringify(filter) && !pages.length) void query.refetch()
    apply(value)
    go([])
  }
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="@container min-h-0 flex-1 overflow-auto p-3 sm:p-5" aria-label={op('audit')}>
      <div className="mx-auto grid max-w-7xl gap-3">
        <h1 className="text-xl font-semibold">{op('audit')}</h1>
        <form className="grid gap-2 @2xl:grid-cols-2 @6xl:grid-cols-4"
          onSubmit={event => { event.preventDefault(); if (!blocked) submit(draft) }}>
          <TextEntry dark={dark} label={op('object')} value={draft.object} required={false}
            issue={objectError ? op('invalidObject') : undefined} change={object => set({ ...draft, object: object.trim() })} />
          {(['recordId', 'actorId'] as const).map(key =>
            <TextEntry key={key} dark={dark} label={op(key === 'actorId' ? 'actor' : key)} value={draft[key]} required={false}
              issue={invalid(draft[key]) ? op('invalidId') : undefined} change={value => set({ ...draft, [key]: value.trim() })} />)}
          <Choice dark={dark} label={op('event')} items={['all', ...events]} value={draft.action}
            display={op} change={action => set({ ...draft, action })} />
          <div className="flex items-center gap-2">
            <ButtonControl type="submit" label={t('apply')} appearance={primary} disabled={blocked} />
            <ButtonControl type="button" label={t('clear')} appearance={action} onClick={() => { set(initial); submit(initial) }} />
          </div>
        </form>
        {query.isError ? <Alert dark={dark} tone="error" title={problem(query.error)} /> :
          query.isPending ? <ShellLoading>{t('loading')}</ShellLoading> :
          <RecordTable label={op('audit')} emptyLabel={op('noEvents')} data={query.data.items} rowId={row => String(row.eventId)}
            columns={[
              { id: 'time', header: op('time'), cell: ({ row }) => <time dateTime={row.original.at}>{date(row.original.at)}</time> },
              { id: 'event', header: op('event'), cell: ({ row }) => op(row.original.action) },
              { id: 'object', header: op('object'), cell: ({ row }) => row.original.object },
              { id: 'record', header: op('recordId'), cell: ({ row }) => <span className="font-mono text-xs">{row.original.id}</span> },
              { id: 'actor', header: op('actor'), cell: ({ row }) => <span className="font-mono text-xs">{row.original.actorId}</span> },
              { id: 'details', header: '', cell: ({ row }) =>
                <ButtonControl label={t('details')} appearance={action} onClick={() => open(row.original)} /> },
            ]} />}
        <Navigation dark={dark} busy={query.isFetching} previous={pages.length ? () => go(pages.slice(0, -1)) : undefined}
          next={next ? () => go([...pages, next]) : undefined} />
      </div>
      {detail && <SettingsDialog dark={dark} title={t('details')} onClose={() => open(undefined)}>
        <div className="grid min-w-0 gap-2 sm:grid-cols-2">
          <CrmValue fieldType="text" widthUnits="full" label={op('eventId')} value={String(detail.eventId)} />
          <CrmValue fieldType="text" widthUnits="full" label={op('event')} value={op(detail.action)} />
          <CrmValue fieldType="text" widthUnits="full" label={op('object')} value={detail.object} />
          <CrmValue fieldType="datetime" widthUnits="full" label={op('time')}
            value={<time dateTime={detail.at}>{date(detail.at)}</time>} />
          <CrmValue fieldType="text" widthUnits="full" label={op('recordId')} value={detail.id} />
          <CrmValue fieldType="integer" widthUnits="full" label={op('version')} value={String(detail.version)} />
          {detail.actorId && <CrmValue fieldType="text" widthUnits="full" label={op('actor')} value={detail.actorId} />}
        </div>
        <RecordTable label={op('changes')} emptyLabel={t('noFields')} rowId={row => row.key}
          data={Array.from(new Set([...Object.keys(detail.before), ...Object.keys(detail.after)]), key => ({
            key, before: projectedText(Object.hasOwn(detail.before, key) ? detail.before[key] : undefined, i18n),
            after: projectedText(Object.hasOwn(detail.after, key) ? detail.after[key] : undefined, i18n),
          }))}
          columns={[
            { id: 'key', header: t('field'), cell: ({ row }) => row.original.key },
            { id: 'before', header: op('before'), cell: ({ row }) =>
              <span className="block min-w-28 whitespace-pre-wrap wrap-anywhere">{row.original.before}</span> },
            { id: 'after', header: op('after'), cell: ({ row }) =>
              <span className="block min-w-28 whitespace-pre-wrap wrap-anywhere">{row.original.after}</span> },
          ]} />
      </SettingsDialog>}
    </section>
  </FieldSet>
}
