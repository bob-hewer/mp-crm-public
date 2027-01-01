import type { WebSocketRoute } from '@playwright/test'
import { expect, test } from './iam'
import { id, openLiveWorkspace, setupWorkspace } from './workspace-fixture'

const currentOrder = setupWorkspace()
test.use({ viewport: { width: 1800, height: 950 } })

test.beforeEach(async ({ page }) => {
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    aclRevision: 1, canManage: true, personal: { revision: 0, values: {} },
    workspace: { revision: 1, formatVersion: 1, values: {} },
  } }))
})

function snapshot(selection: number) {
  return { type: selection === 1 ? 'ready' : 'update', cursor: selection, selection,
    page: { items: [currentOrder()], order: [id], total: 1, nextCursor: '' } }
}

// Count physical connections at the browser boundary, bypassing routeLive.
test('one socket carries personal updates, the table and the docked card independently', async ({ page }) => {
  const sockets = new Set<WebSocketRoute>()
  const active = new Map<number, 'personal' | 'table' | 'card'>()
  let opened = 0
  let last = 0
  await page.routeWebSocket('**/api/web/live', socket => {
    opened++
    sockets.add(socket)
    const selections = new Map<number, number>()
    socket.onClose(() => {
      sockets.delete(socket)
      for (const stream of selections.keys()) active.delete(stream)
    })
    socket.onMessage(data => {
      const { stream, ...body } = JSON.parse(String(data))
      expect(Number.isSafeInteger(stream)).toBe(true)
      if (!selections.has(stream)) {
        expect(stream).toBeGreaterThan(last)
        last = stream
        expect(body.csrfToken).toBe('fixture-session-csrf')
        selections.set(stream, 0)
        if (!body.object) {
          expect(body).toEqual({ csrfToken: 'fixture-session-csrf' })
          active.set(stream, 'personal')
          return socket.send(JSON.stringify({ stream, type: 'ready', personal: true, cursor: 0, presence: [] }))
        }
        expect(body.object).toBe('Order')
        if (body.id) expect(body.id).toBe(id)
        active.set(stream, body.id ? 'card' : 'table')
      } else if (body.unsubscribe) {
        expect(body).toEqual({ unsubscribe: true })
        selections.delete(stream)
        active.delete(stream)
        return
      } else if ('field' in body) {
        expect(active.get(stream)).toBe('card')
        expect(body).toEqual({ field: expect.any(String) })
        return
      } else {
        expect(body).toEqual({ query: expect.any(Object) })
      }
      expect(body.query.fields).toContain('name')
      const selection = selections.get(stream)! + 1
      selections.set(stream, selection)
      socket.send(JSON.stringify({ stream, ...snapshot(selection) }))
    })
  })
  await openLiveWorkspace(page, '/crm/Order')
  const link = page.getByRole('table').getByRole('link', { name: 'First', exact: true })
  const card = page.getByRole('region', { name: 'Record', exact: true })
  const subscriptions = () => [...active.values()].sort()
  await expect(link).toBeVisible()
  await expect.poll(subscriptions).toEqual(['personal', 'table'])
  expect(sockets.size).toBe(1)
  expect(opened).toBe(1)
  await link.click()
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue('First')
  await expect.poll(subscriptions).toEqual(['card', 'personal', 'table'])
  expect(sockets.size).toBe(1)
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(subscriptions).toEqual(['personal', 'table'])
  await expect(link).toBeVisible()
  expect(sockets.size).toBe(1)
  expect(opened).toBe(1)
})

for (const failure of ['closed', 'silent']) test('the table and card load authorized HTTP snapshots when WebSocket is ' + failure, async ({ page }) => {
  let attempts = 0
  const snapshots = new Set<string>()
  await page.routeWebSocket('**/api/web/live', socket => {
    attempts++
    if (failure === 'closed') return socket.close({ code: 1013 })
  })
  await page.route('**/api/web/live/snapshot', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    expect(body).toEqual({ object: 'Order', ...('id' in body && { id }), query: expect.any(Object) })
    expect(body.query.fields).toContain('name')
    snapshots.add(body.id ? 'card' : 'table')
    return route.fulfill({ json: snapshot(1) })
  })
  await openLiveWorkspace(page, '/crm/Order')
  await page.getByRole('table').getByRole('link', { name: 'First', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record', exact: true })
  const title = card.locator('[data-card-title]').getByRole('textbox')
  await expect(title).toHaveValue('First')
  expect(attempts).toBeGreaterThan(0)
  expect([...snapshots].sort()).toEqual(['card', 'table'])
  await title.fill('Updated')
  await title.press('Enter')
  await expect(page.getByRole('table').getByRole('link', { name: 'Updated', exact: true })).toBeVisible()
  await expect(title).toHaveValue('Updated')
})
