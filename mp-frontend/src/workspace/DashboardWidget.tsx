import { Button } from '@base-ui/react/button'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { Component, useContext, useState, type ReactNode } from 'react'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable, RecordTitleLink } from '../ui/records/RecordTable'
import { compactPageSize } from '../ui/records/TablePagination'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { activity, dataset, pipelineGroups, quantity, scopedGroups, titleKey, type Criteria, type Group } from './board-model'
import { Drilldown, LoadError, useBoardLabels, useDatasetRecords, useGroups } from './Boards'
import { DashboardChart } from './DashboardChart'
import { SummaryTable, useMeasureFormat } from './DashboardSummary'
import { useDatasetPages, useDatasetUpdates } from './DatasetSubscriptions'
import { isChart, metricPipeline, qualifyPipeline, summaryRequest, validSummary, type Summary } from './dashboard-model'
import type { WidgetSource } from './dashboard-source'
import { useFieldDisplay } from './field-display'
import { displayValues } from './display-path'
import { useRelatedFields } from './useRelationColumns'
import { PreferencesContext } from './preferences'
import { quiet, type Screen } from './runtime'
import { displayKeys, label, listFields } from './schema'

type Props = Screen & { recordId?: string; widget: WidgetSource; criteria: Criteria; open: (id: string) => void }

class WidgetBoundary extends Component<{ dark: boolean; children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    return this.state.failed
      ? <LoadError error={undefined} dark={this.props.dark} reload={() => this.setState({ failed: false })} />
      : this.props.children
  }
}

export function DashboardWidget(props: Props) {
  const { criteria, schema, dark } = props
  const widget = props.widget.pipelineMetric
    ? { ...props.widget, pipelineMetric: qualifyPipeline(schema, props.widget.pipelineMetric) } : props.widget
  const { b } = useBoardLabels(dark)
  const { id, kind, object, group, op, field, fields, unit } = widget
  const rows = kind === 'table' || kind === 'list'
  const chart = isChart(kind)
  const summary = kind === 'summary' ? widget.summary : op && (!chart || group) ? {
    groupBy: chart && group ? [group] : [],
    measures: [{ op, field: op === 'count' ? undefined : field, unit }],
  } : undefined
  // A removed source must never silently become an unfiltered count.
  if (object !== schema.object || (!rows && kind !== 'activity' && (widget.pipelineMetric
    ? !metricPipeline(schema, widget.pipelineMetric)
    : !summary || !validSummary(schema, summary, chart)))) {
    return <Alert tone="warning" dark={dark} title={b('invalidSource')} />
  }
  return <WidgetBoundary dark={dark} key={JSON.stringify([id, schema.revision, object, kind, summary, fields, criteria, widget.pipelineMetric, props.recordId])}>
    {rows ? <Rows {...props} /> : kind === 'activity' ? <Activity {...props} /> :
      widget.pipelineMetric || props.recordId ? <ScopedAggregate {...props} widget={widget} summary={summary} /> :
      summary && <Aggregate {...props} summary={summary} />}
  </WidgetBoundary>
}

function MetricValue({ widget, value, caption, open }: {
  widget: WidgetSource; value: ReactNode; caption: string; open?: () => void
}) {
  const align = widget.alignment === 'left' ? 'items-stretch text-left' :
    widget.alignment === 'right' ? 'items-stretch text-right' : 'items-center text-center'
  const frame = `flex h-full flex-col justify-center gap-1 p-2 wrap-anywhere ${align}`
  const content = <>
    <strong className="text-3xl tabular-nums" style={{ color: widget.textColor }}>{value}</strong>
    <span className="text-sm text-muted">{caption}</span>
  </>
  return open ? <Button type="button" className={`${frame} w-full cursor-pointer rounded-md hover:bg-elevated focus-visible:outline-accent`}
    onClick={open}>{content}</Button> : <div className={frame}>{content}</div>
}

