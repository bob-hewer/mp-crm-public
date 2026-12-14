import { expect, test } from './iam'
import type { WebSocketRoute } from '@playwright/test'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const actions = ['read', 'create', 'update', 'delete', 'restore']
const steps = ['new', 'work', 'review', 'won', 'lost', 'other']
const fields = Object.fromEntries(['name', 'stage'].map(key => [key, {
  type: key === 'name' ? 'short_text' : 'enum', multiple: false, create: true, update: key === 'name',
  settings: key === 'stage' ? { label: 'Stage', options: steps } : { label: 'Subject' },
  attributes: [{ key, role: 'value', kind: 'text', sortable: true, operators: ['eq'] }],
}]))
const schema = {
  revision: 'r', maxHops: 2, object: 'Order', titleField: 'name', fields,
}
test.beforeEach(async ({ page, iam }) => {
  iam.state = 'authenticated'
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  let preview: unknown
  const sockets = new Set<WebSocketRoute>()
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
    sockets.add(ws)
    let selection = 0
    ws.onMessage(() => frame(ws, ++selection, selection === 1))
    ws.onClose(() => sockets.delete(ws))
  })
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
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
      case 'GET /layouts/compact': return route.fulfill({ status: 404 })
      case 'GET /layouts/detail': return layout ? send({ layout, schema }) : route.fulfill({ status: 404 })
      case 'PUT /layouts/detail':
        expect(req.postDataJSON()).toMatchObject({ version: 0, revision: 'r' })
        layout = { ...req.postDataJSON(), version: 1 }
        return send(layout!)
      case 'POST /drafts':
        expect(req.postData()).toBeNull()
        return route.fulfill({ status: 201, json: { id, revision, values: {} } })
      case 'GET /drafts/' + id: return send({ id, revision, values: draftValues })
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
        return send({ field: 'stage', stage, kind: ended ? 'success' : 'normal', version: row.version, modelRevision: 'r',
          transitions, history: visits })
      }
      case 'PATCH /' + id:
        expect(req.postDataJSON()).toEqual({ version: row.version, values: { name: 'Updated' } })
        row.values.name = 'Updated'
        row.version++
        for (const ws of sockets) frame(ws, 1)
        return send(row)
      case 'POST /' + id + '/transition-preview':
        expect(req.headers()['idempotency-key']).toBeUndefined()
        if (req.postDataJSON().values.name === 'Blocked') return route.fulfill({ status: 400, json: {
          error: 'invalid', issues: [{ field: 'name', code: 'required' }],
        } })
        preview = req.postDataJSON()
        return send(row)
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
        for (const ws of sockets) frame(ws, 1)
        return send(row)
      default: return route.fallback()
    }
  })
})

test('object navigation, live row, expanded workspace, stage action and return', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('button', { name: 'Open CRM' }).click()
  await page.getByRole('row', { name: /First/ }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card).toBeVisible()
  await card.getByRole('button', { name: 'Expand' }).click()
  expect((await card.boundingBox())!.width).toBe((await page.getByTestId('work-area').boundingBox())!.width)
  await expect(card.locator('[aria-current=step]')).toHaveText('new')
  await expect(card.getByRole('button', { name: 'other', exact: true })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'review', exact: true })).toBeVisible()
  const size = async (name: string) => (await card.getByRole('button', { name, exact: true }).boundingBox())!
  expect((await size('work')).x).toEqual((await size('review')).x)
  expect((await size('won')).height).toBeLessThan((await size('Stage history')).height)
  await card.getByRole('button', { name: 'Stage history' }).click()
  await expect(page.getByRole('dialog')).toContainText('01:03:01')
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await card.getByRole('button', { name: 'work', exact: true }).click()
  await expect(card.locator('[aria-current=step]')).toHaveText('work')
  await expect(card.getByRole('button', { name: 'new', exact: true })).toBeDisabled()
  await expect(card.getByRole('button', { name: 'lost', exact: true })).toBeVisible()
  await card.getByRole('button', { name: 'won', exact: true }).click()
  await card.getByRole('button', { name: 'Reopen' }).click()
  await page.getByRole('menuitem', { name: 'new' }).click()
  await expect(card.locator('[aria-current=step]')).toHaveText('new')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
})

