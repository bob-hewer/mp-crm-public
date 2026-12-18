import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { viewTabLayout } from '../SortableViewTab'
import { ShellViews } from './ShellViews'
import { useShellLabels } from './shell-labels'
import { administrator, availableKinds, availableViews, newView, useShellViews } from './shell-views'

afterEach(() => localStorage.removeItem('mp-crm.storybook.views.v1'))

function SampleViews({ object }: { object: 'personal' | 'contacts' }) {
  const views = useShellViews(object, administrator)
  const context = {
    t: useShellLabels('en'), dark: false, locale: 'en', viewer: administrator,
    setLocale: vi.fn(), setDark: vi.fn(), setViewer: vi.fn(),
  } as const
  return <ShellViews object={object} context={context} views={views}>
    {object === 'contacts' ? 'Contacts' : views.view.hierarchical ? 'Nested tasks' : 'Flat tasks'}
  </ShellViews>
}

it('adds a CRM view with the keyboard and offers commands for the new selection in the same menu', async () => {
  const user = userEvent.setup()
  render(<SampleViews object="contacts" />)
  const settings = screen.getByRole('button', { name: 'View settings' })
  expect(screen.getByRole('tablist')).not.toContainElement(settings)
  expect(screen.queryByRole('button', { name: 'Add view' })).toBeNull()
  settings.focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'Add' })
  await user.keyboard('{ArrowRight}')
  await screen.findByRole('menuitem', { name: 'Table' })
  expect(screen.queryByRole('menuitem', { name: 'Calendar' })).toBeNull()
  await user.keyboard('{ArrowDown}{Enter}')
  expect(await screen.findByRole('tab', { name: 'List 2', selected: true })).toBeVisible()
  await user.click(settings)
  expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
    'Add', 'Rename tab', 'View settings', 'Delete view',
  ])
  expect(screen.getAllByRole('separator')).toHaveLength(2)
  await user.click(screen.getByRole('menuitem', { name: 'Rename tab' }))
  const editor = await screen.findByRole('textbox', { name: 'View name' })
  expect(screen.getByRole('tablist')).toContainElement(editor)
  await user.clear(editor)
  await user.keyboard('Updated{Enter}')
  expect(screen.getByRole('tab', { name: 'Updated', selected: true })).toHaveFocus()
})

it('keeps hidden positions unless a move crosses the selected fifth slot', () => {
  const items = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(value => ({ value, name: value }))
  const reorder = vi.fn()
  const props = { items, active: 'g', reorder, select: vi.fn() }
  const layout = viewTabLayout({ ...props, overflowLabel: 'Other views' })
  expect(layout.visible.map(item => item.value)).toEqual(['a', 'b', 'c', 'd', 'g'])
  expect(layout.overflow?.items.map(item => item.id)).toEqual(['e', 'f'])
  layout.moveTab('g', 5)
  expect(reorder).not.toHaveBeenCalled()
  layout.moveTab('b', 0)
  expect(reorder).toHaveBeenLastCalledWith(['b', 'a', 'c', 'd', 'e', 'f', 'g'])
  layout.moveTab('b', 4)
  expect(reorder).toHaveBeenLastCalledWith(['a', 'c', 'd', 'g', 'b', 'e', 'f'])
  expect(viewTabLayout({ ...props, active: 'missing', overflowLabel: 'Other views' }).visible).toHaveLength(4)
  expect(viewTabLayout(props).visible).toEqual(items)
})

it('creates a personal task list from the keyboard with its preset and restores the selected tab', async () => {
  const user = userEvent.setup()
  const { unmount } = render(<SampleViews object="personal" />)
  expect(screen.getByRole('tablist')).toContainElement(screen.getByRole('button', { name: 'View settings' }))
  screen.getByRole('button', { name: 'Add view' }).focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'List' })
  await user.keyboard('{ArrowDown}{Enter}')
  expect(await screen.findByRole('tab', { name: 'List 2', selected: true })).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Nested tasks')).toBeVisible()
  unmount()
  render(<SampleViews object="personal" />)
  expect(screen.getByRole('tab', { name: 'List 2', selected: true })).toBeVisible()
  expect(screen.getByText('Nested tasks')).toBeVisible()
})

it('offers calendars only for scheduled sample objects and task lists', () => {
  for (const object of ['contacts', 'companies'] as const) {
    expect(availableKinds(object)).toEqual(['table', 'list', 'kanban'])
  }
  for (const object of ['deals', 'projects', 'personal', 'team', 'production'] as const) {
    expect(availableKinds(object)).toContain('calendar')
  }
  expect(newView('personal', administrator, 'list', 'tasks')).toMatchObject({ hierarchical: true, showDone: true })
  expect(newView('deals', administrator, 'list', 'list').hierarchical).toBe(false)
  expect(newView('deals', administrator, 'kanban', 'board').group).toBe('stage')
})

it('keeps the available tab order when an older selection refers to an unsupported calendar', () => {
  const key = 'contacts/' + administrator
  const legacy = newView('contacts', administrator, 'calendar', 'legacy')
  const list = newView('contacts', administrator, 'list', 'custom')
  const { active, tabs } = availableViews({
    views: [legacy, list],
    selected: { [key]: legacy.id },
    tabOrders: { [key]: [legacy.id, list.id] },
  }, 'contacts', administrator)
  expect(active).toBe(list)
  expect(tabs.map(tab => tab.kind)).toEqual(['list', 'table', 'list', 'kanban'])
})

it('selects the previous view after deletion, falls forward at the start and remembers the selection', () => {
  const { result, unmount } = renderHook(() => useShellViews('contacts', administrator))
  const [table, list, board] = result.current.tabs
  const custom = newView('contacts', administrator, 'list', 'custom')
  act(() => result.current.save(custom))
  act(() => result.current.remove!())
  expect(result.current.view.id).toBe(board.id)
  act(() => result.current.save(custom))
  act(() => result.current.reorderTabs([custom.id, board.id, table.id, list.id]))
  act(() => result.current.remove!())
  expect(result.current.view.id).toBe(board.id)
  unmount()
  const restored = renderHook(() => useShellViews('contacts', administrator))
  expect(restored.result.current.view.id).toBe(board.id)
  expect(restored.result.current.tabs.map(tab => tab.id)).toEqual([board.id, table.id, list.id])
})

it('rejects publishing a personal tab as a shared view for a regular viewer', () => {
  const { result } = renderHook(() => useShellViews('deals', 'contact2'))
  const view = newView('deals', 'contact2', 'table', 'personal')
  act(() => result.current.save({ ...view, scope: 'shared' }))
  expect(result.current.tabs.some(tab => tab.id === view.id)).toBe(false)
})

it('renames a built-in tab personally without replacing its saved sort with a manual order', () => {
  const { result } = renderHook(() => useShellViews('deals', administrator))
  const sort = [{ field: 'title', desc: false }] as const
  act(() => result.current.save({ ...newView('deals', administrator, 'list', 'contact1-list'), sort: [...sort] }))
  act(() => result.current.onReorder(['deals-2', 'deals-1']))
  act(() => result.current.rename('My deals'))
  expect(result.current.order).toEqual(['deals-2', 'deals-1'])
  expect(result.current.tabs.find(tab => tab.name === 'My deals')?.sort).toEqual(sort)
  expect(result.current.canPublish).toBe(false)
  expect(result.current.remove).toBeUndefined()
})
