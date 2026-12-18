import { z } from 'zod'
import type { Layout } from 'react-grid-layout'
import { attributes } from './filter-model'
import { columnTotal, dimensions } from './board-model'
import { label, valueFields, type Schema } from './schema'
import { widgetSource, summary, dashboardTitle, pipelineMetric, type PipelineMetric, type Summary } from './dashboard-source'
export { isChart, maxDimensions, widgetKinds, reductions, summary, type Measure, type Summary } from './dashboard-source'

const key = z.string().min(1)

export function cardLinks(source: Schema, object: string) {
  return [...attributes(source).values()].filter(attribute =>
    attribute.target === object && attribute.ops.includes('has')).map(({ key, title }) => ({ key, title }))
}

// A widget saved before a second pipeline existed has no selector key.
// Its history remains attached to the primary graph when that graph is named.
export function qualifyPipeline(schema: Schema | undefined, metric: PipelineMetric) {
  const primary = schema?.pipelines?.[0]
  return metric.pipeline === undefined && primary?.key && primary.field === metric.field
    ? { ...metric, pipeline: primary.key } : metric
}

export function metricPipeline(schema: Schema, metric: PipelineMetric) {
  if (!pipelineMetric.safeParse(metric).success || !Object.hasOwn(schema.fields, metric.field)) return
  return schema.pipelines?.find(item => item.field === metric.field && item.key === (metric.pipeline ?? '') &&
    (!metric.stage || item.stages.includes(metric.stage)))
}

// Date extrema can be shown as calendar values in a metric or summary,
// but cannot be plotted on the numeric axes of a dashboard chart.
export function measureOptions(schema: Schema, chart = false) {
  return valueFields(schema).flatMap(name => {
    const field = schema.fields[name]
    const source = columnTotal(field)
    if (!source || !source.operations.includes('min')) return []
    const temporal = source.attr.kind === 'date' || source.attr.kind === 'datetime'
    if (chart && temporal) return []
    return [{ ...source, key: source.attr.key, label: label(name, field), field, temporal }]
  })
}

export function validSummary(schema: Schema, value: Summary, chart = false) {
  if (!summary.safeParse(value).success) return false
  const available = dimensions(schema)
  const fields = measureOptions(schema, chart)
  return value.groupBy.every(key => available.includes(key)) && value.measures.every(({ op, field }) =>
    op === 'count' || fields.some(item => item.key === field && item.operations.includes(op)))
}

export function summaryRequest(value: Summary) {
  return value.measures.map(({ op, field }) => field ? { op, field } : { op })
}

const widget = widgetSource.safeExtend({
  hideTitle: z.boolean().optional(),
  x: z.int().nonnegative(), y: z.int().nonnegative().max(19998),
  w: z.int().positive().max(12), h: z.int().positive().max(200),
}).refine(value => value.x + value.w <= 12)
export type Widget = z.infer<typeof widget>
const tab = z.strictObject({ id: key, title: dashboardTitle, widgets: widget.array().max(500) })
export type DashboardTab = z.infer<typeof tab>
export const dashboard = z.strictObject({ tabs: tab.array().min(1).max(50), startTab: key }).refine(({ tabs, startTab }) => {
  const ids = new Set<string>()
  for (const tab of tabs) {
    if (ids.has(tab.id)) return false
    ids.add(tab.id)
    for (const [index, a] of tab.widgets.entries()) {
      if (ids.has(a.id)) return false
      ids.add(a.id)
      if (tab.widgets.some((b, j) => j < index &&
        a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h)) return false
    }
  }
  return tabs.some(tab => tab.id === startTab)
})
export type DashboardDocument = z.infer<typeof dashboard>
export function initialDashboard(title: string): DashboardDocument {
  return { tabs: [{ id: 'main', title, widgets: [] }], startTab: 'main' }
}

export function resolveDashboard(shared: unknown, personal: unknown, title: string) {
  const selected = personal === undefined ? shared : personal
  return selected === undefined ? initialDashboard(title) : dashboard.safeParse(selected).data
}

export function setWidget(widgets: Widget[], draft: Widget) {
  // Unset controls must disappear from the JSON document, including when
  // switching widget kinds removes the previous measure or grouping.
  const widget = { ...draft }
  for (const key of Object.keys(widget) as (keyof Widget)[]) {
    if (widget[key] === undefined) delete widget[key]
  }
  if (widgets.some(item => item.id === widget.id)) {
    return widgets.map(item => item.id === widget.id ?
      { ...widget, x: item.x, y: item.y, w: item.w, h: item.h } : item)
  }
  return [...widgets, { ...widget, y: Math.max(0, ...widgets.map(item => item.y + item.h)) }]
}

export function updateGeometry(widgets: Widget[], layout: Layout) {
  const positions = new Map(layout.map(item => [item.i, item]))
  let moved = false
  const next = widgets.map(item => {
    const position = positions.get(item.id)
    if (!position) return item
    const { x, y, w, h } = position
    if (x === item.x && y === item.y && w === item.w && h === item.h) return item
    moved = true
    return { ...item, x, y, w, h }
  })
  return moved ? next : widgets
}