test('creation uses one draft across reload and switches to the saved card', async ({ page }) => {
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-field-type=short_text] input')
  await title.fill('Second')
  await card.getByRole('button', { name: 'Save draft' }).click()
  await expect(card.getByText('Draft saved')).toBeVisible()
  await page.reload()
  await expect(title).toHaveValue('Second')
  await card.getByRole('button', { name: 'Create record' }).click()
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await expect(title).toHaveValue('Second')
})

test('publish tabs with admin controls and show the result on a card', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  const field = card.locator('[data-field-type=short_text]').first()
  await expect(field).toBeVisible()
  const before = await field.boundingBox()
  await card.getByRole('button', { name: 'Card layout' }).click()
  expect(await field.boundingBox()).toEqual(before)
  await card.getByRole('button', { name: 'Layout options' }).click()
  await page.getByRole('button', { name: 'Add tab' }).click()
  await page.getByRole('textbox', { name: 'Tab name' }).fill('Delivery')
  await expect(page.getByRole('dialog').locator('[data-field-usage=card]')).toHaveCount(0)
  const dialog = page.getByRole('dialog')
  const height = await dialog.getByRole('textbox', { name: 'Tab name' }).evaluate(el => el.closest('.control-frame')!.getBoundingClientRect().height)
  expect((await dialog.getByRole('button', { name: 'Apply' }).boundingBox())!.height).toBe(height)
  await page.getByRole('button', { name: 'Apply' }).click()
  await card.getByRole('button', { name: 'Layout options' }).click()
  await page.getByRole('button', { name: 'Publish layout' }).click()
  await expect(card.getByRole('button', { name: 'Card layout' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Delivery' })).toBeVisible()
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(page.getByRole('tab', { name: 'Delivery' })).toBeVisible()
})

test('edits an authorized field and sees the new version in the list', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-field-type=short_text] input')
  await title.fill('Updated')
  await title.press('Enter')
  await expect(card.getByRole('heading', { name: 'Updated' })).toBeVisible()
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('row', { name: /Updated/ })).toBeVisible()
})

test('layout mode swaps two live fields and can discard the preview without a write', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Card layout' }).click()
  const placements = card.locator('[data-placement]')
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
  const from = (await placements.first().boundingBox())!
  const to = (await placements.last().boundingBox())!
  await page.mouse.move(from.x + 120, from.y + 10)
  await page.mouse.down()
  await page.mouse.move(to.x + 120, to.y + 20, { steps: 12 })
  await page.mouse.up()
  await expect(placements.first()).toHaveAttribute('data-placement', 'stage')
  await card.getByRole('button', { name: 'Layout options' }).click()
  await page.getByRole('button', { name: 'Reset layout' }).click()
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
})

