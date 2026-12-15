import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { cardAnalytics } from './dashboard-source'
import { dashboard, initialDashboard, resolveDashboard, setWidget, summary, summaryRequest, updateGeometry, type Widget } from './dashboard-model'

const metric: Widget = {
  id: 'm', kind: 'metric', object: 'Deal', title: 'Deals', op: 'count', x: 0, y: 0, w: 4, h: 3,
}
const base = initialDashboard('Home')
const document = { ...base, tabs: [{ ...base.tabs[0], widgets: [metric] }] }

describe('dashboard definitions', () => {
  it('resolves personal overrides separately from the shared editor and reports invalid stored documents', () => {
    expect(resolveDashboard(document, base, 'Home')).toEqual(base)
    expect(resolveDashboard(document, undefined, 'Home')).toEqual(document)
    expect(resolveDashboard(undefined, undefined, 'Home')).toEqual(base)
    expect(resolveDashboard(document, { ...base, startTab: 'gone' }, 'Home')).toBeUndefined()
  })
  it('requires unique widget and tab keys and nonoverlapping positions within twelve columns', () => {
    for (const patch of [{ id: 'main', x: 4 }, { x: 4 }, { id: 'second', x: 3 }, { id: 'second', x: 9 }]) {
      const tabs = [{ ...base.tabs[0], widgets: [metric, { ...metric, ...patch }] }]
      expect(dashboard.safeParse({ ...base, tabs }).success).toBe(false)
    }
  })
  it('shares the widget data requirements while keeping the dashboard geometry out of a card', () => {
    const source = { id: 'm', title: 'Deals', object: 'Deal', kind: 'metric', op: 'max', field: 'deadline', relationField: 'customer' }
    expect(cardAnalytics.parse(source)).toEqual(source)
    expect(cardAnalytics.safeParse({ ...source, x: 1 }).success).toBe(false)
    expect(cardAnalytics.safeParse({ ...source, field: undefined }).success).toBe(false)
    expect(cardAnalytics.safeParse({ ...source, relationField: '' }).success).toBe(false)
  })
  it('accepts metric appearance only on metrics and keeps dashboard headings out of card sources', () => {
    const source = { id: 'm', title: 'Deals', object: 'Deal', kind: 'metric', op: 'count', alignment: 'right', textColor: '#88AaDD' }
    const card = { ...source, currentRecord: true }
    const widget = { ...metric, ...source, hideTitle: true }
    const parse = (patch: object) => dashboard.safeParse({ ...base, tabs: [{ ...base.tabs[0], widgets: [{ ...widget, ...patch }] }] })
    expect(parse({}).data?.tabs[0].widgets).toEqual([widget])
    expect(cardAnalytics.parse(card)).toEqual(card)
    expect(cardAnalytics.safeParse({ ...card, hideTitle: true }).success).toBe(false)
    expect(parse({ hideTitle: 'yes' }).success).toBe(false)
    for (const patch of [{ textColor: 'var(--accent)' }, { textColor: '#000' }, { textColor: '#88888888' },
      { alignment: 'justify' }, { kind: 'list' }, { kind: 'line', group: 'phase' }, { style: {} }]) {
      expect(parse(patch).success).toBe(false)
      expect(cardAnalytics.safeParse({ ...card, ...patch }).success).toBe(false)
    }
  })
  it('validates the group and value of a chart and the projection of a table', () => {
    for (const patch of [{ kind: 'bar' }, { op: 'sum' }, { kind: 'table' }, { kind: 'other' }]) {
      expect(dashboard.safeParse({ ...base, tabs: [{ ...base.tabs[0], widgets: [{ ...metric, ...patch }] }] }).success).toBe(false)
    }
  })
  it('round-trips an imported grouped date summary and keeps presentation units out of the query', () => {
    const widget: Widget = {
      ...metric, kind: 'summary', op: undefined,
      summary: { groupBy: ['phase', 'active'], measures: [{ op: 'max', field: 'deadline' }, { op: 'sum', field: 'amount', unit: 'USD' }] },
    }
    const widgets = setWidget([metric], widget)
    const restored = dashboard.parse({ ...base, tabs: [{ ...base.tabs[0], widgets }] }).tabs[0].widgets[0]
    expect(restored).not.toHaveProperty('op')
    expect(restored.summary).toEqual(widget.summary)
    expect(summaryRequest(restored.summary!)).toEqual([{ op: 'max', field: 'deadline' }, { op: 'sum', field: 'amount' }])
    expect(setWidget(widgets, { ...restored, title: 'Edited' })[0].summary).toEqual(widget.summary)
  })
  it('keeps cleared measure controls JSON-safe in dashboards, card layouts and analytics tabs', () => {
    const draft = { groupBy: [], measures: [
      { op: 'count' as const, field: undefined }, { op: 'sum' as const, field: 'amount', unit: undefined },
    ] }
    const expected = { groupBy: [], measures: [{ op: 'count' }, { op: 'sum', field: 'amount' }] }
    const source = { id: 'm', title: 'Deals', object: 'Deal', kind: 'summary' as const, summary: draft }
    const widgets = setWidget([metric], { ...metric, ...source, op: undefined })
    const saved = dashboard.parse({ ...base, tabs: [{ ...base.tabs[0], widgets }] })
    const card = cardAnalytics.parse({ ...source, relationField: 'customer' })
    for (const value of [saved.tabs[0].widgets[0].summary, card.summary, summary.parse(draft)]) {
      expect(z.json().parse(value)).toStrictEqual(expected)
    }
  })
  it('enforces the dataset limits and rejects missing measures and repeated dimensions', () => {
    const groupBy = ['a', 'b', 'c', 'd']
    const measures = Array.from({ length: 16 }, (_, index) => ({ op: 'min', field: 'item' + index }))
    expect(summary.safeParse({ groupBy, measures }).success).toBe(true)
    for (const patch of [{ groupBy: [...groupBy, 'e'] }, { groupBy: ['a', 'a'] }, { measures: [] },
      { measures: [...measures, { op: 'count' }] }, { measures: [{ op: 'avg' }] }]) {
      expect(summary.safeParse({ groupBy, measures, ...patch }).success).toBe(false)
    }
  })
  it('appends below the tallest row, updates by identity and preserves geometry when editing settings', () => {
    const widgets = setWidget([metric], { ...metric, id: 'n' })
    expect(widgets[1].y).toBe(3)
    const changed = updateGeometry(widgets, [
      { i: 'm', x: 0, y: 0, w: 3, h: 5 }, { i: 'n', x: 5, y: 0, w: 7, h: 4 },
    ])
    expect(setWidget(changed, { ...widgets[1], title: 'Total' })[1]).toEqual({ ...changed[1], title: 'Total' })
    expect(updateGeometry(changed, [])).toBe(changed)
    expect(widgets[0]).toEqual(metric)
  })
})
