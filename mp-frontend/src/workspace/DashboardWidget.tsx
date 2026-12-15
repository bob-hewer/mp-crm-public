import { Button } from '@base-ui/react/button'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Component, useContext, useState, type ReactNode } from 'react'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable } from '../ui/records/RecordTable'
import { activity, dataset, titleKey, type Criteria, type Group } from './board-model'
import { Drilldown, LoadError, useBoardLabels, useDatasetRecords, useGroups } from './Boards'
import { DashboardChart } from './DashboardChart'
import { SummaryTable, useMeasureFormat } from './DashboardSummary'
import { useDatasetPages, useDatasetUpdates } from './DatasetSubscriptions'
import { isChart, summaryRequest, validSummary, type Summary } from './dashboard-model'
import type { WidgetSource } from './dashboard-source'
import { useFieldDisplay } from './field-display'
import { PreferencesContext } from './preferences'
import { quiet, type Screen } from './runtime'
import { fieldVisible, label } from './schema'

type Props = Screen & { widget: WidgetSource; criteria: Criteria; open: (id: string) => void }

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
  const { widget, criteria, schema, dark } = props
  const { b } = useBoardLabels(dark)
  const { id, kind, object, group, op, field, fields, unit } = widget
  const rows = kind === 'table' || kind === 'list'
  const chart = isChart(kind)
  const summary = kind === 'summary' ? widget.summary : op && (!chart || group) ? {
    groupBy: chart && group ? [group] : [],
    measures: [{ op, field: op === 'count' ? undefined : field, unit }],
  } : undefined
  // A removed source must never silently become an unfiltered count.
  if (object !== schema.object || (!rows && kind !== 'activity' && (!summary || !validSummary(schema, summary, chart))) ||
    rows && fields?.some(name => !Object.hasOwn(schema.fields, name) || !fieldVisible(schema.fields[name], 'list'))) {
    return <Alert tone="warning" dark={dark} title={b('invalidSource')} />
  }
  return <WidgetBoundary dark={dark} key={JSON.stringify([id, schema.revision, object, kind, summary, fields, criteria])}>
    {rows ? <Rows {...props} /> : kind === 'activity' ? <Activity {...props} /> :
      summary && <Aggregate {...props} summary={summary} />}
  </WidgetBoundary>
}

function Aggregate(props: Props & { summary: Summary }) {
  const { summary, criteria, dark, csrfToken } = props
  const { t } = useBoardLabels(dark)
  const result = useGroups(props, criteria, summary.groupBy, summaryRequest(summary))
  const reload = () => void result.refetch({ cancelRefetch: false })
  useDatasetUpdates(result.isError ? undefined : result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError dark={dark} error={result.error} reload={reload} />
  if (!result.data) return <p role="status">{t('loading')}</p>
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
    {widget.kind === 'summary' ? <SummaryTable schema={schema} dark={dark} title={title} groups={groups} summary={summary} select={select} /> :
      by ? <DashboardChart widget={widget} field={schema.fields[by]} groups={groups} dark={dark} measure={measure.title} select={select} /> :
      <Button type="button" className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-1 rounded-md p-2 text-center wrap-anywhere hover:bg-elevated focus-visible:outline-accent"
        onClick={() => show({ group: metric, title })}>
        <strong className="text-3xl tabular-nums">{measure.value(metric.values[0])}</strong>
        <span className="text-sm text-muted">{measure.title}</span>
      </Button>}
    {detail && <Drilldown {...props} {...detail} close={() => show(undefined)} />}
  </>
}

function Rows(props: Props) {
  const { dark, widget, criteria, csrfToken, schema, open } = props
  const { t, b, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const fallback = titleKey(schema)
  const fields = widget.fields?.length ? Array.from(new Set(widget.fields)) : fallback ? [fallback] : []
  const result = useDatasetRecords(props, criteria, fields)
  const { reload, error } = useDatasetPages(result, csrfToken)
  const pages = result.data?.pages
  if (error) return <LoadError dark={dark} error={error} reload={reload} />
  if (!pages) return <p role="status">{t('loading')}</p>
  const rows = pages.flatMap(page => page.records.items)
  const value = (row: RecordRow, field: string) => row.ruleStates?.[field]?.visible === false ? '' :
    display(schema.fields[field], row.values, field)
  return <div className="grid min-w-0 grid-cols-1 justify-items-start gap-2 text-sm">
    {widget.kind === 'table' ?
      <RecordTable<RecordRow> data={rows} label={widget.title} emptyLabel={t('empty')} rowId={row => row.id}
        onRowOpen={row => open(row.id)}
        columns={fields.map(field => ({
          id: field, header: label(field, schema.fields[field]), accessorFn: (row: RecordRow) => value(row, field), enableSorting: false,
        }))} /> :
      <RecordList readOnly label={widget.title} emptyLabel={t('empty')} data={rows} rowId={row => row.id}>
        {row => <RecordLine title={fields.length && value(row, fields[0]) || row.id} layout="twoLines"
          reference={row.id.slice(0, 8)} detail={fields.slice(1).map(field => value(row, field)).filter(Boolean).join(' · ')}
          status={null} amount={null} date={null} person={null} onOpen={() => open(row.id)} />}
      </RecordList>}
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
    ...quiet, queryKey: ['crm', 'analytics', schema.object, schema.revision, 'activity', query], initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => dataset(props, activity, { kind: 'activity', query, before: pageParam || undefined }, signal),
    getNextPageParam: page => page.activity.nextBefore,
  })
  const { reload, error } = useDatasetPages(result, csrfToken)
  const pages = result.data?.pages
  if (error) return <LoadError dark={dark} error={error} reload={reload} />
  if (!pages) return <p role="status">{t('loading')}</p>
  const entries = pages.flatMap(page => page.activity.items)
  return <>
    <RecordList readOnly label={widget.title} emptyLabel={t('empty')} data={entries} rowId={item => String(item.eventId)}>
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
