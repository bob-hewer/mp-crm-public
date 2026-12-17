import { I18nProvider } from '@lingui/react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { createI18n } from '../i18n'
import { activityTabs, CardBody } from '../ui/card/CardBody'
import { initialCardLayout } from '../ui/card/card-layout'
import { blank, layoutTabs, moveLayoutTab, removeLayoutTab } from './card-layout-model'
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
  expect(moveLayoutTab(layout, visible, [], '0', 1, true)).toBeUndefined()
  expect(moveLayoutTab(layout, visible, [], 'tasks', -1, true)).toBeUndefined()
  const moved = moveLayoutTab(layout, visible, [], 'files', 0, true)!
  expect(moved.active).toBe('files')
  expect(moved.layout[1]).toEqual(layout[1])
  expect(layout).toHaveLength(3)
  const parsed = parseLayout(moved.layout, layoutFields(moved.layout), {
    revision: 'one', maxHops: 1, object: 'Order', fields: {},
  })!
  const tabs = layoutTabs(parsed, activityTabs, enabled, translate)
  expect(tabs.map(tab => tab.name)).toEqual(['Main', 'files', 'Plan', 'tasks', 'history'])
  const back = moveLayoutTab(parsed, tabs, moved.keys, 'files', 3, true)!
  expect(layoutTabs(back.layout, activityTabs, enabled, translate).map(tab => tab.name))
    .toEqual(['Main', 'Plan', 'tasks', 'history', 'files'])
  expect(layoutTabs(back.layout, activityTabs, { ...enabled, files: false, tasks: false }, translate).map(tab => tab.name))
    .toEqual(['Main', 'Plan', 'history'])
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