test('transition input stays editable after failed preview and cancel is a separate action', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await card.getByRole('button', { name: 'review', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const input = dialog.locator('[data-field-usage=admin] input')
  await input.fill('Blocked')
  await dialog.getByRole('button', { name: 'Move' }).click()
  await expect(dialog.locator('[data-field-help=issue]')).toBeVisible()
  await expect(input).toHaveValue('Blocked')
  await input.fill('Allowed')
  await dialog.getByRole('button', { name: 'Move' }).click()
  await expect(card.locator('[aria-current=step]')).toHaveText('review')
  await expect(card.getByRole('heading', { name: 'Allowed' })).toBeVisible()
  await card.getByRole('button', { name: 'lost', exact: true }).click()
  await expect(card.getByRole('button', { name: 'Reopen' })).toBeVisible()
})

test('save columns, favorite and select the default view, then delete it', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  let stored: object | undefined
  let preferences: { version: number; favorites: string[]; defaultId?: string } = { version: 0, favorites: [] }
  await page.route('**/api/web/records/Order/views**', async route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: stored ? [stored] : [], preferences, canCreatePersonal: true, canCreateShared: false,
    } })
    if (req.method() === 'POST') {
      expect(req.postDataJSON()).toEqual({ name: 'Short', scope: 'personal', columns: [{ field: 'name' }] })
      stored = { ...req.postDataJSON(), version: 1, id: viewId, editable: true }
      return route.fulfill({ status: 201, json: stored })
    }
    if (req.method() === 'PUT') {
      expect(req.url()).toContain('/views/preferences')
      const data = req.postDataJSON()
      expect(data.version).toBe(preferences.version)
      expect(data.favorites).toEqual([viewId])
      preferences = { ...data, version: data.version + 1 }
      return route.fulfill({ json: preferences })
    }
    expect(req.method()).toBe('DELETE')
    expect(req.url()).toContain('/views/' + viewId + '?version=1')
    stored = undefined
    preferences = { version: 3, favorites: [] }
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Columns', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('checkbox', { name: 'Stage' }).click()
  await modal.getByRole('button', { name: 'Apply' }).click()
  await page.getByRole('button', { name: 'Save view' }).click()
  await modal.getByRole('textbox').fill('Short')
  await modal.getByRole('button', { name: 'Save view' }).click()
  const menu = page.getByRole('button', { name: 'View options' })
  await menu.click()
  await page.getByRole('menuitem', { name: 'Add to favorite views' }).click()
  await expect.poll(() => preferences.version).toBe(1)
  await menu.click()
  await page.getByRole('menuitem', { name: 'Set as default' }).click()
  await expect.poll(() => preferences.defaultId).toBe(viewId)
  await page.reload()
  await expect(page.getByRole('combobox', { name: 'View' })).toContainText('Short')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toHaveCount(0)
  await menu.click()
  await page.getByRole('menuitem', { name: 'Delete view' }).click()
  await page.getByRole('button', { name: 'Delete view' }).click()
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
})

test('the widget menu moves fields into a new row without duplicating placements', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await card.getByRole('button', { name: 'Card layout' }).click()
  await card.getByRole('button', { name: 'Widget 1' }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('button', { name: 'Add widget' }).click()
  await modal.getByRole('textbox', { name: 'Widget name' }).fill('Summary')
  for (const [name, action] of [['Subject', 'Add row'], ['Stage', 'Add field']]) {
    await modal.getByRole('combobox', { name: 'Field', exact: true }).click()
    await page.getByRole('option', { name: new RegExp(name) }).click()
    await modal.getByRole('button', { name: action }).click()
  }
  await modal.getByRole('button', { name: 'Publish layout' }).click()
  await expect(modal).toHaveCount(0)
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  const summary = card.locator('[data-widget]').filter({ hasText: 'Summary' })
  await expect(summary.locator('[data-placement]')).toHaveCount(2)
  await expect(card.locator('[data-placement]')).toHaveCount(2)
})

test('comments retry the same submission and history shows both values in the card', async ({ page }) => {
  const submitted: { id: string; text: string }[] = []
  const path = '**/api/web/records/Order/' + id
  await page.route(path + '/comments', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      items: submitted.length ? [{ ...submitted[0], createdAt: '2026-03-20T08:30:00Z' }] : [],
    } })
    submitted.push(route.request().postDataJSON())
    if (submitted.length === 1) return route.abort()
    return route.fulfill({ status: 201, json: submitted[0] })
  })
  await page.route(path + '/history', route => route.fulfill({ json: { items: [
    { eventId: 2, action: 'update', before: { name: 'Initial' }, after: { name: 'First' }, at: '2026-03-20T08:30:00Z' },
  ] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('tab', { name: 'Comments' }).click()
  const send = card.getByRole('button', { name: 'Send' })
  await card.locator('[data-field-usage=admin] textarea').fill('Review')
  await send.click()
  await expect(card.getByRole('alert')).toBeVisible()
  await send.click()
  await expect(card.getByRole('article')).toContainText('Review')
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).toEqual(submitted[0])
  await card.getByRole('tab', { name: 'History' }).click()
  await expect(card.getByRole('article')).toContainText('Subject · Initial → First')
})
