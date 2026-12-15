import { describe, expect, it } from 'vitest'
import { dashboard, initialDashboard, resolveDashboard, setWidget, updateGeometry, type Widget } from './dashboard-model'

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
  it('validates the group and value of a chart and the projection of a table', () => {
    for (const patch of [{ kind: 'bar' }, { op: 'sum' }, { kind: 'table' }, { kind: 'other' }]) {
      expect(dashboard.safeParse({ ...base, tabs: [{ ...base.tabs[0], widgets: [{ ...metric, ...patch }] }] }).success).toBe(false)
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
