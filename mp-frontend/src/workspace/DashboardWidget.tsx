import { Button } from '@base-ui/react/button'
import { useInfiniteQuery } from '@tanstack/react-query'
import { Component, useContext, useState, type ReactNode } from 'react'
import type { RecordRow } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { RecordLine } from '../ui/records/RecordLine'
import { RecordList } from '../ui/records/RecordList'
import { RecordTable } from '../ui/records/RecordTable'
import { activity, dataset, dimensions, measuresFor, quantity, titleKey, type Criteria, type Group } from './board-model'
import { Drilldown, LoadError, useBoardLabels, useDatasetRecords, useGroups } from './Boards'
import { DashboardChart } from './DashboardChart'
import { useDatasetPages, useDatasetUpdates } from './DashboardSubscriptions'
import { isChart, type Widget } from './dashboard-model'
import { useFieldDisplay } from './field-display'
import { PreferencesContext } from './preferences'
import { quiet, type Screen } from './runtime'
import { fieldVisible, label } from './schema'

export { DashboardSubscriptions } from './DashboardSubscriptions'

type Props = Screen & { widget: Widget; criteria: Criteria; open: (id: string) => void }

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
  const { id, kind, object, group, op, field, fields } = widget
  const rows = kind === 'table' || kind === 'list'
  const aggregate = kind === 'metric' || isChart(kind)
  // A removed source must never silently become an unfiltered count.
  if (object !== schema.object || isChart(kind) && !dimensions(schema).includes(group ?? '') ||
    aggregate && op !== 'count' && !measuresFor(schema).some(item => item.key === field) ||
    rows && fields?.some(name => !Object.hasOwn(schema.fields, name) || !fieldVisible(schema.fields[name], 'list'))) {
    return <Alert tone="warning" dark={dark} title={b('invalidSource')} />
  }
  return <WidgetBoundary dark={dark} key={JSON.stringify([id, schema.revision, object, kind, group, op, field, fields, criteria])}>
    {rows ? <Rows {...props} /> : kind === 'activity' ? <Activity {...props} /> : <Aggregate {...props} />}
  </WidgetBoundary>
}

function Aggregate(props: Props) {
  const { widget, criteria, dark, csrfToken } = props
  const { t } = useBoardLabels(dark)
  const { op, field, kind } = widget
  const by = kind === 'metric' ? undefined : widget.group
  const result = useGroups(props, criteria, by, [op === 'count' ? { op } : { op, field }])
  const reload = () => void result.refetch({ cancelRefetch: false })
  useDatasetUpdates(result.isError ? undefined : result.data?.scope, csrfToken, reload)
  if (result.isError) return <LoadError dark={dark} error={result.error} reload={reload} />
  if (!result.data) return <p role="status">{t('loading')}</p>
  const { groups } = result.data
  if (!groups.length) return <p role="status" className="text-muted">{t('empty')}</p>
  return <AggregateView {...props} key={result.data.scope.acl} by={by} groups={groups} />
}

function AggregateView(props: Props & { by?: string; groups: Group[] }) {
  const { widget, dark, schema, by, groups } = props
  const { b, i18n } = useBoardLabels(dark)
  const { op, field, unit, title } = widget
  const [detail, show] = useState<{ group: Group; title: string }>()
  const measure = op === 'count' ? b(op) : [b(op), measuresFor(schema).find(item => item.key === field)?.label].join(' · ')
  const [metric] = groups
  return <>
    {by ? <DashboardChart widget={widget} field={schema.fields[by]} groups={groups} dark={dark} measure={measure}
      select={(group, title) => show({ group, title })} /> :
      <Button type="button" className="flex h-full w-full cursor-pointer flex-col items-center justify-center gap-1 rounded-md p-2 text-center wrap-anywhere hover:bg-elevated focus-visible:outline-accent"
        onClick={() => show({ group: metric, title })}>
        <strong className="text-3xl tabular-nums">{quantity(metric.values[0], unit, i18n.locale, b('emptyValue'))}</strong>
        <span className="text-sm text-muted">{measure}</span>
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
  if (!entries.length) return <p role="status" className="text-muted">{t('empty')}</p>
  return <>
    <ol aria-label={widget.title} className="divide-y divide-divider text-sm">
      {entries.map(item => <li key={item.eventId}>
        <Button type="button" onClick={() => open(item.id)}
          className="flex w-full cursor-pointer flex-wrap items-baseline gap-x-2 gap-y-1 px-2 py-1.5 hover:bg-elevated focus-visible:outline-accent">
          <strong>{t(events[item.action])}</strong>
          <span className="text-muted">{item.id.slice(0, 8)}</span>
          <time dateTime={item.at} className="ms-auto text-xs text-muted tabular-nums">
            {new Date(item.at).toLocaleString(i18n.locale, { timeZone, dateStyle: 'short', timeStyle: 'short' })}
          </time>
        </Button>
      </li>)}
    </ol>
    {result.hasNextPage && <ButtonControl label={b('more')} appearance={action}
      disabled={result.isFetching} onClick={() => void result.fetchNextPage()} />}
  </>
}
