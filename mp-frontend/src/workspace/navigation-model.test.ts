import { expect, it } from 'vitest'
import { z } from 'zod'
import { destination, sectionPath } from './section-destinations'
import { workspaceStorage } from './workspace-state'
import { buildEntries, canNest, linkTarget, moveEntry, navigationDocument, removeEntry, type NavigationEntry } from './navigation-model'

const items = ['Order', 'Invoice', 'User'].map(object => ({ object, navigation: object !== 'User', actions: ['read'] }))
const id = '1c575f49-85c3-493f-9539-f04e01f3cbaf'

it('keeps destinations separate by subject and checks routes against the current catalog', () => {
  const store = workspaceStorage('first')
  const access = {
    objectArea: (key: string) => key === 'Order' ? 'crm' as const : undefined,
    tasks: true, taskSource: (key: string) => key === 'Order', trash: (key: string) => key === 'Order',
    setting: (key: string) => key === 'settings',
  }
  store.write('section.crm', { object: 'Order', section: 'record', key: id })
  store.write('section.settings', { object: 'settings', section: 'Order' })
  const restored = workspaceStorage('first')
  const record = restored.read('section.crm', destination)!
  expect(workspaceStorage('second').read('section.crm', destination)).toBeUndefined()
  expect(sectionPath('crm', record, access)).toBe('/Order/record/' + id)
  expect(sectionPath('settings', restored.read('section.settings', destination)!, access)).toBe('/settings/Order')
  expect(sectionPath('settings', { object: 'settings', section: 'transfer' }, access)).toBeUndefined()
  expect(sectionPath('tasks', { object: 'tasks', section: 'crm-Order' }, access)).toBe('/tasks/crm-Order')
  expect(sectionPath('tasks', { object: 'tasks', section: 'crm-Unknown' }, access)).toBeUndefined()
  expect(sectionPath('crm', record, { ...access, objectArea: () => undefined })).toBeUndefined()
  expect(sectionPath('crm', { object: '../admin' }, access)).toBeUndefined()
  expect(sectionPath('settings', record, access)).toBeUndefined()
  expect(restored.read('section.settings', z.number())).toBeUndefined()
  store.write('section.settings', undefined)
  store.write('section.crm', undefined)
})
const folder: NavigationEntry = { id, kind: 'folder', parentId: null, label: 'Sales', icon: 'folder', color: '#cccccc' }
const link: NavigationEntry = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', kind: 'link',
  label: 'News', target: 'https://example.org/news', parentId: id }
const separator: NavigationEntry = { id: '105d51fc-1b22-4dea-8b5e-695403f9cb8b', kind: 'separator', parentId: null }
const work: NavigationEntry = { id: '84833e4e-9af7-4e41-9b9e-89dc5dd7156c', kind: 'section', parentId: null, label: 'Work' }
const reports: NavigationEntry = { id: '95406760-f784-4ab9-8593-a251d1ea279e', kind: 'section', parentId: null, label: 'Reports' }

it('preserves explicit removals, appends new destinations and omits inaccessible objects', () => {
  const [order] = buildEntries([], items.slice(0, 1))
  const removed = removeEntry([order], order.id)
  expect(buildEntries(removed, items)).toEqual([
    { ...order, hidden: true }, { id: 'object-Invoice', kind: 'object', parentId: null, objectKey: 'Invoice' },
  ])
})

it('preserves sibling order when a folder is removed and prevents nested folders', () => {
  const rows = buildEntries([folder, link], items)
  const order = rows[2]
  const invoice = rows[3]
  expect(canNest(folder, folder)).toBe(false)
  expect(canNest(folder, link)).toBe(true)
  const moved = moveEntry(rows, order.id, id, link.id)
  expect(moved.map(item => item.id)).toEqual([id, order.id, link.id, invoice.id])
  expect(moveEntry(moved, folder.id, folder.id)).toBe(moved)
  expect(moveEntry(moved, order.id, link.id)).toBe(moved)
  expect(removeEntry(moved, id)).toEqual([order, { ...link, parentId: null }, invoice])
  expect(moveEntry(moved, link.id, null, invoice.id).find(entry => entry.id === link.id)?.parentId).toBeNull()
})

