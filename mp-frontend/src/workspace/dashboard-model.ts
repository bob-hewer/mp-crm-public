import { z } from 'zod'
import type { Layout } from 'react-grid-layout'

export const widgetKinds = ['metric', 'bar', 'horizontal', 'line', 'donut', 'table', 'list', 'activity'] as const
export const reductions = ['count', 'sum', 'avg', 'min', 'max'] as const
export const isChart = (kind: typeof widgetKinds[number]) => ['bar', 'horizontal', 'line', 'donut'].includes(kind)
const key = z.string().min(1)
const title = z.string().trim().min(1).max(200)
const widget = z.strictObject({
  id: key, title, object: key, kind: z.enum(widgetKinds),
  x: z.int().nonnegative(), y: z.int().nonnegative().max(19998),
  w: z.int().positive().max(12), h: z.int().positive().max(200),
  op: z.enum(reductions), field: key.optional(), group: key.optional(), unit: z.string().max(80).optional(),
  fields: key.array().optional(), search: z.string().optional(), filter: z.record(z.string(), z.json()).optional(),
}).refine(value => value.x + value.w <= 12 && (!isChart(value.kind) || value.group) &&
  (value.op === 'count' || value.field) && (value.kind !== 'table' || value.fields?.length))
export type Widget = z.infer<typeof widget>
const tab = z.strictObject({ id: key, title, widgets: widget.array().max(500) })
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
