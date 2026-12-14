import { Button } from '@base-ui/react/button'
import { useInfiniteQuery, useMutation, useQueries, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { RecordRequestError, request, type RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { FieldSet } from '../ui/field-presentation'
import { Modal } from '../ui/Modal'
import { RecordBoard } from '../ui/records/RecordBoard'
import { RecordCard } from '../ui/records/RecordCard'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice } from './BuilderFields'
import {
  boardFields, chart, details, dimensions, lanes, moveCard, readBoard, titleKey,
  type BoardRequest, type Criteria, type Group,
} from './board-model'
import { paint } from './pipeline'
import { usePresentationUpdates } from './presentation'
import { quiet, type Screen, useLabels } from './runtime'
import { display, label, options, type Schema } from './schema'

type Props = Screen & { open: (id: string) => void; criteria: Criteria }

function useBoardLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui, action: { ...ui.action, size: 'md' } as const,
    b: (key: string) => ui.i18n._('board.' + key),
  }
}

export function canBoard(schema: Schema) {
  return boardFields(schema).length > 0
}

export function Board(props: Props) {
  const { dark, schema } = props
  const { i18n, b, t } = useBoardLabels(dark)
  const fields = boardFields(schema)
  const [picked, choose] = useState(fields[0])
  const groupBy = fields.includes(picked) ? picked : fields[0]
  if (!groupBy) return <p className="m-auto">{t('noFields')}</p>
  return <FieldSet usage="admin" locale={i18n.locale}>
    <div className="min-w-0 max-w-sm p-3">
      <Choice dark={dark} label={b('group')} items={fields} display={key => label(key, schema.fields[key])}
        value={groupBy} change={choose} />
    </div>
    <Columns {...props} key={JSON.stringify([schema.object, schema.revision, groupBy, props.criteria])} groupBy={groupBy} />
  </FieldSet>
}

function LoadError({ error, dark, reload }: { error: unknown; dark: boolean; reload: () => void }) {
  const { t, b, action, problem } = useBoardLabels(dark)
  return <div className="flex flex-wrap items-center gap-2">
    <Alert dark={dark} tone="error" title={error instanceof RecordRequestError && error.status === 413 ? b('narrow') : problem(error)} />
    <ButtonControl label={t('reload')} appearance={action} onClick={reload} />
  </div>
}

