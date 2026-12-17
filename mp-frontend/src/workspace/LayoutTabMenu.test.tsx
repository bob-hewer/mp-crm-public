import { I18nProvider } from '@lingui/react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { activityTabs, CardBody } from '../ui/card/CardBody'
import { initialCardLayout } from '../ui/card/card-layout'
import { blank, hasMainBlock, layoutTabs, moveLayoutTab, removeLayoutTab, startTab } from './card-layout-model'
import { LayoutTabMenu, tabAddMenu } from './LayoutTabMenu'
import { useLabels } from './runtime'
import { layoutFields, parseLayout, type Layout } from './schema'

const enabled = { tasks: true, files: true, history: true }
const translate = (key: string) => key
const main = { title: 'Main', groups: [blank(0)] }

it('names the default card tab Main without replacing authored names or localized headings', () => {
  const first = { title: '', groups: [blank(0)] }
  const name = (page: Layout[number]) => layoutTabs([page], activityTabs, enabled, translate)[0].name
  expect(name(first)).toBe('main')
  expect(name({ ...first, titleKey: 'details' })).toBe('details')
  expect(name({ ...first, title: 'Details' })).toBe('Details')
})

it('serializes the position of implicit services alongside custom tabs and the discussion dock', () => {
  const layout: Layout = [main, { title: '', groups: [blank(0, 'comments')] }, { title: 'Plan', groups: [blank(0)] }]
  const visible = layoutTabs(layout, activityTabs, enabled, translate)
  expect(visible.map(tab => tab.name)).toEqual(['Main', 'Plan', 'tasks', 'files', 'history'])
  expect(moveLayoutTab(layout, visible, '0', 0)).toBeUndefined()
  expect(moveLayoutTab(layout, visible, 'tasks', -1)).toBeUndefined()
  const moved = moveLayoutTab(layout, visible, 'files', 1)!
  expect(moved[1]).toEqual(layout[1])
  expect(layout).toHaveLength(3)
  const parsed = parseLayout(moved, layoutFields(moved), {
    revision: 'one', maxHops: 1, object: 'Order', fields: {},
  })!
  const tabs = layoutTabs(parsed, activityTabs, enabled, translate)
  expect(tabs.map(tab => tab.name)).toEqual(['Main', 'files', 'Plan', 'tasks', 'history'])
  const back = moveLayoutTab(parsed, tabs, 'files', 4)!
  expect(layoutTabs(back, activityTabs, enabled, translate).map(tab => tab.name))
    .toEqual(['Main', 'Plan', 'tasks', 'history', 'files'])
  expect(layoutTabs(back, activityTabs, { ...enabled, files: false, tasks: false }, translate).map(tab => tab.name))
    .toEqual(['Main', 'Plan', 'history'])
})

it('keeps main fields in place while tabs move across unavailable services and a custom tab is removed', () => {
  const layout: Layout = [
    { title: '', groups: [{ ...blank(0), rows: [['artist']], settings: { artist: { title: 'Artist' } } }] },
    { title: '', groups: [blank(0, 'tasks')] },
    { title: 'Plan', groups: [blank(0)] },
    { title: '', groups: [blank(0, 'history')] },
  ]
  const tabs = (data: Layout) => layoutTabs(data, activityTabs, { ...enabled, tasks: false }, translate)
  const moved = moveLayoutTab(layout, tabs(layout), '0', 2)!
  expect(hasMainBlock(moved)).toBe(true)
  expect(moved[0].groups).toEqual(layout[0].groups)
  expect(moved[1]).toEqual(layout[1])
  expect(tabs(moved).map(tab => tab.name)).toEqual(['Plan', 'history', 'main', 'files'])
  expect(layoutTabs(moved, activityTabs, enabled, translate).map(tab => tab.name))
    .toEqual(['Plan', 'tasks', 'history', 'main', 'files'])
  expect(startTab(moved, tabs(moved))).toBe(2)
  moved[0].start = true
  expect(startTab(moved, tabs(moved))).toBe(0)
  expect(removeLayoutTab(moved, tabs(moved), 0, true)).toBeUndefined()
  const removed = removeLayoutTab(moved, tabs(moved), 2, true)!
  expect(tabs(removed.layout).map(tab => tab.name)).toEqual(['history', 'main', 'files'])
  expect(removed.layout[0].groups).toEqual(layout[0].groups)
  expect(startTab(removed.layout, tabs(removed.layout))).toBe(0)
})

