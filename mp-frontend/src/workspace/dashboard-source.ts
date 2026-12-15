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

export const widgetSource = z.strictObject({
  id: key, title: dashboardTitle, object: key, kind: z.enum(widgetKinds),
  op: totalOperation.optional(), field: key.optional(), group: key.optional(), unit: unit.optional(),
  summary: summary.optional(),
  fields: key.array().optional(), search: z.string().optional(), filter: z.record(z.string(), z.json()).optional(),
}).refine(value => value.kind === 'summary'
  ? value.summary && !value.op && !value.group && !value.field && !value.unit && !value.fields
  : !value.summary && value.op && (!isChart(value.kind) || value.group) &&
    (value.op === 'count' || value.field) && (value.kind !== 'table' || value.fields?.length))
export type WidgetSource = z.infer<typeof widgetSource>
export const cardAnalytics = widgetSource.safeExtend({ relationField: key })
export type CardAnalytics = z.infer<typeof cardAnalytics>