it('accepts a separator at the root and between folder items without a caption or a target', () => {
  const order: NavigationEntry = { id: 'object-Order', kind: 'object', objectKey: 'Order', parentId: folder.id }
  const rows = [folder, order, link, separator]
  expect(navigationDocument.parse(rows)).toEqual(rows)
  expect(canNest(folder, separator)).toBe(true)
  const moved = moveEntry(rows, separator.id, folder.id, link.id)
  expect(navigationDocument.parse(moved)).toEqual([folder, order, { ...separator, parentId: folder.id }, link])
  expect(moveEntry(moved, separator.id, null)).toEqual(rows)
  expect(removeEntry(moved, folder.id)).toEqual([{ ...order, parentId: null }, separator, { ...link, parentId: null }])
  expect(removeEntry(moved, separator.id)).toEqual([folder, order, link])
  for (const invalid of [{ id: 'invalid' }, { parentId: link.id }, { label: 'Line' }, { target: '/crm' }]) {
    expect(navigationDocument.safeParse([folder, link, { ...separator, ...invalid }]).success).toBe(false)
  }
})

it('moves a whole section with hidden objects and keeps folder children in their original order', () => {
  const [order, invoice] = buildEntries([], items)
  const hidden: NavigationEntry = { id: 'object-Lead', kind: 'object', objectKey: 'Lead', parentId: null, hidden: true }
  const nested = { ...separator, parentId: folder.id }
  // The stored order of siblings matters even when their rows straddle a section boundary.
  const rows = [order, work, folder, link, hidden, reports, invoice, nested]
  const moved = moveEntry(rows, work.id, null)
  expect(navigationDocument.parse(moved)).toEqual([order, reports, invoice, work, folder, link, hidden, nested])
  expect(moveEntry(moved, work.id, null, reports.id)).toEqual([order, work, folder, link, hidden, nested, reports, invoice])
  expect(removeEntry(moved, work.id)).toEqual([order, reports, invoice, folder, link, hidden, nested])
})

it('restricts section drops to section boundaries while individual items move freely between groups', () => {
  const [order] = buildEntries([], items)
  const rows = [work, folder, link, reports, order]
  expect(moveEntry(rows, work.id, folder.id)).toBe(rows)
  expect(moveEntry(rows, work.id, null, order.id)).toBe(rows)
  expect(moveEntry(rows, reports.id, null, reports.id)).toBe(rows)
  expect(moveEntry(rows, order.id, null, reports.id)).toEqual([work, folder, link, order, reports])
  const nested = moveEntry(rows, order.id, folder.id, link.id)
  expect(nested).toEqual([work, folder, { ...order, parentId: folder.id }, link, reports])
  expect(moveEntry(nested, order.id, null)).toEqual(rows)
})

it('rejects broken, duplicate and incompatible documents', () => {
  expect(navigationDocument.safeParse([folder, link]).success).toBe(true)
  for (const invalid of [[folder, folder], [link], [{ ...folder, parentId: id }], [{ ...folder, unknown: true }]]) {
    expect(navigationDocument.safeParse(invalid).success).toBe(false)
  }
})

it('keeps permitted link schemes, query and fragment, and checks the current object catalog for internal routes', () => {
  const allowed = new Set(['Order'])
  for (const url of ['mailto:help@example.org', 'tel:+12025550129', 'https://example.org/news?lang=en#topic',
    'http://example.org/', '/crm/Order?view=mine', '/crm/calendar']) {
    expect(linkTarget(url, allowed)).toBeDefined()
  }
  for (const url of ['javascript:void(0)', '//example.org', 'https://staff@example.org', 'https://example.org/%0a',
    '/crm/User', '/crm/Hidden', '/unknown', '/crm/Order/record/' + id, '/crm/%2f%2fother']) {
    expect(linkTarget(url, allowed)).toBeUndefined()
  }
})
