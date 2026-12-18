import { expect, it } from 'vitest'
import { blank, moveSection, sectionGroups } from './card-layout-model'
import { moveLayoutPosition, widgetKey } from './LayoutPosition'
import type { Layout } from './schema'

const layout: Layout = [{
  title: 'Details',
  sections: ['', 'A', 'B'].map(title => ({ title, columns: 2 })),
  groups: [
    { ...blank(0), rows: [['name', 'code'], [], ['date']] },
    { ...blank(1), rows: [['phone']], settings: { phone: { units: 2 } } },
    blank(2, 'tasks'), blank(1, 'files'), blank(0, 'comments'),
  ],
}, { title: 'More', groups: [blank(0), blank(0, 'tasks')] }]
const widget = (index: number, tab = 0) => ({ kind: 'widget' as const, tab, index })
const row = (index: number, group = 0) => ({ kind: 'row' as const, tab: 0, group, index })

it('reorders empty and populated rows within one widget even in the pinned block', () => {
  const next = moveLayoutPosition(layout, row(1), row(0), true)!
  expect(next[0].groups[0].rows).toEqual([[], ['name', 'code'], ['date']])
  expect(moveLayoutPosition(next, row(1), row(2), true)?.[0].groups[0].rows).toEqual([[], ['date'], ['name', 'code']])
  expect(moveLayoutPosition(layout, row(1), row(0, 1), true)).toBeUndefined()
  expect(moveLayoutPosition(layout, row(1), widget(2), true)).toBeUndefined()
})

it('moves all widgets with a section and leaves the original document unchanged', () => {
  const next = structuredClone(layout)
  moveSection(next[0], 1, 2)
  expect(next[0].sections?.map(item => item.title)).toEqual(['', 'B', 'A'])
  expect(sectionGroups(next[0], 2)).toEqual([1, 3])
  expect(sectionGroups(layout[0], 1)).toEqual([1, 3])
})

it('sorts whole sections, including collapsed contents, without crossing the pinned block or tabs', () => {
  const section = (index: number, tab = 0) => ({ kind: 'section' as const, tab, index })
  const draft = structuredClone(layout)
  draft[0].sections![1].collapsed = true
  const next = moveLayoutPosition(draft, section(1), section(2), true)!
  expect(next[0].sections!.map(item => item.title)).toEqual(['', 'B', 'A'])
  expect(next[0].sections![2].collapsed).toBe(true)
  expect(sectionGroups(next[0], 2)).toEqual([1, 3])
  expect(next[0].groups[1].settings).toEqual(draft[0].groups[1].settings)
  expect(sectionGroups(draft[0], 1)).toEqual([1, 3])
  for (const invalid of [section(0), section(1, 1), section(3), row(2), widget(2)]) {
    expect(moveLayoutPosition(draft, section(1), invalid, true)).toBeUndefined()
    expect(moveLayoutPosition(draft, invalid, section(1), true)).toBeUndefined()
  }
  expect(moveLayoutPosition(draft, section(1), section(0), false)?.[0].sections![0].title).toBe('A')
})

it('moves a complete widget within its own section, including on an implicit section', () => {
  const next = moveLayoutPosition(layout, widget(1), widget(3), true)!
  expect(widgetKey(next[0], 3)).toEqual(widgetKey(layout[0], 1))
  expect(widgetKey(next[0], 2)).toEqual(widgetKey(layout[0], 3))
  expect(next[0].groups[3]).toEqual(layout[0].groups[1])
  expect(next[0].groups.filter(group => group.section === 1).map(group => group.widget)).toEqual(['files', 'fields'])
  expect(moveLayoutPosition(layout, widget(1, 1), widget(0, 1), true)?.[1].groups[0].widget).toBe('tasks')
})

it('keeps a linear widget mounted while toggling its first field', () => {
  const page = { title: '', groups: [{ ...blank(0), linearBlock: true as const }, blank(0, 'files')] }
  const key = widgetKey(page, 0)
  page.groups[0].rows.push(['phone'])
  expect(widgetKey(page, 0)).toEqual(key)
})

it('rejects drops across levels, tabs or sections and protects both ends of a pinned position', () => {
  for (const [from, to] of [[row(1), widget(3)], [widget(1), widget(2)], [widget(1), widget(0, 1)], [widget(0), widget(4)]]) {
    expect(moveLayoutPosition(layout, from, to, true)).toBeUndefined()
    expect(moveLayoutPosition(layout, to, from, true)).toBeUndefined()
  }
  expect(moveLayoutPosition(layout, widget(0), widget(4), false)?.[0].groups[4]).toEqual(layout[0].groups[0])
})