// A chart of historic events has no equivalent current-state filter. The
// record being inspected is already open for a single-record widget.
function ScopedAggregate(props: Props & { summary?: Summary }) {
  const { widget, criteria, dark, schema, csrfToken, recordId, summary } = props
  const { i18n, t, b } = useBoardLabels(dark)
  const { pipelineMetric: metric, kind, title } = widget
  const format = useMeasureFormat(schema, dark)
  const dimensions = summary?.groupBy ?? []
  const by = metric ? isChart(kind) ? metric.field : undefined : dimensions[0]
  const body = {
    kind: by ? 'chart' : 'metric', query: criteria, recordId,
    ...(metric ? { pipelineMetric: metric } : {
      groupBy: dimensions.length ? dimensions : undefined, measures: summary && summaryRequest(summary),
    }),
  }
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'analytics', schema.object, schema.revision, body],
    queryFn: ({ signal }) => metric ? dataset(props, pipelineGroups, body, signal) : dataset(props, scopedGroups, body, signal),
  })
  const reload = () => void result.refetch({ cancelRefetch: false })
  useDatasetUpdates(result.isError ? undefined : result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError dark={dark} error={result.error} reload={reload} />
  if (!result.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const data = result.data
  const { groups } = data
  if (groups.some(group => group.keys.length !== (metric ? Number(!!by) : dimensions.length) ||
    group.values.length !== (summary?.measures.length ?? 1))) {
    return <LoadError dark={dark} error={undefined} reload={reload} />
  }
  if ('historyAvailable' in data && !data.historyAvailable) return <p role="status">{i18n._('dashboard.noHistory')}</p>
  const warning = 'historyComplete' in data && !data.historyComplete &&
    <Alert dark={dark} tone="warning" title={i18n._('dashboard.partialHistory')} />
  if (!groups.length) return <>{warning}<p role="status">{t('empty')}</p></>
  const unit = metric && metric.operation !== 'transition_count' ? i18n._('dashboard.seconds') : undefined
  const measure = summary && format(summary.measures[0])
  const caption = metric ? i18n._('dashboard.' + metric.operation) : measure?.title ?? ''
  const raw = groups[0].values[0]
  return <>
    {warning}
    {kind === 'summary' && summary ? <SummaryTable compact schema={schema} dark={dark} title={title} groups={groups} summary={summary} /> :
      by ? <DashboardChart widget={metric ? { ...widget, unit } : widget} field={schema.fields[by]}
        groups={groups} dark={dark} measure={caption} /> :
      <MetricValue widget={widget} value={measure ? measure.value(raw) : quantity(raw, unit, i18n.locale, b('emptyValue'))} caption={caption} />}
  </>
}

function Aggregate(props: Props & { summary: Summary }) {
  const { summary, criteria, dark, csrfToken } = props
  const { t } = useBoardLabels(dark)
  const result = useGroups(props, criteria, summary.groupBy, summaryRequest(summary))
  const reload = () => void result.refetch({ cancelRefetch: false })
  useDatasetUpdates(result.isError ? undefined : result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError dark={dark} error={result.error} reload={reload} />
  if (!result.data) return <ShellLoading>{t('loading')}</ShellLoading>
  const { groups } = result.data
  if (groups.some(group => group.keys.length !== summary.groupBy.length || group.values.length !== summary.measures.length)) {
    return <LoadError dark={dark} error={undefined} reload={reload} />
  }
  if (!groups.length) return <p role="status" className="text-muted">{t('empty')}</p>
  return <AggregateView {...props} key={result.data.scope.acl} groups={groups} />
}

function AggregateView(props: Props & { summary: Summary; groups: Group[] }) {
  const { widget, dark, schema, summary, groups } = props
  const [by] = summary.groupBy
  const { title } = widget
  const [detail, show] = useState<{ group: Group; title: string }>()
  const format = useMeasureFormat(schema, dark)
  const measure = format(summary.measures[0])
  const [metric] = groups
  const select = (group: Group, title: string) => show({ group, title })
  return <>
    {widget.kind === 'summary' ? <SummaryTable compact schema={schema} dark={dark} title={title} groups={groups} summary={summary} select={select} /> :
      by ? <DashboardChart widget={widget} field={schema.fields[by]} groups={groups} dark={dark} measure={measure.title} select={select} /> :
      <MetricValue widget={widget} value={measure.value(metric.values[0])} caption={measure.title} open={() => show({ group: metric, title })} />}
    {detail && <Drilldown {...props} {...detail} close={() => show(undefined)} />}
  </>
}

function Rows(props: Props) {
  const { dark, widget, schema } = props
  const { b, t } = useBoardLabels(dark)
  const related = useRelatedFields(schema, widget.fields ?? [])
  if (related.loading) return <ShellLoading>{t('loading')}</ShellLoading>
  if (related.failed) return <Alert tone="warning" dark={dark} title={t('relationColumnsUnavailable')} onClick={related.retry} />
  const available = new Set(listFields(related.schema))
  const fields = widget.fields && displayKeys(related.schema, widget.fields)
  if (fields?.some(key => !available.has(key))) {
    return <Alert tone="warning" dark={dark} title={b('invalidSource')} />
  }
  return <RecordRows {...props} widget={{ ...widget, fields }} schema={related.schema} />
}

function RecordRows(props: Props) {
  const { dark, widget, criteria, csrfToken, schema, open } = props
  const { t, b, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const fallback = titleKey(schema)
  const fields = widget.fields?.length ? Array.from(new Set(widget.fields)) : fallback ? [fallback] : []
  const [requestedSize, requestSize] = useState<number>(compactPageSize)
  const [{ size, start }, setPage] = useState({ size: requestedSize, start: 0 })
  const table = widget.kind === 'table'
  const result = useDatasetRecords(props, criteria, fields, props.recordId, table ? requestedSize : undefined)
  const { reload, error } = useDatasetPages(result, csrfToken)
  const pages = result.data?.pages
  if (error) return <LoadError dark={dark} error={error} reload={reload} />
  if (!pages) return <ShellLoading>{t('loading')}</ShellLoading>
  const rows = pages.flatMap(page => page.records.items)
  const value = (row: RecordRow, key: string) => {
    const field = schema.fields[key]
    return row.ruleStates?.[key]?.visible === false ? '' :
      display(field, displayValues(row, key, field), key) || (table && key === fallback ? row.id : '')
  }
  if (table) {
    if (!result.isPlaceholderData && size !== requestedSize) setPage({ size: requestedSize, start: 0 })
    // The analytics API issues cursors, so only cached pages and the next
    // cursor can be selected without downloading intervening data.
    const offset = start < rows.length ? start : Math.max(0, Math.ceil(rows.length / size) - 1) * size
    const end = Math.min(rows.length, offset + size - offset % size)
    const go = (start: number) => {
      if (start < rows.length) setPage({ size, start })
      else if (result.hasNextPage) void result.fetchNextPage().then(next => {
        if (next.isSuccess && next.data.pages.at(-1)?.records.items.length) setPage({ size, start })
      })
    }
    return <RecordTable<RecordRow> data={rows.slice(offset, end)} label={widget.title} emptyLabel={t('empty')} rowId={row => row.id}
      busy={result.isFetchingNextPage || result.isPlaceholderData}
      renderCell={(row, field, content) => field === fallback && row.ruleStates?.[field]?.visible !== false
        ? <RecordTitleLink href={'/crm/' + schema.object + '/record/' + row.id} onOpen={() => open(row.id)}>{content}</RecordTitleLink>
        : content}
      pagination={{ dark, compact: true, size, onSizeChange: requestSize, page: {
        offset, total: pages[0].records.total ?? rows.length, reachable: rows.length + Number(result.hasNextPage), go,
        previous: offset ? () => go(Math.floor((offset - 1) / size) * size) : undefined,
        next: end < rows.length || result.hasNextPage ? () => go(end) : undefined,
      } }}
      columns={fields.map(field => ({
        id: field, header: label(field, schema.fields[field]), accessorFn: (row: RecordRow) => value(row, field), enableSorting: false,
      }))} />
  }
  return <div className="grid min-w-0 grid-cols-1 justify-items-start gap-2 text-sm">
    <RecordList readOnly onRowOpen={row => open(row.id)} label={widget.title} emptyLabel={t('empty')} data={rows} rowId={row => row.id}>
      {row => <RecordLine title={fields.length && value(row, fields[0]) || row.id} layout="twoLines"
        reference={row.id.slice(0, 8)} detail={fields.slice(1).map(field => value(row, field)).filter(Boolean).join(' · ')}
        status={null} amount={null} date={null} person={null} onOpen={() => open(row.id)} />}
    </RecordList>
    {result.hasNextPage && <ButtonControl label={b('more')} appearance={action}
      disabled={result.isFetching} onClick={() => void result.fetchNextPage()} />}
  </div>
}

const events = { create: 'created', update: 'changed', delete: 'deleted', restore: 'restored' }

function Activity(props: Props) {
  const { dark, schema, csrfToken, criteria, open, widget } = props
  const { t, b, i18n, action } = useBoardLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const query = { ...criteria, limit: 50 }
  const result = useInfiniteQuery({
    ...quiet, queryKey: ['crm', 'analytics', schema.object, schema.revision, 'activity', query, props.recordId], initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => dataset(props, activity, { kind: 'activity', recordId: props.recordId, query, before: pageParam || undefined }, signal),
    getNextPageParam: page => page.activity.nextBefore,
  })
  const { reload, error } = useDatasetPages(result, csrfToken)
  const pages = result.data?.pages
  if (error) return <LoadError dark={dark} error={error} reload={reload} />
  if (!pages) return <ShellLoading>{t('loading')}</ShellLoading>
  const entries = pages.flatMap(page => page.activity.items)
  return <>
    <RecordList readOnly onRowOpen={row => open(row.id)} label={widget.title} emptyLabel={t('empty')} data={entries} rowId={item => String(item.eventId)}>
      {item => <RecordLine title={t(events[item.action])} layout="twoLines" detail={item.id.slice(0, 8)}
        reference={null} status={null} amount={null} person={null} onOpen={() => open(item.id)}
        date={<time dateTime={item.at}>
          {new Date(item.at).toLocaleString(i18n.locale, { timeZone, dateStyle: 'short', timeStyle: 'short' })}
        </time>} />}
    </RecordList>
    {result.hasNextPage && <ButtonControl label={b('more')} appearance={action}
      disabled={result.isFetching} onClick={() => void result.fetchNextPage()} />}
  </>
}