function Columns(props: Props & { groupBy: string }) {
  const { schema, groupBy, open, dark, csrfToken, criteria } = props
  const { b, t, action } = useBoardLabels(dark)
  const field = schema.fields[groupBy]
  const groups = lanes(field, b)
  const title = titleKey(schema)
  const included = [title, groupBy, 'updatedAt', 'createdBy'].filter((key): key is string => !!key && !!schema.fields[key])
  const base: BoardRequest = {
    object: schema.object, groupBy,
    query: { ...criteria, fields: [...new Set(included)], includeAvatar: false, limit: Math.min(20, Math.floor(200 / groups.length)) },
  }
  const queryKey = ['crm', 'kanban', schema.revision, base]
  const result = useQuery({
    ...quiet, queryKey,
    queryFn: ({ signal }) => readBoard(props, base, groups.map(({ value }) => ({ value })), signal),
  })
  const current = result.data
  const [more, append] = useState<{ index: number; cursor: string }[]>([])
  // A continuation is valid for one column and its exact original selection.
  // Never join through a missing cursor or across policy revisions.
  const pages = useQueries({ queries: more.map(({ index, cursor }) => ({
    ...quiet, enabled: !!current, queryKey: [...queryKey, current?.scope, index, cursor],
    queryFn: ({ signal }: { signal: AbortSignal }) => readBoard(props, base, [{ value: groups[index].value, cursor }], signal),
  })) })
  const reload = () => {
    void result.refetch()
    for (const page of pages) void page.refetch()
  }
  usePresentationUpdates(current?.scope, csrfToken, reload)
  const move = useMutation({
    ...quiet,
    mutationFn: ({ row, index }: { row: RecordRow; index: number }) => {
      if (!groups[index].active) throw new RecordRequestError(403)
      return moveCard(props, row, groupBy, groups[index].value)
    },
    onSettled: reload,
  })
  if (result.isError) return <LoadError error={result.error} dark={dark} reload={reload} />
  if (!current) return <p role="status">{t('loading')}</p>
  const columns = groups.map((group, index) => {
    const first = current.columns[index]
    const records = [...first.items]
    let cursor = first.nextCursor
    let error: unknown
    let pending = false
    for (const [position, request] of more.entries()) {
      if (request.index !== index || request.cursor !== cursor) continue
      const next = pages[position]
      if (next.isError) { error = next.error; break }
      if (!next.data) { pending = true; break }
      if (next.data.scope.acl !== current.scope.acl) { error = new RecordRequestError(409); break }
      const column = next.data.columns[0]
      records.push(...column.items)
      cursor = column.nextCursor
    }
    const next = cursor
    return {
      id: 'column-' + index, label: group.label, total: first.total, records,
      heading: <span className="rounded-md px-1.5 py-0.5 font-semibold wrap-anywhere" style={paint(group.color)}>{group.label}</span>,
      footer: error ? <LoadError error={error} dark={dark} reload={() => { append([]); reload() }} /> :
        next ? <ButtonControl appearance={action} className="mt-2 w-full" label={b('more')} disabled={pending}
          onClick={() => append([...more, { index, cursor: next }])} /> : null,
    }
  })
  const name = (row: RecordRow) => title && display(schema.fields[title], row.values) || row.id
  return <>
    {move.isError && <div className="flex flex-wrap items-center gap-2 px-3">
      <Alert dark={dark} tone="error" title={b('moveFailed')} />
      {move.variables && <ButtonControl appearance={action} label={b('open')} onClick={() => open(move.variables.row.id)} />}
    </div>}
    <div className="min-h-0 flex-1 overflow-auto p-3 pt-0">
      <RecordBoard<RecordRow> columns={columns} label={b('board')} emptyLabel={t('empty')}
        moveLabel={row => t('move') + ' · ' + name(row)} rowId={row => row.id}
        onMove={(row, column) => {
          if (move.isPending || column.records.some(item => item.id === row.id)) return
          move.mutate({ row, index: columns.findIndex(item => item.id === column.id) })
        }}>
        {row => <RecordCard title={name(row)} onOpen={() => open(row.id)}
          reference={row.id.slice(0, 8)} subtitle={schema.fields.createdBy && display(schema.fields.createdBy, row.values)}
          summary={display(field, row.values)}
          footer={schema.fields.updatedAt && display(schema.fields.updatedAt, row.values)} />}
      </RecordBoard>
    </div>
  </>
}

function measuresFor(schema: Schema) {
  return Object.entries(schema.fields).flatMap(([key, field]) => {
    if (field.multiple || field.type === 'currency' && !field.settings?.currency) return []
    const value = field.attributes.find(attr => attr.role === 'value' && ['integer', 'decimal'].includes(attr.kind) && attr.operators?.length)
    return value ? [{ key: value.key, label: label(key, field) }] : []
  })
}

export function Analytics(props: Props) {
  const { dark, schema } = props
  const { i18n, b } = useBoardLabels(dark)
  const fields = dimensions(schema)
  const measures = measuresFor(schema)
  const [by, setGroup] = useState(boardFields(schema)[0] ?? '$all')
  const [measure, setMeasure] = useState('$count')
  return <FieldSet usage="admin" locale={i18n.locale}>
    <section className="min-h-0 flex-1 space-y-4 overflow-auto p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <Choice dark={dark} label={b('group')} items={['$all', ...fields]} value={by} change={setGroup}
          display={key => key === '$all' ? b('all') : label(key, schema.fields[key])} />
        <Choice dark={dark} label={b('measure')} items={['$count', ...measures.map(item => item.key)]}
          display={key => measures.find(item => item.key === key)?.label ?? b('count')} value={measure} change={setMeasure} />
      </div>
      <Chart {...props} key={JSON.stringify([schema.object, schema.revision, props.criteria, by, measure])}
        by={by === '$all' ? undefined : by} measure={measure === '$count' ? undefined : measure} />
    </section>
  </FieldSet>
}

