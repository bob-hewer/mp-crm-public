import { expect, test } from './iam'
import type { CardSettings } from '../src/workspace/schema'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'

export async function expectListFit(bar: Locator, ...entries: Locator[]) {
  const toolbar = (await bar.boundingBox())!
  for (const [index, entry] of entries.entries()) {
    await expect(entry).toBeInViewport({ ratio: 1 })
    const area = (await entry.boundingBox())!
    expect(area.x).toBe(toolbar.x + 10)
    expect(area.width).toBe(Math.min(960, toolbar.width - 20))
    if (!index) expect(area.y).toBe(toolbar.y + toolbar.height + 5)
  }
}

export async function expectColumns(panel: Locator, count: 1 | 2 | 3) {
  await expect(panel).toHaveAttribute('data-card-columns', String(count))
  // Each column keeps the 640 px canvas, with a 5 px gap and 10 px outer insets.
  await expect(panel).toHaveCSS('width', 640 * count + 5 * (count - 1) + 20 + 'px')
}

export const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
export const actions = ['read', 'create', 'update', 'delete', 'restore']
export const steps = ['new', 'work', 'review', 'won', 'lost', 'other']
export const fields = Object.fromEntries(['name', 'stage'].map(key => [key, {
  type: key === 'name' ? 'short_text' : 'enum', multiple: false, create: true, update: key === 'name',
  settings: key === 'stage' ? { label: 'Stage', options: steps } : { label: 'Subject' },
  attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq'] }],
}]))
export const schema = {
  revision: 'r', maxHops: 2, object: 'Order', titleField: 'name', fields,
}

export function setupWorkspace() {
  let order: Awaited<ReturnType<typeof workspaceRoutes>>
  test.beforeEach(async ({ page, iam }) => {
    iam.state = 'authenticated'
    iam.canManageTheme = true
    order = await workspaceRoutes(page)
  })
  return () => order
}

export async function orderCardModes(page: Page, settings: CardSettings) {
  await page.route('**/api/web/records', route => route.fulfill({ json: {
    revision: 'r', items: [{ object: 'Order', navigation: true, label: 'Orders', actions, ...settings }],
  } }))
}

export async function openLiveWorkspace(page: Page, path: string) {
  // window.load can precede the lazy workspace request. Its ACL revision enables the live subscription.
  await Promise.all([page.waitForResponse('**/api/web/workspace'), page.goto(path)])
}

export async function watchWorkspace(page: Page, record?: (socket: WebSocketRoute, body: { id?: string }) => void) {
  const sessions: WebSocketRoute[] = []
  await page.routeWebSocket('**/api/web/live', socket => socket.onMessage(message => {
    const body = JSON.parse(String(message))
    if (body.object || body.query || 'field' in body) return record?.(socket, body)
    expect(body).toEqual({ csrfToken: 'fixture-session-csrf' })
    sessions.push(socket)
    socket.send(JSON.stringify({ type: 'ready', personal: true, presence: [], cursor: 0 }))
  }))
  return {
    sessions,
    notify(...settings: string[]) {
      sessions.at(-1)!.send(JSON.stringify({ type: 'update', settings, cursor: 0, presence: [] }))
    },
  }
}

