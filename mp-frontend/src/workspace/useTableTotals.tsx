import type { RecordProjection } from '../records'
import { decimalTotal } from './decimal-total'
import { skipToken, useQuery } from '@tanstack/react-query'
import { Alert } from '../ui/feedback/Feedback'
import { type Criteria, chart, dataset, formatMeasure, memberMetric } from './board-model'
import { LoadError } from './Boards'
import { useDatasetUpdates } from './DatasetSubscriptions'
import { maxTableMeasures, tableMeasures, type ViewSettings } from './record-view-settings'
import type { Membership } from './presentation'
import { quiet, type Screen, useLabels } from './runtime'
import { label as fieldLabel } from './schema'
import { useCardDisplay } from './useCardRelations'
import type { useFieldDisplay } from './field-display'

function draftMeasure(rows: RecordProjection[], { field, column, kind, op }: ReturnType<typeof tableMeasures>[number]) {
  const values = rows.flatMap(row => {
    const raw = row.values[field]
    return raw == null || row.ruleStates?.[column]?.visible === false ? [] : [raw]
  })
  if (op === 'count') return values.length
  if (kind === 'date' || kind === 'datetime') {
    const dates = values.filter(value => typeof value === 'string')
    if (!dates.length) return null
    return dates.reduce((best, value) => (Date.parse(value) > Date.parse(best)) === (op === 'max') ? value : best)
  }
  return decimalTotal(values, op) ?? null
}

export function useTableTotals({ draftRows, schema, fields, totals, criteria, dark, csrfToken, display, membersOf, memberScope }:
  Omit<Screen, 'schema'> & {
    draftRows?: RecordProjection[]
    schema?: Screen['schema']
    fields: string[]
    totals?: ViewSettings['totals']
    criteria: Criteria
    display: ReturnType<typeof useFieldDisplay>
    membersOf?: Membership
    memberScope?: unknown[]
  }) {
  const { i18n, t } = useLabels(dark)
  const plan = schema ? tableMeasures(schema, fields, totals) : []
  const overLimit = plan.length > maxTableMeasures
  const body = { kind: 'metric', query: criteria, membersOf, measures: plan.map(({ field, op }) => ({ field, op })) }
  const screen = schema && { schema, dark, csrfToken }
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'analytics', schema?.object, schema?.revision, body],
    queryFn: draftRows || !screen || !plan.length || overLimit ? skipToken : async ({ signal }) =>
      membersOf ? dataset(screen, memberMetric, body, signal) : dataset(screen, chart, body, signal),
  })
  const reload = () => void result.refetch()
  useDatasetUpdates(result.isError ? undefined : result.data?.scope, csrfToken, reload,
    membersOf && schema ? { source: membersOf.object, target: schema.object } : undefined)
  const saved = useCardDisplay(memberScope && plan.length && !overLimit ? [...memberScope, body.measures] : undefined,
    result.isSuccess ? result.data.groups : undefined, result.isPending)
  const groups = draftRows ? [{ values: plan.map(item => draftMeasure(draftRows, item)) }] : saved
  if (!schema || !plan.length) return {}
  if (overLimit) return { error: <Alert dark={dark} tone="warning" title={t('totalLimit')} /> }
  if (!draftRows && result.isError || groups && (groups.length !== 1 || groups[0].values.length !== plan.length)) {
    return { error: <LoadError error={result.error} dark={dark} reload={reload} /> }
  }
  const cells = new Map<string, string>()
  for (const [index, { column, target, field, op, unit }] of plan.entries()) {
    const raw = groups?.[0].values[index]
    const prefix = target === column ? '' : fieldLabel(column, schema.fields[column]) + ' · '
    const operation = prefix + t('total.' + op)
    const value = raw === undefined ? operation : operation + ' · ' +
      formatMeasure(raw, unit, i18n.locale, op === 'count' ? undefined : schema.fields[column], field, display)
    const previous = cells.get(target)
    cells.set(target, previous ? previous + ' / ' + value : value)
  }
  // Label the pending summary once, including when a virtual column is off screen.
  const label = groups ? t('tableTotals') : t('tableTotals') + ' · ' + t('loading')
  return { footer: { label, cells } }
}
