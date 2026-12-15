import { skipToken, useQuery } from '@tanstack/react-query'
import { Alert } from '../ui/feedback/Feedback'
import { type Criteria, chart, dataset, memberMetric, quantity } from './board-model'
import { LoadError } from './Boards'
import { usePresentationUpdates } from './presentation'
import { maxTableMeasures, tableMeasures, type ViewSettings } from './record-view-settings'
import { quiet, type Screen, useLabels } from './runtime'
import type { useFieldDisplay } from './field-display'

export type Membership = { object: string; field: string; id: string; version: number }

export function useTableTotals({ schema, fields, totals, criteria, dark, csrfToken, display, membersOf }:
  Omit<Screen, 'schema'> & {
    schema?: Screen['schema']
    fields: string[]
    totals?: ViewSettings['totals']
    criteria: Criteria
    display: ReturnType<typeof useFieldDisplay>
    membersOf?: Membership
  }) {
  const { i18n, t } = useLabels(dark)
  const plan = schema ? tableMeasures(schema, fields, totals) : []
  const overLimit = plan.length > maxTableMeasures
  const body = { kind: 'metric', query: criteria, membersOf, measures: plan.map(({ field, op }) => ({ field, op })) }
  const screen = schema && { schema, dark, csrfToken }
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'analytics', schema?.object, schema?.revision, body],
    queryFn: !screen || !plan.length || overLimit ? skipToken : async ({ signal }) =>
      membersOf ? dataset(screen, memberMetric, body, signal) : dataset(screen, chart, body, signal),
    // A card can hold many tables. Avoid opening a set of sockets per placement.
    refetchInterval: membersOf ? 15000 : false,
  })
  const reload = () => void result.refetch()
  usePresentationUpdates(membersOf || result.isError ? undefined : result.data?.scope, csrfToken, reload)
  if (!schema || !plan.length) return {}
  const groups = result.data?.groups
  if (overLimit) return { error: <Alert dark={dark} tone="warning" title={t('totalLimit')} /> }
  if (result.isError || groups && (groups.length !== 1 || groups[0].values.length !== plan.length)) {
    return { error: <LoadError error={result.error} dark={dark} reload={reload} /> }
  }
  const cells = new Map<string, string>()
  for (const [index, { column, field, kind, op, unit }] of plan.entries()) {
    const raw = groups?.[0].values[index]
    const value = raw === undefined ? t('loading') : raw === null ? '—' :
      op !== 'count' && (kind === 'date' || kind === 'datetime')
        ? display({ ...schema.fields[column], type: kind }, { [field]: raw }, column)
        : quantity(raw, unit, i18n.locale, '—')
    cells.set(column, t('total.' + op) + ' · ' + value)
  }
  return { footer: { label: t('tableTotals'), cells } }
}