export async function workspaceRoutes(page: Page) {
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  let preview: unknown
  const sockets = new Map<WebSocketRoute, number>()
  const visits = [{ stage: 'new', enteredAt: '2026-03-20T08:30:00Z', durationSeconds: 3781 }]
  const row = { id, version: 1, values: { name: 'First', stage: 'new' } }
  let layout: object | undefined
  let revision = 1
  const draftValues = {}
  let cursor = 0
  function frame(ws: WebSocketRoute, selection: number, ready = false) {
    ws.send(JSON.stringify({ type: ready ? 'ready' : 'update', cursor: ++cursor, selection,
      page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
  }
  await page.routeWebSocket('**/api/web/live', ws => {
    ws.onMessage(message => {
      if ('field' in JSON.parse(String(message))) return
      // Only a subscribed socket may receive updates, after its first ready frame.
      const selection = (sockets.get(ws) ?? 0) + 1
      sockets.set(ws, selection)
      frame(ws, selection, selection === 1)
    })
    ws.onClose(() => sockets.delete(ws))
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const path = new URL(req.url()).pathname.slice('/api/web/records'.length).replace('/Order', '')
    const send = (json: object) => route.fulfill({ json })
    if (req.method() !== 'GET') expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    switch (req.method() + ' ' + path) {
      case 'GET ': return send({ revision: 'r', items: [{ object: 'Order', navigation: true, label: 'Orders', actions }] })
      case 'GET /schema': return send(schema)
      case 'GET /views': return send({ items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false })
      case 'POST /capabilities': return send({ revision: 'r', items: [{ id, version: row.version, actions }] })
      case 'GET /layouts/create': return route.fulfill({ status: 404 })
      case 'GET /layouts/compact': return layout
        ? send({ layout, schema: { ...schema, titleField: undefined } }) : route.fulfill({ status: 404 })
      case 'PUT /layouts/compact':
        expect(req.postDataJSON()).toMatchObject({ version: 0, revision: 'r' })
        layout = { ...req.postDataJSON(), version: 1 }
        return send(layout!)
      case 'POST /drafts':
        expect(req.postData()).toBeNull()
        return route.fulfill({ status: 201, json: { id, revision, values: {} } })
      case 'GET /drafts/' + id: return send({ id, revision, values: draftValues })
      case 'DELETE /drafts/' + id:
        expect(new URL(req.url()).searchParams.get('revision')).toBe(String(revision))
        return route.fulfill({ status: 204 })
      case 'PATCH /drafts/' + id:
        expect(req.postDataJSON().revision).toBe(revision)
        Object.assign(draftValues, req.postDataJSON().values)
        return send({ id, revision: ++revision, values: draftValues })
      case 'POST /drafts/' + id + '/save':
        expect(req.postDataJSON()).toEqual({ revision })
        expect(draftValues).toMatchObject({ name: 'Second' })
        Object.assign(row.values, draftValues)
        return route.fulfill({ status: 201, json: row })
      case 'GET /' + id + '/pipeline': {
        const { stage } = row.values
        const ended = ['lost', 'won'].includes(stage)
        const transitions = ended ? [{ from: stage, to: 'new', kind: 'reopen' }] : [
          ...(stage === 'new' ? [{ from: stage, to: 'work', kind: 'move' }, { from: stage, to: 'review', kind: 'move', required: ['name'] }] : []),
          { from: stage, to: 'lost', kind: 'cancel' }, { from: stage, to: 'won', kind: 'complete' },
        ]
        return send({ field: 'stage', stage, kind: ended ? stage === 'lost' ? 'failure' : 'success' : 'normal', version: row.version, modelRevision: 'r',
          transitions, history: visits })
      }
      case 'PATCH /' + id:
        expect(req.postDataJSON()).toEqual({ version: row.version, values: { name: 'Updated' } })
        row.values.name = 'Updated'
        row.version++
        for (const [ws, selection] of sockets) frame(ws, selection)
        return send(row)
      case 'POST /' + id + '/transition-preview': {
        expect(req.headers()['idempotency-key']).toBeUndefined()
        const body = req.postDataJSON()
        const values = { ...row.values, ...body.values, stage: body.to }
        if (body.to === 'review' && (!values.name || values.name === 'Blocked')) return route.fulfill({ status: 400, json: {
          error: 'validation_failed', issues: [{ object: 'Order', id, field: 'name', code: values.name ? 'invalid_when' : 'required' }],
        } })
        preview = body
        return send({ id, version: row.version + 1, values })
      }
      case 'POST /' + id + '/transition':
        expect(req.headers()['idempotency-key']).toBeTruthy()
        expect(req.postDataJSON()).toEqual(preview)
        preview = undefined
        if (req.postDataJSON().to === 'review') {
          expect(req.postDataJSON().values).toEqual({ name: 'Allowed' })
          row.values.name = 'Allowed'
        } else expect(req.postDataJSON()).toEqual({ version: row.version, modelRevision: 'r', to: expect.stringMatching(/^(work|won|new|lost)$/), values: {} })
        row.values.stage = req.postDataJSON().to
        visits.unshift({ stage: row.values.stage, enteredAt: '2026-03-20T09:33:01Z', durationSeconds: 0 })
        row.version++
        for (const [ws, selection] of sockets) frame(ws, selection)
        return send(row)
      default: return route.fallback()
    }
  })
  return row
}

export async function columnWorkspace(page: Page, defaults = {}, personal = {}) {
  const snapshot = {
    workspace: { formatVersion: 1, revision: 3, values: defaults },
    personal: { revision: 2, values: personal }, canManage: true,
  }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: snapshot }))
  for (const [layer, path] of [['workspace', 'admin/workspace'], ['personal', 'workspace/preferences']] as const) {
    await page.route('**/api/web/' + path, route => {
      expect(route.request().method()).toBe('PUT')
      expect(route.request().headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const body = route.request().postDataJSON()
      expect(body.revision).toBe(snapshot[layer].revision)
      if (layer === 'personal') expect(body.workspaceRevision).toBe(snapshot.workspace.revision)
      else expect(body.formatVersion).toBe(snapshot.workspace.formatVersion)
      snapshot[layer].revision++
      snapshot[layer].values = body.values
      return route.fulfill({ json: snapshot })
    })
  }
  return snapshot
}

// A native scroll can arrive after the wheel or pointer action resolves.
// Capture the editor's scroll too when it shares the outer card's thumb.
export async function scrollAndPaint(viewport: Locator, act: () => Promise<void>, elapsed: number) {
  const event = await viewport.evaluateHandle(el => ({
    scrolled: new Promise<void>(resolve => el.addEventListener('scroll', () => resolve(), { once: true, capture: true })),
  }))
  try {
    await act()
    await event.evaluate(({ scrolled }) => scrolled)
    await viewport.page().clock.runFor(elapsed)
  } finally {
    await event.dispose()
  }
}

export async function expectEntrySubmit(button: Locator, enabled: boolean) {
  await expect(button).toBeVisible()
  await expect(button).toBeEnabled({ enabled })
  await expect(button).toHaveCSS('opacity', enabled ? '1' : '0.5')
  await expect(button).toHaveCSS('height', '32px')
  const primary = await button.evaluate(node => {
    const probe = document.createElement('span')
    probe.style.backgroundColor = 'var(--primary)'
    probe.style.color = 'var(--primary-foreground)'
    node.append(probe)
    const { backgroundColor, color } = getComputedStyle(probe)
    probe.remove()
    return { backgroundColor, color }
  })
  await expect(button).toHaveCSS('background-color', primary.backgroundColor)
  await expect(button).toHaveCSS('color', primary.color)
  const { radius, width, height, x, y } = await button.evaluate(node => {
    const box = node.getBoundingClientRect()
    const icon = node.querySelector('svg')!.getBoundingClientRect()
    return { radius: parseFloat(getComputedStyle(node).borderTopLeftRadius), width: box.width, height: box.height,
      x: icon.x + icon.width / 2 - box.x, y: icon.y + icon.height / 2 - box.y }
  })
  expect(radius).toBeGreaterThanOrEqual(width / 2)
  expect(Math.abs(width - height)).toBeLessThan(0.05)
  expect(Math.abs(x - width / 2)).toBeLessThan(1)
  expect(Math.abs(y - height / 2)).toBeLessThan(1)
}
