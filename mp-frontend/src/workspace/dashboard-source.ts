import { Temporal } from 'temporal-polyfill'
import { z } from 'zod'

// Dashboards, card widgets and saved analytics tabs share the same query
// description. Only the dashboard grid owns position and size.
export const widgetKinds = ['metric', 'summary', 'bar', 'horizontal', 'line', 'donut', 'table', 'list', 'activity'] as const
export const reductions = ['count', 'sum', 'avg', 'min', 'max'] as const
export const totalOperation = z.enum(['sum', 'avg', 'min', 'max', 'count'])
export const isChart = (kind: typeof widgetKinds[number]) => ['bar', 'horizontal', 'line', 'donut'].includes(kind)
export const maxDimensions = 4
export const maxTableMeasures = 16
const key = z.string().min(1)
export const dashboardTitle = z.string().trim().min(1).max(200)
const unit = z.string().max(80)
const measure = z.strictObject({ op: totalOperation, field: key.optional(), unit: unit.optional() })
  .refine(value => value.op === 'count' ? !value.field : !!value.field)
  // Editors clear optional controls with undefined. Saved documents must be JSON throughout.
  .transform(({ op, field, unit }) => ({
    op, ...(field !== undefined && { field }), ...(unit !== undefined && { unit }),
  }))
export type Measure = z.infer<typeof measure>
export const summary = z.strictObject({
  groupBy: key.array().max(maxDimensions).refine(keys => new Set(keys).size === keys.length),
  measures: measure.array().min(1).max(maxTableMeasures),
})
export type Summary = z.infer<typeof summary>

export const pipelineOperations = ['transition_count', 'stage_duration_total', 'stage_duration_avg'] as const
const instant = z.iso.datetime({ offset: true }).refine(value => {
  try {
    Temporal.Instant.from(value)
    return true
  } catch {
    return false
  }
})
export const pipelineMetric = z.strictObject({
  operation: z.enum(pipelineOperations), field: key, pipeline: key.optional(), stage: key.optional(),
  from: instant.optional(), to: instant.optional(),
}).refine(value => {
  if (!value.from || !value.to) return true
  try {
    return Temporal.Instant.compare(value.from, value.to) < 0
  } catch {
    return false
  }
})
export type PipelineMetric = z.infer<typeof pipelineMetric>

export const widgetSource = z.strictObject({
  id: key, title: dashboardTitle, object: key, kind: z.enum(widgetKinds),
  alignment: z.enum(['left', 'center', 'right']).optional(), textColor: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  op: totalOperation.optional(), field: key.optional(), group: key.optional(), unit: unit.optional(),
  summary: summary.optional(), pipelineMetric: pipelineMetric.optional(),
  fields: key.array().optional(), search: z.string().optional(), filter: z.record(z.string(), z.json()).optional(),
}).refine(value => value.pipelineMetric
  ? (isChart(value.kind) || value.kind === 'metric') && !value.op && !value.field && !value.group &&
    !value.unit && !value.summary && !value.fields
  : value.kind === 'summary'
  ? value.summary && !value.op && !value.group && !value.field && !value.unit && !value.fields
  : !value.summary && value.op && (!isChart(value.kind) || value.group) &&
    (value.op === 'count' || value.field) && (value.kind !== 'table' || value.fields?.length))
  .refine(value => value.kind === 'metric' || value.alignment === undefined && value.textColor === undefined)
export type WidgetSource = z.infer<typeof widgetSource>
export const cardAnalytics = widgetSource.safeExtend({ relationField: key.optional(), currentRecord: z.literal(true).optional() })
  .refine(value => !!value.relationField !== !!value.currentRecord)
export type CardAnalytics = z.infer<typeof cardAnalytics>