function Chart(props: Props & { by?: string; measure?: string }) {
  const { criteria, dark, schema, csrfToken, by, measure } = props
  const { b, t } = useBoardLabels(dark)
  const [detail, show] = useState<Group>()
  const body = {
    object: schema.object, query: criteria, kind: by ? 'chart' : 'metric', groupBy: by ? [by] : undefined,
    measures: [{ op: 'count' }, ...(measure ? [{ op: 'sum', field: measure }, { op: 'avg', field: measure }] : [])],
  }
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'analytics', schema.revision, body],
    queryFn: async ({ signal }) => {
      const data = chart.parse(await request('presentation/analytics', { method: 'POST', csrfToken, body }, signal))
      if (data.scope.revision !== schema.revision) throw new RecordRequestError(409)
      return data
    },
  })
  const reload = () => void result.refetch()
  usePresentationUpdates(result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError error={result.error} dark={dark} reload={reload} />
  if (!result.data) return <p role="status">{t('loading')}</p>
  const groups = result.data.groups
  const max = Math.max(1, ...groups.map(group => Number(group.values[0])))
  const choices = by && options(schema.fields[by])
  function caption(group: Group) {
    if (!by) return b('all')
    const key = group.keys[0]
    if (key === null) return b('emptyValue')
    if (typeof key === 'boolean') return b(key ? 'yes' : 'no')
    return choices && choices.find(choice => choice.key === key)?.label || String(key)
  }
  return <div className="grid gap-2 rounded-lg border border-divider bg-surface p-3">
    <h2 className="font-semibold">{b('count')}</h2>
    {!groups.length && <p>{t('empty')}</p>}
    {groups.map(group => <Button key={JSON.stringify(group.keys)} type="button" onClick={() => show(group)}
      className="grid cursor-pointer gap-2 rounded-md p-2 text-start hover:bg-elevated focus-visible:outline-accent">
      <span className="flex flex-wrap items-baseline gap-2">
        <span className="me-auto font-medium wrap-anywhere">{caption(group)}</span>
        {measure && <span className="text-sm text-muted tabular-nums">{b('sum')} {group.values[1] ?? '—'} · {b('avg')} {group.values[2] ?? '—'}</span>}
        <strong className="text-lg tabular-nums">{group.values[0]}</strong>
      </span>
      <span className="h-2 overflow-hidden rounded bg-elevated" aria-hidden>
        <span className="block h-full rounded bg-record-selection" style={{ width: Number(group.values[0]) / max * 100 + '%' }} />
      </span>
    </Button>)}
    {detail && <Drilldown {...props} group={detail} title={caption(detail)} close={() => show(undefined)} />}
  </div>
}

function Drilldown({ schema, open, csrfToken, dark, group, title, close }: Props & {
  group: Group; title: string; close: () => void
}) {
  const { b, t, action } = useBoardLabels(dark)
  const key = titleKey(schema)
  const query = { ...group.drilldown, fields: key ? [key] : [], includeAvatar: false, limit: 50 }
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'analytics', schema.object, schema.revision, query], initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => {
      const body = { kind: 'records', object: schema.object, query: { ...query, cursor: pageParam || undefined } }
      const data = details.parse(await request('presentation/analytics', { method: 'POST', csrfToken, body }, signal))
      if (data.scope.revision !== schema.revision) throw new RecordRequestError(409)
      return data
    },
    getNextPageParam: page => page.records.nextCursor || undefined,
  })
  const reload = () => void result.refetch()
  usePresentationUpdates(result.data?.pages[0]?.scope, csrfToken, reload)
  return <Modal title={title} open onClose={close}>
    <section className="grid max-h-[75dvh] w-xl max-w-full gap-3 overflow-auto p-3">
      <h2 className="font-semibold">{title}</h2>
      {result.isError ? <LoadError dark={dark} error={result.error} reload={reload} /> :
        !result.data ? <p role="status">{t('loading')}</p> :
          <RecordTable<RecordRow> label={title} emptyLabel={t('empty')} data={result.data.pages.flatMap(p => p.records.items)}
            rowId={row => row.id} onRowOpen={row => { close(); open(row.id) }}
            columns={[{ id: 'title', header: key ? label(key, schema.fields[key]) : t('record'),
              accessorFn: row => key && display(schema.fields[key], row.values) || row.id }]} />}
      <footer className="flex justify-end gap-2">
        {result.hasNextPage && <ButtonControl appearance={action} label={b('more')} disabled={result.isFetching}
          onClick={() => void result.fetchNextPage()} />}
        <ButtonControl appearance={action} label={t('close')} onClick={close} />
      </footer>
    </section>
  </Modal>
}