it('rejects duplicate or invalid positions including conflicts with unnumbered legacy tabs', () => {
  const schema = { revision: 'one', maxHops: 1, object: 'Order', fields: {} }
  for (const tabOrder of [-1, 0.1, 1, 2]) {
    expect(parseLayout([{ ...main, tabOrder }, main], [], schema)).toBeUndefined()
  }
})

it('preserves imported placements and returns sections to the first regular page on removal', () => {
  const layout: Layout = [main, { title: '', groups: [blank(0, 'history')] }, {
    title: 'Plan', start: true, sections: [{ title: 'Details', columns: 1 }, { title: '', columns: 2 }],
    groups: [{ ...blank(0), rows: [['code']] }, blank(1, 'files')],
  }]
  const tabs = layoutTabs(layout, activityTabs, enabled, translate)
  expect(tabs.map(tab => tab.name)).toEqual(['Main', 'history', 'Plan', 'tasks', 'files'])
  expect(removeLayoutTab(layout, tabs, 0, true)).toBeUndefined()
  expect(removeLayoutTab(layout, tabs, 1, true)).toBeUndefined()
  const { layout: next } = removeLayoutTab(layout, tabs, 2, true)!
  expect(next[0].start).toBe(true)
  expect(next[0].groups[1]).toEqual({ ...blank(1), rows: [['code']] })
  expect(next[0].sections?.[1].title).toBe('Details')
  expect(layoutTabs(next, activityTabs, enabled, translate).map(tab => tab.name)).toEqual(['Main', 'history', 'tasks', 'files'])
})

it('uses the pill tab bar plus menu and renames inside the current tab with Escape or Enter', async () => {
  const user = userEvent.setup()
  const layout: Layout = [main]
  const apply = vi.fn()
  const addSection = vi.fn()
  function Host() {
    const { t } = useLabels(false)
    const tabs = layoutTabs(layout, activityTabs, enabled, t)
    const options = { layout, tabs, selected: tabs[0], apply }
    return <CardBody layout={initialCardLayout} dark={false} label="Tabs" active="0" select={vi.fn()} commentsLabel="Comments"
      tabs={tabs.map(tab => ({ ...tab, content: null }))} add={tabAddMenu(options, addSection, t)}
      commands={<LayoutTabMenu dark={false} {...options} pinned initial />} />
  }
  render(<I18nProvider i18n={createI18n(['en'])}><Host /></I18nProvider>)
  const plus = screen.getByRole('button', { name: 'Add tab or section' })
  await user.click(plus)
  await user.click(screen.getByRole('menuitem', { name: 'Add section' }))
  expect(addSection).toHaveBeenCalledOnce()
  await user.click(plus)
  await user.click(screen.getByRole('menuitem', { name: 'Add tab' }))
  expect(apply.mock.calls[0][0][4].title).toBe('New tab')
  expect(apply.mock.calls[0][1]).toBe(4)
  async function edit() {
    await user.click(screen.getByRole('button', { name: 'Tab options' }))
    expect(screen.getByRole('menuitem', { name: 'Remove tab' })).toHaveAttribute('aria-disabled', 'true')
    await user.click(screen.getByRole('menuitem', { name: 'Rename' }))
    const field = await screen.findByRole('textbox', { name: 'Tab name' })
    await waitFor(() => expect(field).toHaveFocus())
    await user.clear(field)
    await user.type(field, 'Details')
  }
  await edit()
  await user.keyboard('{Escape}')
  expect(apply).toHaveBeenCalledOnce()
  await edit()
  await user.keyboard('{Enter}')
  expect(apply).toHaveBeenLastCalledWith([{ ...main, title: 'Details' }], 0)
})
