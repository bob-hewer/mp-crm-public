import { act, render, renderHook, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import { ShellViews } from './ShellViews'
import { useShellLabels } from './shell-labels'
import { administrator, availableKinds, availableViews, newView, useShellViews } from './shell-views'

afterEach(() => localStorage.removeItem('mp-crm.storybook.views.v1'))

function TaskViews() {
  const views = useShellViews('personal', administrator)
  const context = {
    t: useShellLabels('en'), dark: false, locale: 'en', viewer: administrator,
    setLocale: vi.fn(), setDark: vi.fn(), setViewer: vi.fn(),
  } as const
  return <ShellViews object="personal" context={context} views={views}>
    {views.view.hierarchical ? 'Nested tasks' : 'Flat tasks'}
  </ShellViews>
}

it('creates a personal task list from the keyboard with its preset and restores the selected tab', async () => {
  const user = userEvent.setup()
  const { unmount } = render(<TaskViews />)
  screen.getByRole('button', { name: 'Add view' }).focus()
  await user.keyboard('{Enter}')
  await screen.findByRole('menuitem', { name: 'List' })
  await user.keyboard('{ArrowDown}{Enter}')
  expect(await screen.findByRole('tab', { name: 'List 2', selected: true })).toBeVisible()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.getByText('Nested tasks')).toBeVisible()
  unmount()
  render(<TaskViews />)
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
