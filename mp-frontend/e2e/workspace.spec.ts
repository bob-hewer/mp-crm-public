import { expect, test } from './iam'
import { openUserMenu } from './user-menu'
import type { Locator, Page, WebSocketRoute } from '@playwright/test'

const twoColumnViewport = { width: 1800, height: 950 }

async function expectColumns(panel: Locator, count: 1 | 2 | 3) {
  await expect(panel).toHaveAttribute('data-card-columns', String(count))
  // Each column keeps the 640 px canvas, with a 5 px gap and 10 px outer insets.
  await expect(panel).toHaveCSS('width', 640 * count + 5 * (count - 1) + 20 + 'px')
}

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

async function filterView(page: Page, text: string) {
  await page.route('**/api/web/search', route => route.fulfill({ json: { items: [] } }))
  const bar = page.locator('[data-shell=views]')
  await bar.getByRole('button', { name: 'Search', exact: true }).click()
  const input = bar.getByRole('combobox', { name: 'Search', exact: true })
  await input.fill(text)
  await input.press('Escape')
  await expect(input).toHaveValue(text)
}

const layoutActions = (page: Page) => page.locator('[data-shell=layout] [data-layout-actions]')

// Entering layout mode must preserve the screen coordinates of the card contents.
function cardGeometry(items: Locator, measure: 'box' | 'text' = 'box') {
  return items.evaluateAll((nodes, mode) => nodes.map(node => {
    const target = mode === 'text' ? document.createRange() : node
    if (target instanceof Range) target.selectNodeContents(node.lastChild!)
    if (!target.getClientRects().length) return null
    const { x, y, width, height } = target.getBoundingClientRect()
    return { x, y, width, height }
  }), measure)
}

async function editLayout(page: Page) {
  const menu = await openUserMenu(page)
  await menu.getByRole('button', { name: 'Layout settings' }).click()
  await expect(layoutActions(page)).toBeVisible()
  await expect(page.locator('[data-card-canvas] [data-layout-actions]')).toHaveCount(0)
}

async function openCardAddMenu(page: Page) {
  await page.getByRole('region', { name: 'Record' }).getByRole('button', { name: 'Tab options' }).click()
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
}

async function addSummarySection(page: Page) {
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Add section' }).click()
  const section = page.locator('[data-layout-section="1"]')
  await section.getByText('Section 2', { exact: true }).click()
  const name = section.getByRole('textbox', { name: 'Section name' })
  await name.fill('Summary')
  await name.press('Enter')
  return section
}

async function finishLayout(page: Page, name: 'Save' | 'Cancel' = 'Save') {
  const actions = layoutActions(page)
  await actions.getByRole('button', { name }).click()
  await expect(actions).toHaveCount(0)
}

test.beforeEach(async ({ page, iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
  await workspaceRoutes(page)
})

async function workspaceRoutes(page: Page) {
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
        for (const [ws, selection] of sockets) frame(ws, selection)
        return send(row)
      default: return route.fallback()
    }
  })
}

test('object navigation, live row, expanded workspace, stage action and return', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, pipelines: [{ field: 'stage', key: 'main', label: 'Sales', stages: steps, start: 'new',
      success: 'won', failure: 'lost', startActions: ['work', 'review', 'won', 'lost'] }],
  } }))
  await page.goto('/')
  await expect(page).toHaveURL('/crm/Order')
  await page.getByRole('table').getByRole('link', { name: 'First', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card).toBeVisible()
  await expect(page.locator('[data-shell=views]').getByRole('button', { name: 'New record' })).toBeInViewport({ ratio: 1 })
  await card.getByRole('button', { name: 'Expand' }).click()
  await expectColumns(card, 2)
  await expect(card.locator('[aria-current=step]')).toHaveText('new')
  await expect(card.getByRole('button', { name: 'other', exact: true })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'review', exact: true })).toBeVisible()
  await expect(card.locator('[data-placement=stage]')).toHaveCount(0)
  const strip = card.getByRole('region', { name: 'Stages' })
  await expect(strip.locator('time')).toHaveCount(0)
  await expect(strip).not.toContainText('Sales')
  const size = async (name: string) => (await strip.getByRole('button', { name, exact: true }).boundingBox())!
  expect((await size('new')).height).toBe((await size('review')).height)
  expect((await size('work')).x).toEqual((await size('review')).x)
  const historyButton = await size('Stage history')
  const completeButton = await size('Complete')
  expect(historyButton.height).toBe(completeButton.height)
  expect(historyButton.y).toBe(completeButton.y)
  expect(historyButton.x).toBeLessThan((await size('Cancel')).x)
  expect(historyButton.y + historyButton.height).toBeLessThanOrEqual((await size('work')).y)
  expect(historyButton.x).toBe((await size('new')).x)
  await card.getByRole('button', { name: 'Stage history' }).click()
  await expect(page.getByRole('dialog')).toContainText('01:03:01')
  await expect(page.getByRole('dialog').locator('time[datetime="2026-03-20T08:30:00Z"]')).toBeVisible()
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await card.getByRole('button', { name: 'work', exact: true }).click()
  await expect(card.locator('[aria-current=step]')).toHaveText('work')
  await expect(strip.locator('time')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'new', exact: true })).toBeDisabled()
  await expect(strip.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible()
  await strip.getByRole('button', { name: 'Complete', exact: true }).click()
  await expect(strip.getByRole('status')).toHaveText('won')
  await expect(strip.getByRole('status')).toHaveCSS('background-color', 'rgb(22, 163, 74)')
  await card.getByRole('button', { name: 'Reopen' }).click()
  await page.getByRole('menuitem', { name: 'new' }).click()
  await expect(card.locator('[aria-current=step]')).toHaveText('new')
  await expect(strip.locator('button[style*="clip-path"]')).toHaveText(['new', 'work', 'review'])
  await strip.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(strip.getByRole('status')).toHaveText('lost')
  await expect(strip.getByRole('status')).toHaveCSS('background-color', 'rgb(225, 29, 72)')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
})

for (const operation of ['delete', 'archive'] as const) {
  test('card header Delete confirms the authorized ' + operation + ' operation', async ({ page }) => {
    const path = '**/api/web/records/Order/' + id
    let requests = 0
    await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({
      json: { revision: 'r', items: [{ id, version: 1, actions: ['read', operation] }] },
    }))
    await page.route(path + '/lifecycle-preview', route => {
      expect(route.request().postDataJSON()).toEqual({ version: 1, action: operation })
      return route.fulfill({ json: { total: 3, counts: { Order: 1, Note: 2 } } })
    })
    await page.route(path + (operation === 'delete' ? '?version=1' : '/archive'), route => {
      const req = route.request()
      expect(req.method()).toBe(operation === 'delete' ? 'DELETE' : 'POST')
      if (operation === 'archive') expect(req.postDataJSON()).toEqual({ version: 1 })
      expect(req.headers()['idempotency-key']).toBeTruthy()
      expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      requests++
      return route.fulfill({ status: 204 })
    })
    await page.goto('/crm/Order/record/' + id)
    const panel = page.getByRole('region', { name: 'Record' })
    const header = panel.locator('[data-card-canvas] > header')
    const more = header.getByRole('button', { name: 'Record actions' })
    await expect(more).toBeVisible()
    await expect(header.getByRole('button', { name: 'Processes and tasks' })).toHaveCount(0)
    await expect(header.getByRole('button', { name: /Move to trash|Archive|Delete/ })).toHaveCount(0)
    await expect(header.getByRole('button').nth(-2)).toHaveAccessibleName('Record actions')
    await expect(header.getByRole('button').last()).toHaveAccessibleName('Close')
    await more.click()
    const remove = page.getByRole('menuitem', { name: 'Delete', exact: true })
    await expect(remove).toHaveClass(/text-danger/)
    await expect(remove.locator('svg.tabler-icon-trash')).toBeVisible()
    await remove.click()
    const confirmation = page.getByRole('dialog', { name: operation === 'delete' ? 'Move to trash' : 'Archive' })
    await expect(confirmation).toContainText('Note × 2')
    await confirmation.getByRole('button', { name: 'Cancel' }).click()
    expect(requests).toBe(0)
    await more.click()
    await remove.click()
    await confirmation.getByRole('button', { name: 'Confirm' }).click()
    await expect(panel).toHaveCount(0)
    expect(requests).toBe(1)
  })
}

async function observeCardMotion(page: Page) {
  return page.evaluateHandle(() => {
    const motion = { entering: false, leaving: false, expanding: false, collapsing: false, reflow: false }
    function sample() {
      const panel = document.querySelector<HTMLElement>('[data-record-panel]')
      if (panel) {
        const width = panel.offsetWidth
        const transform = getComputedStyle(panel).transform
        const shift = transform === 'none' ? 0 : new DOMMatrixReadOnly(transform).m41
        if (shift > 1 && shift < width) motion[panel.inert ? 'leaving' : 'entering'] = true
        if (width > 660 && width < 1305) {
          const main = panel.querySelector<HTMLElement>('[data-card-block=main]')
          if (main && main.offsetWidth !== 640) motion.reflow = true
          motion[panel.dataset.cardColumns === '1' ? 'collapsing' : 'expanding'] = true
        }
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return motion
  })
}

for (const reduced of [false, true]) {
  test('card header slides the compact panel and resizes with reduced motion ' + reduced, async ({ page }) => {
    await page.setViewportSize(twoColumnViewport)
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' })
    await page.goto('/crm/Order')
    const motion = await observeCardMotion(page)
    await page.getByRole('table').getByRole('link', { name: 'First', exact: true }).click()
    const panel = page.locator('[data-record-panel]')
    const expand = panel.getByRole('button', { name: 'Expand', exact: true })
    await expect(expand.locator('svg.tabler-icon-layout-sidebar-right-expand')).toBeVisible()
    await expect(panel).toHaveCSS('transform', 'none')
    await expand.click()
    await expectColumns(panel, 2)
    const collapse = panel.getByRole('button', { name: 'Collapse', exact: true })
    await expect(collapse.locator('svg.tabler-icon-layout-sidebar-right-collapse')).toBeVisible()
    await collapse.click()
    await expect(panel).toHaveCSS('width', '660px')
    await panel.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(panel).toHaveCount(0)
    expect(await motion.jsonValue()).toEqual({ entering: !reduced, leaving: !reduced, expanding: !reduced, collapsing: !reduced, reflow: false })
  })
}

test('card header opens and closes an initially expanded panel without motion', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { 'recordOpening.Order': { table: { view: 'expanded' } } } },
    personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.goto('/crm/Order')
  const motion = await observeCardMotion(page)
  await page.getByRole('table').getByRole('link', { name: 'First', exact: true }).click()
  const panel = page.locator('[data-record-panel]')
  await expect(panel.getByRole('button', { name: 'Collapse', exact: true })).toBeVisible()
  await expectColumns(panel, 2)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toHaveCount(0)
  expect(await motion.jsonValue()).toEqual({ entering: false, leaving: false, expanding: false, collapsing: false, reflow: false })
})

test('card header context menu sets the current size and the personal default independently', async ({ page, iam }) => {
  await page.setViewportSize(twoColumnViewport)
  await page.goto('/crm/Order')
  const row = page.getByRole('row', { name: /First/ })
  const panel = page.locator('[data-record-panel]')
  const close = panel.getByRole('button', { name: 'Close', exact: true })
  const options = page.getByRole('menu').last()
  const standard = options.getByRole('menuitemradio', { name: 'Standard', exact: true })
  const expanded = options.getByRole('menuitemradio', { name: 'Expanded', exact: true })
  async function open(current: 1 | 2) {
    await expectColumns(panel, current)
    await panel.getByRole('button', { name: current === 1 ? 'Expand' : 'Collapse', exact: true }).click({ button: 'right' })
    await expect(current === 1 ? standard : expanded).toBeChecked()
    await expect(current === 1 ? expanded : standard).not.toBeChecked()
  }
  async function setDefault(wide: boolean) {
    await page.getByRole('menuitem', { name: 'Default', exact: true }).hover()
    await expect(page.getByRole('menu')).toHaveCount(2)
    await expect(wide ? standard : expanded).toBeChecked()
    const saved = page.waitForResponse(response => response.url().endsWith('/workspace/preferences') &&
      response.request().method() === 'PUT' && response.request().postDataJSON().values.cardExpanded === wide)
    await (wide ? expanded : standard).click()
    expect((await saved).ok()).toBe(true)
  }

  await row.getByRole('link', { name: 'First' }).click()
  await open(1)
  await expanded.click()
  await open(2)
  await standard.click()
  await open(1)
  expect(iam.requests.filter(request => request.url().endsWith('/workspace/preferences'))).toHaveLength(0)
  await setDefault(true)
  await expectColumns(panel, 1)
  await close.click()
  await expect(panel).toHaveCount(0)
  await row.getByRole('link', { name: 'First' }).click()
  await open(2)
  await setDefault(false)
  await expectColumns(panel, 2)
  await page.reload()
  await expectColumns(panel, 1)

  // The default remains configurable even on a screen too narrow to expand.
  await page.setViewportSize({ width: 1080, height: 900 })
  const button = panel.getByRole('button', { name: 'Expand', exact: true })
  await expect(button).toBeDisabled()
  const box = (await button.boundingBox())!
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { button: 'right' })
  await expect(expanded).toBeDisabled()
  await setDefault(true)
  await expectColumns(panel, 1)
  await page.setViewportSize(twoColumnViewport)
  await page.reload()
  await expectColumns(panel, 2)
})

test('the card snaps smoothly within 50 pixels while the pointer is held', async ({ page }) => {
  await page.setViewportSize({ width: 2520, height: 980 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.goto('/crm/Order/record/' + id)
  const panel = page.locator('[data-record-panel]')
  await expect(panel.getByRole('textbox', { name: 'Record comment' })).toBeVisible()
  await expect(panel).toHaveCSS('transform', 'none')
  const edge = (await panel.getByRole('separator', { name: 'Side panel width' }).boundingBox())!
  const start = edge.x + edge.width / 2
  const drag = (width: number) => page.mouse.move(start + 660 - width, edge.y + 120)
  await drag(660)
  await page.mouse.down()
  await drag(680)
  await expect(panel).toHaveCSS('width', '680px')
  await drag(1254)
  await expect(panel).toHaveCSS('width', '1254px')

  // Hold the pointer still just inside the boundary. The last 50 px come from the animation.
  const frames = await panel.evaluateHandle(element => {
    const canvas = element.querySelector('[data-card-canvas]')!
    const comments = element.querySelector('[data-card-block=comments]')!
    const motion = { attracted: false, maxGap: 0, running: true }
    function sample() {
      const width = element.getBoundingClientRect().width
      if (width > 1255 && width < 1305) motion.attracted = true
      const gap = canvas.getBoundingClientRect().right - comments.getBoundingClientRect().right
      motion.maxGap = Math.max(motion.maxGap, Math.abs(gap))
      if (motion.running) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return motion
  })
  await drag(1255)
  await expectColumns(panel, 2)
  expect((await frames.jsonValue()).attracted).toBe(true)
  await drag(1345)
  await expectColumns(panel, 2)
  await drag(1500)
  await expect(panel).toHaveCSS('width', '1500px')
  await drag(1900)
  await expectColumns(panel, 3)
  await drag(1899)
  await expect(panel).toHaveCSS('width', '1899px')
  await drag(1356)
  await expect(panel).toHaveCSS('width', '1356px')
  await drag(1355)
  await expectColumns(panel, 2)
  // Cross the boundary in both directions before the previous pull finishes.
  await drag(1254)
  await drag(1257)
  await drag(1254)
  await expect(panel).toHaveCSS('width', '1254px')
  await drag(711)
  await expect(panel).toHaveCSS('width', '711px')
  await drag(710)
  await expectColumns(panel, 1)
  // Releasing between stops must keep the same right edge through the final animation.
  await drag(900)
  await expect(panel).toHaveCSS('width', '900px')
  await page.mouse.up()
  await expectColumns(panel, 1)
  expect(await frames.evaluate(motion => {
    motion.running = false
    return motion.maxGap
  })).toBeLessThan(1)
  await frames.dispose()
})

test('a dedicated comment column keeps the composer below the thread until the list scrolls', async ({ page }) => {
  await page.setViewportSize({ width: 2520, height: 900 })
  const items: { id: string; text: string; createdAt: string }[] = []
  await page.route('**/api/web/records/Order/' + id + '/comments', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { items } })
    const message = { ...route.request().postDataJSON(), createdAt: '2026-03-20T08:30:00Z' }
    items.unshift(message)
    return route.fulfill({ status: 201, json: message })
  })
  await page.goto('/crm/Order/record/' + id)
  const panel = page.locator('[data-record-panel]')
  const thread = panel.locator('[data-card-block=comments]')
  const toggle = thread.getByRole('button', { name: 'Comments', exact: true })
  const editor = thread.getByRole('textbox', { name: 'Record comment' })
  await expect(editor).toBeVisible()
  await toggle.click()
  await expect(editor).toBeHidden()
  await panel.getByRole('button', { name: 'Expand', exact: true }).click()
  await expectColumns(panel, 3)
  await expect(toggle).toHaveCount(0)
  const heading = thread.getByRole('heading', { name: 'Comments', exact: true })
  await expect(heading).toBeVisible()
  const background = await thread.locator('[data-thread=column] > [data-open]').evaluate(element => getComputedStyle(element).backgroundColor)
  await expect(heading).toHaveCSS('background-color', background)
  await expect(thread.locator('form')).not.toHaveCSS('background-color', background)
  const empty = thread.getByText('No comments yet')
  const form = thread.locator('form')
  const articles = thread.getByRole('article')
  async function checkGap(last: Locator) {
    const box = (await last.boundingBox())!
    const input = (await form.boundingBox())!
    expect(input.y - (box.y + box.height)).toBeCloseTo(4, 0)
    return input.y
  }
  await expect(empty).toBeVisible()
  await expect(empty).toHaveCSS('width', '192px')
  await expect(empty).toHaveCSS('height', '192px')
  await checkGap(empty)
  async function post(text: string, count: number) {
    await editor.fill(text)
    await editor.press('Enter')
    await expect(articles).toHaveCount(count)
  }
  await post('First comment', 1)
  await expect(empty).toBeHidden()
  const first = await checkGap(articles.last())
  await post('Second comment', 2)
  expect(await checkGap(articles.last())).toBeGreaterThan(first)
  await post('Long comment '.repeat(500), 3)
  await expect(articles.first()).not.toBeInViewport()
  await expect(form).toBeInViewport({ ratio: 1 })
  const bottom = (await thread.boundingBox())!
  const input = (await form.boundingBox())!
  expect(bottom.y + bottom.height - input.y - input.height).toBeCloseTo(8, 0)
  await articles.first().scrollIntoViewIfNeeded()
  await expect(articles.first()).toBeInViewport()
  expect((await form.boundingBox())!.y).toBe(input.y)
  await panel.getByRole('button', { name: 'Collapse', exact: true }).click()
  await expectColumns(panel, 1)
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  await expect(editor).toBeHidden()
})

test('the card snaps across three widths and remembers the chosen columns without losing the discussion draft', async ({ page }) => {
  const wide = { width: 2520, height: 980 }
  await page.setViewportSize(wide)
  await useHeadline(page)
  await page.route('**/api/web/records/Order/' + id + '/history*', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const panel = page.locator('[data-record-panel]')
  const edge = panel.getByRole('separator', { name: 'Side panel width' })
  const expand = panel.getByRole('button', { name: 'Expand', exact: true })
  const collapse = panel.getByRole('button', { name: 'Collapse', exact: true })
  const history = panel.getByRole('tab', { name: 'History', exact: true })
  const editor = panel.getByRole('textbox', { name: 'Record comment' })
  await history.click()
  await editor.pressSequentially('Keep this comment')
  await expect(panel).toHaveCSS('transform', 'none')
  const right = (await panel.boundingBox())!.x + 660
  async function check(columns: 1 | 2 | 3) {
    await expectColumns(panel, columns)
    await expect(columns === 1 ? expand : collapse).toBeEnabled()
    await expect(history).toHaveAttribute('aria-selected', 'true')
    await expect(editor).toHaveText('Keep this comment')
    const box = (await panel.boundingBox())!
    expect(box.x + box.width).toBe(page.viewportSize()!.width)
    const main = (await panel.locator('[data-card-block=main]').boundingBox())!
    const tabs = (await panel.getByRole('tabpanel', { name: 'History' }).boundingBox())!
    const comments = (await panel.locator('[data-card-block=comments]').boundingBox())!
    expect([main.width, tabs.width, comments.width]).toEqual([640, 640, 640])
    expect(tabs.x).toBe(main.x + (columns === 1 ? 0 : 645))
    expect(comments.x).toBe(main.x + 645 * (columns - 1))
    if (columns < 3) expect(comments.y).toBeGreaterThan(tabs.y)
    else expect(comments.y).toBeLessThan(tabs.y)
  }
  async function dragTo(width: number, columns: 1 | 2 | 3) {
    const handle = (await edge.boundingBox())!
    await page.mouse.move(handle.x + 4, handle.y + 120)
    await page.mouse.down()
    const startWidth = (await panel.boundingBox())!.width
    if (startWidth > width) {
      const current = await panel.getAttribute('data-card-columns')
      await page.mouse.move(handle.x + 24, handle.y + 120)
      await expect(panel).toHaveCSS('width', startWidth - 20 + 'px')
      await expect(panel).toHaveAttribute('data-card-columns', current!)
    }
    await page.mouse.move(right - width, handle.y + 120, { steps: 15 })
    await expect(panel).toHaveAttribute('data-card-columns', String(columns))
    await expect(columns === 1 ? expand : collapse).toBeVisible()
    await page.mouse.up()
  }

  await check(1)
  await expand.click()
  await check(3)
  await collapse.click()
  await check(1)
  await dragTo(1340, 2)
  await check(2)
  await dragTo(1950, 3)
  await check(3)
  await dragTo(1305, 2)
  await check(2)
  await collapse.click()
  await check(1)
  await expand.click()
  await check(2)
  await edge.press('End')
  await check(3)
  await page.setViewportSize(twoColumnViewport)
  await check(2)
  await page.setViewportSize({ width: 1280, height: 980 })
  await expectColumns(panel, 1)
  await expect(expand).toBeDisabled()
  await page.setViewportSize(wide)
  await check(3)
  await dragTo(660, 1)
  await check(1)
})

test('the card field picker publishes a related placement and reads its live value after reopening', async ({ page }) => {
  const model = { ...schema, fields: { ...fields, buyer: { type: 'relation', relation: 'one', multiple: false,
    create: true, update: true, targets: ['Buyer'], settings: { label: 'Buyer' },
    attributes: [{ key: 'buyerId', kind: 'uuid', role: 'id', sortable: false }] } } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Buyer/schema', route => route.fulfill({ json: {
    ...schema, object: 'Buyer', fields: { name: fields.name, city: { ...fields.name, settings: { label: 'City' },
      attributes: [{ key: 'cityValue', kind: 'text', role: 'value', sortable: false }] } },
  } }))
  let saved: object | undefined
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    if (route.request().method() === 'GET') return saved
      ? route.fulfill({ json: { layout: saved, schema: model } }) : route.fulfill({ status: 404 })
    const body = route.request().postDataJSON()
    expect(body.fields).toEqual(['stage', 'buyer'])
    expect(body.content[0].groups[0].rows).toContainEqual(['buyer.city'])
    saved = { ...body, version: 1 }
    return route.fulfill({ json: saved })
  })
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      const linked = query.relatedFields?.includes('buyer.city')
      const row = { id, version: 1, values: { name: 'First', stage: 'new', buyerId: '439d64f1-2432-4453-a3ba-911d5c9ca0cd' },
        relationAccess: { buyer: { canOpen: true } }, relatedValues: linked ? { 'buyer.cityValue': 'London' } : undefined }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const city = card.locator('[data-placement="buyer.city"]')
  await editLayout(page)
  await card.getByRole('button', { name: 'Main block' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const menu = page.locator('[data-visible-fields]')
  await menu.getByRole('menuitem', { name: 'Buyer' }).hover()
  const related = page.getByRole('menu', { name: 'Buyer' })
  await related.getByRole('button', { name: 'City', pressed: false }).click()
  await expect(related.getByRole('button', { name: 'City', pressed: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(menu.getByRole('button', { name: 'Buyer.City', pressed: true })).toBeVisible()
  await expect(city).toContainText('London')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await finishLayout(page)
  await page.reload()
  await expect(city).toContainText('London')
  await expect(city.getByRole('textbox')).toHaveCount(0)
})

test('card header keeps the open panel in place when a draft becomes a record', async ({ page }) => {
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const panel = page.locator('[data-record-panel]')
  await panel.getByRole('textbox', { name: 'Subject' }).fill('Second')
  await expect(panel).toHaveCSS('transform', 'none')
  const motion = await observeCardMotion(page)
  await panel.getByRole('button', { name: 'Create record' }).click()
  await expect(panel.getByRole('button', { name: 'Record actions' })).toBeVisible()
  await expect(panel.getByRole('textbox', { name: 'Subject' })).toHaveValue('Second')
  expect(await motion.jsonValue()).toEqual({ entering: false, leaving: false, expanding: false, collapsing: false, reflow: false })
})

test('the card follows the live window order and keeps its size when paging and expanding', async ({ page }) => {
  await columnWorkspace(page)
  const second = '07bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const rows = [
    { id, version: 1, values: { name: 'First', stage: 'new' } },
    { id: second, version: 1, values: { name: 'Second', stage: 'new' } },
  ]
  await page.route('**/api/web/records/Order/' + second + '/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({
    json: { revision: 'r', items: rows.map(({ id, version }) => ({ id, version, actions })) },
  }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let record: string | undefined
    let count = 0
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      record ??= body.id
      const items = rows.filter(row => !record || row.id === record)
      socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const first = page.getByRole('row', { name: /First/ })
  await expect(first).toBeVisible()
  const views = page.locator('[data-shell="views"]')
  const full = (await views.boundingBox())!.width
  await first.getByRole('link', { name: 'First' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const canvas = card.locator('[data-card-canvas]')
  const previous = card.getByRole('button', { name: 'Previous record' })
  const next = card.getByRole('button', { name: 'Next record' })
  const title = card.locator('[data-card-title]').getByRole('textbox')
  const handle = card.getByRole('separator', { name: 'Side panel width' })
  await expect(title).toHaveValue('First')
  await expect(card).toHaveCSS('width', '660px')
  await expect(canvas).toHaveCSS('width', '640px')
  await expect(canvas.locator('header').first()).toHaveCSS('height', '36px')
  await expect(previous).toBeDisabled()
  await expect(page.locator('[data-shell=header]')).toHaveCount(0)
  await expect(card).toHaveCSS('transform', 'none')
  const panel = (await card.boundingBox())!
  const compact = (await views.boundingBox())!
  expect(panel.y).toBe(0)
  expect(compact.y).toBe(0)
  expect(compact.width).toBeLessThan(full)
  expect(compact.x + compact.width).toBeLessThanOrEqual(panel.x + 1)
  await page.getByRole('table').getByRole('link', { name: 'Second', exact: true }).click()
  await expect(title).toHaveValue('Second')
  await editLayout(page)
  await first.getByRole('link', { name: 'First' }).click()
  await expect(title).toHaveValue('First')
  await expect(page.getByRole('dialog', { name: 'Leave without saving changes?' })).toHaveCount(0)
  await next.click()
  await expect(title).toHaveValue('Second')
  await expect(layoutActions(page)).toBeVisible()
  await addSummarySection(page)
  await first.getByRole('link', { name: 'First' }).click()
  await expect(title).toHaveValue('First')
  await expect(page.getByRole('dialog', { name: 'Leave without saving changes?' })).toHaveCount(0)
  await expect(card.locator('[data-layout-section="1"]')).toContainText('Summary')
  await finishLayout(page, 'Cancel')
  await expect(card.locator('[data-layout-section="1"]')).toHaveCount(0)
  await page.setViewportSize({ width: 1280, height: 245 })
  const top = (await title.boundingBox())!.y
  const scroll = await card.locator('[data-card-scroll]').evaluate(node => {
    node.scrollTop = 100
    return node.scrollTop
  })
  expect(scroll).toBeGreaterThan(0)
  expect((await title.boundingBox())!.y).toBe(top)
  await page.setViewportSize(twoColumnViewport)
  await expect(handle).toHaveAttribute('aria-valuemax', '2')
  await handle.press('ArrowLeft')
  await expectColumns(card, 2)
  await next.click()
  await expect(title).toHaveValue('Second')
  await expect(next).toBeDisabled()
  await expectColumns(card, 2)
  await previous.click()
  await expect(title).toHaveValue('First')
  await expectColumns(card, 2)
  await expect(handle).toBeVisible()
  await expect(views).toHaveCSS('visibility', 'visible')
  await card.getByRole('button', { name: 'Collapse' }).click()
  await expectColumns(card, 1)
  await expect(views).toHaveCSS('visibility', 'visible')
  await page.setViewportSize({ width: 390, height: 800 })
  await expect(views).toHaveCSS('visibility', 'hidden')
  expect((await card.boundingBox())!.width).toBe((await page.getByTestId('work-area').boundingBox())!.width)
})

test('title and linear fields fit their content in a card and the title stops at two lines', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title] textarea')
  const controls = card.locator('[data-card-title] [data-field-controls]')
  await expect(title).toHaveValue('First')
  const width = async () => (await controls.boundingBox())!.width
  expect(await width()).toBeLessThan(200)
  expect((await card.locator('[data-placement=stage] dd').boundingBox())!.width).toBeLessThan(200)
  const stage = card.locator('[data-placement=stage] [data-field-layout]')
  await expect(stage).toHaveAttribute('data-field-layout', 'linear')
  await title.fill('')
  await expect(controls).toHaveCSS('width', '200px')
  const height = (await title.boundingBox())!.height
  await title.fill('X')
  const short = await width()
  await title.fill('Longer title')
  expect(await width()).toBeGreaterThan(short)
  await title.fill('Very long '.repeat(60))
  expect((await title.boundingBox())!.height).toBeCloseTo(height * 2, 0)
  await page.setViewportSize({ width: 375, height: 750 })
  expect(await width()).toBeLessThanOrEqual(375)
  await expect(stage).toHaveAttribute('data-field-layout', 'linear')
  expect(await stage.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await title.press('Escape')
  await expect(title).toHaveValue('First')
  expect((await title.boundingBox())!.height).toBe(height)
})

test('a compact card choice opens from its separate arrow and keeps copy inside the value', async ({ page }) => {
  const model = { ...schema, fields: { ...fields, stage: { ...fields.stage, update: true } } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Order/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.goto('/crm/Order/record/' + id)
  const field = page.locator('[data-placement=stage] [data-field-layout=linear]')
  const select = field.getByRole('combobox')
  const copy = field.getByRole('button', { name: 'Copy value' })
  const arrow = field.getByRole('button', { name: 'Stage', exact: true })
  await expect(select).toHaveText('new')
  await expect(copy).toHaveCSS('opacity', '0')
  await select.hover()
  await expect(copy).toHaveCSS('opacity', '1')
  await expect(field.locator('.control-frame:has([role=combobox]) [data-copy-field]')).toHaveCount(1)
  await expect(arrow).toHaveCSS('opacity', '1')
  const before = await arrow.boundingBox()
  await arrow.click()
  await expect(page.getByRole('option', { name: 'work' })).toBeVisible()
  expect(await arrow.boundingBox()).toEqual(before)
  await expect(copy).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(page.getByRole('listbox')).toHaveCount(0)
  await expect(select).toHaveText('new')
  await arrow.click()
  await expect(page.getByRole('listbox')).toBeVisible()
  await arrow.click()
  await expect(page.getByRole('listbox')).toHaveCount(0)
})

// Keep Subject editable in the body and designate a separate heading via metadata.
async function useHeadline(page: Page) {
  // Here Stage is an ordinary enum, independent of the transition scenarios.
  await page.route('**/api/web/records/Order/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  const headline = { ...fields.name, settings: { label: 'Headline' },
    attributes: [{ ...fields.name.attributes[0], key: 'headline' }] }
  const model = { ...schema, titleField: 'headline', fields: { ...fields, headline } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  return model
}

test('a CRM schedule edits its mapped date-only interval in the card header without task services', async ({ page }) => {
  const date = (key: string) => ({
    type: 'date', multiple: false, create: true, update: true, componentOnly: true,
    attributes: [{ key, role: 'value', kind: 'date', sortable: true }],
  })
  const schedule = { start: 'departure', end: 'arrival', deadline: 'dueOn' }
  const model = { ...schema, schedule, fields: {
    ...fields, departure: date('departure'), arrival: date('arrival'), dueOn: date('dueOn'),
  } }
  const row = { id, version: 3, values: { name: 'Shipment', stage: 'new',
    departure: '2026-03-08', arrival: '2026-03-09', dueOn: '2026-03-11' } }
  const refresh = await liveCard(page, () => row)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  const group = { widget: 'fields', title: '', width: 'full', labelWidth: 160 }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: model, layout: { revision: 'r', version: 3, fields: ['departure', 'stage', 'arrival', 'dueOn'], content: [{
      title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Old placements', columns: 1 }],
      groups: [{ ...group, style: 'linear', rows: [['departure'], ['stage']] },
        { ...group, style: 'tile', section: 1, rows: [['arrival', 'dueOn']] }],
    }] },
  } }))
  await page.route('**/api/web/records/Order/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/records/Order/' + id, route => {
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ version: 3, values: { arrival: '2026-03-10' } })
    row.values.arrival = '2026-03-10'
    row.version++
    refresh()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order/record/' + id)
  const button = page.locator('[data-card-schedule]')
  await expect(button).toContainText('03/08/2026')
  await expect(page.locator('[data-card-block=main] [data-placement=stage]')).toBeVisible()
  await expect(page.locator('[data-placement=departure], [data-placement=arrival], [data-placement=dueOn], [data-placement=schedule]')).toHaveCount(0)
  await button.click()
  const dates = page.getByRole('dialog', { name: 'Dates and reminders' })
  await expect(dates.getByRole('checkbox', { name: 'All day' })).toHaveCount(0)
  await expect(dates.getByRole('textbox', { name: 'Deadline' })).toHaveValue('03/11/2026')
  const days = dates.getByRole('textbox', { name: 'Duration in days' })
  await expect(days).toHaveValue('2')
  await days.fill('3')
  await days.press('Enter')
  await expect(button).toContainText('03/10/2026')
})

test('relation folders use the localized field and target names while keeping the tree keys', async ({ page, iam }) => {
  iam.preferences = { locale: 'ru' }
  const related = { type: 'relation', multiple: true, create: false, update: false, relation: 'many', attributes: [] }
  const model = { ...schema, fields: { ...fields,
    artistsSync: { ...related, targets: ['Artist'], settings: { translations: { ru: 'Артисты' } } },
    orders: { ...related, targets: ['Order'] },
  } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, actions, translations: { ru: { label: 'Заказ', pluralLabel: 'Заказы' } } },
  ] } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: model, layout: { revision: 'r', version: 3, fields: ['stage'], content: [{
      title: 'Main', groups: [
        { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['stage']] },
        { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'files', rows: [] },
      ],
    }] },
  } }))
  const visited = new Set<string>()
  await page.route('**/api/web/records/Order/' + id + '/attachment-tree', route => {
    const { field } = route.request().postDataJSON()
    if (field) visited.add(field)
    return route.fulfill({ json: { maxDepth: 3, items: field ? [] : [
      { kind: 'relation', field: 'artistsSync', label: 'artistsSync' },
      { kind: 'relation', field: 'orders' },
    ] } })
  })
  await page.goto('/crm/Order/record/' + id)
  await page.getByRole('tab', { name: 'Файлы', exact: true }).click()
  const tree = page.getByRole('treegrid', { name: 'Файлы' })
  await tree.getByRole('row', { name: 'Артисты', exact: true }).click()
  await expect.poll(() => [...visited]).toEqual(['artistsSync'])
  await tree.getByRole('row', { name: 'Заказы', exact: true }).click()
  await expect.poll(() => [...visited]).toEqual(['artistsSync', 'orders'])
})

function observeSectionMotion(toggle: Locator) {
  return toggle.evaluateHandle(button => {
    const panel = document.getElementById(button.getAttribute('aria-controls')!)!
    const motion: string[] = []
    panel.addEventListener('transitionrun', event => {
      if (event.target === panel && event.propertyName === 'height') {
        motion.push(button.getAttribute('aria-expanded') === 'true' ? 'opening' : 'closing')
      }
    })
    return motion
  })
}

test('imported card sections align with widgets and remember disclosures across card sizes', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  const base = { title: '', style: 'linear', labelWidth: 160, width: 'full', rows: [] }
  const layout = { revision: 'r', version: 3, fields: ['stage'], content: [{
    title: 'Main', sections: [{ title: 'Data', columns: 1 }, { title: '', columns: 1 }, { title: '', columns: 1 }],
    groups: [{ ...base, widget: 'fields', rows: [['stage']] },
      { ...base, section: 1, widget: 'fields', title: 'More', rows: [['stage']] },
      { ...base, section: 2, widget: 'history' }],
  }] }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: { schema, layout } }))
  await page.route('**/api/web/records/Order/' + id + '/history', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const sections = [card.locator('[data-layout-section="0"]'), card.locator('[data-layout-section="1"]'),
    card.locator('[data-card-block="comments"]')]
  await expect(sections[2].getByRole('textbox', { name: 'Record comment' })).toBeVisible()
  const editor = sections[2].getByRole('textbox', { name: 'Record comment' })
  await editor.click()
  await editor.pressSequentially('Keep this draft')
  await expect(card.locator('[data-layout-section="2"]')).toHaveCount(0)
  await card.getByRole('tab', { name: 'History' }).click()
  await expect(card.getByRole('tabpanel', { name: 'History' })).toBeVisible()
  await expect(editor).toHaveText('Keep this draft')
  await card.getByRole('tab', { name: 'Main' }).click()
  await expect(editor).toHaveText('Keep this draft')
  await editor.press('ControlOrMeta+a')
  await editor.press('Backspace')
  const headings = ['Data', 'More', 'Comments'].map(name => card.getByRole('button', { name, exact: true }))
  const motions = await Promise.all(headings.map(observeSectionMotion))
  const saved = page.waitForResponse(response => response.url().endsWith('/workspace/preferences') &&
    response.request().postDataJSON().values.cardSections?.['Order.compact']?.open.comments === false)
  for (const heading of headings) await heading.click()
  expect((await saved).ok()).toBe(true)
  for (const section of sections) await expect(section).toHaveCSS('height', '36px')
  for (const motion of motions) expect(await motion.jsonValue()).toEqual(['closing'])
  const chevrons = await Promise.all(headings.map(heading => heading.locator('svg').boundingBox()))
  expect(chevrons.map(icon => icon!.x)).toEqual([chevrons[0]!.x, chevrons[0]!.x, chevrons[0]!.x])
  await page.reload()
  for (const heading of headings) await expect(heading).toHaveAttribute('aria-expanded', 'false')
  await card.getByRole('button', { name: 'Expand', exact: true }).click()
  await expectColumns(card, 2)
  for (const heading of headings) await expect(heading).toHaveAttribute('aria-expanded', 'false')
})

test('repeated placements share record edits but keep independent layout, drag targets and focus', async ({ page }) => {
  const schema = await useHeadline(page)
  const base = { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['name'], ['stage']] }
  let layout = { revision: 'r', version: 3, fields: ['name', 'stage'], content: [{
    title: '', sections: [{ title: '', columns: 1 }, { title: 'More', columns: 1 }],
    groups: [base, { ...base, section: 1, settings: { name: { title: 'Alias' } } }],
  }] }
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: { schema, layout } })
    const body = req.postDataJSON()
    expect(body).toMatchObject({ version: layout.version, fields: ['name', 'stage'] })
    layout = { ...body, version: layout.version + 1 }
    return route.fulfill({ json: layout })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const subject = card.getByRole('textbox', { name: 'Subject', exact: true })
  const second = card.locator('[data-layout-section="1"]')
  const alias = second.getByRole('textbox', { name: 'Alias' })
  await expect(alias).toHaveValue('First')
  await expect(second.locator('[data-placement=name] [data-field-layout]')).toHaveAttribute('data-field-layout', 'tile')
  await alias.fill('Updated')
  await alias.press('Enter')
  await expect(subject).toHaveValue('Updated')
  await editLayout(page)
  const handle = second.getByRole('button', { name: 'Alias', exact: true })
  await handle.press('Space')
  await expect(handle).toHaveAttribute('aria-grabbed', 'true')
  await page.keyboard.press('ArrowDown')
  await expect(second.locator('[data-placement=stage] [data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(handle).toBeFocused()
  await expect(second.locator('[data-placement]').first()).toHaveAttribute('data-placement', 'stage')
  await finishLayout(page)
  await expect(alias).toHaveValue('Updated')
  await page.reload()
  await expect(subject).toHaveValue('Updated')
  await expect(alias).toHaveValue('Updated')
  await expect(second.locator('[data-placement]').first()).toHaveAttribute('data-placement', 'stage')
  await editLayout(page)
  await second.locator('[data-layout-menu=section]').click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Subject', pressed: true }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await finishLayout(page)
  await expect(card.locator('[data-placement=name]')).toHaveCount(1)
  await expect(subject).toHaveValue('Updated')
})

test('a read-only heading wraps at most twice and keeps the full value accessible', async ({ page }) => {
  const name = 'заголовок'.repeat(35)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, name: { ...fields.name, update: false } },
  } }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let count = 0
    socket.onMessage(message => {
      if ('field' in JSON.parse(String(message))) return
      socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items: [{ id, version: 1, values: { name, stage: 'new' } }], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order/record/' + id)
  const heading = page.getByRole('heading', { name, exact: true })
  const title = heading.locator('dd > span').first()
  await expect(title).toHaveText(name)
  const lines = await title.evaluate(el => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))
  expect(lines).toBeCloseTo(2, 1)
})

async function columnWorkspace(page: Page, defaults = {}, personal = {}) {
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

test('imported table defaults and creation form use the current schema', async ({ page }) => {
  const table = { columns: [{ field: 'name', width: 250 }, { field: 'retired' }] }
  const mine = { sort: [{ field: 'name', desc: true }] }
  const snapshot = await columnWorkspace(page, { cardWidth: 720, 'recordViews.Order': { tabs: { table } } },
    { 'recordViews.Order': { tabs: { table: mine } } })
  await page.route('**/api/web/records/Order/layouts/create', route => route.fulfill({ json: {
    schema, layout: { revision: 'r', version: 1, fields: ['name', 'stage'], content: [{
      title: 'Imported form', groups: [{ title: '', titleKey: 'taskRecordInfo', style: 'linear', labelWidth: 160, width: 'full',
        widget: 'fields', rows: [['stage', 'name'], ['name']], settings: { name: { title: 'Legacy caption' } } }],
    }] },
  } }))
  await page.goto('/crm/Order')
  await expect(page.getByRole('columnheader', { name: /Subject/ })).toHaveAttribute('aria-sort', 'descending')
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
  const pager = page.getByRole('navigation', { name: 'Record pages' })
  await expect(pager).toContainText('Total records 1')
  await expect(pager.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await expect(pager.getByRole('button', { name: 'Previous page' })).toBeDisabled()
  const area = page.getByTestId('work-area')
  const box = (await area.boundingBox())!
  const viewport = (await page.getByRole('table').locator('..').boundingBox())!
  expect(viewport.x).toBeCloseTo(box.x + 10, 0)
  expect(viewport.width).toBeCloseTo(box.width - 20, 0)
  const frame = area.locator('[data-table-frame]')
  const panel = (await pager.boundingBox())!
  const grid = (await page.getByRole('table').boundingBox())!
  expect(panel.y).toBeCloseTo(grid.y + grid.height, 0)
  const bounds = (await frame.boundingBox())!
  expect(bounds.y + bounds.height).toBeCloseTo(panel.y + panel.height, 0)
  expect(bounds.y + bounds.height).toBeLessThan(box.y + box.height - 5)
  const tabs = (await page.locator('[data-shell=views]').boundingBox())!
  expect(bounds.y).toBe(tabs.y + tabs.height + 5)
  for (const side of ['left', 'right']) {
    await expect(frame).toHaveCSS('border-top-' + side + '-radius', '8px')
    await expect(frame).toHaveCSS('border-bottom-' + side + '-radius', '8px')
  }
  expect(await frame.evaluate(el => getComputedStyle(el, '::after').borderWidth)).toBe('0px 1px 1px')
  await expect(area.locator('.shell-inset')).toHaveCSS('background-color',
    await page.locator('[data-shell=views]').evaluate(node => getComputedStyle(node).backgroundColor))
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const picker = page.locator('[data-visible-fields]')
  await picker.getByRole('button', { name: 'Stage', pressed: false }).click()
  await expect(picker.getByRole('button', { name: 'Stage', pressed: true })).toBeVisible()
  await expect(picker.getByText('Column settings')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const stage = page.getByRole('columnheader', { name: /Stage/ })
  await stage.getByRole('button', { name: 'Stage', exact: true }).press('Alt+ArrowLeft')
  await expect.poll(() => snapshot.personal.revision).toBe(3)
  const grip = stage.getByRole('separator')
  const width = Number(await grip.getAttribute('aria-valuenow')) + 10
  await grip.press('ArrowRight')
  await expect.poll(() => snapshot.personal.revision).toBe(4)
  expect(snapshot.workspace.values).toEqual({ cardWidth: 720, 'recordViews.Order': { tabs: {
    table: { ...table, visibleFields: ['name', 'stage'] },
  } } })
  expect(snapshot.personal.values).toEqual({ 'recordViews.Order': { tabs: { table: mine },
    columnLayouts: { table: [{ field: 'stage', width }, { field: 'name', width: 250 }] },
  } })
  await page.reload()
  const headers = page.getByRole('columnheader', { name: /Stage|Subject/ })
  await expect(headers).toHaveText([/Stage/, /Subject/])
  await expect(headers.first()).toHaveCSS('width', width + 'px')
  await expect(headers.last()).toHaveAttribute('aria-sort', 'descending')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.locator('[data-card-canvas]')).toHaveCSS('width', '720px')
  await expect(card.getByText('Record information', { exact: true })).toBeVisible()
  await expect(card.getByText('Stage', { exact: true })).toBeVisible()
  await expect(card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })).toBeVisible()
  await expect(card.locator('[data-placement=name]')).toHaveCount(1)
  await expect(card.locator('[data-widget] [data-placement=name]')).toHaveCount(0)
  await expect(card.getByText('Legacy caption')).toHaveCount(0)
})

test('imported opening settings distinguish table rows, new records, search and direct URLs', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { 'recordOpening.Order': {
      table: { view: 'expanded', create: 'dialog' }, search: { view: 'panel' }, direct: { view: 'dialog' },
    } } },
    personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: {
    items: [{ object: 'Order', row: { id, version: 1, values: { name: 'Second' } } }],
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('table').getByRole('link', { name: 'First', exact: true }).click()
  const panel = page.getByRole('region', { name: 'Record' })
  const dialog = page.getByRole('dialog', { name: 'Record' })
  await expect(panel.getByRole('button', { name: 'Collapse' })).toBeVisible()
  await expectColumns(panel, 2)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  // The narrow toolbar uses a different creation button until the list regains its width.
  await expect(panel).toHaveCount(0)
  await page.getByRole('button', { name: 'New record' }).click()
  await dialog.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' }).fill('Second')
  await dialog.getByRole('button', { name: 'Create record' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Collapse' })).toBeVisible()
  await expect(panel.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Second')
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  const views = page.locator('[data-shell=views]')
  await views.getByRole('button', { name: 'Search', exact: true }).click()
  await views.getByRole('combobox', { name: 'Search', exact: true }).fill('Second')
  await page.getByRole('option', { name: /All results/ }).click()
  await page.getByRole('dialog', { name: /All results/ }).getByRole('link', { name: 'Second' }).click()
  await expect(panel.getByRole('separator', { name: 'Side panel width' })).toBeVisible()
  await page.goto('about:blank')
  await page.goto('/crm/Order/record/' + id)
  await dialog.getByRole('button', { name: 'User menu' }).click()
  await page.getByRole('button', { name: 'Layout settings' }).click()
  await expect(dialog.locator('[data-layout-actions]')).toBeVisible()
  await expect(layoutActions(page)).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Main block' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).click()
  await expect(page.getByRole('textbox', { name: 'Find a field' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await dialog.locator('[data-layout-actions]').getByRole('button', { name: 'Cancel' }).click()
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(page.getByRole('row', { name: /Second/ })).toBeVisible()
})

test('imported placements keep read-only and hidden fields across card sizes', async ({ page, iam }) => {
  await page.setViewportSize(twoColumnViewport)
  iam.canManageTheme = false
  const restricted = { ...schema, fields: {
    ...fields,
    stage: { ...fields.stage, settings: { ...fields.stage.settings, presentation: { compact: false } } },
  } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: restricted }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id, version: 1, actions: ['read'] }],
  } }))
  for (const [variant, title] of [['compact', 'Compact placement'], ['detail', 'Expanded placement']]) {
    await page.route('**/api/web/records/Order/layouts/' + variant, route => route.fulfill({ json: {
      schema: restricted, layout: { revision: 'r', version: 1, fields: ['name', 'stage'], content: [{
        title: '', titleKey: 'main', sections: [{ title, columns: 1 }], groups: [{
          title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['name'], ['stage']],
        }],
      }] },
    } }))
  }
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await expect(card.getByText('Compact placement', { exact: true })).toBeVisible()
  await expect(card.locator('[data-placement=name]')).toContainText('First')
  await expect(card.locator('[data-placement=stage]')).toHaveCount(0)
  const menu = await openUserMenu(page)
  await expect(menu.getByRole('button', { name: 'Layout settings' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(card.locator('[data-placement=name]').getByRole('textbox')).toHaveCount(0)
  await card.getByRole('button', { name: 'Expand' }).click()
  await expectColumns(card, 2)
  await expect(card.getByText('Compact placement', { exact: true })).toBeVisible()
  await expect(card.getByText('Expanded placement', { exact: true })).toHaveCount(0)
  await expect(card.locator('[data-placement=stage]')).toHaveCount(0)
  await expect(card.locator('[data-placement=name]').getByRole('textbox')).toHaveCount(0)
})

test('creation uses one draft across reload and switches to the saved card', async ({ page }) => {
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await expect(card.locator('[data-card-canvas]')).toHaveCSS('width', '640px')
  await expect(title).toHaveAttribute('placeholder', 'Subject')
  await expect(card.getByRole('group', { name: 'Record actions' }).getByRole('button', { name: 'Save draft' })).toBeVisible()
  const titleLines = () => title.evaluate(el => {
    const style = getComputedStyle(el)
    return (el.getBoundingClientRect().height - 2 * parseFloat(style.paddingTop)) / parseFloat(style.lineHeight)
  })
  expect(await titleLines()).toBeCloseTo(1, 1)
  await title.fill('Перенос заголовка '.repeat(7))
  expect(await titleLines()).toBeCloseTo(2, 1)
  await title.fill('длинныйзаголовок'.repeat(16))
  expect(await titleLines()).toBeCloseTo(2, 1)
  await title.fill('Second')
  expect(await titleLines()).toBeCloseTo(1, 1)
  await card.getByRole('button', { name: 'Save draft' }).click()
  await expect(card.getByText('Draft saved')).toBeVisible()
  await page.reload()
  await expect(title).toHaveValue('Second')
  await card.getByRole('button', { name: 'Create record' }).click()
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await expect(title).toHaveValue('Second')
})

test('closing a new record in layout mode still asks before discarding unsaved data', async ({ page }) => {
  await columnWorkspace(page)
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  const close = card.getByRole('button', { name: 'Close', exact: true })
  const leave = page.getByRole('dialog', { name: 'Leave without saving changes?' })
  await expect(title).toBeVisible()
  await editLayout(page)
  await title.fill('Unsaved subject')
  await close.click()
  await leave.getByRole('button', { name: 'Cancel' }).click()
  await expect(title).toHaveValue('Unsaved subject')
  await expect(layoutActions(page)).toBeVisible()
  await close.click()
  await leave.getByRole('button', { name: 'Leave without saving' }).click()
  await expect(card).toHaveCount(0)
  await finishLayout(page, 'Cancel')
})

test('publish tabs with admin controls and show the result on a card', async ({ page }) => {
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    canManage: true, workspace: { revision: 1, formatVersion: 1, values: {} }, personal: { revision: 0, values: {} },
  } }))
  await page.setViewportSize(twoColumnViewport)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await expectColumns(card, 2)
  const field = card.locator('[data-field-type=short_text]').first()
  await expect(field).toBeVisible()
  const before = await cardGeometry(field)
  const bounds = await card.boundingBox()
  await card.getByRole('button', { name: 'Tab options' }).click()
  await page.getByRole('menuitem', { name: 'Layout settings' }).click()
  await expect(card.locator('[data-layout-menu=main]')).toBeVisible()
  await expect(layoutActions(page)).toBeVisible()
  await expect(card.locator('[data-layout-actions]')).toHaveCount(0)
  expect(await card.boundingBox()).toEqual(bounds)
  await expect(page.locator('[data-shell=menu] [data-shell=layout]')).toBeVisible()
  await expect(page.locator('[data-shell=menu]').getByRole('button', { name: 'Add · Objects' })).toHaveCount(1)
  expect(await cardGeometry(field)).toEqual(before)
  await expect(card.getByRole('button', { name: 'Card layout' })).toHaveCount(0)
  const tabs = card.getByRole('tablist', { name: 'Tabs' })
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Add tab' }).click()
  const added = tabs.getByRole('tab', { name: 'New tab', exact: true })
  await expect(added).toHaveAttribute('aria-selected', 'true')
  await added.hover()
  await card.getByRole('button', { name: 'Tab options' }).click()
  await expect(page.getByRole('menuitem', { name: /Copy from/ })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const input = tabs.getByRole('textbox', { name: 'Tab name' })
  await expect(input).toBeFocused()
  await input.fill('Delivery')
  await input.press('Enter')
  await expect(tabs.getByRole('tab', { name: 'Delivery' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('[data-layout-tools=tab]')).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Publish layout|Reset layout|Apply/ })).toHaveCount(0)
  await finishLayout(page)
  await expect(page.getByRole('tab', { name: 'Delivery' })).toBeVisible()
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(page.getByRole('tab', { name: 'Delivery' })).toBeVisible()
})

test('editing a shared choice catalog refreshes the open card in another tab', async ({ page, context, iam }) => {
  const settings = await context.newPage()
  await iam.attach(settings)
  await workspaceRoutes(settings)
  const catalogId = 'eeb11b42-42e5-4db4-b254-c9faf388e537'
  let revision = 'a'.repeat(64)
  let options = [{ key: 'standard', label: 'Standard' }]
  await settings.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [], fieldTypes: [],
    optionCatalogs: { [catalogId]: { name: 'Plans', options } },
  } }))
  await settings.route('**/api/web/tags', route => route.fulfill({ json: { version: 0, items: [] } }))
  await settings.route('**/api/web/admin/metadata/catalogs', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ id: catalogId, revision })
    options = body.options
    revision = 'b'.repeat(64)
    return route.fulfill({ json: { revision } })
  })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, revision, fields: { ...fields, plan: { ...fields.stage, update: true,
      attributes: [{ key: 'plan', role: 'value', kind: 'text', sortable: true }],
      settings: { label: 'Plan', optionSource: { kind: 'catalog', catalogId }, options },
    } },
  } }))
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', plan: 'standard' } }))
  await page.goto('/crm/Order/record/' + id)
  const plan = page.locator('[data-record-panel] [data-placement=plan]')
  await expect(plan).toContainText('Standard')
  await settings.goto('/crm/settings/catalogs')
  await settings.getByRole('row', { name: /Plans/ }).click()
  const item = settings.getByRole('listitem', { name: 'Move option · standard' })
  await item.getByRole('textbox', { name: 'Value' }).fill('Premium')
  await settings.getByRole('button', { name: 'Save list' }).click()
  await expect(plan).toContainText('Premium')
  await settings.close()
})

test('the tag directory edits names and leaves key assignment to the server', async ({ page }) => {
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision: 'a'.repeat(64), relationTargets: [], objects: [], fieldTypes: [], optionCatalogs: {},
  } }))
  const original = { key: 'legacy_key', label: 'Original', color: 'blue', active: true }
  let catalog = { version: 1, items: [original] }
  await page.route('**/api/web/tags', route => {
    const req = route.request()
    if (req.method() === 'PUT') {
      const { version, items } = req.postDataJSON()
      expect(version).toBe(1)
      expect(items).toMatchObject([
        { ...original, label: 'Updated', labels: { en: 'Updated' } },
        { key: '', label: 'Delivery' },
      ])
      catalog = { version: 2, items: [items[0], { ...items[1], key: 'd214a5fc' }] }
    }
    return route.fulfill({ json: catalog })
  })
  await page.goto('/crm/settings/catalogs')
  await page.getByRole('row', { name: /Tags.*Original/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Tags' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('textbox', { name: 'Option key' })).toHaveCount(0)
  await dialog.getByRole('listitem', { name: 'Move option · Original' }).getByRole('textbox', { name: 'Value' }).fill('Updated')
  const entry = dialog.getByRole('textbox', { name: 'Value', exact: true }).last()
  await entry.fill(' updated ')
  await expect(dialog.getByRole('button', { name: 'Add option' })).toBeDisabled()
  await entry.fill('Delivery')
  await entry.press('Enter')
  await dialog.getByRole('button', { name: 'Save list' }).click()
  await expect(page.getByRole('row', { name: /Tags.*Updated, Delivery/ })).toBeVisible()
})

test('tag choices stay open and catalog changes reach a second card without losing the search', async ({ page, context, iam }) => {
  const other = await context.newPage()
  await iam.attach(other)
  await workspaceRoutes(other)
  const model = { ...schema, tagField: 'tags', fields: { ...fields,
    tags: { type: 'multi_enum', multiple: true, create: true, update: true,
      attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] },
  } }
  let version = 1
  const deliveryKey = 'a4d278e5'
  let items = ['Design', 'Work', 'Events', 'Office'].map(label => ({
    key: label.toLowerCase(), label, color: 'blue', active: true,
    ...(label === 'Office' && { label: 'Workplace', labels: { en: label, ru: 'Офис' } }),
  }))
  const row = { id, version: 1, values: { name: 'First', stage: 'new', tags: ['design', 'work'] } }
  const writes: string[][] = []
  for (const tab of [page, other]) {
    const publish = await liveCard(tab, () => row)
    await tab.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
    await tab.route('**/api/web/records/Order/' + id, route => {
      const body = route.request().postDataJSON()
      expect(body.version).toBe(row.version)
      writes.push(body.values.tags)
      row.values.tags = body.values.tags
      row.version++
      publish()
      return route.fulfill({ json: row })
    })
    await tab.route('**/api/web/tags', route => {
      const request = route.request()
      if (request.method() === 'PUT') {
        const input = request.postDataJSON()
        expect(input.version).toBe(version)
        expect(input.items.map((item: { key: string }) => item.key)).toEqual(items.map(item => item.key))
        items = input.items
        version++
      }
      if (request.method() === 'POST') {
        const key = deliveryKey
        items.push({ key, label: request.postDataJSON().label, color: 'green', active: true })
        return route.fulfill({ json: { key, version: ++version, items } })
      }
      return route.fulfill({ json: { version, items } })
    })
    await tab.goto('/crm/Order/record/' + id)
    await expect(tab.locator('[data-card-tags]').getByRole('button', { name: 'Design', exact: true })).toBeVisible()
  }
  const tags = page.locator('[data-card-tags]')
  const peer = other.locator('[data-card-tags]')
  const first = tags.getByRole('button', { name: 'Design', exact: true })
  const neighbor = tags.getByRole('button', { name: 'Work', exact: true })
  await expect(first).toHaveCSS('cursor', 'pointer')
  const text = (element: Locator) => element.evaluate(el => {
    const { color, fontSize, fontWeight, lineHeight } = getComputedStyle(el)
    return { color, fontSize, fontWeight, lineHeight }
  })
  const initial = await text(first)
  const start = (await neighbor.boundingBox())!.x
  await first.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const editor = tags.getByRole('textbox', { name: 'Tag name' })
  await expect(editor).toBeFocused()
  expect(await text(editor)).toEqual(initial)
  for (const duplicate of ['  wORK ', 'оФис', 'office', 'WORKPLACE']) {
    await editor.fill(duplicate)
    await editor.press('Enter')
    await expect(editor).toBeFocused()
    await expect(editor).toHaveAttribute('aria-invalid', 'true')
    await expect(editor).toHaveAccessibleDescription(/A tag with this name already exists/)
  }
  await editor.press('Escape')
  await expect(first).toBeVisible()
  expect(version).toBe(1)
  expect(writes).toEqual([])
  await first.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await editor.fill('Design department')
  expect((await neighbor.boundingBox())!.x).toBeGreaterThan(start + 20)
  await editor.press('Enter')
  const renamed = tags.getByRole('button', { name: 'Design department', exact: true })
  await expect(peer.getByRole('button', { name: 'Design department', exact: true })).toBeVisible()
  await renamed.click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Color' }).hover()
  await page.getByRole('menuitemradio', { name: /^red$/i }).click()
  await expect.poll(() => items[0]).toMatchObject({ label: 'Design department', key: 'design', color: 'red' })
  await expect.poll(() => text(peer.getByRole('button', { name: 'Design department', exact: true }))).not.toEqual(initial)
  expect(writes).toEqual([])

  await page.route('**/api/web/search', route => {
    expect(route.request().postDataJSON()).toEqual({ tag: 'design', limit: 200, includeAvatar: false, includeCover: false })
    return route.fulfill({ json: { items: [{ object: 'Order', row: { id, version: 1, values: { name: 'First' } } }] } })
  })
  await renamed.click()
  const matches = page.getByRole('dialog', { name: /Design department/ })
  await expect(matches.getByRole('link', { name: 'First' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(matches).toHaveCount(0)

  await peer.getByRole('button', { name: 'Add tag' }).click()
  const input = peer.getByRole('combobox')
  await input.fill('Del')
  await tags.getByRole('button', { name: 'Add tag' }).click()
  await tags.getByRole('combobox').fill('Delivery')
  await tags.getByRole('combobox').press('Enter')
  await expect(tags.getByRole('button', { name: 'Delivery', exact: true })).toBeVisible()
  await expect(input).toHaveValue('Del')
  await expect(other.getByRole('option', { name: 'Delivery', exact: true })).toBeVisible()
  await tags.getByRole('button', { name: 'Add tag' }).click()
  const entry = tags.getByRole('combobox')
  await page.getByRole('option', { name: 'Events' }).click()
  await expect(entry).toBeFocused()
  await expect(page.getByRole('option', { name: 'Events' })).toHaveCount(0)
  await entry.fill('  оФИС  ')
  await expect(page.getByRole('option', { name: 'Office', exact: true })).toBeVisible()
  await entry.press('Enter')
  await expect(entry).toBeFocused()
  await expect.poll(() => writes.at(-1)).toEqual(['design', 'work', deliveryKey, 'events', 'office'])
  expect(version).toBe(4)
  await entry.press('Escape')
  await expect(tags.getByRole('button', { name: 'Add tag' })).toBeFocused()
  await other.close()
})

for (const source of ['table', 'pager']) test('paging waits for the new record and grants from the ' + source, async ({ page }) => {
  const second = '07bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const third = '28bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const rows = [id, second, third].map((id, i) => ({ id, version: 1,
    values: { name: ['First', 'Second', 'Third'][i], stage: 'new', tags: ['design'] } }))
  const model = { ...schema, tagField: 'tags', fields: { ...fields,
    stage: { ...fields.stage, update: true, settings: { ...fields.stage.settings, required: true } },
    tags: { type: 'multi_enum', multiple: true, create: true, update: true, settings: { presentation: { list: false } },
      attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] },
  } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/records/Order/*/pipeline', route => route.fulfill({ status: 404 }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: {
    version: 1, items: [{ label: 'Design', key: 'design', color: '#3100ef', active: true }],
  } }))
  let sendSnapshot!: () => void
  let sendGrants!: () => void
  let sendComments!: () => void
  const comments = new Promise<void>(resolve => { sendComments = resolve })
  const grants = new Promise<void>(resolve => { sendGrants = resolve })
  await page.route('**/api/web/records/Order/' + second + '/comments', async route => {
    await comments
    await route.fulfill({ json: { items: [] } })
  })
  await page.route('**/api/web/records/Order/capabilities', async route => {
    const ids: string[] = route.request().postDataJSON().ids
    if (ids.length === 1 && ids[0] === second) await grants
    await route.fulfill({ json: { revision: 'r', items: rows.filter(row => ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions: id === third ? ['read'] : actions })) } })
  })
  await page.routeWebSocket('**/api/web/live', socket => {
    let count = 0
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      const items = rows.filter(row => !body.id || row.id === body.id)
      const send = () => socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
      if (body.id === second) sendSnapshot = send
      else send()
    })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.locator('[data-record-panel]')
  const title = card.locator('[data-card-title] input, [data-card-title] textarea')
  const discussion = card.locator('[data-card-block=comments]')
  const more = card.locator('header button[aria-label="Record actions"]')
  const required = card.locator('[data-placement=stage] [aria-hidden=true]').filter({ hasText: '*' })
  const tags = card.locator('[data-card-tags]')
  await expect(title).toHaveValue('First')
  await expect(required).toBeVisible()
  await expect(tags.getByText('Design')).toBeVisible()
  await expect(more).toBeVisible()
  await expect(discussion.getByRole('textbox', { name: 'Record comment' })).toBeVisible()
  const height = (await discussion.boundingBox())!.height
  const next = card.getByRole('button', { name: 'Next record' })
  // Assertions after a network response can miss a single intermediate
  // paint. Observe the actual fields while the two sessions change over.
  const monitor = await page.evaluateHandle(() => {
    const missing = new Set<string>()
    const watch = { done: false, missing }
    function sample() {
      const panel = document.querySelector('[data-record-panel]')
      for (const selector of ['[data-card-title] textarea', '[data-card-tags] .tag-frame', 'header button[data-more-button]',
        '[data-card-block=comments] form']) {
        if (!panel?.querySelector(selector)?.getClientRects().length) missing.add(selector)
      }
      if (!panel?.querySelector('[data-placement=stage]')?.textContent?.includes('*')) missing.add('required')
      if (!watch.done) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return watch
  })
  // The loaded table version lets the incoming session request grants
  // in parallel with its first snapshot, even when paging via the header.
  const pending = page.waitForRequest(request => request.url().endsWith('/capabilities') &&
    request.postDataJSON().ids.join() === second)
  if (source === 'table') await page.getByRole('table').getByRole('link', { name: 'Second', exact: true }).click()
  else await next.click()
  await expect.poll(() => !!sendSnapshot).toBe(true)
  await expect(title).toHaveValue('First')
  expect(await title.evaluate(node => !!node.closest('[inert]'))).toBe(true)
  await pending
  sendSnapshot()
  await expect(more).toBeVisible()
  expect(await more.evaluate(node => !!node.closest('[inert]'))).toBe(true)
  await expect(title).toHaveValue('First')
  await expect(required).toBeVisible()
  await expect(tags.getByText('Design')).toBeVisible()
  sendGrants()
  await expect(title).toHaveValue('Second')
  await expect(required).toBeVisible()
  await expect(tags.getByText('Design')).toBeVisible()
  await expect(more).toBeVisible()
  expect((await discussion.boundingBox())!.height).toEqual(height)
  await expect(discussion.getByRole('textbox', { name: 'Record comment' })).toHaveCount(0)
  sendComments()
  await expect(discussion.getByRole('textbox', { name: 'Record comment' })).toBeVisible()
  expect((await discussion.boundingBox())!.height).toEqual(height)
  expect(await monitor.evaluate(watch => {
    watch.done = true
    return [...watch.missing]
  })).toEqual([])
  await next.click()
  await expect(card.locator('[data-card-title]')).toContainText('Third')
  await expect(more).toHaveCount(0)
  await expect(title).toHaveCount(0)
})

test('edits an authorized field and sees the new version in the list', async ({ page }) => {
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await title.fill('Updated')
  await title.press('Enter')
  await expect(card.getByRole('heading', { name: 'Updated' })).toBeVisible()
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('row', { name: /Updated/ })).toBeVisible()
})

test('layout mode swaps two live fields and can discard the preview without a write', async ({ page }) => {
  await useHeadline(page)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  await expect(card.locator('[data-card-title] [data-layout-menu=field]')).toHaveCount(0)
  await expect(card.locator('[data-card-title] [data-placement-handle]')).toHaveCount(0)
  const placements = card.locator('[data-placement-id]')
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
  const handle = placements.first().getByRole('button', { name: 'Subject', exact: true })
  await handle.focus()
  await page.keyboard.press('Space')
  await expect(card.locator('[aria-grabbed=true]')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(placements.last().locator('[data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(handle).toBeFocused()
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
  const from = (await placements.first().boundingBox())!
  const to = (await placements.last().boundingBox())!
  await page.mouse.move(from.x + 120, from.y + 10)
  await page.mouse.down()
  await page.mouse.move(to.x + 120, to.y + 20, { steps: 12 })
  await expect(card.locator('[data-placement="stage"] [data-drop-slot]')).toBeVisible()
  const dragged = page.locator('[data-field-preview]')
  await expect(dragged.getByRole('textbox', { name: 'Subject', includeHidden: true })).toHaveCount(1)
  await expect.poll(async () => (await dragged.boundingBox())!.y).toBeGreaterThan(from.y + 10)
  const displaced = card.locator('[data-placement=name] [data-field-displaced]')
  await expect.poll(async () => (await displaced.boundingBox())!.y).toBeCloseTo(from.y, 0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
  await expect(card.locator('[data-drop-slot]')).toHaveCount(0)
  await page.mouse.move(from.x + 120, from.y + 10)
  await page.mouse.down()
  await page.mouse.move(to.x + 120, to.y + 20, { steps: 12 })
  await page.mouse.up()
  await expect(placements.first()).toHaveAttribute('data-placement', 'stage')
  const subject = placements.last().getByRole('button', { name: 'Subject', exact: true })
  await subject.press('Space')
  await expect(card.locator('[aria-grabbed=true]')).toBeVisible()
  await page.keyboard.press('ArrowUp')
  await expect(placements.first().locator('[data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
  await expect(handle).toBeFocused()
  await handle.press('Space')
  await expect(card.locator('[aria-grabbed=true]')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await expect(placements.last().locator('[data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Space')
  await expect(placements.first()).toHaveAttribute('data-placement', 'stage')
  await finishLayout(page, 'Cancel')
  await expect(placements.first()).toHaveAttribute('data-placement', 'name')
})

async function enableCardTasks(page: Page) {
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', tasksEnabled: true, actions },
    { object: 'Task', navigation: true, label: 'Tasks', actions },
  ] } }))
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, object: 'Task', fields: { name: fields.name },
  } }))
}

test('card tabs share visible task and file totals and show a lower bound while history has more pages', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await useHeadline(page)
  await enableCardTasks(page)
  await page.route('**/api/web/records/Task/capabilities', route => {
    const { ids } = route.request().postDataJSON()
    return route.fulfill({ json: { revision: 'r', items: ids.map((id: string) => ({ id, version: 1, actions: ['read'] })) } })
  })
  const calls = { tasks: 0, root: 0, files: 0, history: 0 }
  // StrictMode cancels the probe mount before its responses reach the card.
  page.on('response', response => {
    const path = new URL(response.url()).pathname
    if (path.endsWith('/tasks/query')) {
      if (response.request().postDataJSON().scope === 'root') calls.root++
      else calls.tasks++
    }
    if (path.endsWith('/attachment-tree')) calls.files++
    if (path.endsWith('/history')) calls.history++
  })
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    if (query.scope === 'root') {
      expect(query).toMatchObject({ object: 'Order', id, limit: 1 })
      return route.fulfill({ json: { items: [] } })
    }
    if (query.offset === 1) {
      expect(query).toEqual({ scope: 'card', object: 'Order', id, offset: 1 })
      return route.fulfill({ json: { items: [
        { id: 'b92ac30f-b9b4-43c9-b3f0-159831937f46', version: 1,
          values: { name: 'Report outcome', parentTaskId: id, status: 'completed' } },
      ], nextOffset: 2 } })
    }
    expect(query).toMatchObject({ scope: 'card', object: 'Order', id, includeTotal: true })
    return route.fulfill({ json: { items: [{ id, version: 1, values: { name: 'Call back', status: 'completed' } }], total: 14, nextOffset: 1 } })
  })
  await page.route('**/api/web/records/Order/' + id + '/attachment-tree', route => {
    expect(route.request().postDataJSON()).toEqual({ offset: 0, includeTotal: true })
    return route.fulfill({ json: { maxDepth: 3, items: [{ kind: 'comments', field: '$comment' }], total: 0 } })
  })
  await page.route('**/api/web/records/Order/' + id + '/history*', route => {
    const event = { at: '2026-03-20T08:30:00Z', action: 'update', before: { name: 'Old' }, after: { name: 'First' } }
    return route.fulfill({ json: route.request().url().endsWith('?before=9') ?
      { items: [{ ...event, eventId: 7 }] } : { items: [{ ...event, eventId: 9 }], nextBefore: 9 } })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const tab = (name: string) => card.getByRole('tab', { name, exact: true })
  await expect(tab('Tasks')).toHaveText('Tasks14')
  await expect(tab('Files')).toHaveText('Files0')
  await expect(tab('History')).toHaveText('History1+')
  await expect(tab('History')).toHaveAccessibleDescription('1+')
  await card.getByRole('button', { name: 'Expand', exact: true }).click()
  await tab('Tasks').click()
  const tasks = card.getByRole('tabpanel', { name: 'Tasks' })
  const task = tasks.getByRole('listitem')
  await expect(task).toContainText('Call back')
  await expect(task.getByRole('checkbox')).toBeDisabled()
  await expect(task.getByRole('checkbox')).toBeChecked()
  await expect(task.getByRole('checkbox').locator(':scope > span')).toHaveCSS('width', '16px')
  const [before, after] = await task.evaluate(row => {
    const mark = row.querySelector('[role=checkbox] > span')!.getBoundingClientRect()
    return [mark.left - row.getBoundingClientRect().left, row.querySelector('[data-record-title]')!.getBoundingClientRect().left - mark.right]
  })
  expect(before).toBeCloseTo(after, 0)
  await tasks.getByRole('button', { name: 'More', exact: true }).click()
  await expect(task.last()).toHaveAttribute('aria-level', '2')
  await expect(task.last()).toHaveCSS('margin-inline-start', '8px')
  await tasks.getByRole('button', { name: 'Collapse subtasks Call back · 1/1' }).click()
  await expect(task).toHaveCount(1)
  await expect(tab('Tasks')).toHaveText('Tasks14')
  await tasks.getByRole('button', { name: 'Expand subtasks Call back · 1/1' }).click()
  await expect(tasks.getByRole('button', { name: 'Report outcome' })).toBeVisible()
  await tab('Files').click()
  await expect(card.getByRole('treegrid', { name: 'Files' })).toBeVisible()
  await tab('History').click()
  const history = card.getByRole('tabpanel', { name: 'History' })
  await history.getByRole('button', { name: 'More', exact: true }).click()
  await expect(tab('History')).toHaveText('History2')
  await tab('Main').click()
  await expect(tab('History')).toHaveAccessibleDescription('2')
  expect(calls).toEqual({ tasks: 2, root: 1, files: 1, history: 2 })
})

test('quick entry in a CRM card retries with the same task draft and refreshes the linked count', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await useHeadline(page)
  const permissions = [...actions, 'relate']
  const task = { id: 'b92ac30f-b9b4-43c9-b3f0-159831937f46', version: 1, values: { name: 'Follow up' } }
  const created = { ...task, values: { ...task.values, status: 'open' } }
  const root = { id: 'ede08886-c59e-434d-bf36-30bf12e06c07', version: 3, values: {
    name: 'Auto-created task', status: 'open', priority: 'urgent', deadline: '2026-03-20T08:30:00Z',
  } }
  const order = { id, version: 1, values: { name: 'First', headline: 'Recording' } }
  const headerFields = ['name', 'status', 'priority', 'deadline']
  let updateRoot: (() => void) | undefined
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    let cursor = 0
    let row: typeof root | typeof order = order
    const send = () => socket.send(JSON.stringify({ type: cursor ? 'update' : 'ready', selection, cursor: ++cursor,
      page: { items: [row], order: [row.id], total: 1, nextCursor: '' } }))
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if ('field' in request) return
      if (request.object === 'Task') {
        expect(request).toMatchObject({ id: root.id, query: { fields: headerFields } })
        row = root
        updateRoot = send
      }
      selection++
      send()
    })
  })
  const drafts = '**/api/web/records/Task/drafts'
  let attempts = 0
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', tasksEnabled: true, actions: permissions },
    { object: 'Task', navigation: false, serviceOnly: true, actions: permissions },
  ] } }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id, version: 1, actions: permissions }],
  } }))
  await page.route('**/api/web/records/Task/capabilities', route => {
    const body = route.request().postDataJSON()
    const record = body.ids[0] === task.id ? created : root
    expect(body).toEqual({ ids: [record.id] })
    return route.fulfill({ json: { revision: 'r', items: [{ id: record.id, version: record.version, actions: permissions }] } })
  })
  await page.route('**/api/web/records/Task/' + root.id, route => {
    expect(route.request().method()).toBe('PATCH')
    expect(route.request().postDataJSON()).toEqual({ version: root.version, values: { priority: 'standard' } })
    root.version++
    root.values.priority = 'standard'
    updateRoot!()
    return route.fulfill({ json: root })
  })
  const taskField = (key: string, type: string, settings?: object) => ({
    ...fields.name, type, settings, attributes: [{ ...fields.name.attributes[0], key }],
  })
  await page.route('**/api/web/records/Task/schema', route => route.fulfill({ json: {
    ...schema, object: 'Task', schedule: { deadline: 'deadline' }, fields: {
      name: fields.name, status: taskField('status', 'enum', { options: ['open', 'completed'] }),
      priority: taskField('priority', 'enum', { label: 'Urgency', options: [
        { key: 'standard', label: 'Standard' }, { key: 'urgent', label: 'Critical' },
      ] }),
      deadline: { ...taskField('deadline', 'datetime'), componentOnly: true },
    },
  } }))
  await page.route('**/api/web/tasks/query', route => {
    const query = route.request().postDataJSON()
    if (query.scope === 'root') {
      expect(query).toMatchObject({ object: 'Order', id, limit: 1, fields: headerFields })
      return route.fulfill({ json: { items: [root] } })
    }
    expect(query).toMatchObject({ scope: 'card', object: 'Order', id })
    return route.fulfill({ json: attempts === 2 ? { items: [created], total: 1 } : { items: [], total: 0 } })
  })
  const mutations: string[] = []
  await page.route('**/api/web/tasks/{preview,apply}', route => {
    const action = new URL(route.request().url()).pathname.split('/').at(-1)!
    const current = mutations.length === 0 ? created : root
    mutations.push(action)
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: current.id, version: current.version, values: { status: 'completed' } }] })
    const next = { ...current, version: current.version + 1, values: { ...current.values, status: 'completed' } }
    if (action === 'apply') {
      Object.assign(current, next)
      if (current === root) updateRoot!()
    }
    return route.fulfill({ json: { items: [next] } })
  })
  await page.route(drafts, route => route.fulfill({ json: { id: task.id, revision: 1, values: {} } }))
  await page.route(drafts + '/' + task.id, route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 1, values: task.values })
    return route.fulfill({ json: { id: task.id, revision: 2, values: task.values } })
  })
  await page.route(drafts + '/' + task.id + '/save', route => {
    expect(route.request().postDataJSON()).toEqual({ revision: 2, taskContext: { object: 'Order', id } })
    if (++attempts === 1) return route.fulfill({ status: 503, json: { error: 'unavailable' } })
    return route.fulfill({ status: 201, json: task })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const tab = card.getByRole('tab', { name: 'Tasks', exact: true })
  const timing = card.locator('[data-card-timing]')
  await expect(timing.getByRole('checkbox', { name: 'Complete task' })).toBeEnabled()
  const priority = timing.getByRole('combobox', { name: 'Urgency' })
  await expect(priority).toContainText('Critical')
  await expect(timing.getByRole('button', { name: 'Dates and reminders' })).toBeVisible()
  await priority.click()
  await page.getByRole('option', { name: 'Standard' }).click()
  await expect(priority).toContainText('Standard')
  expect(root.version).toBe(4)
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toHaveValue(order.values.headline)
  await expect(tab).toHaveText('Tasks0')
  await tab.click()
  const panel = card.getByRole('tabpanel', { name: 'Tasks' })
  await expect(panel).not.toContainText(root.values.name)
  const input = panel.getByRole('textbox', { name: 'Add task' })
  await input.click()
  await input.fill(task.values.name)
  await input.press('Enter')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(input).toHaveValue(task.values.name)
  await input.press('Enter')
  await expect(tab).toHaveText('Tasks1')
  await expect(panel.getByRole('button', { name: task.values.name })).toBeVisible()
  await expect(input).toHaveValue('')
  const complete = panel.getByRole('checkbox', { name: 'Complete task · Follow up' })
  await expect(complete.locator(':scope > span')).toHaveCSS('width', '16px')
  await complete.click()
  await expect(panel.getByRole('checkbox', { name: 'Reopen task · Follow up' })).toBeChecked()
  await expect(panel.getByRole('checkbox', { name: 'Reopen task · Follow up' })).toBeEnabled()
  expect(mutations).toEqual(['apply'])
  await expect(timing.getByRole('checkbox', { name: 'Complete task' })).not.toBeChecked()
  await timing.getByRole('checkbox', { name: 'Complete task' }).click()
  await expect(timing.getByRole('checkbox', { name: 'Reopen task' })).toBeChecked()
  await expect(timing.getByRole('checkbox', { name: 'Reopen task' })).toBeEnabled()
  expect(mutations).toEqual(['apply', 'apply'])
  expect(root.version).toBe(5)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(tab).toHaveText('Tasks1')
  await expect(page).toHaveURL('/crm/Order/record/' + id)
})

test('dragging a card pill keeps its indicator on the selected tab after reordering', async ({ page, iam }) => {
  await page.setViewportSize(twoColumnViewport)
  iam.preferences = { mode: 'dark' }
  await useHeadline(page)
  await enableCardTasks(page)
  await page.route('**/api/web/records/Order/' + id + '/attachment-tree', route =>
    route.fulfill({ json: { maxDepth: 3, items: [], total: 0 } }))
  await page.route('**/api/web/tasks/query', route => route.fulfill({ json: { items: [], total: 0 } }))
  await page.route('**/api/web/records/Order/' + id + '/history*', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  const tabs = card.getByRole('tablist', { name: 'Tabs' })
  const pills = tabs.getByRole('tab')
  const indicator = tabs.locator('[data-tab-pill]')
  const tab = (name: string) => tabs.getByRole('tab', { name, exact: true })
  const geometry = () => cardGeometry(pills)
  const checkActive = async (name: string) => {
    await expect(tab(name)).toHaveAttribute('aria-selected', 'true')
    await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
    await expect.poll(() => indicator.evaluate(node => {
      const active = node.parentElement!.querySelector('[aria-selected=true]')!.getBoundingClientRect()
      const pill = node.getBoundingClientRect()
      return Math.max(Math.abs(pill.x - active.x), Math.abs(pill.y - active.y),
        Math.abs(pill.width - active.width), Math.abs(pill.height - active.height))
    })).toBeLessThan(1)
  }
  const drag = async (name: string, to: string) => {
    await checkActive(name)
    // Compare the settled selection fill, independent of hover at the grab point.
    await page.mouse.move(0, 0)
    const fill = await indicator.evaluate(async node => {
      await Promise.all(node.getAnimations().map(animation => animation.finished))
      return getComputedStyle(node).backgroundColor
    })
    const source = (await tab(name).boundingBox())!
    const target = (await tab(to).boundingBox())!
    await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
    await page.mouse.down()
    const x = target.x + (target.x < source.x ? 10 : target.width - 10)
    await page.mouse.move(x, target.y + target.height / 2, { steps: 20 })
    await expect(tabs.locator('[data-dnd-dragging]')).toHaveCSS('background-color', fill)
    await page.mouse.up()
    await checkActive(name)
  }
  await expect(pills).toHaveText(['Main', 'Files0', 'Tasks0', 'History0'])
  await expectColumns(card, 2)
  const before = await geometry()
  await editLayout(page)
  expect(await geometry()).toEqual(before)
  const inactive = (await tab('Files').boundingBox())!
  const other = (await tab('Tasks').boundingBox())!
  await page.mouse.move(inactive.x + inactive.width / 2, inactive.y + inactive.height / 2)
  await page.mouse.down()
  await page.mouse.move(other.x + other.width - 6, other.y + other.height / 2, { steps: 12 })
  const moving = tabs.locator('[data-dnd-dragging]')
  const fill = await tabs.evaluate(node => getComputedStyle(node.parentElement!).backgroundColor)
  expect(fill).not.toBe('rgba(0, 0, 0, 0)')
  expect(fill).not.toBe(await tabs.evaluate(node => getComputedStyle(node.parentElement!.parentElement!).backgroundColor))
  await expect(moving).toHaveCSS('background-color', fill)
  const radius = await tab('Files').evaluate(node => getComputedStyle(node).borderRadius)
  expect(parseFloat(radius)).toBeGreaterThan(0)
  await expect(moving).toHaveCSS('border-radius', radius)
  await expect(tab('Main')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await checkActive('Main')
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Add tab' }).click()
  await drag('New tab', 'Files')
  await expect(pills).toHaveText(['Main', 'New tab', 'Files0', 'Tasks0', 'History0'])
  await tab('Tasks').click()
  await drag('Tasks', 'New tab')
  await expect(pills).toHaveText(['Main', 'Tasks0', 'New tab', 'Files0', 'History0'])
  await tab('History').click()
  await checkActive('History')
  await tab('History').press('Shift+ArrowLeft')
  await expect(pills).toHaveText(['Main', 'Tasks0', 'New tab', 'History0', 'Files0'])
  await checkActive('History')
  const primary = card.locator('[data-card-block=main] [data-placement=name]')
  await expect(primary).toBeVisible()
  const position = await primary.boundingBox()
  await tab('Main').click()
  await drag('Main', 'New tab')
  await expect(pills).toHaveText(['Tasks0', 'New tab', 'Main', 'History0', 'Files0'])
  expect(await primary.boundingBox()).toEqual(position)
  await tab('Main').hover()
  await card.getByRole('button', { name: 'Tab options' }).click()
  await expect(page.getByRole('menuitem', { name: 'Remove tab' })).toBeDisabled()
  await page.keyboard.press('Escape')
  await tab('Tasks').click()
  await checkActive('Tasks')
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Add tab' }).click()
  await finishLayout(page)
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(pills).toHaveText(['Tasks0', 'New tab', 'Main', 'History0', 'Files0'])
  await checkActive('Tasks')
  await expect(primary).toBeVisible()
  await page.setViewportSize({ width: 360, height: 760 })
  await card.getByRole('button', { name: 'Other tabs' }).click()
  await page.getByRole('menuitem', { name: 'New tab 2' }).click()
  await expect(pills).toHaveText(['Tasks0', 'New tab', 'Main', 'History0', 'New tab 2'])
  await checkActive('New tab 2')
  const narrow = await geometry()
  await editLayout(page)
  expect(await geometry()).toEqual(narrow)
  await checkActive('New tab 2')
  await finishLayout(page, 'Cancel')
  expect(await geometry()).toEqual(narrow)
})

test('layout orders new sections and tabs while keeping the main block pinned', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await useHeadline(page)
  await page.route('**/api/web/records/Order/' + id + '/history*', route => route.fulfill({ json: { items: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await editLayout(page)
  const tabs = card.getByRole('tablist', { name: 'Tabs' })
  const first = card.locator('[data-layout-section="1"]')
  const second = card.locator('[data-layout-section="2"]')
  for (const number of [2, 3]) {
    await openCardAddMenu(page)
    await page.getByRole('menuitem', { name: 'Add section' }).click()
    await expect(card.locator('[data-layout-section="' + (number - 1) + '"]')).toContainText('Section ' + number)
  }
  await second.getByText('Section 3', { exact: true }).click()
  const title = second.getByRole('textbox', { name: 'Section name' })
  await title.fill('Summary')
  await title.press('Enter')
  await second.locator('[data-layout-menu=section]').click()
  await page.getByText('Visible fields', { exact: true }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Subject', pressed: false }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await second.locator('[data-layout-menu=section]').click()
  await page.getByText('Move up', { exact: true }).click()
  await expect(first).toContainText('Summary')
  await expect(second).toContainText('Section 2')
  await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Add tab' }).click()
  const added = tabs.getByRole('tab', { name: 'New tab' })
  await expect(added).toHaveAttribute('aria-selected', 'true')
  await added.press('Shift+ArrowLeft')
  const order = tabs.getByRole('tab')
  await expect(order.first()).toHaveAccessibleName('Main')
  await expect(order.last()).toHaveAccessibleName('History')
  await expect(added).toBeFocused()
  const history = tabs.getByRole('tab', { name: 'History' })
  await history.click()
  await card.getByRole('button', { name: 'Tab options' }).click()
  await expect(page.getByRole('menuitem', { name: 'Add', exact: true })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /Rename|Remove tab/ })).toHaveCount(0)
  await page.keyboard.press('Escape')
  for (let i = (await order.count()) - 1; i > 0; i--) {
    await history.press('Shift+ArrowLeft')
    await expect(order.nth(i - 1)).toHaveAccessibleName('History')
  }
  const mainTab = tabs.getByRole('tab', { name: 'Main', exact: true })
  await mainTab.press('Shift+ArrowRight')
  await expect(mainTab).toBeFocused()
  await expect(order).toHaveText(['History0', 'Files0', 'Main', 'New tab'])
  const savedOrder = await order.allTextContents()
  expect(savedOrder).toContain('Files0')
  await finishLayout(page)
  await expect(order).toHaveText(savedOrder)
  await card.getByRole('button', { name: 'Tab options' }).click()
  await expect(page.getByRole('menuitem', { name: 'Layout settings' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Add', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(order).toHaveText(savedOrder)
  await expect(history).toHaveAttribute('aria-selected', 'true')
  await expect(card.locator('[data-card-block=main] [data-placement=name]')).toBeVisible()
  await mainTab.click()
  await expect(first).toContainText('Summary')
  await expect(card.locator('[data-card-block=main]')).toBeVisible()
})

test('a designated opening tab survives moving Main and removing a different custom tab', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await useHeadline(page)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await editLayout(page)
  const tabs = card.getByRole('tablist', { name: 'Tabs' })
  const order = tabs.getByRole('tab')
  const main = tabs.getByRole('tab', { name: 'Main', exact: true })
  const options = card.getByRole('button', { name: 'Tab options' })
  const opening = tabs.getByRole('tab', { name: 'New tab', exact: true })
  const add = async () => {
    await openCardAddMenu(page)
    await page.getByRole('menuitem', { name: 'Add tab' }).click()
  }
  await add()
  await opening.hover()
  await options.click()
  await page.getByRole('menuitem', { name: 'Open this tab first' }).click()
  for (let i = 1; i < 4; i++) {
    await main.press('Shift+ArrowRight')
    await expect(order.nth(i)).toHaveAccessibleName('Main')
  }
  await add()
  const extra = tabs.getByRole('tab', { name: 'New tab 2' })
  await extra.press('Shift+ArrowLeft')
  await expect(order).toHaveText(['Files0', 'History0', 'New tab', 'New tab 2', 'Main'])
  await extra.hover()
  await options.click()
  await page.getByRole('menuitem', { name: 'Remove tab' }).click()
  await expect(order).toHaveText(['Files0', 'History0', 'New tab', 'Main'])
  await finishLayout(page)
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(order).toHaveText(['Files0', 'History0', 'New tab', 'Main'])
  await expect(opening).toHaveAttribute('aria-selected', 'true')
  await expect(card.locator('[data-card-block=main] [data-placement=name]')).toBeVisible()
})

test('dragging a whole section retains the fields, disclosure and color on its heading only', async ({ page, iam }) => {
  iam.preferences = { mode: 'dark' }
  const model = await useHeadline(page)
  const base = { widget: 'fields', title: '', width: 'full', labelWidth: 160 }
  let layout = { revision: 'r', version: 3, fields: ['name', 'stage'], content: [{
    title: 'Details', sections: [{ title: 'Summary', columns: 1 }, { title: 'Lines', columns: 1 }],
    groups: [{ ...base, style: 'tile', rows: [['stage']] },
      { ...base, section: 1, style: 'linear', linearBlock: true, hideTitle: true, rows: [['name']] }],
  }] }
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { schema: model, layout } })
    layout = { ...route.request().postDataJSON(), version: 4 }
    return route.fulfill({ json: layout })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  const sections = card.locator('[data-layout-section]')
  const first = sections.filter({ hasText: 'Summary' })
  const lines = sections.filter({ hasText: 'Lines' })
  const heading = first.locator('[data-section-heading]')
  const shade = (node: Element) => getComputedStyle(node).backgroundColor
  const initial = await heading.evaluate(shade)
  const caption = heading.getByRole('heading').getByRole('button', { name: 'Summary' })
  const neutral = await caption.evaluate(element => getComputedStyle(element).color)
  const body = await first.locator('[data-widget]').evaluate(shade)
  async function palette() {
    await first.locator('[data-layout-menu=section]').click()
    await page.getByRole('menuitem', { name: 'Color', exact: true }).hover()
  }
  await palette()
  await expect(page.getByRole('menuitemradio', { name: 'No color' })).toBeChecked()
  await page.getByRole('menuitemradio', { name: 'emerald' }).click()
  const color = await heading.evaluate(shade)
  expect(color).not.toBe(initial)
  expect(await first.locator('[data-widget]').evaluate(shade)).toBe(body)
  await expect(caption).not.toHaveCSS('color', neutral)
  await expectTintedHeading(caption)
  await expect(heading.locator('.tabler-icon-grip-vertical')).toHaveCount(0)
  await expect(caption).toHaveCSS('cursor', 'grab')
  await caption.press('Enter')
  const rename = card.getByRole('textbox', { name: 'Section name' })
  await expect(rename).toHaveValue('Summary')
  // Equal-length captions can occupy very different widths.
  await rename.fill('iiiiiiii')
  const narrow = (await rename.boundingBox())!.width
  await rename.fill('WWWWWWWW')
  expect((await rename.boundingBox())!.width).toBeGreaterThan(narrow)
  await rename.fill('WW'.repeat(100))
  const long = (await rename.boundingBox())!
  const menu = (await sections.first().locator('[data-layout-menu=section]').boundingBox())!
  expect(long.x + long.width).toBeLessThanOrEqual(menu.x)
  await rename.fill('iiiiiiii')
  expect((await rename.boundingBox())!.width).toBe(narrow)
  await rename.press('Escape')
  await caption.click()
  await expect(rename).toBeFocused()
  await rename.press('Escape')
  await caption.press('Space')
  await page.keyboard.press('ArrowDown')
  await expect(sections.first()).toContainText('Lines')
  await page.keyboard.press('Escape')
  await expect(sections.first()).toContainText('Summary')
  await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
  await expect(caption).toHaveCSS('cursor', 'grab')
  await first.locator('[aria-expanded=true]').first().click()
  await expect(first.locator('[data-placement=stage]')).not.toBeVisible()
  expect(await heading.evaluate(shade)).toBe(color)
  const source = (await caption.boundingBox())!
  const target = (await lines.boundingBox())!
  await page.mouse.move(source.x + 8, source.y + 10)
  await page.mouse.down()
  await page.mouse.move(source.x + 8, target.y + target.height - 4, { steps: 15 })
  await expect(sections.first()).toContainText('Lines')
  await expect(lines.locator('[data-placement=name]')).toBeVisible()
  await expect(lines.locator('[data-placement=name]')).toHaveCSS('cursor', 'grabbing')
  await expect(page.locator('body')).toHaveCSS('cursor', 'grabbing')
  await page.mouse.up()
  await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
  await expect(first).toHaveAttribute('data-layout-section', '1')
  await expect(rename).toHaveCount(0)
  await expect(caption).toHaveCSS('cursor', 'grab')
  await expect(page.locator('body')).toHaveCSS('cursor', 'default')
  await expect(first.locator('[data-placement=stage]')).not.toBeVisible()
  await expect(lines.locator('[data-placement=name]')).toBeVisible()
  await finishLayout(page)
  await page.reload()
  await expect(card.locator('[data-layout-section]').first()).toContainText('Lines')
  await expect(heading).toHaveCSS('background-color', color)
  await expect(first.locator('[data-placement=stage]')).toBeVisible()
  await editLayout(page)
  await palette()
  await page.getByRole('menuitemradio', { name: 'No color' }).click()
  await expect(heading).toHaveCSS('background-color', initial)
  await finishLayout(page, 'Cancel')
  await expect(heading).toHaveCSS('background-color', color)
})

test('layout keeps linear fields full width with small editable labels and accessible hidden widget titles', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await useHeadline(page)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await editLayout(page)
  const main = card.locator('[data-card-block=main]')
  await card.getByRole('button', { name: 'Main block' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const tools = page.locator('[data-visible-fields]')
  await tools.getByRole('textbox', { name: 'Find a field' }).fill('Subj')
  await expect(tools.getByRole('button', { name: 'Subject', pressed: true })).toBeVisible()
  await expect(tools.getByRole('button', { name: 'Stage' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add row' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(main.locator('[data-layout-row]')).toHaveCount(2)
  const subject = main.locator('[data-placement=name]')
  await expect(subject.locator('[data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  await expect(main.getByRole('separator')).toHaveCount(0)
  expect((await subject.boundingBox())!.width).toBe((await main.boundingBox())!.width)
  const section = await addSummarySection(page)
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Linear fields' }).click()
  const linear = card.locator('[data-section-kind=linear]')
  await expect(linear.getByText('Linear fields', { exact: true })).toHaveCount(1)
  await expect(linear.locator('[data-layout-menu=widget]')).toHaveCount(0)
  const widget = linear.locator('[data-layout-menu=section]')
  await widget.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await tools.getByRole('button', { name: 'Stage', pressed: false }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const stage = linear.locator('[data-placement=stage]')
  await expect(stage.locator('[data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  await expect(stage.getByRole('separator')).toHaveCount(0)
  await widget.click()
  await page.getByRole('menuitemcheckbox', { name: 'Hide widget title' }).click()
  await expect(linear.getByText('Linear fields', { exact: true })).toHaveCount(0)
  await widget.click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Hide widget title' })).toBeChecked()
  await page.keyboard.press('Escape')
  await expect(linear.locator('[data-layout-position=section]')).toHaveCount(0)
  await section.locator('[data-layout-position=section]').press('Space')
  await page.keyboard.press('ArrowDown')
  await expect(card.locator('[data-layout-section]').first()).toHaveAttribute('data-section-kind', 'linear')
  await page.keyboard.press('Enter')
  await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
  await expect(linear).toHaveAttribute('data-layout-section', '1')
  await widget.click()
  await page.getByRole('menuitem', { name: 'Move down' }).click()
  await expect(linear).toHaveAttribute('data-layout-section', '2')
  await section.locator('[data-layout-menu=section]').click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await tools.getByRole('button', { name: 'Subject', pressed: false }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  const tile = section.locator('[data-placement=name]')
  for (const field of [tile, subject]) {
    const original = field.getByText('Subject', { exact: true })
    const font = (element: Element) => getComputedStyle(element).font
    const before = await field.boundingBox()
    const size = await original.evaluate(font)
    await original.hover()
    await expect(field).toHaveCSS('outline-style', 'solid')
    expect(await field.boundingBox()).toEqual(before)
    await original.click()
    const input = field.getByRole('textbox', { name: 'Field label on this card' })
    await expect(input).toBeFocused()
    expect(await input.evaluate(font)).toBe(size)
    expect(await field.boundingBox()).toEqual(before)
    await input.fill('Discard')
    await input.press('Escape')
    await expect(original).toBeVisible()
    const menu = field.locator('[data-layout-menu=field]')
    const expectTransparentMenu = async () => {
      await expect(menu).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
      await expect(menu.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    }
    await original.hover()
    await expectTransparentMenu()
    await menu.hover()
    await expect(menu.locator('svg')).toHaveCSS('opacity', '1')
    await expectTransparentMenu()
    await menu.click()
    const rename = page.getByRole('menuitem', { name: 'Rename', exact: true })
    await rename.hover()
    await expectTransparentMenu()
    await rename.click()
    await expect(input).toBeFocused()
    await input.fill(field === tile ? 'Tile name' : 'Main name')
    await input.press('Enter')
  }
  await finishLayout(page)
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(tile).toContainText('Tile name')
  await expect(subject).toContainText('Main name')
  await expect(stage.locator('[data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  await expect(linear.getByText('Linear fields', { exact: true })).toHaveCount(0)
  await expectColumns(card, 2)
  const geometry = () => cardGeometry(card.locator(
    '[data-card-title], [data-placement], [data-layout-section], [data-field-caption], [data-widget]'))
  const heading = () => cardGeometry(section.getByText('Summary', { exact: true }), 'text')
  await tile.hover()
  await expect(tile).toHaveCSS('outline-style', 'none')
  const before = await geometry()
  const summary = await heading()
  await editLayout(page)
  expect(await geometry()).toEqual(before)
  expect(await heading()).toEqual(summary)
  await widget.click()
  await page.getByRole('menuitemcheckbox', { name: 'Hide widget title' }).click()
  await expect(linear.getByText('Linear fields', { exact: true })).toBeVisible()
  await finishLayout(page, 'Cancel')
})

test('service fields follow their placement after moving from record information and reopening', async ({ page }) => {
  const base = await useHeadline(page)
  const model = { ...base, fields: { ...base.fields, createdAt: { ...fields.name, create: false, update: false,
    settings: { label: 'Date created' }, attributes: [{ ...fields.name.attributes[0], key: 'createdAt' }] } } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  let layout: object | undefined
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    const req = route.request()
    if (req.method() === 'GET') return layout ? route.fulfill({ json: { schema: model, layout } }) : route.fulfill({ status: 404 })
    layout = { ...req.postDataJSON(), version: 1 }
    return route.fulfill({ json: layout })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const info = card.locator('[data-layout-section]')
  const field = card.locator('[data-placement=createdAt]')
  const main = card.locator('[data-card-block=main]')
  await expect(info).toContainText('Record information')
  await expect(field.locator('[data-field-layout]')).toHaveAttribute('data-field-layout', 'tile')
  await editLayout(page)
  await field.locator('[data-placement-handle]').press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(main.locator('[data-new-row=block][data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(main.locator('[data-placement=createdAt]')).toBeVisible()
  await finishLayout(page)
  await page.reload()
  await expect(main.locator('[data-placement=createdAt]')).toContainText('Date created')
  await expect(field).toHaveCount(1)
  await expect(field.locator('[data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
})

test('card sizes share published placements and disclosure without shifting controls in edit mode', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  const schema = await useHeadline(page)
  let compact: object | undefined
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    const request = route.request()
    if (request.method() === 'GET') return compact
      ? route.fulfill({ json: { layout: compact, schema } })
      : route.fulfill({ status: 404 })
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.postDataJSON()).toMatchObject({ version: 0, revision: 'r', fields: ['stage', 'name'] })
    compact = { ...request.postDataJSON(), version: 7 }
    return route.fulfill({ json: compact })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const input = card.locator('[data-placement=name]')
  await expect(input).toBeVisible()
  await expect(card.locator('[data-placement=stage]')).toBeVisible()
  await expect(card).toHaveCSS('transform', 'none')
  const before = await cardGeometry(input)
  await editLayout(page)
  expect(await cardGeometry(input)).toEqual(before)
  await input.getByText('Subject', { exact: true }).click()
  const caption = input.getByRole('textbox', { name: 'Field label on this card' })
  await caption.fill('Compact subject')
  await caption.press('Enter')
  await addSummarySection(page)
  await input.locator('[data-placement-handle]').press('Space')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('ArrowDown')
  await expect(card.locator('[data-new-row=section][data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(card.locator('[data-layout-section="1"] [data-placement=name]')).toBeVisible()
  await finishLayout(page)
  await expect(input).toContainText('Compact subject')
  await card.getByRole('button', { name: 'Summary', exact: true }).click()
  await expect(input).toBeHidden()
  await expect(card.locator('[data-card-title]')).toBeVisible()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expectColumns(card, 2)
  await expect(input).toBeHidden()
  const summary = card.getByRole('button', { name: 'Summary', exact: true })
  await expect(summary).toHaveAttribute('aria-expanded', 'false')
  await summary.click()
  await expect(input).toContainText('Compact subject')
  await card.getByRole('button', { name: 'Collapse' }).click()
  await expectColumns(card, 1)
  await expect(input).toContainText('Compact subject')
})

test('one layout edit keeps all sizes interactive and saves or cancels a single preview', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  const schema = await useHeadline(page)
  let stored: object | undefined
  let attempts = 0
  const workspace = { canManage: true, workspace: { revision: 1, formatVersion: 1, values: {} },
    personal: { revision: 0, values: {} } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: workspace }))
  await page.route('**/api/web/admin/workspace', route => {
    expect(route.request().method()).toBe('PUT')
    expect(workspace.workspace.revision).toBe(1)
    const update = route.request().postDataJSON()
    expect(update.values.navigation).toMatchObject([{ kind: 'object', objectKey: 'Order' }, { kind: 'separator' }])
    workspace.workspace = { ...update, revision: 2 }
    return route.fulfill({ json: workspace })
  })
  const menu = page.locator('[data-shell=menu]')
  const separator = menu.getByRole('group', { name: 'Objects' }).getByRole('separator')
  async function addSeparator() {
    await expect(menu.locator('[data-layout-actions]')).toBeVisible()
    await menu.getByRole('button', { name: 'Add · Objects' }).click()
    await page.getByRole('menuitem', { name: 'Add separator' }).click()
  }
  await page.route(/\/api\/web\/records\/Order\/layouts\/(compact|detail)$/, route => {
    const request = route.request()
    expect(request.url()).toMatch(/\/layouts\/compact$/)
    if (request.method() === 'GET') return stored
      ? route.fulfill({ json: { layout: stored, schema } })
      : route.fulfill({ status: 404 })
    expect(request.method()).toBe('PUT')
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    expect(body).toMatchObject({ version: 0, revision: 'r' })
    expect(body.content[0].title).toBe('Extended')
    expect(stored).toBeUndefined()
    if (++attempts === 1) return route.fulfill({ status: 503 })
    stored = { ...body, version: 1 }
    return route.fulfill({ json: stored })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const resize = (name: 'Expand' | 'Collapse') => card.getByRole('button', { name, exact: true }).click()
  const tab = (name: string) => card.getByRole('tab', { name, exact: true })
  async function rename(value: string) {
    await card.getByRole('tab', { selected: true }).hover()
    await card.getByRole('button', { name: 'Tab options' }).click()
    await page.getByRole('menuitem', { name: 'Rename' }).click()
    const editor = card.getByRole('textbox', { name: 'Tab name' })
    await editor.fill(value)
    await editor.press('Enter')
    await expect(tab(value)).toBeVisible()
  }
  await editLayout(page)
  await addSeparator()
  const subject = card.getByRole('textbox', { name: 'Subject' })
  await subject.click()
  await expect(subject).toBeFocused()
  await subject.press('Escape')
  await rename('Short')
  await resize('Expand')
  await expectColumns(card, 2)
  await expect(tab('Short')).toBeVisible()
  await rename('Extended')
  await resize('Collapse')
  await expectColumns(card, 1)
  await expect(tab('Extended')).toBeVisible()
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(card).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'Leave without saving changes?' })).toHaveCount(0)
  await expect(page).toHaveURL('/crm/Order')
  expect(stored).toBeUndefined()
  expect(attempts).toBe(0)
  await expect(separator).toHaveCount(1)
  expect(workspace.workspace.revision).toBe(1)
  const save = layoutActions(page).getByRole('button', { name: 'Save' })
  await expect(save).toBeInViewport({ ratio: 1 })
  await save.click()
  await expect.poll(() => attempts).toBe(1)
  await expect(save).toBeEnabled()
  await expect(card).toHaveCount(0)
  await expect(separator).toHaveCount(1)
  expect(workspace.workspace.revision).toBe(2)
  await finishLayout(page)
  expect(attempts).toBe(2)
  expect(workspace.workspace.revision).toBe(2)
  expect(stored).toBeDefined()
  await page.reload()
  await expect(separator).toHaveCount(1)
  await page.getByRole('table').getByRole('link', { name: id, exact: true }).click()
  await expect(tab('Extended')).toBeVisible()
  await resize('Expand')
  await expectColumns(card, 2)
  await expect(tab('Extended')).toBeVisible()
  await editLayout(page)
  await addSeparator()
  await rename('Temporary')
  await resize('Collapse')
  await expect(tab('Temporary')).toBeVisible()
  await rename('Temporary compact')
  await expect(separator).toHaveCount(2)
  await finishLayout(page, 'Cancel')
  expect(attempts).toBe(2)
  expect(workspace.workspace.revision).toBe(2)
  await expect(separator).toHaveCount(1)
  await expect(tab('Extended')).toBeVisible()
  await resize('Expand')
  await expect(tab('Extended')).toBeVisible()
})

test('transition input stays editable after failed preview and cancel is a separate action', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, pipelines: [{ field: 'stage', key: 'main', label: 'Sales', stages: steps, start: 'new',
      success: 'won', failure: 'lost', cancelLabel: 'Decline' }],
  } }))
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
  await card.getByRole('button', { name: 'Decline', exact: true }).click()
  await expect(card.getByRole('button', { name: 'Reopen' })).toBeVisible()
})

test('the view menu filters and restores columns without losing personal widths or pinning', async ({ page }) => {
  const personal = { 'recordViews.Order': { columnLayouts: { table: [
    { field: 'name', width: 213, pinned: 'left' }, { field: 'stage', width: 251 },
  ] } } }
  const snapshot = await columnWorkspace(page, {}, personal)
  await page.goto('/crm/Order')
  const subject = page.getByRole('columnheader', { name: /Subject/ })
  await expect(subject).toHaveCSS('position', 'sticky')
  const width = (await subject.boundingBox())!.width
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const popup = page.locator('[data-visible-fields]')
  const search = popup.getByRole('textbox')
  const name = popup.getByRole('button', { name: 'Subject', exact: true })
  const stage = popup.getByRole('button', { name: 'Stage', exact: true })
  await search.fill('subj')
  await expect(stage).toHaveCount(0)
  await name.click()
  await expect(subject).toHaveCount(0)
  await expect(name).toHaveAttribute('aria-pressed', 'false')
  await search.clear()
  await expect(stage).toBeDisabled()
  await expect(popup.locator('[data-field-key]').first()).toHaveText('Stage')
  expect(snapshot.workspace.values).toEqual({ 'recordViews.Order': { tabs: { table: { visibleFields: ['stage'] } } } })
  await name.click()
  await expect(name).toHaveAttribute('aria-pressed', 'true')
  await expect(subject).toHaveCSS('position', 'sticky')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.reload()
  await expect(subject).toHaveCSS('position', 'sticky')
  expect((await subject.boundingBox())!.width).toBe(width)
  expect(snapshot.personal.values).toEqual(personal)
  expect(snapshot.workspace.values).toEqual({ 'recordViews.Order': { tabs: { table: { visibleFields: ['name', 'stage'] } } } })
})

test('save columns, favorite and select the default view, then delete it', async ({ page }) => {
  const snapshot = await columnWorkspace(page)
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
  await page.getByRole('tab', { name: 'Table' }).hover()
  const menu = page.getByRole('button', { name: 'View options' })
  await menu.click()
  const modal = page.getByRole('dialog')
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Stage' }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
  expect(snapshot.workspace.values).toEqual({ 'recordViews.Order': { tabs: { table: { visibleFields: ['name'] } } } })
  await page.getByRole('tab', { name: 'Table' }).hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Save view' }).click()
  await modal.getByRole('textbox').fill('Short')
  await modal.getByRole('button', { name: 'Save view' }).click()
  const saved = page.getByRole('tab', { name: 'Short' })
  await expect(saved).toHaveAttribute('aria-selected', 'true')
  // Restoring Stage on the built-in tab must leave the named view alone.
  await page.getByRole('tab', { name: 'Table', exact: true }).click()
  await page.getByRole('tab', { name: 'Table', exact: true }).hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await page.locator('[data-visible-fields]').getByRole('button', { name: 'Stage' }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toBeVisible()
  await saved.click()
  await expect(page.getByRole('columnheader', { name: /Stage/ })).toHaveCount(0)
  await saved.hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Add to favorite views' }).click()
  await expect.poll(() => preferences.version).toBe(1)
  await saved.hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Set as default' }).click()
  await expect.poll(() => preferences.defaultId).toBe(viewId)
  await page.reload()
  await expect(saved).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toHaveCount(0)
  await saved.hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Delete view' }).click()
  await page.getByRole('button', { name: 'Delete view' }).click()
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
  await expect(saved).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Table' })).toHaveAttribute('aria-selected', 'true')
})

test('table totals use the complete filtered search and refresh outside the live window', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  const filter = { field: 'stage', op: 'eq', value: 'new' }
  const amount = { type: 'currency', multiple: false, create: true, update: true,
    settings: { label: 'Price', currency: 'EUR' },
    attributes: [{ key: 'amountValue', role: 'value', kind: 'decimal', sortable: true, operators: ['eq'] }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, amount } } }))
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: viewId, name: 'Prices', editable: true, scope: 'personal', version: 1, filter }],
    preferences: { version: 1, defaultId: viewId, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  // Existing aggregate preferences keep working after the column dialog is retired.
  const snapshot = await columnWorkspace(page, {}, {
    'recordViews.Order': { tabs: { [viewId]: { totals: { amount: 'sum' } } } },
  })
  let push: WebSocketRoute | undefined
  let cursor = 17
  let current = '9007199254740993.125'
  const requests: object[] = []
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query, after } = JSON.parse(String(message))
      if (!query) {
        push = ws
        ws.send(JSON.stringify({ type: 'ready', cursor: after }))
        return
      }
      const row = { id, version: 1, values: { name: 'First', stage: 'new', amountValue: '12' } }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor, selection: ++selection,
        page: { items: [row], order: [id], total: 7000, nextCursor: 'another' } }))
    })
  })
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    return route.fulfill({ json: {
      scope: { revision: 'r', acl: 2, objects: ['Order'], cursor },
      groups: [{ keys: [], values: [current], drilldown: body.query }],
    } })
  })
  await page.goto('/crm/Order')
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  requests.length = 0
  await filterView(page, 'First')
  await expect.poll(() => requests.length).toBeGreaterThan(0)
  const totals = page.getByRole('rowgroup', { name: 'Totals for all matching records' })
  await expect(totals).toContainText('Sum · 9,007,199,254,740,993.125 EUR')
  const body = { kind: 'metric', object: 'Order', query: { filter, search: 'First' }, measures: [{ field: 'amountValue', op: 'sum' }] }
  await expect.poll(() => !!push).toBe(true)
  expect(requests.length).toBeGreaterThan(0)
  requests.forEach(request => expect(request).toEqual(body))
  const reads = requests.length
  current = '63.8'
  push!.send(JSON.stringify({ type: 'update', cursor: ++cursor, changes: [{ object: 'Order' }] }))
  await expect(totals).toContainText('Sum · 63.8 EUR')
  expect(requests.length).toBeGreaterThan(reads)
  expect(requests.at(-1)).toEqual(body)
  expect(snapshot.personal.revision).toBe(2)
  await page.reload()
  await expect(totals).toContainText('Sum · 63.8 EUR')
  expect(requests.at(-1)).toEqual({ ...body, query: { filter } })
})

async function editableTable(page: Page) {
  await page.setViewportSize({ width: 2200, height: 900 })
  const values = { name: 'First', memo: 'Original', unitsValue: 124, stage: 'new', email: 'mail@example.org',
    phone: '+12025550129', url: 'http://example.org', decimal: '10.05', duration: 3600 }
  const row = { id, version: 1, values }
  const editable = (key: string, type = 'short_text') => ({ ...fields.name, type, settings: { label: key },
    attributes: [{ ...fields.name.attributes[0], key }] })
  const columns = { ...fields, memo: editable('memo'), units: editable('unitsValue', 'integer'),
    email: editable('email', 'email'), url: editable('url', 'url'), decimal: editable('decimal', 'decimal'),
    duration: editable('duration', 'duration'),
    phone: { ...editable('phone', 'phone'), settings: { label: 'Phone', displayFormat: 'parentheses', defaultCountry: 'US' } } }
  await columnWorkspace(page, { 'recordViews.Order': { tabs: { table: {
    columns: Object.keys(columns).map(field => ({ field, width: 200 })),
  } } } })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: columns } }))
  let capabilities = 0
  let writable = true
  await page.route('**/api/web/records/Order/capabilities', route => {
    capabilities++
    return route.fulfill({ json: { revision: 'r', items: [{ id, version: row.version, actions: writable ? actions : ['read'] }] } })
  })
  let push: () => void
  await page.routeWebSocket('**/api/web/live', socket => {
    let count = 0
    push = () => socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: 1, cursor: ++count,
      page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    socket.onMessage(push)
  })
  const writes: unknown[] = []
  await page.route('**/api/web/records/Order/' + id, route => {
    const req = route.request()
    expect(req.method()).toBe('PATCH')
    writes.push(req.postDataJSON())
    Object.assign(values, req.postDataJSON().values)
    row.version++
    push()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  return { table, input: table.getByRole('textbox'), writes, capabilities: () => capabilities, deny: () => { writable = false } }
}

test('table mounts one inline input on demand, keeps cell metrics and writes only the edited attribute', async ({ page }) => {
  const { table, input, writes, capabilities, deny } = await editableTable(page)
  const memo = table.getByRole('cell', { name: 'Original' })
  await table.getByRole('cell', { name: 'new', exact: true }).dblclick()
  await memo.click()
  await expect(input).toHaveCount(0)
  expect(capabilities()).toBe(0)
  await expect(page).toHaveURL('/crm/Order')
  const metrics = (node: Locator) => node.evaluate(element => {
    const style = getComputedStyle(element)
    const cell = element.closest('td')!
    return [style.fontFamily, style.fontWeight, style.fontSize, style.lineHeight, style.color,
      element.getBoundingClientRect().x + parseFloat(style.paddingLeft), cell.offsetHeight, cell.offsetWidth]
  })
  const before = await metrics(memo)
  await memo.dblclick()
  await expect(input).toHaveCount(1)
  await expect(input).toBeFocused()
  await expect.poll(() => metrics(input)).toEqual(before)
  await input.fill('Cancelled')
  await input.press('Escape')
  await expect(memo).toBeVisible()
  expect(writes).toEqual([])
  await memo.press('F2')
  await expect(input).toHaveValue('Original')
  await input.fill('Updated')
  await input.press('Enter')
  await expect(table.getByRole('cell', { name: 'Updated' })).toBeVisible()
  expect(writes).toEqual([{ version: 1, values: { memo: 'Updated' } }])
  await table.getByRole('cell', { name: '124' }).dblclick()
  await input.fill('not a number')
  await input.press('Enter')
  await expect(input).toHaveAttribute('aria-invalid', 'true')
  expect(writes).toHaveLength(1)
  await input.fill('123')
  await table.getByRole('cell', { name: 'Updated' }).click()
  await expect(table.getByRole('cell', { name: '123' })).toBeVisible()
  expect(writes[1]).toEqual({ version: 2, values: { unitsValue: 123 } })
  deny()
  await table.getByRole('cell', { name: 'Updated' }).dblclick()
  await expect.poll(capabilities).toBe(4)
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(input).toHaveCount(0)
  expect(writes).toHaveLength(2)
})

test('inline table editing preserves the rendered text and saves canonical contact and numeric values', async ({ page }) => {
  const { table, input, writes } = await editableTable(page)
  const cases = [
    ['email', 'mail@example.org', 'sales@EXAMPLE.ORG', 'sales@example.org'],
    ['phone', '+1 (202) 555-0129', '(202) 555-0123', '+12025550123'],
    ['url', 'http://example.org', 'example.org/path', 'http://example.org/path'],
    ['decimal', '10.05', '3,14', '3.14'],
    ['duration', '3600', '120', 120],
    ['unitsValue', '124', '0', 0],
    ['memo', 'Original', 'Changed', 'Changed'],
  ] as const
  for (const [index, [key, shown, text, saved]] of cases.entries()) {
    const cell = table.getByRole('cell', { name: shown, exact: true })
    await cell.hover()
    await page.evaluate(() => document.fonts.ready.then(() => undefined))
    // The native input can shift glyphs even when computed font and cell bounds match.
    const options = { caret: 'hide', animations: 'disabled' } as const
    const before = await cell.screenshot(options)
    await cell.dblclick()
    await expect(input).toBeFocused()
    await expect(input).toHaveValue(shown)
    const active = table.getByRole('cell').filter({ has: page.getByRole('textbox') })
    const after = await active.screenshot(options)
    expect(after.equals(before), key).toBe(true)
    await input.fill(text)
    await input.press('Enter')
    await expect(input).toHaveCount(0)
    expect(writes[index]).toEqual({ version: index + 1, values: { [key]: saved } })
  }
})

test('docking a card keeps covered phone and URL cells in the live projection', async ({ page }) => {
  await page.setViewportSize({ width: 1460, height: 900 })
  const values = { name: 'First', email: 'mail@example.org', integer: 123, phone: '+12025550129', url: 'https://example.org' }
  const columns = Object.keys(values).map(field => ({ field, width: 255 }))
  const custom = Object.fromEntries(columns.map(({ field }) => [field, {
    ...fields.name, type: field === 'name' ? 'short_text' : field, settings: { label: field },
    attributes: [{ ...fields.name.attributes[0], key: field }],
  }]))
  await columnWorkspace(page, { 'recordViews.Order': { tabs: { table: { columns } } } })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: custom, observeView: true } }))
  const views: string[] = []
  await page.route('**/api/web/records/Order/' + id + '/view', route => {
    expect(route.request().method()).toBe('POST')
    views.push(route.request().headers()['idempotency-key'])
    return route.fulfill({ status: 204 })
  })
  const projections: string[][] = []
  let release: () => void
  const ready = new Promise<void>(resolve => { release = resolve })
  await page.routeWebSocket('**/api/web/live', socket => {
    let count = 0
    let record = false
    socket.onMessage(async message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      record ||= !!body.id
      if (record) await ready
      else projections.push(body.query.fields)
      const row = { id, version: 1, values: record ? values :
        Object.fromEntries(body.query.fields.map((key: keyof typeof values) => [key, values[key]])) }
      socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table').first()
  const url = table.getByRole('cell', { name: /https:/ })
  const panel = page.locator('[data-record-panel]')
  await url.click()
  await expect(page).toHaveURL('/crm/Order')
  const rights = page.waitForResponse('**/api/web/records/Order/capabilities')
  await table.getByRole('link', { name: 'First' }).click()
  await rights
  const loader = page.locator('.workspace-progress')
  await expect(loader).toBeVisible()
  expect((await loader.boundingBox())!.x).toEqual((await page.locator('.workspace-content').boundingBox())!.x)
  await expect(panel).toHaveCount(0)
  expect(views).toEqual([])
  release!()
  await expect(panel.locator('[data-field-type=phone] input').first()).toBeVisible()
  await expect(panel).toHaveCSS('transform', 'none')
  await expect(loader).toBeHidden()
  await expect(url).toHaveText(/https:/)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toHaveCount(0)
  await expect(url).toHaveText(/https:/)
  expect(projections).toEqual([Object.keys(values)])
  expect(views).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/)])
})

test('the side card narrows the scroll area but only a window resize redistributes table columns', async ({ page }) => {
  await page.setViewportSize({ width: 2040, height: 800 })
  await page.goto('/crm/Order')
  const table = page.locator('[data-table-frame] table').first()
  const widths = () => table.getByRole('columnheader', { name: /Subject|Stage/ })
    .evaluateAll(headers => headers.map(header => header.getBoundingClientRect().width))
  const overflow = () => table.evaluate(grid => grid.parentElement!.scrollWidth - grid.parentElement!.clientWidth)
  const first = table.getByRole('row', { name: /First/ })
  await expect(first).toBeVisible()
  await expect.poll(overflow).toBe(0)
  const initial = await widths()
  expect(initial).toHaveLength(2)
  await first.getByRole('link', { name: 'First' }).click()
  const panel = page.locator('[data-record-panel]')
  await expect(panel).toHaveCSS('transform', 'none')
  await expect.poll(widths).toEqual(initial)
  await expect.poll(overflow).toBe(660)
  await panel.getByRole('separator', { name: 'Side panel width' }).press('ArrowLeft')
  await expectColumns(panel, 2)
  await expect.poll(overflow).toBe(1305)
  expect(await widths()).toEqual(initial)
  expect(await table.evaluate(grid => {
    const viewport = grid.parentElement!
    viewport.scrollLeft = viewport.scrollWidth
    return viewport.scrollLeft
  })).toBe(1305)
  await page.setViewportSize({ width: 1920, height: 800 })
  const resized = initial.map(width => width - 60)
  await expect.poll(widths).toEqual(resized)
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect.poll(overflow).toBe(0)
  expect(await widths()).toEqual(resized)
})

// A native scroll can arrive after the wheel or pointer action resolves.
// Capture the editor's scroll too when it shares the outer card's thumb.
async function scrollAndPaint(viewport: Locator, act: () => Promise<void>, elapsed: number) {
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

test('table overlay thumbs survive alternating wheels, expire independently and stay separate at the bottom right', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  await page.route('**/api/web/records/Order/views**', route => route.fulfill({ json: {
    items: [{ id: viewId, name: 'Wide', editable: true, scope: 'personal', version: 1,
      columns: [{ field: 'name', width: 900 }, { field: 'stage', width: 900 }] }],
    preferences: { version: 1, defaultId: viewId, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  const items = Array.from({ length: 40 }, (_, index) => ({
    id: '439d64f1-2432-4453-a3ba-' + String(index + 1).padStart(12, '0'),
    version: 1, values: { name: 'Order ' + (index + 1), stage: 'new' },
  }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(() => socket.send(JSON.stringify({
      type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
      page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' },
    })))
  })
  await page.setViewportSize({ width: 960, height: 560 })
  await page.goto('/crm/Order')
  const viewport = page.getByRole('table').locator('..')
  const horizontal = page.locator('[data-scroll-thumb=horizontal]')
  const vertical = page.locator('[data-scroll-thumb=vertical]')
  await expect(viewport.getByRole('link', { name: 'Order 1', exact: true })).toBeInViewport()
  await viewport.hover()
  const box = (await viewport.boundingBox())!
  const position = () => viewport.evaluate(el => [el.scrollLeft, el.scrollTop])
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1000)
  const wheel = (dx: number, dy: number) => scrollAndPaint(viewport, () => page.mouse.wheel(dx, dy), 400)
  await wheel(120, 0)
  await expect(horizontal).toBeVisible()
  expect(await vertical.isVisible()).toBe(false)
  expect(await position()).toEqual([120, 0])
  const firstX = await horizontal.elementHandle()

  await wheel(0, 120)
  await expect(vertical).toBeVisible()
  await expect(horizontal).toBeVisible()
  expect(await position()).toEqual([120, 120])
  const firstY = await vertical.elementHandle()

  await wheel(120, 0)
  expect(await position()).toEqual([240, 120])
  // Y has been idle for 800 ms and X for 400 ms since its second turn.
  expect(await firstX.isVisible()).toBe(true)
  expect(await firstY.isVisible()).toBe(true)
  await page.clock.runFor(300)
  await expect(vertical).toHaveCount(0)
  expect(await firstX.isVisible()).toBe(true)
  await page.clock.runFor(400)
  await expect(horizontal).toHaveCount(0)
  await page.clock.resume()

  const [right, bottom] = await viewport.evaluate(el => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight])
  await page.mouse.wheel(right, bottom)
  await expect(horizontal).toBeVisible()
  await expect(vertical).toBeVisible()
  expect(await position()).toEqual([right, bottom])
  const x = (await horizontal.boundingBox())!
  const y = (await vertical.boundingBox())!
  expect(x.y + x.height).toBeLessThanOrEqual(box.y + box.height)
  expect(y.x + y.width).toBeLessThanOrEqual(box.x + box.width)
  expect(x.x + x.width).toBeGreaterThan(box.x + box.width - 3 * y.width)
  expect(y.y + y.height).toBeGreaterThan(box.y + box.height - 3 * x.height)
  expect(x.x + x.width).toBeLessThan(y.x)
  expect(y.y + y.height).toBeLessThan(x.y)

  await expect(page.locator('[data-scroll-thumb]')).toHaveCount(0)
  await page.mouse.wheel(-120, 0)
  await expect(horizontal).toBeVisible()
  expect(await vertical.isVisible()).toBe(false)
  expect(await position()).toEqual([right - 120, bottom])
  expect((await horizontal.boundingBox())!.x).toBeLessThan(x.x)
})

test('the last table column fills available space and grows with the scroll position at the right edge', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  await page.route('**/api/web/records/Order/views**', route => route.fulfill({ json: {
    items: [{ id: viewId, name: 'Sized', editable: true, scope: 'personal', version: 1,
      columns: [{ field: 'name', width: 180 }, { field: 'stage', width: 200 }] }],
    preferences: { version: 1, defaultId: viewId, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const first = table.getByRole('columnheader', { name: /Subject/ })
  const last = table.getByRole('columnheader', { name: /Stage/ })
  const grip = last.getByRole('separator')
  const width = () => last.evaluate(th => Math.round(th.getBoundingClientRect().width))
  const overflow = () => table.evaluate(grid => grid.parentElement!.scrollWidth - grid.parentElement!.clientWidth)
  const scroll = () => table.evaluate(grid => grid.parentElement!.scrollLeft)
  const gap = () => last.evaluate(th => Math.round(th.closest('table')!.parentElement!.getBoundingClientRect().right -
    th.getBoundingClientRect().right))
  await expect(first).toHaveCSS('width', '180px')
  await expect.poll(gap).toBe(0)
  const initial = await width()
  expect(initial).toBeGreaterThan(200)
  await page.setViewportSize({ width: 1120, height: 720 })
  await expect.poll(width).toBeLessThan(initial)
  await expect.poll(gap).toBe(0)
  await expect(first).toHaveCSS('width', '180px')
  const fitted = await width()
  await grip.press('ArrowLeft')
  await expect.poll(width).toBe(fitted)
  await grip.press('ArrowRight')
  await expect.poll(overflow).toBe(10)
  await table.evaluate(grid => { grid.parentElement!.scrollLeft = 10 })
  await grip.click({ trial: true })
  const edge = (await grip.boundingBox())!
  const x = edge.x + edge.width / 2
  const y = edge.y + edge.height / 2
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x - 100, y, { steps: 4 })
  await page.mouse.up()
  await expect.poll(overflow).toBe(0)
  await expect.poll(gap).toBe(0)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await page.mouse.move(x + edge.width, y)
  await expect.poll(scroll).toBeGreaterThan(36)
  await page.mouse.up()
  const released = await width()
  const position = await scroll()
  expect(released).toBeGreaterThan(fitted + 36)
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  expect(await width()).toBe(released)
  expect(await scroll()).toBe(position)
})

test('dragging a column previews its cells, cancels and reorders without sorting or resizing', async ({ page }) => {
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const title = table.getByRole('button', { name: 'Subject', exact: true })
  const subject = table.getByRole('columnheader', { name: /Subject/ })
  const stage = table.getByRole('columnheader', { name: /Stage/ })
  const cell = table.getByRole('cell').filter({ has: page.getByRole('link', { name: 'First', exact: true }) })
  await expect(cell).toBeVisible()
  await title.focus()
  const start = (await title.boundingBox())!
  const destination = (await stage.boundingBox())!
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  const initial = (await cell.boundingBox())!.x
  const drag = async () => {
    await expect(subject).toHaveAttribute('aria-grabbed', 'false')
    await title.hover()
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(destination.x + destination.width - 14, y, { steps: 10 })
    await expect.poll(async () => (await cell.boundingBox())!.x).toBeGreaterThan(initial + 60)
    await expect(subject).toHaveAttribute('aria-colindex', '3')
    await expect.poll(async () => (await stage.boundingBox())!.x).toBeLessThan(destination.x - 60)
  }
  await drag()
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect.poll(async () => (await cell.boundingBox())!.x).toBeCloseTo(initial, 0)
  await expect(subject).toHaveAttribute('aria-colindex', '3')
  await expect(title).toBeFocused()
  await drag()
  await page.mouse.up()
  await expect(subject).toHaveAttribute('aria-colindex', '4')
  await expect(cell).toHaveAttribute('aria-colindex', '4')
  await expect(title).toBeFocused()
  await title.press('Alt+ArrowLeft')
  await expect(subject).toHaveAttribute('aria-colindex', '3')
  await expect(title).toBeFocused()
  const divider = subject.getByRole('separator')
  const edge = (await divider.boundingBox())!
  expect(edge.width).toBe(6)
  const grip = () => divider.evaluate(element => {
    const style = getComputedStyle(element, '::after')
    return [style.width, style.opacity]
  })
  await page.mouse.move(0, 0)
  expect(await grip()).toEqual(['1px', '0'])
  await subject.hover()
  expect(await grip()).toEqual(['1px', '0.35'])
  const width = Number(await divider.getAttribute('aria-valuenow'))
  await page.mouse.move(edge.x + edge.width / 2, y)
  await page.mouse.down()
  await page.mouse.move(edge.x + edge.width / 2 + 35, y, { steps: 6 })
  await page.mouse.up()
  await expect.poll(async () => Number(await divider.getAttribute('aria-valuenow'))).toBeGreaterThan(width)
  await expect(subject).toHaveAttribute('aria-colindex', '3')
  await expect(subject).not.toHaveAttribute('aria-sort')
  await title.click()
  await expect(subject).toHaveAttribute('aria-sort', 'ascending')
})

test('dragging a column keeps its source through a jump across virtual columns', async ({ page }) => {
  const extra = Object.fromEntries(Array.from({ length: 16 }, (_, index) => {
    const key = 'field' + index
    return [key, { ...fields.name, settings: { label: key }, attributes: [{ ...fields.name.attributes[0], key }] }]
  }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, ...extra },
  } }))
  await page.setViewportSize({ width: 720, height: 700 })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const title = table.getByRole('button', { name: 'Subject', exact: true })
  const heading = table.getByRole('columnheader', { name: /Subject/ })
  await title.hover()
  const start = (await title.boundingBox())!
  const width = (await heading.boundingBox())!.width
  const x = start.x + start.width / 2
  const y = start.y + start.height / 2
  await page.mouse.down()
  await page.mouse.move(x + width, y, { steps: 10 })
  await expect(heading).toHaveAttribute('aria-grabbed', 'true')
  await table.evaluate((table, offset) => { table.parentElement!.scrollLeft = offset }, 8 * width)
  await expect(table.locator('th[aria-colindex="12"]')).toBeVisible()
  await expect(title).toBeInViewport()
  await page.mouse.move(x + width * 1.25, y)
  await page.mouse.up()
  await expect(heading).toHaveAttribute('aria-colindex', '12')
  await expect(title).toBeFocused()
})

test('a saved table restores sticky columns and a keyboard-adjusted width', async ({ page }) => {
  const viewId = '95e42062-6aa6-4f4b-88be-bb32837def93'
  const columns = [{ field: 'name', width: 180, pinned: 'left' }, { field: 'stage', width: 1900 }]
  let definition = { id: viewId, name: 'Large', editable: true, scope: 'personal', version: 1, columns }
  await page.route('**/api/web/records/Order/views**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: [definition], preferences: { version: 1, defaultId: viewId, favorites: [] },
      canCreatePersonal: true, canCreateShared: false,
    } })
    expect(req.method()).toBe('PUT')
    expect(req.postDataJSON()).toEqual({
      name: definition.name, scope: 'personal', version: 1, columns: [{ ...columns[0], width: 170 }, columns[1]],
    })
    definition = { ...definition, ...req.postDataJSON(), version: 2 }
    return route.fulfill({ json: definition })
  })
  await page.goto('/crm/Order')
  const name = page.getByRole('columnheader', { name: /Subject/ })
  await expect(name).toHaveCSS('position', 'sticky')
  await expect(name).toHaveCSS('width', '180px')
  await name.getByRole('separator').press('ArrowLeft')
  await expect(name).toHaveCSS('width', '170px')
  const left = (await name.boundingBox())!.x
  await page.getByRole('table').evaluate(table => { table.parentElement!.scrollLeft = 800 })
  expect((await name.boundingBox())!.x).toBe(left)
  await page.getByRole('tab', { name: 'Large' }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Update view' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Update view' }).click()
  await expect.poll(() => definition.version).toBe(2)
  await page.reload()
  await expect(name).toHaveCSS('position', 'sticky')
  await expect(name).toHaveCSS('width', '170px')
})

const listId = 'c5739b93-a4c6-40c9-9822-331b7a56da5a'
const galleryId = '13c5e1f4-bbda-4c25-907e-cb7614c9f710'
async function savedRowViews(page: Page, extra: { id: string; name: string }[] = []) {
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: listId, name: 'List' }, { id: galleryId, name: 'Gallery' }, ...extra].map(view =>
      ({ ...view, scope: 'personal', version: 1, editable: true })),
    preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  return columnWorkspace(page, {}, { 'recordViews.Order': { tabs: {
    [listId]: { mode: 'list' }, [galleryId]: { mode: 'gallery' },
  } } })
}

test('Schedule is visible without scrolling past audit fields in a long Russian table picker', async ({ page, iam }) => {
  iam.preferences = { locale: 'ru' }
  await page.setViewportSize({ width: 1292, height: 900 })
  const prefs = await columnWorkspace(page, { 'recordViews.Order': { tabs: {
    table: { visibleFields: ['name', 'assignee'] },
  } } })
  const schedule = { start: 'scheduleStart', end: 'scheduleEnd', duration: 'scheduleDuration',
    deadline: 'scheduleDeadline', allDay: 'scheduleAllDay' }
  const component = (key: string, type = 'datetime') => ({ ...fields.name, type, componentOnly: true,
    attributes: [{ key, role: 'value', kind: type === 'duration' ? 'integer' : type, sortable: true }] })
  const ordinary = (key: string) => ({ ...fields.name, settings: { label: key },
    attributes: [{ key, role: 'value', kind: 'text', sortable: true }] })
  // The wire map arrives in key order. All five members used to disappear
  // from that position, with their composite appended below the scroll fold.
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, schedule, fields: {
      assignee: ordinary('assignee'), contacts: ordinary('contacts'), createdAt: ordinary('createdAt'),
      createdBy: ordinary('createdBy'), name: fields.name, projects: ordinary('projects'),
      scheduleAllDay: component('scheduleAllDay', 'boolean'), scheduleDeadline: component('scheduleDeadline'),
      scheduleDuration: component('scheduleDuration', 'duration'), scheduleEnd: component('scheduleEnd'),
      scheduleStart: component('scheduleStart'), services: ordinary('services'), stage: fields.stage,
      tags: ordinary('tags'), updatedAt: ordinary('updatedAt'), updatedBy: ordinary('updatedBy'),
    },
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Настройки представления', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Отображаемые поля' }).hover()
  const dates = page.locator('[data-visible-fields]').getByRole('button', { name: 'Сроки', exact: true })
  await expect(dates).toHaveCount(1)
  await expect(dates).toBeInViewport({ ratio: 1 })
  await dates.click()
  await expect.poll(() => prefs.workspace.values).toMatchObject({
    'recordViews.Order': { tabs: { table: { visibleFields: ['name', 'assignee', 'schedule'] } } },
  })
  await page.reload()
  await expect(page.getByRole('columnheader', { name: /Сроки/ })).toBeVisible()
})

test('table and gallery render one schedule per object and request only the underlying fields', async ({ page }) => {
  await page.setViewportSize({ width: 2090, height: 900 })
  await savedRowViews(page)
  const legacy = { visibleFields: ['name', 'pickup', 'buyer.due', 'arrival'] }
  await columnWorkspace(page, { 'recordViews.Order': { tabs: { table: legacy } } },
    { 'recordViews.Order': { tabs: { [galleryId]: { ...legacy, mode: 'gallery' } } } })
  const date = (key: string) => ({ ...fields.name, type: 'date', componentOnly: true, settings: { label: 'Raw ' + key },
    attributes: [{ key, role: 'value', kind: 'date', sortable: true, operators: ['gte'] }] })
  const buyer = { ...fields.name, type: 'relation', settings: { label: 'Buyer' }, relation: 'one', targets: ['Person'],
    attributes: [{ key: 'buyerId', role: 'id', kind: 'uuid', sortable: false }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, schedule: { start: 'pickup', end: 'arrival' }, fields: { ...fields, buyer, pickup: date('pickup'), arrival: date('arrival') },
  } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', schedule: { deadline: 'due' }, fields: { name: fields.name, due: date('due') },
  } }))
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      expect(query.fields).not.toContain('schedule')
      expect(query.relatedFields ?? []).not.toContain('buyer.schedule')
      const row = { id, version: 1, values: { name: 'Shipment',
        pickup: query.fields.includes('pickup') ? '2026-03-08' : null,
        arrival: query.fields.includes('arrival') ? '2026-03-09' : null },
        relatedValues: query.relatedFields?.includes('buyer.due') ? { 'buyer.due': '2026-03-12' } : undefined }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 1, selection: ++selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  for (const gallery of [false, true]) {
    if (gallery) await page.getByRole('tab', { name: 'Gallery' }).click()
    await expect(page.getByText('03/08/2026 – 03/09/2026', { exact: true })).toBeVisible()
    await expect(page.getByText('Deadline 03/12/2026', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
    const picker = page.locator('[data-visible-fields]')
    for (const name of ['Schedule', 'Buyer.Schedule']) {
      await expect(picker.getByRole('button', { name, exact: true, pressed: true })).toBeVisible()
    }
    await expect(picker.getByText(/^Raw /)).toHaveCount(0)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
})

test('table and gallery pick related fields from the same menu and preserve independent selections', async ({ page }) => {
  await page.setViewportSize({ width: 2090, height: 900 })
  const snapshot = await savedRowViews(page)
  const buyer = { ...fields.name, type: 'relation', settings: { label: 'Buyer' }, relation: 'one', targets: ['Person'],
    attributes: [{ key: 'buyerId', role: 'id', kind: 'uuid', sortable: false }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, buyer } } }))
  let reads = 0
  await page.route('**/api/web/records/Person/schema', route => {
    reads++
    return route.fulfill({ json: { ...schema, object: 'Person', fields: {
      city: { ...fields.name, settings: { label: 'City' }, attributes: [{ key: 'city', role: 'value', kind: 'text', sortable: true }] },
      number: { ...fields.name, settings: { label: 'Phone' }, attributes: [{ key: 'number', role: 'value', kind: 'text', sortable: true }] },
      private: { ...fields.name, settings: { presentation: { list: false } } },
    } } })
  })
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      expect(query.fields.every((name: string) => !name.includes('.'))).toBe(true)
      const relatedValues = query.relatedFields?.includes('buyer.number') ? { 'buyer.number': '555-123' } : undefined
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 1, selection: ++selection,
        page: { items: [{ id, version: 1, values: { name: 'First', stage: 'new' }, relatedValues }], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const picker = page.locator('[data-visible-fields]')
  const submenu = page.getByRole('menu', { name: 'Buyer', exact: true })
  async function pick() {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
    const relation = picker.getByRole('menuitem', { name: 'Buyer' })
    await expect(relation).toBeVisible()
    const before = (await picker.boundingBox())!
    await relation.hover()
    const phone = submenu.getByRole('button', { name: 'Phone', pressed: false })
    await expect(phone).toBeVisible()
    await expect(submenu.getByText('private')).toHaveCount(0)
    await expect.poll(async () => {
      const child = (await submenu.boundingBox())!
      return Math.max(child.x - before.x - before.width, before.x - child.x - child.width)
    }).toBeGreaterThanOrEqual(0)
    expect(await picker.boundingBox()).toEqual(before)
    await phone.click()
    await expect(submenu.getByRole('button', { name: 'Phone', pressed: true })).toBeVisible()
    await expect(submenu.getByRole('button')).toHaveText(['Phone', 'City'])
    await expect(picker.getByRole('button', { name: 'Buyer.Phone', pressed: true })).toBeVisible()
    await expect(picker.getByRole('button', { name: 'Phone', exact: true })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(submenu).toBeHidden()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await expect(page.getByText('555-123', { exact: true })).toBeVisible()
  }
  await expect(page.getByRole('link', { name: 'First', exact: true })).toBeVisible()
  expect(reads).toBe(0)
  await pick()
  await expect(page.getByRole('columnheader', { name: /Buyer.Phone/ })).toBeVisible()
  expect(snapshot.workspace.values).toMatchObject({ 'recordViews.Order': { tabs: {
    table: { visibleFields: ['name', 'stage', 'buyer', 'buyer.number'] },
  } } })
  await page.getByRole('tab', { name: 'Gallery' }).click()
  await expect(page.getByText('555-123', { exact: true })).toHaveCount(0)
  await pick()
  expect(snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [galleryId]: { mode: 'gallery', visibleFields: ['name', 'stage', 'buyer', 'buyer.number'] },
  } } })
  await page.reload()
  await expect(page.getByText('555-123', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await picker.getByRole('button', { name: 'Buyer.Phone', pressed: true }).click()
  await picker.getByRole('menuitem', { name: 'Buyer' }).hover()
  await expect(submenu.getByRole('button', { name: 'Phone', pressed: false })).toBeVisible()
  await expect(page.getByText('555-123', { exact: true })).toHaveCount(0)
})

test('adds a named gallery immediately, then renames it from the grouped tab menu', async ({ page }) => {
  const snapshot = await columnWorkspace(page)
  let view: { name: string; version: number } | undefined
  await page.route('**/api/web/records/Order/views**', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items: view ? [view] : [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: true,
    } })
    const body = req.postDataJSON()
    if (req.method() === 'POST') expect(body).toEqual({ name: 'Gallery', scope: 'personal' })
    else {
      expect(req.method()).toBe('PUT')
      expect(req.url()).toContain('/views/' + galleryId)
      expect(body).toEqual({ name: 'Orders', scope: 'personal', version: 1 })
    }
    view = { ...body, id: galleryId, editable: true, version: (view?.version ?? 0) + 1 }
    return route.fulfill({ json: view })
  })
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const more = bar.getByRole('button', { name: 'View options' })
  await expect(bar).toHaveCSS('border-bottom-width', '0px')
  await expect(more.locator('.tabler-icon-dots-vertical')).toBeVisible()
  await expect(bar.locator('[data-tab-pill]')).toBeVisible()
  await more.click()
  await expect(bar.getByRole('tab', { name: 'Table', selected: true })).toBeVisible()
  await expect(page.getByRole('menuitem').first()).toHaveText('Add')
  await expect(page.getByRole('menuitem', { name: /^(Columns|Import and export|Search records|Filter|Sort order|Select records)$/ })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Add', exact: true }).hover()
  await expect(page.getByRole('menu', { name: 'Add' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Calendar' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Gallery' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  const gallery = bar.getByRole('tab', { name: 'Gallery', selected: true })
  await expect(gallery.locator('svg')).toHaveCount(1)
  await expect(page.getByRole('article')).toContainText('First')
  await expect.poll(() => snapshot.personal.revision).toBe(3)
  await page.setViewportSize({ width: 390, height: 720 })
  await expect(more).toBeInViewport({ ratio: 1 })
  const commands = ['Select records', 'Search', 'Filter', 'Sort order', 'Export', 'Import', 'New record']
  const actions = commands.map(name => bar.getByRole('button', { name, exact: true }))
  for (const control of actions) await expect(control).toBeInViewport({ ratio: 1 })
  const boxes = await Promise.all(actions.map(control => control.boundingBox()))
  expect(new Set(boxes.map(box => box!.y + box!.height / 2)).size).toBe(1)
  await more.click()
  await expect(page.getByRole('menuitem').first()).toHaveText('Add')
  await expect(page.getByRole('menuitem').nth(1)).toHaveText('Rename')
  for (const caption of ['Add', 'Rename', 'Visible fields']) {
    await expect(page.getByRole('menuitem', { name: caption, exact: true })).toHaveCSS('font-size', '15px')
  }
  await expect(page.getByRole('menuitem', { name: 'Columns' })).toHaveCount(0)
  await expect(page.getByRole('menu').getByRole('separator').first()).toBeVisible()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  const name = bar.getByRole('textbox', { name: 'View name' })
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(name).toBeFocused()
  await expect(name).toHaveValue('Gallery')
  await expect(name).toHaveCSS('font-size', await gallery.evaluate(tab => getComputedStyle(tab).fontSize))
  await name.fill('iiiiiiii')
  const narrow = (await name.boundingBox())!.width
  await name.fill('WWWWWWWW')
  expect((await name.boundingBox())!.width).toBeGreaterThan(narrow)
  await name.press('Escape')
  await expect(gallery).toBeFocused()
  await more.click()
  await page.getByRole('menuitem', { name: 'Rename' }).click()
  await expect(name).toHaveValue('Gallery')
  await name.fill('Orders')
  await name.press('Enter')
  await expect(bar.getByRole('tab', { name: 'Orders', selected: true })).toBeVisible()
  await page.reload()
  await expect(bar.getByRole('tab', { name: 'Orders', selected: true })).toBeVisible()
  await expect(page.getByRole('article')).toContainText('First')
})

test('a CRM list groups by a single choice, keeps empty rows and reorders only within a group', async ({ page }) => {
  const snapshot = await savedRowViews(page)
  const stage = { ...fields.stage, settings: { label: 'Order stage', options: [
    { key: 'z', label: 'In progress' }, { key: 'a', label: 'Finished' },
  ] } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: {
    name: fields.name, stage, tags: { ...stage, type: 'multi_enum', multiple: true,
      settings: { ...stage.settings, label: 'Tags' }, attributes: [{ ...stage.attributes[0], key: 'tags' }] },
  } } }))
  const rows = [
    { name: 'First', stage: 'a' }, { name: 'Second', stage: 'z' },
    { name: 'Third', stage: 'z' }, { name: 'Fourth', stage: null },
  ].map((values, index) => ({ id: id.slice(0, -1) + index, version: 1, values }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const items = query.fields.includes('stage') ? rows : rows.map(row => ({ ...row, values: { name: row.values.name } }))
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: rows.map(row => row.id), total: rows.length, nextCursor: '' } }))
    })
  })
  async function groupBy(previous: string, value: string) {
    await page.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'View settings' }).click()
    const dialog = page.getByRole('dialog', { name: 'View settings' })
    const picker = dialog.getByRole('combobox', { name: 'Group by' })
    await expect(picker).toHaveText(previous)
    await picker.click()
    await expect(page.getByRole('option', { name: 'Tags' })).toHaveCount(0)
    await page.getByRole('option', { name: value, exact: true }).click()
    await dialog.getByRole('button', { name: 'Apply' }).click()
  }
  const visible = page.locator('li[data-record]')
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'List', exact: true }).click()
  await expect(visible).toHaveCount(4)
  await groupBy('No grouping', 'Order stage')
  const active = page.getByRole('region', { name: 'In progress' })
  const finished = page.getByRole('region', { name: 'Finished' })
  await expect(active.getByRole('listitem')).toHaveText(['Second', 'Third'])
  await expect(finished.getByRole('listitem')).toHaveText('First')
  await expect(page.getByRole('region', { name: 'No value' }).getByRole('listitem')).toHaveText('Fourth')
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [listId]: { listGroupBy: 'stage' },
  } } })
  const revision = snapshot.personal.revision
  const source = active.getByRole('listitem', { name: 'Move record Second' })
  const box = (await source.boundingBox())!
  await page.mouse.move(box.x + 5, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 20, box.y + box.height / 2, { steps: 4 })
  await expect(page.locator('[data-row-preview]')).toBeVisible()
  await finished.getByRole('listitem').hover()
  await expect(finished.locator('[data-drop-slot]')).toHaveCount(0)
  await page.mouse.up()
  // The rejected move keeps the same row order while dnd-kit still owns
  // the pointer slot. Wait for release before starting a keyboard drag.
  await expect(source).not.toHaveAttribute('data-drop-slot', 'true')
  await expect(page.locator('[data-row-preview]')).toHaveCount(0)
  await expect(visible).toHaveText(['Second', 'Third', 'First', 'Fourth'])
  expect(snapshot.personal.revision).toBe(revision)
  await source.press('Space')
  await expect(active.locator('[data-drop-slot]')).toBeVisible()
  await expect(source).toHaveAttribute('data-drop-slot', 'true')
  await expect(source).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(active.getByRole('listitem').last()).toHaveAttribute('data-record', rows[1].id)
  await page.keyboard.press('Space')
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': {
    rowOrder: { [listId]: [rows[0].id, rows[2].id, rows[1].id, rows[3].id] },
  } })
  await page.reload()
  await expect(visible).toHaveText(['Third', 'Second', 'First', 'Fourth'])
  await groupBy('Order stage', 'No grouping')
  await expect(page.locator('[data-group]')).toHaveCount(0)
  await expect(visible).toHaveText(['First', 'Third', 'Second', 'Fourth'])
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { tabs: {
    [listId]: { listGroupBy: null },
  } } })
})

test('tab order and list layout survive a reload without persisting search or row values', async ({ page }) => {
  const snapshot = await savedRowViews(page)
  const tabs = page.getByRole('tablist', { name: 'Views' })
  const list = tabs.getByRole('tab', { name: 'List' })
  await page.goto('/crm/Order')
  await list.click()
  await list.focus()
  await page.keyboard.press('Shift+ArrowLeft')
  await expect(tabs.getByRole('tab').first()).toHaveAccessibleName('List')
  await expect.poll(() => snapshot.personal.revision).toBe(3)
  await list.hover()
  await filterView(page, 'Sensitive text')
  await list.hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Single line' }).click()
  await expect.poll(() => snapshot.personal.revision).toBe(4)
  expect(snapshot.personal.values).toEqual({ 'recordViews.Order': {
    order: [listId, 'table', galleryId], tabs: { [listId]: { mode: 'list', layout: 'singleLine' }, [galleryId]: { mode: 'gallery' } },
  } })
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('Sensitive text')
  await page.reload()
  await expect(tabs.getByRole('tab').first()).toHaveAccessibleName('List')
  await expect(list).toHaveAttribute('aria-selected', 'true')
  await list.hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await expect(page.getByRole('menuitem', { name: 'Two lines' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Clear search' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  const rail = page.locator('[data-shell=rail]')
  await rail.getByRole('button', { name: 'Settings' }).click()
  await expect(page).toHaveURL('/crm/general')
  await page.getByRole('button', { name: 'Profile', exact: true }).click()
  await expect(page).toHaveURL('/crm/profile')
  await rail.getByRole('button', { name: 'CRM', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(list).toHaveAttribute('aria-selected', 'true')
  await rail.getByRole('button', { name: 'Settings' }).click()
  await expect(page).toHaveURL('/crm/profile')
})

test('other views restore the selected fifth tab and persist the full order only after a move', async ({ page }) => {
  const extra = ['North', 'South', 'West', 'East'].map((name, index) => ({
    id: '439d64f1-2432-4453-a3ba-911d5c9ca0c' + index, name,
  }))
  const snapshot = await savedRowViews(page, extra)
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const tabs = bar.getByRole('tab')
  const other = bar.getByRole('button', { name: 'Other views' })
  const settings = bar.getByRole('button', { name: 'View options' })
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'North', 'South'])
  await expect(other.locator('.tabler-icon-chevron-down')).toBeVisible()
  expect((await other.boundingBox())!.x).toBeLessThan((await settings.boundingBox())!.x)
  await other.press('Enter')
  await expect(page.getByRole('menuitem')).toHaveText(['West', 'East'])
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  const east = bar.getByRole('tab', { name: 'East', selected: true })
  await expect(east).toBeVisible()
  await page.reload()
  await expect(east).toBeVisible()
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'North', 'East'])
  await tabs.first().click()
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'North', 'South'])
  expect(snapshot.personal.revision).toBe(2)
  await other.click()
  await page.getByRole('menuitem', { name: 'East' }).click()
  await east.press('Shift+ArrowLeft')
  const order = ['table', listId, galleryId, extra[3].id, extra[0].id, extra[1].id, extra[2].id]
  await expect.poll(() => snapshot.personal.values).toMatchObject({ 'recordViews.Order': { order } })
  await page.reload()
  await expect(tabs).toHaveText(['Table', 'List', 'Gallery', 'East', 'North'])
  await expect(east).toBeVisible()
  await other.click()
  await expect(page.getByRole('menuitem')).toHaveText(['South', 'West'])
})

test('deleting a view follows the full order across favorite and hidden tabs', async ({ page }) => {
  let items = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth'].map((name, index) => ({
    id: '439d64f1-2432-4453-a3ba-911d5c9ca0c' + index, name, scope: 'personal', version: 1, editable: true,
  }))
  const ids = items.map(view => view.id)
  let favorites = [ids[1], ids[0], ids[4], ids[3]]
  const order = [ids[0], ids[1], 'table', ...ids.slice(2)]
  const snapshot = await columnWorkspace(page, {}, { 'recordViews.Order': { order } })
  await page.route('**/api/web/records/Order/views**', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: {
      items, preferences: { version: 1, favorites }, canCreatePersonal: true, canCreateShared: false,
    } })
    expect(request.method()).toBe('DELETE')
    const id = new URL(request.url()).pathname.split('/').at(-1)
    items = items.filter(view => view.id !== id)
    favorites = favorites.filter(value => value !== id)
    return route.fulfill({ status: 204 })
  })
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  const tabs = bar.getByRole('tab')
  const remove = async (target: string, next: string, revision: number) => {
    await expect(bar.getByRole('tab', { name: target, selected: true })).toBeVisible()
    await bar.getByRole('button', { name: 'View options' }).click()
    await page.getByRole('menuitem', { name: 'Delete view' }).click()
    await page.getByRole('button', { name: 'Delete view' }).click()
    const selected = bar.getByRole('tab', { name: next, selected: true })
    await expect(selected).toBeVisible()
    await expect.poll(() => snapshot.personal.revision).toBe(revision)
    await page.reload()
    await expect(selected).toBeVisible()
  }
  await expect(tabs).toHaveText(['Second', 'First', 'Table', 'Third', 'Fifth'])
  await bar.getByRole('button', { name: 'Other views' }).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Fourth', 'Sixth'])
  await page.getByRole('menuitem', { name: 'Sixth' }).click()
  await remove('Sixth', 'Fourth', 3)
  await tabs.first().click()
  await remove('Second', 'First', 4)
  await expect(tabs).toHaveText(['First', 'Table', 'Third', 'Fifth', 'Fourth'])
})

test('one Shell view bar navigates saved table presets with the keyboard and respects read-only access', async ({ page }) => {
  const shared = '13f096b2-d09c-4e31-84b4-9ac9d575a3cc'
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: shared, name: 'Team', scope: 'shared', version: 3, editable: false, columns: [{ field: 'name' }] }],
    preferences: { version: 1, favorites: [] }, canCreatePersonal: false, canCreateShared: false,
  } }))
  await page.goto('/crm/Order')
  const bar = page.locator('[data-shell=views]')
  await expect(bar).toHaveCount(1)
  await expect(bar.getByRole('button', { name: 'Add view' })).toHaveCount(0)
  const tabs = bar.getByRole('tablist', { name: 'Views' })
  const table = tabs.getByRole('tab', { name: 'Table' })
  const team = tabs.getByRole('tab', { name: 'Team' })
  await expect(table).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
  await table.focus()
  await expect(tabs.getByRole('tab')).toHaveCount(2)
  await page.keyboard.press('ArrowRight')
  await expect(team).toBeFocused()
  await expect(team).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toHaveCount(0)
  await page.keyboard.press('Tab')
  const settings = page.getByRole('button', { name: 'View options' })
  await expect(settings).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Visible fields' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Add', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Set as default' })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'Delete view' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(settings).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Home')
  await expect(table).toBeFocused()
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
})

test('a long table keeps numbered pages visible, changes size and restores its confirmed window', async ({ page }) => {
  const requests: { offset: number; limit: number; includeTotal: boolean }[] = []
  const total = 351
  let hold = false
  let release: (() => void) | undefined
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      requests.push(query)
      const items = Array.from({ length: Math.min(query.limit, total - query.offset) }, (_, index) => {
        const n = index + query.offset + 1
        return { version: 1, id: '439d64f1-2432-4453-a3ba-' + String(n).padStart(12, '0'), values: { name: 'Order ' + n } }
      })
      const respond = () => socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total, nextCursor: query.offset + items.length < total ? 'next' : '' } }))
      if (hold) release = respond
      else respond()
    })
  })
  await page.goto('/crm/Order')
  const grid = page.getByRole('table')
  const viewport = grid.locator('..')
  const pages = page.getByRole('navigation', { name: 'Record pages' })
  const number = (n: number) => pages.getByRole('button', { name: 'Page ' + n, exact: true })
  const size = pages.getByRole('combobox', { name: 'Records per page' })
  const confirm = async (n: number, limit: number) => {
    const offset = (n - 1) * limit
    await expect(grid.getByRole('link', { name: 'Order ' + (offset + 1), exact: true })).toBeInViewport()
    await expect(number(n)).toHaveAttribute('aria-current', 'page')
    await expect(size).toHaveText(String(limit), { useInnerText: true })
    expect(requests.at(-1)).toMatchObject({ offset, limit, includeTotal: true })
    expect(await viewport.evaluate(el => el.scrollTop)).toBe(0)
  }
  await expect(pages).toContainText('Total records 351')
  await expect(pages).not.toContainText('1–50')
  await confirm(1, 50)
  await expect(pages).toBeInViewport()
  const bounds = await pages.boundingBox()
  const tabs = (await page.locator('[data-shell=views]').boundingBox())!
  const heading = grid.locator('thead')
  expect((await heading.boundingBox())!.y).toBe(tabs.y + tabs.height + 5)
  const area = (await page.getByTestId('work-area').boundingBox())!
  expect(bounds!.y + bounds!.height).toBeCloseTo(area.y + area.height - 5, 0)
  await viewport.evaluate(el => { el.scrollTop = el.scrollHeight })
  await expect(grid.getByRole('link', { name: 'Order 50' })).toBeInViewport()
  expect(await pages.boundingBox()).toEqual(bounds)
  expect((await heading.boundingBox())!.y).toBe(tabs.y + tabs.height + 5)
  await number(3).press('Enter')
  await confirm(3, 50)
  await expect(number(3)).toBeFocused()
  await pages.getByRole('button', { name: 'Previous page' }).click()
  await confirm(2, 50)
  await pages.getByRole('button', { name: 'Next page' }).click()
  await confirm(3, 50)
  await number(8).click()
  await confirm(8, 50)
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await size.click()
  await expect(page.getByRole('option')).toHaveText(['25', '50', '100', '200'])
  hold = true
  await page.getByRole('option', { name: '25', exact: true }).click()
  await expect.poll(() => !!release).toBe(true)
  await expect(number(8)).toHaveAttribute('aria-current', 'page')
  await expect(size).toBeDisabled()
  await expect(size).toHaveText('50', { useInnerText: true })
  await expect(grid.getByRole('link', { name: 'Order 351' })).toBeVisible()
  hold = false
  release!()
  await confirm(1, 25)
  await number(3).click()
  await confirm(3, 25)
  await page.reload()
  await confirm(3, 25)
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'Sort order' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add field' }).click()
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await confirm(1, 25)
  expect(requests.at(-1)).toMatchObject({ sort: [{ field: 'name' }] })
  for (const limit of [100, 200]) {
    await size.click()
    await page.getByRole('option', { name: String(limit), exact: true }).click()
    await confirm(1, limit)
  }
  await page.setViewportSize({ width: 360, height: 720 })
  await size.click()
  await page.getByRole('option', { name: '25', exact: true }).click()
  await confirm(1, 25)
  await number(3).click()
  await confirm(3, 25)
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeInViewport({ ratio: 1 })
  expect(await pages.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
})

test('select all covers other live windows and keeps unchecked rows out of bulk operations', async ({ page }) => {
  const second = '07bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const row = { version: 1, id: query.offset ? second : id, values: { name: query.offset ? 'Second' : 'First', stage: 'new' } }
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items: [row], order: [row.id], total: 2, nextCursor: query.offset ? '' : 'next' } }))
    })
  })
  const selections: object[] = []
  await page.route('**/api/web/records/Order/selections', route => {
    selections.push(route.request().postDataJSON())
    return route.fulfill({ json: { count: 1, token: second } })
  })
  await page.goto('/crm/Order')
  const grid = page.getByRole('table')
  const all = grid.getByRole('checkbox', { name: 'Select all' })
  const pages = page.getByRole('navigation', { name: 'Record pages' })
  await expect(pages).toContainText('Total records 2')
  await expect(pages).toContainText('1–1')
  await all.check()
  await expect(grid.getByRole('checkbox', { name: 'First' })).toBeChecked()
  await page.getByRole('button', { name: 'Next page' }).click()
  const row = grid.getByRole('checkbox', { name: 'Second' })
  await expect(row).toBeChecked()
  await expect(pages).toContainText('2–2')
  await expect(pages.getByRole('button', { name: 'Next page' })).toBeDisabled()
  await row.uncheck()
  await expect(all).toHaveAttribute('aria-checked', 'mixed')
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Bulk operations' }).click()
  await expect(page.getByRole('dialog')).toContainText('Selected records · 1')
  expect(selections).toEqual([{ exclude: [second] }])
})

test('a pending search cannot select records from the previous table result', async ({ page }) => {
  let release: (() => void) | undefined
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      const row = { version: 1, id, values: { name: query.search || 'First', stage: 'new' } }
      const publish = () => socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection,
        cursor: selection, page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
      if (query.search) release = publish
      else publish()
    })
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const first = table.getByRole('checkbox', { name: 'First' })
  const all = table.getByRole('checkbox', { name: 'Select all' })
  await expect(first).toBeEnabled()
  await page.getByRole('tab', { name: 'Table' }).hover()
  await filterView(page, 'Updated')
  await expect.poll(() => !!release).toBe(true)
  await expect(first).toBeDisabled()
  await expect(all).toBeDisabled()
  release!()
  await expect(table.getByRole('checkbox', { name: 'Updated' })).toBeEnabled()
  await expect(all).toBeEnabled()
  await expect(all).not.toBeChecked()
})

test('table actions check a window on demand and target one record independently of selection', async ({ page }) => {
  const second = 'c7361842-725b-4871-9e03-bcffb9e188ef'
  const run = '4efac0b4-a9bf-4c2b-9e5e-838bb27d3771'
  const first = { id, version: 5, values: { name: 'First', stage: 'new' } }
  const other = { id: second, version: 2, values: { name: 'Other', stage: 'new' } }
  const checks: object[] = []
  const submitted: object[] = []
  let removed = false
  let publish!: () => void
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    let cursor = 0
    publish = () => {
      const items = removed ? [other] : [first, other]
      ws.send(JSON.stringify({ type: cursor ? 'update' : 'ready', cursor: ++cursor, selection,
        page: { items, total: items.length, order: items.map(item => item.id), nextCursor: '' } }))
    }
    ws.onMessage(() => { selection++; publish() })
  })
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [
    { key: 'ship', label: 'Ship order', object: 'Order', scope: 'record', placements: ['button'], version: 3 },
    { key: 'bulk', label: 'Process orders', object: 'Order', scope: 'selection', placements: ['button'], version: 1 },
  ] } }))
  await page.route('**/api/web/actions/ship/*', route => {
    const req = route.request()
    submitted.push(req.postDataJSON())
    if (req.url().endsWith('/preview')) return route.fulfill({ json: { version: 3 } })
    expect(req.headers()['idempotency-key']).toBeTruthy()
    return route.fulfill({ status: 202, json: { id: run, version: 3 } })
  })
  await page.route('**/api/web/records/Order/capabilities', route => {
    checks.push(route.request().postDataJSON())
    return route.fulfill({ json: { revision: 'r', items: [
      { id: second, version: 3, actions: ['read', 'delete'] }, { id, version: 5, actions: ['read', 'delete'] },
    ] } })
  })
  await page.route('**/api/web/records/Order/' + id + '/lifecycle-preview', route => {
    expect(route.request().postDataJSON()).toEqual({ version: 5, action: 'delete' })
    return route.fulfill({ json: { total: 3, counts: { Order: 1, Note: 2 } } })
  })
  await page.route('**/api/web/records/Order/' + id + '?version=5', async route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().headers()['idempotency-key']).toBeTruthy()
    removed = true
    await route.fulfill({ status: 204 })
    publish()
  })
  await page.goto('/crm/Order')
  const table = page.getByRole('table')
  const firstMenu = table.getByRole('button', { name: 'Record actions · First' })
  const otherMenu = table.getByRole('button', { name: 'Record actions · Other' })
  await expect(firstMenu).toBeVisible()
  const all = table.getByRole('checkbox', { name: 'Select all' })
  const title = table.getByRole('link', { name: 'First' })
  await expect(title).toHaveAttribute('href', '/crm/Order/record/' + id)
  await expect(title).toHaveCSS('font-weight', '500')
  await expect(title).toHaveCSS('text-decoration-line', 'none')
  const cells = table.getByRole('row', { name: /First/ }).getByRole('cell')
  await expect(cells.nth(0).getByRole('checkbox')).toBeVisible()
  await expect(cells.nth(1).getByRole('button')).toBeVisible()
  await expect(cells.nth(2).getByRole('link')).toHaveText('First')
  await expect(cells.nth(3)).toHaveText('new')
  const fills = () => cells.evaluateAll(items => items.map(item => getComputedStyle(item).backgroundColor))
  await page.mouse.move(0, 0)
  const box = (await cells.first().getByRole('checkbox').locator('span').first().boundingBox())!
  const dots = (await firstMenu.boundingBox())!
  const text = (await title.boundingBox())!
  const gap = text.x - box.x - box.width
  expect(gap).toBe(20)
  expect(box.x - (await table.boundingBox())!.x).toBe(gap / 2)
  expect((await all.locator('span').first().boundingBox())!.x).toBe(box.x)
  expect(dots.x).toBeGreaterThanOrEqual(box.x + box.width)
  expect(dots.x + dots.width).toBeLessThanOrEqual(text.x)
  expect(dots.x + dots.width / 2).toBeCloseTo(text.x - gap / 2, 0)
  await expect(firstMenu).toHaveCSS('opacity', '0')
  const idle = (await fills())[0]
  await title.hover()
  await expect(firstMenu).toHaveCSS('opacity', '1')
  await expect(otherMenu).toHaveCSS('opacity', '0')
  expect((await title.boundingBox())!.x).toBe(text.x)
  await expect.poll(async () => (await fills())[0]).not.toBe(idle)
  await expect.poll(async () => new Set(await fills()).size).toBe(1)
  await firstMenu.hover()
  await expect.poll(async () => new Set(await fills()).size).toBe(1)
  await cells.first().hover()
  await expect(table.getByRole('row', { name: /First/ })).not.toHaveCSS('background-color', idle)
  await page.mouse.move(0, 0)
  await cells.first().getByRole('checkbox').focus()
  await page.keyboard.press('Tab')
  await expect(firstMenu).toBeFocused()
  await expect(firstMenu).toHaveCSS('opacity', '1')
  await page.keyboard.press('Tab')
  await expect(title).toBeFocused()
  await expect(firstMenu).toHaveCSS('opacity', '1')
  const checked = table.getByRole('checkbox', { name: 'Other' })
  await checked.check()
  await expect(all).toHaveAttribute('aria-checked', 'mixed')
  await all.click()
  await expect(all).toBeChecked()
  await expect(table.getByRole('checkbox', { name: 'First' })).toBeChecked()
  await all.click()
  await expect(checked).not.toBeChecked()
  await checked.check()
  const started = await page.evaluate(() => performance.now())
  await otherMenu.hover()
  await expect(otherMenu).not.toHaveAttribute('title')
  const hint = page.getByRole('tooltip')
  await expect(hint).toHaveCount(0)
  await expect(hint).toHaveText('Record actions · Other', { timeout: 2200 })
  expect(await page.evaluate(() => performance.now()) - started).toBeGreaterThanOrEqual(950)
  expect(checks).toEqual([])
  await otherMenu.press('ArrowDown')
  const remove = page.getByRole('menuitem', { name: 'Move to trash' })
  await expect(page.getByRole('menuitem', { name: /The data has changed/ })).toBeDisabled()
  await expect(remove).toHaveCount(0)
  await page.keyboard.press('Escape')
  await firstMenu.click()
  await expect(remove).toBeVisible()
  await page.mouse.move(0, 0)
  await expect(firstMenu).toHaveCSS('opacity', '1')
  const trigger = (await firstMenu.boundingBox())!
  expect((await page.getByRole('menu').boundingBox())!.x).toBeGreaterThanOrEqual(trigger.x + trigger.width)
  await expect(page.getByRole('menuitem', { name: 'Process orders' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Ship order' }).click()
  await expect(page.getByText('Process started', { exact: true })).toBeVisible()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveCount(0)
  expect(submitted).toEqual([{ id }, { id }])
  await expect(checked).toBeChecked()
  await firstMenu.click()
  await remove.click()
  await expect(dialog).toContainText('Affected records · 3')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  expect(removed).toBe(false)
  await firstMenu.click()
  await remove.click()
  await dialog.getByRole('button', { name: 'Confirm' }).click()
  await expect(firstMenu).toHaveCount(0)
  await expect(checked).toBeChecked()
  await expect(page).toHaveURL('/crm/Order')
  expect(checks).toEqual(Array(4).fill({ ids: [id, second] }))
})

test('opens authorized views in parallel with a slow schema and keeps the shell mounted on return', async ({ page }) => {
  const rail = page.locator('[data-shell=rail]')
  await page.goto('/crm/general')
  const before = await rail.elementHandle()
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  await page.route('**/api/web/records/Order/schema', async route => {
    await gate
    await route.fallback()
  })
  // StrictMode can cancel and restart a read before it receives a response.
  page.on('response', response => {
    if (response.url().endsWith('/api/web/records/Order/views') && response.ok()) reads++
  })
  await rail.getByRole('button', { name: 'CRM', exact: true }).click()
  try {
    await expect(page).toHaveURL('/crm/Order')
    await expect.poll(() => reads).toBe(1)
    expect(await before.evaluate(node => node.isConnected)).toBe(true)
    await expect(page.getByTestId('work-area').getByRole('status').filter({ hasText: 'Loading' })).toHaveCSS('clip-path', 'inset(50%)')
    await expect(page.getByRole('tablist', { name: 'Views' })).toHaveCount(0)
  } finally { release() }
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
  expect(reads).toBe(1)
})

for (const width of [1280, 360]) test('switches objects without dropping the view bar or retaining the previous records at ' + width, async ({ page }) => {
  await page.setViewportSize({ width, height: 720 })
  const menu = page.locator('[data-shell=menu]')
  const area = page.getByTestId('work-area')
  const bar = page.locator('[data-shell=views]')
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions },
    { object: 'Client', navigation: true, label: 'Clients', actions },
  ] } }))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/records/Client/schema', async route => {
    await gate
    await route.fulfill({ json: { ...schema, object: 'Client' } })
  })
  await page.route('**/api/web/records/Client/views', route => route.fulfill({ json: {
    items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  let sendRows: (() => void) | undefined
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const { object } = JSON.parse(String(message))
      const send = () => socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [{ id, version: 1, values: { name: object === 'Order' ? 'Old order' : 'New client' } }],
          order: [id], total: 1, nextCursor: '' } }))
      if (object === 'Client') sendRows = send
      else send()
    })
  })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.goto('/crm/Order')
  const row = page.getByRole('row', { name: /Old order/ })
  await expect(row).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const bounds = await bar.boundingBox()
  const shell = await area.elementHandle()
  const head = page.locator('thead')
  const before = (await head.boundingBox())!
  const surface = page.getByRole('table').locator('..')
  const surfaceBox = await surface.boundingBox()
  const background = await row.evaluate(element => getComputedStyle(element).backgroundColor)
  const backdrop = page.locator('[data-table-backdrop]')
  const footer = (await page.getByRole('navigation', { name: 'Record pages' }).boundingBox())!
  const paintedHeight = footer.y + footer.height - before.y
  const checkBackdrop = async () => {
    await expect(backdrop).toHaveCSS('background-color', background)
    await expect(backdrop).toHaveCSS('border-radius', '8px')
    expect(await backdrop.boundingBox()).toEqual({ ...before, width: surfaceBox!.width, height: paintedHeight })
  }
  const exchange = bar.locator('[aria-label="Import and export"]')
  const exchangeBounds = await exchange.boundingBox()
  expect(exchangeBounds).toBeTruthy()
  const heading = await head.evaluate(element => getComputedStyle(element).backgroundColor)
  try {
    await menu.getByRole('button', { name: 'Clients' }).click()
    await expect(area.getByRole('heading', { name: 'Clients', level: 1 })).toBeVisible()
    await expect(row).toHaveCount(0)
    await expect(bar).toBeVisible()
    await expect(bar.locator('[data-tab-pill]')).toBeVisible()
    expect(await bar.boundingBox()).toEqual(bounds)
    await expect(area.getByRole('status').filter({ hasText: 'Loading' })).toHaveCSS('clip-path', 'inset(50%)')
    expect(await exchange.boundingBox()).toEqual(exchangeBounds)
    await expect(exchange.locator('button:visible')).toHaveCount(2)
    const pendingHeader = page.locator('[data-table-backdrop] + div')
    await expect(pendingHeader).toHaveCSS('border-top-left-radius', '8px')
    await expect(pendingHeader).toHaveCSS('border-top-right-radius', '8px')
    // The toolbar and column backdrop stay put even before the schema is available.
    const color = await page.evaluate(({ x, y, height }) =>
      getComputedStyle(document.elementFromPoint(x + 10, y + height / 2)!).backgroundColor, before)
    expect(color).toBe(heading)
    await checkBackdrop()
  } finally { release() }
  await expect.poll(() => !!sendRows).toBe(true)
  await expect(bar.getByRole('tab', { name: 'Table' })).toBeVisible()
  await expect(head).toContainText('Subject')
  await expect(page.locator('tbody tr')).toHaveCount(0)
  await expect(page.getByRole('table')).toHaveAttribute('aria-busy', 'true')
  await expect(surface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await checkBackdrop()
  const mounted = await head.elementHandle()
  sendRows!()
  await expect(page.getByRole('row', { name: /New client/ })).toBeVisible()
  expect(await exchange.boundingBox()).toEqual(exchangeBounds)
  await expect(surface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(backdrop).toBeHidden()
  await expect(page.getByRole('table')).not.toHaveAttribute('aria-busy', 'true')
  expect(await mounted.evaluate(node => node.isConnected)).toBe(true)
  expect(await head.boundingBox()).toEqual(before)
  expect(await bar.boundingBox()).toEqual(bounds)
  expect(await shell.evaluate(node => node.isConnected)).toBe(true)
})

test('switches named views without flashing loading or showing rows from another view', async ({ page }) => {
  await savedRowViews(page)
  const photo = { type: 'image', multiple: false, create: true, update: true, settings: { mode: 'avatar' }, attributes: [] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, photo } } }))
  let pageConnections = 0
  let sendGallery: (() => void) | undefined
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    socket.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!selection && !query.includeTotal) pageConnections++
      const frame = JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [{ id, version: selection, values: { name: query.includeAvatar ? 'Gallery row' : 'List row' } }],
          order: [id], total: 1, nextCursor: '' } })
      if (query.includeAvatar) sendGallery = () => socket.send(frame)
      else socket.send(frame)
    })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('row', { name: /List row/ })).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  const tabs = page.getByRole('tablist', { name: 'Views' })
  const gallery = tabs.getByRole('tab', { name: 'Gallery' })
  const initial = await gallery.boundingBox()
  await tabs.getByRole('tab', { name: 'List' }).click()
  await expect(page.getByRole('listitem').filter({ hasText: 'List row' })).toBeVisible()
  expect(await gallery.boundingBox()).toEqual(initial)
  const firstFrame = await gallery.evaluate(tab => new Promise<string>(resolve => {
    if (!(tab instanceof HTMLElement)) throw new Error('Expected an HTML tab')
    tab.click()
    requestAnimationFrame(() => {
      const status = document.querySelector('[role=tabpanel] [role=status]')
      resolve(status ? getComputedStyle(status).clipPath : 'absent')
    })
  }))
  expect(firstFrame).toBe('inset(50%)')
  const panel = page.getByRole('tabpanel', { name: 'Gallery' })
  await expect(panel.getByRole('status')).toHaveCSS('clip-path', 'inset(50%)')
  await expect(panel).not.toContainText('List row')
  await expect.poll(() => !!sendGallery).toBe(true)
  expect(pageConnections).toBe(2)
  sendGallery!()
  await expect(panel.getByRole('article')).toContainText('Gallery row')
  await expect(panel.getByRole('status')).toHaveCount(0)
  expect(await gallery.boundingBox()).toEqual(initial)
})

test('one live row can be selected in a table and opened from the line or gallery presentation', async ({ page, iam }) => {
  iam.preferences = { mode: 'light', 'light.roles.primary': 'teal', 'light.colors.accent': { palette: 'orange', shade: '500' } }
  await page.setViewportSize({ width: 1650, height: 900 })
  await savedRowViews(page)
  await page.goto('/crm/Order')
  const tabs = page.getByRole('tablist', { name: 'Views' })
  const menu = page.getByRole('button', { name: 'View options' })
  const table = tabs.getByRole('tab', { name: 'Table' })
  await expect(page.getByRole('row', { name: /First/ })).toBeVisible()
  const panel = page.getByRole('tabpanel').filter({ has: page.locator('article, table, [role=listitem]') }).first()
  await expect(panel).toHaveCSS('padding-top', '5px')
  await expect(panel).toHaveCSS('padding-left', '10px')
  const fullWidth = (await panel.boundingBox())!.width
  const inset = await panel.evaluate(node => getComputedStyle(node).paddingBottom)
  expect(inset).toBe('5px')
  // Give the selected palette a predictable RGB serialization independent of Tailwind's OKLCH values.
  await page.addStyleTag({ content: ':root { --color-teal-500: #108060 }' })
  const link = page.getByRole('link', { name: 'First', exact: true })
  await expect(link).toHaveCSS('color', 'rgb(16, 128, 96)')
  await expect(link).toHaveCSS('font-weight', '500')
  await link.hover()
  await expect(link).not.toHaveCSS('color', 'rgb(16, 128, 96)')
  await expect(link).toHaveCSS('text-decoration-line', 'none')
  // Return as soon as the URL changes. The card session can have started
  // even when the router has yet to commit the record page.
  await link.press('Enter')
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
  await page.getByRole('row', { name: /First/ }).getByRole('checkbox').check()
  await expect(table).toHaveText('Table')
  const list = tabs.getByRole('tab', { name: 'List' })
  await list.click()
  const row = page.getByRole('listitem').filter({ hasText: 'First' })
  await expect(row).toBeVisible()
  await expect(page.locator('[data-record-panel]')).toHaveCount(0)
  await expect(panel).toHaveCSS('padding-top', inset)
  await expect(row.getByRole('checkbox')).toHaveCount(0)
  await list.hover()
  await page.getByRole('button', { name: 'Select records' }).click()
  await expect(row.getByRole('checkbox')).not.toBeChecked()
  await row.getByRole('checkbox').check()
  await expect(page).toHaveURL('/crm/Order')
  await expect(list).toHaveText('List')
  await list.hover()
  await menu.click()
  await page.getByRole('menuitem', { name: 'Single line' }).click()
  const title = row.getByRole('button', { name: 'First' })
  await title.hover()
  await expect(title).toHaveCSS('color', 'rgb(16, 128, 96)')
  await expect(title).toHaveCSS('font-weight', '500')
  await expect(title).toHaveCSS('text-decoration-line', 'none')
  await row.click({ position: { x: 4, y: 4 } })
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await page.goBack()
  await expect(page).toHaveURL('/crm/Order')
  await tabs.getByRole('tab', { name: 'Gallery' }).click()
  const card = page.getByRole('article').filter({ hasText: 'First' })
  await expect(card).toBeVisible()
  const idleBackground = await card.evaluate(tile => getComputedStyle(tile).backgroundColor)
  const idleOutline = await card.evaluate(tile => getComputedStyle(tile).outline)
  await expect(panel).toHaveCSS('padding-top', inset)
  await expect(card.locator('img')).toHaveCount(0)
  await expect(card.getByRole('checkbox')).toHaveCount(0)
  await tabs.getByRole('tab', { name: 'Gallery' }).hover()
  await page.getByRole('button', { name: 'Select records' }).click()
  await expect(card.getByRole('checkbox')).not.toBeChecked()
  await card.getByRole('checkbox').check()
  await expect(tabs.getByRole('tab', { name: 'Gallery' })).toHaveText('Gallery')
  await expect(card).not.toHaveAttribute('aria-current')
  await card.getByRole('checkbox').uncheck()
  await expect(card).not.toContainText(id.slice(0, 8))
  const { width, height } = (await card.boundingBox())!
  await expect(page.locator('[data-record-panel]')).toHaveCount(0)
  const area = (await panel.boundingBox())!.width
  expect(area).toEqual(fullWidth)
  await card.getByRole('button', { name: 'First' }).click()
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await expect(page.getByRole('region', { name: 'Record' })).toBeVisible()
  await expect.poll(async () => (await panel.boundingBox())!.width).toBeLessThan(area)
  await expect(card).toHaveCSS('width', width + 'px')
  await expect(card).toHaveCSS('height', height + 'px')
  const close = page.getByRole('region', { name: 'Record' }).getByRole('button', { name: 'Close', exact: true })
  await close.hover()
  await close.focus()
  await expect(card).toHaveAttribute('aria-current', 'true')
  await expect(card).toHaveCSS('background-color', idleBackground)
  await expect(card).toHaveCSS('outline-style', 'solid')
  await expect(card).toHaveCSS('outline-width', '2px')
  const outline = await card.evaluate(tile => getComputedStyle(tile).outline)
  await card.hover()
  await expect(card).not.toHaveCSS('background-color', idleBackground)
  await expect(card).toHaveCSS('outline', outline)
  await expect(close).toBeFocused()
  await close.click()
  await expect(card).not.toHaveAttribute('aria-current')
  await expect(card).toHaveCSS('outline', idleOutline)
})

test('gallery keeps all 18 tiles the same size across six and four columns when docking a record', async ({ page }) => {
  await page.setViewportSize({ width: 2277, height: 1000 })
  await savedRowViews(page)
  const delivery = { ...fields.name, settings: { label: 'Delivery instructions' },
    attributes: [{ ...fields.name.attributes[0], key: 'delivery' }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, delivery },
  } }))
  const rows = Array.from({ length: 18 }, (_, i) => ({
    id: i ? '439d64f1-2432-4453-a3ba-' + String(i).padStart(12, '0') : id, version: 1,
    values: { name: i === 2 ? 'Order for the warehouse at the second distribution center' : 'Order ' + (i + 1),
      stage: steps[i % steps.length], delivery: i === 4
      ? 'Call the warehouse before delivery and leave the signed documents with the supervisor at the east entrance.'
      : 'Reception' },
  }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    let record: string | undefined
    socket.onMessage(message => {
      const request = JSON.parse(String(message))
      if ('field' in request) return
      record ??= request.id
      const items = record ? rows.filter(row => row.id === record) : rows
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'Gallery', exact: true }).click()
  const tiles = page.getByRole('tabpanel', { name: 'Gallery' }).getByRole('article')
  await expect(tiles).toHaveCount(rows.length)
  await page.evaluate(() => document.fonts.ready)
  async function measure(columns: number) {
    await expect.poll(() => tiles.evaluateAll(nodes => new Set(nodes.map(node => node.getBoundingClientRect().left)).size)).toBe(columns)
    const layout = await tiles.evaluateAll((nodes, columns) => {
      const area = nodes[0].closest('section')!.getBoundingClientRect()
      const boxes = nodes.map(node => node.getBoundingClientRect())
      const { width, height } = boxes[0]
      const ends = boxes.filter((_, index) => (index + 1) % columns === 0)
      const instructions = (index: number) => nodes[index].querySelectorAll('dd')[1].getBoundingClientRect()
      return {
        width, height, area: area.width, count: boxes.length,
        headings: nodes.map(node => {
          const heading = node.querySelector('h3')!
          return { width: heading.getBoundingClientRect().width, height: heading.closest('header')!.getBoundingClientRect().height }
        }),
        uniform: boxes.every(box => box.width === width && box.height === height),
        rightGap: Math.max(...ends.map(box => Math.abs(area.right - box.right))),
        stacked: nodes.every(node => {
          const [first, second] = Array.from(node.querySelectorAll('dl > div'), field => field.getBoundingClientRect())
          return first.left === second.left && first.bottom <= second.top
        }),
        // The tall fifth tile moves to a different row in the narrower layout.
        wrapped: instructions(4).height > instructions(0).height,
      }
    }, columns)
    expect(layout).toMatchObject({ count: rows.length, uniform: true, stacked: true, wrapped: true })
    expect(layout.rightGap).toBeLessThanOrEqual(1)
    return layout
  }
  const initial = await measure(6)
  expect(Math.abs(initial.area - 1943)).toBeLessThan(32)
  expect(initial.headings[2].height).toBeGreaterThan(initial.headings[0].height)
  await page.getByRole('button', { name: 'Select records' }).click()
  await expect(tiles.getByRole('checkbox')).toHaveCount(rows.length)
  expect(await measure(6)).toEqual(initial)
  await page.getByRole('button', { name: 'Clear selection' }).click()
  await expect(tiles.getByRole('checkbox')).toHaveCount(0)
  expect(await measure(6)).toEqual(initial)
  await tiles.first().getByRole('button', { name: 'Order 1', exact: true }).click()
  const panel = page.getByRole('region', { name: 'Record' })
  // Four columns already fit before the slide finishes. Measure at the final dock width.
  await expect(panel).toHaveCSS('transform', 'none')
  expect(await measure(4)).toMatchObject({ width: initial.width, height: initial.height })
  await panel.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(panel).toBeHidden()
  expect(await measure(6)).toEqual(initial)
})

for (const locale of ['en', 'ru']) test('CSV import offers Windows-1251 only in legacy mode and reviews the new format before applying · ' + locale, async ({ page, iam }) => {
  iam.preferences = { locale }
  const ru = locale === 'ru'
  const digest = '3'.repeat(64)
  const requests: string[] = []
  await page.route('**/api/web/jobs/imports/*', async route => {
    const request = route.request()
    const body = await new Response(new Uint8Array(request.postDataBuffer()!), {
      headers: { 'Content-Type': request.headers()['content-type'] },
    }).formData()
    const options = JSON.parse(String(body.get('options')))
    expect(options).toMatchObject({ object: 'Order', format: 'csv' })
    if (!requests.length) expect(options).toMatchObject({ legacy: true, encoding: 'windows-1251' })
    else {
      expect(options).not.toHaveProperty('legacy')
      expect(options).not.toHaveProperty('encoding')
    }
    if (options.mapping) expect(options.mapping).toEqual([{ column: 0, field: 'name' }])
    if (request.url().endsWith('/apply')) {
      requests.push('apply')
      expect(options.digest).toBe(digest)
      return route.fulfill({ status: 202, json: { id, state: 'succeeded', processed: 1 } })
    }
    requests.push(options.mapping ? 'validate' : 'read')
    return route.fulfill({ json: { headers: ['Subject'], sample: [['Trial']], rows: 1, invalidRows: 0, errors: [],
      matches: { matched: 0, missing: 0, ambiguous: 0 }, columns: [{ column: 0, suggestedType: 'short_text' }],
      digest: options.mapping ? digest : undefined } })
  })
  await page.goto('/crm/Order')
  const views = page.locator('[data-shell=views]')
  await views.getByRole('button', { name: ru ? 'Импорт' : 'Import', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByLabel(ru ? 'Файл таблицы' : 'Worksheet').setInputFiles({ name: 'test.csv', mimeType: 'text/csv', buffer: Buffer.from('Subject\nTrial') })
  const legacy = modal.getByRole('checkbox', { name: ru ? /Старый формат таблицы/ : /Legacy worksheet/ })
  const encoding = modal.getByRole('combobox', { name: ru ? 'Кодировка' : 'Encoding' })
  await expect(encoding).toHaveCount(0)
  await legacy.click()
  await encoding.click()
  await page.getByRole('option', { name: 'windows-1251' }).click()
  await modal.getByRole('button', { name: ru ? 'Прочитать столбцы' : 'Read columns' }).click()
  await expect(modal.getByText('Trial')).toBeVisible()
  await legacy.click()
  await expect(encoding).toHaveCount(0)
  await expect(modal.getByText('Trial')).toHaveCount(0)
  await modal.getByRole('button', { name: ru ? 'Прочитать столбцы' : 'Read columns' }).click()
  await modal.getByRole('button', { name: ru ? 'Проверить строки' : 'Validate rows' }).click()
  await modal.getByRole('button', { name: ru ? 'Запустить импорт' : 'Start import' }).click()
  await expect(modal.getByText(ru ? 'Обработано строк: 1' : 'Processed rows: 1')).toBeVisible()
  expect(requests).toEqual(['read', 'read', 'validate', 'apply'])
})

test('quick filters combine saved conditions without changing columns and save only the reviewed filter', async ({ page }) => {
  const due = { ...fields.name, type: 'date', settings: { label: 'Due' },
    attributes: [{ ...fields.name.attributes[0], key: 'due', kind: 'date' }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { ...fields, due },
  } }))
  const first = { op: 'and', args: [
    { field: 'name', op: 'eq', value: 'First' },
    { field: 'due', op: 'eq', value: { context: 'today', timeZone: 'Europe/Moscow' } },
  ] }
  const second = { field: 'stage', op: 'eq', value: 'new' }
  const favorites = ['95e42062-6aa6-4f4b-88be-bb32837def93', '95e42062-6aa6-4f4b-88be-bb32837def94']
  const items: object[] = [
    { id: favorites[0], name: 'Priority', scope: 'shared', version: 1, editable: false, filter: first },
    { id: favorites[1], name: 'Unstarted', scope: 'personal', version: 1, editable: true, filter: second,
      columns: [{ field: 'name' }] },
  ]
  await page.route('**/api/web/records/Order/views', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items, preferences: { version: 1, favorites }, canCreatePersonal: true, canCreateShared: false,
    } })
    expect(req.method()).toBe('POST')
    expect(req.postDataJSON()).toEqual({ name: 'Paired', scope: 'personal', smartFilter: true, filter: { op: 'and', args: [second, first] } })
    const created = { ...req.postDataJSON(), version: 1, editable: true, id: '95e42062-6aa6-4f4b-88be-bb32837def95' }
    items.push(created)
    return route.fulfill({ json: created, status: 201 })
  })
  let filter: unknown
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      filter = query.filter
      const row = { id, version: 1, values: { name: 'First', stage: 'new' } }
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 9, selection: ++selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  const bar = page.getByRole('group', { name: 'Quick filters' })
  await bar.getByRole('button', { name: 'Priority' }).click()
  await expect.poll(() => filter).toEqual(first)
  await bar.getByRole('button', { name: 'Unstarted' }).click()
  await expect.poll(() => filter).toEqual({ op: 'and', args: [first, second] })
  await expect(page.getByRole('columnheader', { name: 'Stage' })).toBeVisible()
  await bar.getByRole('button', { name: 'Priority', pressed: true }).click()
  await expect.poll(() => filter).toEqual(second)
  await bar.getByRole('button', { name: 'Priority' }).click()
  await expect.poll(() => filter).toEqual({ op: 'and', args: [second, first] })
  await page.getByRole('tab', { selected: true }).hover()
  await page.getByRole('button', { name: 'View options' }).click()
  await page.getByRole('menuitem', { name: 'Save view' }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('textbox').fill('Paired')
  await modal.getByRole('switch', { name: 'Save only the filter' }).click()
  await modal.getByRole('button', { name: 'Save view' }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('tab', { name: 'Paired' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Filter applied', exact: true }).click()
  const sidebar = modal.getByRole('region', { name: 'Smart filters' })
  await sidebar.getByRole('textbox', { name: 'Search' }).fill('pair')
  await sidebar.getByRole('button', { name: 'Paired', exact: true }).click()
  await expect(modal.getByRole('textbox', { name: 'Filter name' })).toHaveValue('Paired')
})

test('a shared filter delegate saves only a filter and cannot edit a shared view', async ({ page, iam }) => {
  iam.canManageTheme = false
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 0, values: {} }, personal: { revision: 0, values: {} },
    canManage: false, adminActions: { crm: ['read'], sharedFilters: ['update'] },
  } }))
  const filter = { field: 'stage', op: 'eq', value: 'new' }
  const view = { id: '95e42062-6aa6-4f4b-88be-bb32837def93', name: 'Team view', scope: 'shared',
    editable: false, version: 1, filter, columns: [{ field: 'name' }], sort: [{ field: 'name' }] }
  const items: object[] = [view]
  await page.route('**/api/web/records/Order/views', route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: {
      items, preferences: { version: 1, favorites: [], defaultId: view.id }, canCreatePersonal: true, canCreateShared: false,
    } })
    expect(req.method()).toBe('POST')
    expect(req.postDataJSON()).toEqual({ name: 'Team filter', scope: 'shared', smartFilter: true, filter })
    const saved = { ...req.postDataJSON(), version: 1, editable: true, id: '95e42062-6aa6-4f4b-88be-bb32837def94' }
    items.push(saved)
    return route.fulfill({ json: saved, status: 201 })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('tab', { name: view.name })).toHaveAttribute('aria-selected', 'true')
  const options = page.getByRole('button', { name: 'View options' })
  await page.getByRole('tab', { name: view.name }).hover()
  await options.click()
  await expect(page.getByRole('menuitem', { name: 'Save view' })).toBeVisible()
  for (const name of ['Update view', 'Delete view']) await expect(page.getByRole('menuitem', { name })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Save view' }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('textbox').fill('Team filter')
  await modal.getByRole('combobox', { name: 'Visibility' }).click()
  await page.getByRole('option', { name: 'Shared' }).click()
  const toggle = modal.getByRole('switch', { name: 'Save only the filter' })
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeDisabled()
  await modal.getByRole('button', { name: 'Save view' }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('tab', { name: view.name })).toHaveAttribute('aria-selected', 'true')
  await page.getByRole('button', { name: 'Filter applied', exact: true }).click()
  const sidebar = modal.getByRole('region', { name: 'Smart filters' })
  await expect(sidebar.getByRole('button', { name: 'Team view', exact: true })).toHaveCount(0)
  await sidebar.getByRole('button', { name: 'Team filter', exact: true }).click()
  await expect(modal.getByRole('textbox', { name: 'Filter name' })).toBeEnabled()
  await expect(modal.getByRole('button', { name: 'Delete filter · Team filter' })).toBeVisible()
})

for (const mode of ['light', 'dark']) test('main block toggles fields with neutral eyes in ' + mode + ' mode', async ({ page, iam }) => {
  iam.preferences = { mode }
  await useHeadline(page)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  await card.locator('[data-layout-menu=main]').click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const picker = page.locator('[data-visible-fields]')
  const field = picker.getByRole('button', { name: 'Subject' })
  const subject = card.locator('[data-card-block=main] [data-placement=name]')
  const active = mode === 'dark' ? 'rgb(255, 255, 255)' : 'rgb(0, 0, 0)'
  await expect(field.locator('.tabler-icon-eye')).toHaveCSS('color', active)
  await field.click()
  await expect(subject).toHaveCount(0)
  const [red, green, blue] = await field.locator('.tabler-icon-eye-off').evaluate(icon => {
    const pixel = document.createElement('canvas').getContext('2d')!
    pixel.fillStyle = getComputedStyle(icon).color
    pixel.fillRect(0, 0, 1, 1)
    return Array.from(pixel.getImageData(0, 0, 1, 1).data)
  })
  expect(red).toBe(green)
  expect(red).toBe(blue)
  expect(red).toBeGreaterThan(60)
  expect(red).toBeLessThan(210)
  await field.click()
  await expect(field.locator('.tabler-icon-eye')).toHaveCSS('color', active)
  await expect(subject).toBeVisible()
})

test('the section menu sorts visible fields and resizes adjacent tiles along a shared boundary', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await useHeadline(page)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await editLayout(page)
  const added = await addSummarySection(page)
  await added.locator('[data-layout-menu=section]').click()
  const menu = page.locator('[data-layout-tools=section]')
  await expect(menu.getByRole('textbox')).toHaveCount(0)
  await expect(menu.getByRole('combobox')).toHaveCount(0)
  const expanded = menu.getByRole('menuitemcheckbox', { name: 'Expanded on open' })
  await expect(expanded).toBeChecked()
  await expanded.click()
  await expect(expanded).not.toBeChecked()
  await expanded.click()
  await menu.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const choices = page.locator('[data-visible-fields]')
  await expect(choices.getByRole('button', { name: 'Headline' })).toHaveCount(0)
  await choices.getByRole('button', { name: 'Stage', pressed: false }).click()
  await expect(choices.locator('[data-field-key]').first()).toHaveAttribute('data-field-key', 'stage')
  await choices.getByRole('button', { name: 'Subject', pressed: false }).click()
  await choices.getByRole('button', { name: 'Stage', pressed: true }).click()
  await expect(choices.locator('[data-field-key]').last()).toHaveAttribute('aria-pressed', 'false')
  await choices.getByRole('button', { name: 'Stage', pressed: false }).click()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await finishLayout(page)
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  const summary = card.locator('[data-layout-section="1"]')
  await expect(summary.locator('[data-placement]')).toHaveCount(2)
  await expect(summary.locator('[data-layout-row]')).toHaveCount(1)
  const row = summary.locator('[data-layout-row]')
  await expectColumns(card, 2)
  const expected = (await row.boundingBox())!.width / 2
  expect((await summary.locator('[data-placement=name]').boundingBox())!.width).toBeCloseTo(expected, 0)
  await editLayout(page)
  const grip = summary.getByRole('separator', { name: 'Resize field Subject' })
  const box = (await grip.boundingBox())!
  await page.mouse.move(box.x + 2, box.y + 10)
  await page.mouse.down()
  const neighbor = summary.locator('[data-placement=stage]')
  const width = (await neighbor.boundingBox())!.width
  await page.mouse.move(box.x + 2 + width / 2, box.y + 10, { steps: 10 })
  await page.mouse.up()
  await expect(grip).toHaveAttribute('aria-valuenow', '3')
  expect((await neighbor.boundingBox())!.width).toBeCloseTo(width / 2, 0)
  await grip.press('ArrowLeft')
  await expect(grip).toHaveAttribute('aria-valuenow', '2')
  await expect(summary.locator('[data-placement]').first()).toHaveAttribute('data-placement', 'name')
})

test('compact tile boundaries align across rows and dragging the row previews both fields', async ({ page }) => {
  const model = await useHeadline(page)
  const schema = { ...model, fields: { ...model.fields, owner: { ...fields.name, settings: { label: 'Owner' },
    attributes: [{ ...fields.name.attributes[0], key: 'owner' }] } } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: schema }))
  const base = { widget: 'fields', style: 'tile', title: '', width: 'full', labelWidth: 160 }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema, layout: { revision: 'r', version: 3, fields: ['name', 'stage', 'owner'], content: [{
      title: 'Details', sections: [{ title: 'Contacts', columns: 2, collapsed: true }],
      groups: [{ ...base, rows: [['name', 'stage']] }, { ...base, rows: [['owner']], settings: { owner: { units: 2 } } }],
    }] },
  } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  const section = card.locator('[data-layout-section="0"]')
  await section.getByRole('button', { name: 'Contacts', exact: true }).first().click()
  const rows = section.locator('[data-layout-row]')
  const first = section.locator('[data-placement=name]')
  const second = section.locator('[data-placement=stage]')
  await expect(rows).toHaveCount(2)
  await expect(section.locator('[data-placement] .tabler-icon-grip-vertical, .tabler-icon-settings')).toHaveCount(0)
  const width = (await rows.first().boundingBox())!.width
  expect((await first.boundingBox())!.width).toBeCloseTo(width / 2)
  expect((await section.locator('[data-placement=owner]').boundingBox())!.width).toBeCloseTo(width / 2)
  const edge = first.getByRole('separator')
  const hit = (await edge.boundingBox())!
  await page.mouse.move(hit.x + 3, hit.y + 8)
  await page.mouse.down()
  await page.mouse.move(hit.x + 3 + width / 4, hit.y + 8, { steps: 8 })
  await expect(edge).toHaveAttribute('aria-valuenow', '3')
  expect((await second.boundingBox())!.width).toBeCloseTo(width / 4, 0)
  await page.mouse.up()
  await edge.press('ArrowLeft')
  expect((await second.boundingBox())!.width).toBeCloseTo(width / 2)
  // Hovering over an occupied slot previews the other tile in the vacated position.
  const left = (await first.boundingBox())!
  const right = (await second.boundingBox())!
  await page.mouse.move(left.x + 25, left.y + 12)
  await page.mouse.down()
  await page.mouse.move(right.x + 25, right.y + 12, { steps: 10 })
  await expect(second.locator('[data-drop-slot]')).toBeVisible()
  const displaced = first.locator('[data-field-displaced]')
  await expect(displaced).toContainText('Stage')
  await expect.poll(async () => displaced.evaluate(node => node.checkVisibility({ checkOpacity: true }))).toBe(true)
  await expect.poll(async () => (await displaced.boundingBox())!.x).toBeCloseTo(left.x, 0)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(displaced).toHaveCount(0)
  await expect(second.locator('[data-placement-content]')).toBeVisible()
  await expect.poll(async () => (await second.locator('[data-placement-content]').boundingBox())!.x).toBeCloseTo(right.x, 0)
  await rows.first().hover()
  const grip = rows.first().locator('[data-layout-position=widget]')
  await expect(grip).toHaveCSS('opacity', '1')
  const start = (await grip.boundingBox())!
  const target = (await rows.last().boundingBox())!
  await page.mouse.move(start.x + 4, start.y + 6)
  await page.mouse.down()
  await page.mouse.move(start.x + 6, target.y + target.height * .8, { steps: 16 })
  await expect(page.locator('[data-dnd-placeholder] [data-placement]')).toHaveCount(2)
  await expect(section.locator('[data-widget]').first().locator('[data-placement=owner]')).toBeVisible()
  await page.mouse.up()
  await expect(rows.first().locator('[data-placement=owner]')).toBeVisible()
  await expect(rows.last().locator('[data-placement]')).toHaveCount(2)
  // Split a pair and then return its last field to the space it vacated.
  async function moveStage(to: number) {
    await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
    const source = (await second.boundingBox())!
    const slot = rows.nth(to).locator('[data-layout-space]')
    const bounds = (await slot.boundingBox())!
    await page.mouse.move(source.x + 40, source.y + 12)
    await page.mouse.down()
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 14, { steps: 15 })
    await expect(slot).toHaveAttribute('data-drop-slot', 'true')
    await page.mouse.up()
    await expect(rows.nth(to).locator('[data-placement=stage]')).toBeVisible()
    await expect(rows).toHaveCount(2)
  }
  await moveStage(0)
  await moveStage(1)
  await expect(rows.first().locator('[data-placement]')).toHaveCount(1)
  await expect(rows.last().locator('[data-placement]')).toHaveCount(2)
  // This imported document has no main group until the first drop there.
  await section.locator('[data-placement=owner] [data-placement-handle]').press('Space')
  await page.keyboard.press('ArrowUp')
  const main = card.locator('[data-card-block=main]')
  await expect(main.locator('[data-new-row=block][data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(main.locator('[data-placement=owner] [data-placement-handle]')).toBeFocused()
  await expect(card.locator('[data-layout-section="1"] [data-placement]')).toHaveCount(2)
  await expect(card.locator('[data-layout-section="1"] [data-placement]').first()).toBeVisible()
})

test('card tiles fill their allocated width and reserve the detached relation picker', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const model = await useHeadline(page)
  const guests = { ...peopleField, settings: { label: 'Guests' },
    attributes: peopleField.attributes.map(item => ({ ...item, key: item.key.replace('people', 'guests') })) }
  const owner = { ...model, fields: { ...model.fields, people: peopleField, guests } }
  const base = { widget: 'fields', title: '', width: 'full', labelWidth: 160 }
  const relatedActions = [...actions, 'relate']
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions: relatedActions },
    { object: 'Person', navigation: false, actions },
  ] } }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision: 'r', items: [{ id, version: 1, actions: relatedActions }],
  } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 3, fields: ['name', 'stage', 'people', 'guests'], content: [{
      title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Contacts', columns: 1 }],
      groups: [{ ...base, style: 'linear', rows: [['stage']] },
        { ...base, section: 1, style: 'tile', rows: [['people'], ['guests', 'name']], settings: {
          people: { units: 4, relationView: 'tags' }, guests: { units: 1, relationView: 'rows' }, name: { units: 3 },
        } }],
    }] },
  } }))
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people: [], guests: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const tile = (key: string) => card.locator(`[data-placement="${key}"]`)
  for (const key of ['people', 'guests', 'name']) {
    const field = tile(key)
    const controls = field.locator('[data-field-layout=tile] > [data-field-controls]').first()
    await expect(controls).toBeVisible()
    await controls.hover({ trial: true })
    const slot = (await field.boundingBox())!
    const box = (await controls.boundingBox())!
    expect(box.x - slot.x).toBeCloseTo(10, 0)
    expect(slot.width - box.width).toBeCloseTo(20, 0)
    if (key === 'name') continue
    const picker = controls.locator('button[aria-haspopup=dialog]')
    await expect(picker).toBeVisible()
    const action = (await picker.boundingBox())!
    const entry = (await controls.getByRole('combobox').boundingBox())!
    expect(action.x + action.width).toBeCloseTo(box.x + box.width, 0)
    expect(entry.x + entry.width).toBeLessThan(action.x)
    expect(entry.width).toBeGreaterThan(slot.width - 100)
  }
  expect((await tile('people').boundingBox())!.width).toBeGreaterThan(500)
  expect((await tile('guests').boundingBox())!.width).toBeLessThan(200)
})

test('layout swaps a linear field and a tiled collection visibly inside both destination slots', async ({ page, iam }) => {
  iam.preferences = { mode: 'dark' }
  const model = await useHeadline(page)
  const owner = { ...model, fields: { ...model.fields, people: peopleField } }
  const base = { widget: 'fields', title: '', width: 'full', labelWidth: 160 }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 3, fields: ['name', 'people', 'stage'], content: [{
      title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Contacts', columns: 1 }],
      groups: [{ ...base, style: 'linear', rows: [['name']] },
        { ...base, section: 1, style: 'tile', rows: [['people', 'stage']],
          settings: { people: { units: 2, relationView: 'rows' } } }],
    }] },
  } }))
  const people = [{ id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', name: 'Anna', canOpen: true },
    { name: 'Restricted', canOpen: false }]
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  const source = card.locator('[data-placement=name]')
  const target = card.locator('[data-placement=people]')
  const start = (await source.boundingBox())!
  const end = (await target.boundingBox())!
  const neighbor = card.locator('[data-placement=stage]')
  const requests: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname.includes('/api/web/records/')) requests.push(request.method() + ' ' + request.url())
  })
  await page.mouse.move(start.x + 6, start.y + 12)
  await page.mouse.down()
  await page.mouse.move(end.x + 60, end.y + 14, { steps: 12 })
  await expect(target.locator('[data-drop-slot]')).toBeVisible()
  const incoming = card.locator('[data-field-preview] [data-field-layout]')
  const displaced = card.locator('[data-field-displaced] [data-field-layout]')
  await expect(incoming).toHaveAttribute('data-field-layout', 'tile')
  await expect(displaced).toHaveAttribute('data-field-layout', 'linear')
  await expect(displaced.locator('.tag-frame')).toHaveText(['Anna', 'Restricted'])
  await expect.poll(() => card.locator('[data-field-displaced]').evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0)
  await expect(card.locator(':is([data-field-preview],[data-field-displaced]) :is([id],[name],[for],[form])')).toHaveCount(0)
  expect(requests).toEqual([])
  const a = (await incoming.boundingBox())!
  const b = (await displaced.boundingBox())!
  expect(a.x + a.width).toBeLessThanOrEqual((await neighbor.boundingBox())!.x)
  expect((await card.locator('[data-field-preview]').boundingBox())!.width).toBeCloseTo(end.width)
  expect((await card.locator('[data-field-displaced]').boundingBox())!.width).toBeCloseTo(start.width)
  expect(b.y + b.height).toBeLessThanOrEqual(a.y)
  await page.mouse.up()
  await expect(card.locator('[data-field-preview], [data-field-displaced]')).toHaveCount(0)
  await expect(source.locator('[data-field-layout]')).toHaveAttribute('data-field-layout', 'tile')
  await expect(target.locator('.tag-frame')).toHaveText(['Anna', 'Restricted'])
  expect(await source.locator('[data-field-layout]').boundingBox()).toEqual(a)
  expect(await target.locator('[data-field-layout]').boundingBox()).toEqual(b)
  // A tile entering a linear block inserts before its current occupant.
  await page.mouse.move(a.x + 45, a.y + 8)
  await page.mouse.down()
  await page.mouse.move(b.x + 45, b.y + 8, { steps: 12 })
  await expect(target.locator('[data-drop-slot]')).toBeVisible()
  await expect(incoming).toHaveAttribute('data-field-layout', 'linear')
  const line = (await incoming.boundingBox())!
  const current = (await target.locator('[data-placement-content]').boundingBox())!
  expect(line.y + line.height).toBeLessThanOrEqual(current.y)
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(card.locator('[data-field-preview], [data-field-displaced]')).toHaveCount(0)
  expect(await source.locator('[data-field-layout]').boundingBox()).toEqual(a)
  expect(await target.locator('[data-field-layout]').boundingBox()).toEqual(b)
})

test('layout keeps tall and short tiles visible when exchanging them across groups and scrolling', async ({ page }) => {
  const model = await useHeadline(page)
  const owner = { ...model, fields: { ...model.fields, people: peopleField } }
  const base = { widget: 'fields', title: '', style: 'tile', width: 'full', labelWidth: 160 }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 3, fields: ['name', 'people', 'stage'], content: [{
      title: 'Details', sections: [{ title: 'People', columns: 1 }],
      groups: [{ ...base, rows: [['name']], settings: { name: { units: 2 } } },
        { ...base, rows: [['people']], settings: { people: { units: 3, relationView: 'rows' } } },
        { ...base, rows: [['stage']] }],
    }] },
  } }))
  const people = Array.from({ length: 6 }, (_, index) => ({ name: 'Restricted ' + index, canOpen: false }))
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people } }))
  await page.setViewportSize({ width: 1240, height: 480 })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  const short = card.locator('[data-placement=name]')
  const tall = card.locator('[data-placement=people]')
  const first = (await short.boundingBox())!
  const second = (await tall.boundingBox())!
  expect(second.height).toBeGreaterThan(first.height)
  await page.mouse.move(first.x + 42, first.y + 10)
  await page.mouse.down()
  await page.mouse.move(second.x + 42, second.y + 12, { steps: 12 })
  const incoming = tall.locator('[data-field-preview]')
  const displaced = short.locator('[data-field-displaced]')
  await expect(incoming).toBeVisible()
  await expect(displaced).toContainText('Restricted 5')
  const body = card.locator('[data-card-scroll].overflow-y-auto, [data-card-body].overflow-y-auto')
  await body.evaluate(node => { node.scrollTop = 18 })
  await expect.poll(() => body.evaluate(node => node.scrollTop)).toBeGreaterThan(0)
  await expect.poll(() => displaced.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0)
  await expect.poll(async () => displaced.evaluate(node => node.checkVisibility({ checkOpacity: true }))).toBe(true)
  const upper = (await displaced.boundingBox())!
  const lower = (await incoming.boundingBox())!
  expect(upper.width).toBe(first.width)
  expect(lower.width).toBe(second.width)
  expect(upper.y + upper.height).toBeLessThanOrEqual(lower.y)
  expect(lower.y + lower.height).toBeLessThanOrEqual((await card.locator('[data-placement=stage]').boundingBox())!.y)
  await page.mouse.up()
  await expect(card.locator('[data-field-preview], [data-field-displaced]')).toHaveCount(0)
  expect(await tall.boundingBox()).toEqual(upper)
  expect(await short.boundingBox()).toEqual(lower)
})

test('a slow drag across tiles reaches the same linear row without a moving target', async ({ page }) => {
  const model = await useHeadline(page)
  const base = { widget: 'fields', title: '', width: 'full', labelWidth: 160 }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: model, layout: { revision: 'r', version: 3, fields: ['name', 'stage'], content: [{
      title: 'Details', sections: [{ title: 'Source', columns: 1 }, { title: 'Lines', columns: 1 }],
      groups: [{ ...base, style: 'tile', rows: [['stage']], settings: { stage: { units: 2 } } },
        { ...base, section: 1, style: 'linear', linearBlock: true, hideTitle: true, rows: [['name']] }],
    }] },
  } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  const source = card.locator('[data-placement=stage]')
  const lines = card.locator('[data-section-kind=linear]')
  const target = lines.locator('[data-placement=name]')
  const start = (await source.boundingBox())!
  const end = (await target.boundingBox())!
  await page.mouse.move(start.x + 60, start.y + 10)
  await page.mouse.down()
  // Move continuously through the original row for longer than the dwell delay.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
  for (let i = 1; i <= 12; i++) {
    await page.mouse.move(start.x + 60 + i * 5, start.y + 10 + i * 3)
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
  }
  expect((await target.boundingBox())!.y).toBe(end.y)
  await page.mouse.move(end.x + 120, end.y + 16, { steps: 8 })
  await expect(target.locator('[data-drop-slot]')).toBeVisible()
  await expect(lines.locator('[data-new-row=block]')).toBeVisible()
  await expect(card.locator('[data-new-row]')).toHaveCount(1)
  expect((await target.locator('[data-field-preview]').boundingBox())!.y).toBe(end.y)
  await page.mouse.up()
  await expect(lines.locator('[data-placement]')).toHaveCount(2)
  await expect(lines.locator('[data-placement]').first()).toHaveAttribute('data-placement', 'stage')
})

test('layout fields travel through tiles, a linear widget and an empty main block', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.stack ?? error.message))
  const model = await useHeadline(page)
  const base = { widget: 'fields', style: 'linear', title: '', width: 'full', labelWidth: 160 }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: model, layout: { revision: 'r', version: 3, fields: ['name', 'stage'], content: [{
      title: '', groups: [{ ...base, rows: [['name']] }],
    }, {
      title: 'Details', start: true, sections: [{ title: 'Summary', columns: 1 }, { title: 'Empty lines', columns: 1 }],
      groups: [{ ...base, style: 'tile', rows: [['stage']], settings: { stage: { units: 2 } } },
        { ...base, title: 'Linear fields', linearBlock: true, rows: [] },
        { ...base, section: 1, hideTitle: true, linearBlock: true, rows: [] }],
    }] },
  } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  const section = card.locator('[data-layout-section="0"]')
  const linear = section.locator('[data-widget]').filter({ hasText: 'Linear fields' })
  const main = card.locator('[data-card-block=main]')
  const tile = section.locator('[data-widget]').filter({ has: page.locator('[data-layout-grid]') })
  const hint = card.getByText('Drop a field here', { exact: true })
  async function begin(field: typeof linear, grip = false) {
    await expect(field).toBeVisible()
    await field.hover()
    const handle = grip ? field.locator('[data-layout-position=row]') : field
    const bounds = (await handle.boundingBox())!
    await page.mouse.move(bounds.x + (grip ? 5 : 30), bounds.y + 10)
    await page.mouse.down()
    await page.mouse.move(bounds.x + 42, bounds.y + 13, { steps: 4 })
    await expect(card.locator('[data-field-preview]')).toBeVisible()
  }
  async function aim(target: typeof linear) {
    const bounds = (await target.boundingBox())!
    await page.mouse.move(bounds.x + 36, bounds.y + Math.min(bounds.height / 2, 12), { steps: 8 })
  }
  async function append(target: typeof linear) {
    await aim(target)
    const slot = target.locator('[data-new-row=block]')
    await expect(slot).toBeVisible()
    await expect(hint).toHaveCount(1)
    await aim(slot)
    await expect(slot).toHaveAttribute('data-drop-slot', 'true')
  }
  async function release() {
    await page.mouse.up()
    await expect(page.locator('[data-field-preview], [data-dnd-dropping], [data-dnd-placeholder], [data-new-row]')).toHaveCount(0)
    expect(errors).toEqual([])
    await expect(card).toBeVisible()
  }
  await begin(main.locator('[data-placement=name]'), true)
  await aim(tile.locator('[data-layout-space]'))
  await expect(tile.locator('[data-layout-space]')).toHaveAttribute('data-drop-slot', 'true')
  await expect(tile.locator('[data-field-preview] [data-field-layout]')).toHaveAttribute('data-field-layout', 'tile')
  await release()
  await expect(main.locator('[data-layout-row]')).toHaveCount(0)
  await expect(tile.locator('[data-placement]')).toHaveCount(2)
  await begin(tile.locator('[data-placement=name]'))
  const dedicated = card.locator('[data-section-kind=linear]')
  await aim(dedicated.getByRole('heading', { name: 'Empty lines' }))
  await expect(dedicated.locator('[data-new-row=block]')).toBeVisible()
  await expect(hint).toHaveCount(1)
  await append(linear)
  await expect(linear.locator('[data-field-preview] [data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  await release()
  await expect(linear.locator('[data-placement=name]')).toBeVisible()
  await expect(linear.locator('[data-layout-grid], [role=separator]')).toHaveCount(0)
  await begin(linear.locator('[data-placement=name]'), true)
  await append(main)
  await release()
  await expect(main.locator('[data-placement=name]')).toBeVisible()
  await expect(linear.locator('[data-placement]')).toHaveCount(0)
  // The final tile leaves its own group, but the receiving widget stays mounted.
  await begin(tile.locator('[data-placement=stage]'))
  await append(linear)
  await release()
  const stage = linear.locator('[data-placement=stage]')
  await expect(stage).toBeVisible()
  await expect(tile).toHaveCount(0)
  const previous = (await stage.boundingBox())!
  await begin(main.locator('[data-placement=name]'), true)
  await aim(stage)
  await expect(stage.locator('[data-drop-slot]')).toBeVisible()
  await expect.poll(async () => (await stage.locator('[data-placement-content]').boundingBox())!.y).toBeGreaterThan(previous.y + 15)
  await expect(linear.locator('[data-new-row=block]')).toBeVisible()
  const shifted = (await stage.locator('[data-placement-content]').boundingBox())!
  expect((await hint.boundingBox())!.y).toBeGreaterThanOrEqual(shifted.y + shifted.height)
  await release()
  const rows = linear.locator('[data-layout-row]')
  await expect(rows).toHaveCount(2)
  await expect(rows.first().locator('[data-placement=name]')).toBeVisible()
  await expect(main.locator('[data-placement]')).toHaveCount(0)
  // Reorder with the same grip, cancel, then move back using the keyboard.
  await begin(stage, true)
  await aim(rows.first())
  await expect(rows.first().locator('[data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Escape')
  await release()
  await expect(rows.last().locator('[data-placement=stage]')).toBeVisible()
  const handle = stage.locator('[data-placement-handle]')
  await handle.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(rows.first().locator('[data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(rows.first().locator('[data-placement=stage]')).toBeVisible()
  await handle.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(main.locator('[data-new-row=block][data-drop-slot]')).toBeVisible()
  await expect(hint).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(main.locator('[data-placement=stage] [data-placement-handle]')).toBeFocused()
  await expect(linear.locator('[data-placement=name]')).toBeVisible()
  expect(errors).toEqual([])
})

test('layout moves a multi-relation as tags and adds a main field without replacing or duplicating rows', async ({ page }) => {
  const model = await useHeadline(page)
  const owner = { ...model, fields: { ...model.fields, people: peopleField } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions },
    { object: 'Person', navigation: false, color: '#16a34a', actions },
  ] } }))
  const base = { widget: 'fields', title: '', width: 'full', labelWidth: 160 }
  let layout = { revision: 'r', version: 3, fields: ['name', 'people'], content: [{
    title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Contacts', columns: 1 }],
    groups: [{ ...base, style: 'linear', rows: [['name']] },
      { ...base, section: 1, style: 'tile', rows: [['people']],
        settings: { people: { units: 3, relationView: 'rows', allowAdd: false } } }],
  }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    const request = route.request()
    if (request.method() === 'GET') return route.fulfill({ json: { schema: owner, layout } })
    layout = { ...request.postDataJSON(), version: layout.version + 1 }
    return route.fulfill({ json: layout })
  })
  const people = [{ id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', name: 'Anna', canOpen: true },
    { name: 'Restricted', canOpen: false }]
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const main = card.locator('[data-card-block=main]')
  const source = card.locator('[data-layout-section] [data-placement=people]')
  await expect(source.getByText('Anna')).toBeVisible()
  await expect(source.locator('.tag-frame')).toHaveCount(0)
  await editLayout(page)
  const view = page.getByRole('menuitem', { name: 'Show related records as' })
  await source.hover()
  await source.locator('[data-layout-menu=field]').click()
  await view.hover()
  await expect(page.getByRole('menuitemradio')).toHaveCount(2)
  await expect(page.getByRole('menuitemradio', { name: 'Table' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await source.locator('[data-placement-handle]').press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(main.locator('[data-new-row=block][data-drop-slot]')).toBeVisible()
  await page.keyboard.press('Enter')
  const tags = main.locator('[data-placement=people] .tag-frame')
  await expect(tags).toHaveText(['Anna', 'Restricted'])
  await expect(tags.first()).toHaveCSS('--color-control-accent', '#16a34a')
  const ink = await tags.first().evaluate(tag => getComputedStyle(tag).color)
  await expect(tags.first().getByRole('link')).toHaveCSS('color', ink)
  await expect(source).toHaveCount(0)
  await expect(main.locator('[data-placement=people] [data-field-layout]')).toHaveAttribute('data-field-layout', 'linear')
  await main.locator('[data-placement=people]').hover()
  await main.locator('[data-placement=people] [data-layout-menu=field]').click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Allow adding records' })).not.toBeChecked()
  await expect(view).toHaveCount(0)
  await page.keyboard.press('Escape')
  await card.locator('[data-layout-menu=main]').click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const picker = page.locator('[data-visible-fields]')
  const names = () => main.locator('[data-placement]').evaluateAll(items => items.map(item => item.getAttribute('data-placement')))
  for (const visible of [false, true, false]) {
    await picker.getByRole('button', { name: 'Stage', pressed: visible }).click()
    expect(await names()).toEqual(visible ? ['name', 'people'] : ['name', 'people', 'stage'])
    await expect(tags).toHaveText(['Anna', 'Restricted'])
  }
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await finishLayout(page)
  expect(layout.content[0].groups[0]).toHaveProperty('settings.people', { relationView: 'tags', allowAdd: false })
  await page.reload()
  await expect(tags).toHaveText(['Anna', 'Restricted'])
  expect(await names()).toEqual(['name', 'people', 'stage'])
})

test('layout interleaves rows and linear widgets without committing a cancelled drag', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  // Older published layouts may still contain a linear block beside tiled rows.
  const model = await useHeadline(page)
  const base = { widget: 'fields', style: 'linear', title: '', width: 'full', labelWidth: 160 }
  let layout = { revision: 'r', version: 3, fields: ['name', 'stage'], content: [{
    title: '', sections: [{ title: '', columns: 1 }, { title: 'Summary', columns: 1 }], groups: [
      { ...base, rows: [] },
      { ...base, section: 1, style: 'tile', rows: [['name', 'stage']], settings: { name: { units: 2 }, stage: { units: 2 } } },
      { ...base, section: 1, title: 'Linear fields', linearBlock: true, rows: [] },
    ],
  }] }
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    if (route.request().method() === 'PUT') {
      layout = { ...route.request().postDataJSON(), version: 4 }
      return route.fulfill({ json: layout })
    }
    return route.fulfill({ json: { schema: model, layout } })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  await editLayout(page)
  const section = card.locator('[data-layout-section="1"]')
  const groups = section.locator('[data-widget]')
  await expect(groups).toHaveCount(2)
  await expect(groups.last()).toContainText('Linear fields')
  const tile = section.locator('[data-placement=stage] [data-placement-handle]')
  const drag = async () => {
    await expect(tile).toHaveCount(1)
    const source = (await tile.boundingBox())!
    await page.mouse.move(source.x + 30, source.y + 20)
    await page.mouse.down()
    await page.mouse.move(source.x + 30, source.y + 32, { steps: 4 })
    const target = section.locator('[data-new-row=section]')
    await expect(target).toBeVisible()
    await target.scrollIntoViewIfNeeded()
    const slot = (await target.boundingBox())!
    await page.mouse.move(slot.x + slot.width / 2, slot.y + slot.height / 2, { steps: 10 })
    await expect(target).toHaveAttribute('data-drop-slot', 'true')
    return source
  }
  const source = await drag()
  await page.mouse.move(source.x + 30, source.y + 20, { steps: 8 })
  await page.mouse.up()
  await expect(groups).toHaveCount(2)
  await expect(section.locator('[data-new-row=section]')).toHaveCount(0)
  await drag()
  await page.mouse.up()
  await expect(groups).toHaveCount(3)
  await expect(groups.first().locator('[data-placement=name]')).toBeVisible()
  await expect(groups.nth(1)).toContainText('Linear fields')
  await expect(groups.last().locator('[data-placement=stage]')).toBeVisible()
  await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
  const move = groups.last().locator('[data-layout-position=widget]')
  await move.press('Space')
  await expect(section.locator('[data-layout-position=widget][aria-grabbed=true]')).toBeVisible()
  await page.keyboard.press('ArrowUp')
  await expect(groups.nth(1).locator('[data-placement=stage]')).toHaveCount(1)
  await page.keyboard.press('Enter')
  await expect(groups.nth(1).locator('[data-placement=stage]')).toBeVisible()
  await expect(groups.last()).toContainText('Linear fields')
  await expect(page.locator('[data-dnd-dropping], [data-dnd-placeholder]')).toHaveCount(0)
  await groups.last().getByText('Linear fields', { exact: true }).click()
  await page.getByRole('textbox', { name: 'Widget name' }).fill('Summary')
  await page.keyboard.press('Enter')
  await finishLayout(page)
  await page.reload()
  await card.getByRole('button', { name: 'Expand' }).click()
  await expect(groups).toHaveCount(3)
  await expect(groups.last()).toContainText('Summary')
  await expect(groups.nth(1).locator('[data-placement=stage]')).toBeVisible()
})

test('the docked composer grows upwards for files and text even on a full card', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 })
  const sections = Array.from({ length: 10 }, (_, i) => ({ title: 'Data ' + i, columns: 1 }))
  const groups = sections.map((_, section) => ({
    section, title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['stage']],
  }))
  const layout = { revision: 'r', version: 3, fields: ['stage'], content: [{ title: 'Main', sections, groups }] }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: { schema, layout } }))
  await page.goto('/crm/Order/record/' + id)
  const panel = page.locator('[data-card-block="comments"]')
  const form = panel.locator('form')
  const editor = form.getByRole('textbox', { name: 'Record comment' })
  const send = form.getByRole('button', { name: 'Send', exact: true })
  const bounds = () => form.evaluate(node => {
    const { top, bottom } = node.getBoundingClientRect()
    return { top, bottom }
  })
  await expect(editor).toBeVisible()
  await expect(page.getByRole('button', { name: 'Data 9' })).toBeVisible()
  const closed = await bounds()
  const file = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.items.add(new File(['a'], 'demo.zip', { type: 'application/zip' }))
    return data
  })
  await editor.dispatchEvent('dragenter', { dataTransfer: file })
  await form.locator('[data-drop-prompt]').dispatchEvent('drop', { dataTransfer: file })
  await expect(form.getByText('demo.zip')).toBeVisible()
  const attached = await bounds()
  expect(attached.bottom).toBe(closed.bottom)
  expect(attached.top).toBeLessThan(closed.top)
  await expect(send).toBeInViewport({ ratio: 1 })
  await editor.press('Shift+Enter')
  const multiline = await bounds()
  expect(multiline.bottom).toBe(closed.bottom)
  expect(multiline.top).toBeLessThan(attached.top)
  await form.getByRole('button', { name: 'Formatting' }).click()
  await expect(editor).toBeFocused()
  await form.getByRole('button', { name: 'Bold' }).click()
  await editor.pressSequentially('Ready')
  await editor.dispatchEvent('dragenter', { dataTransfer: file })
  await form.locator('[data-drop-prompt]').dispatchEvent('drop', { dataTransfer: file })
  await expect(form.getByRole('group', { name: 'Formatting' })).toBeVisible()
  await expect(editor.locator('strong')).toHaveText('Ready')
  await expect(form.getByText('demo.zip')).toHaveCount(2)
  expect((await bounds()).bottom).toBe(closed.bottom)
  await page.setViewportSize({ width: 360, height: 480 })
  for (let i = 0; i < 5; i++) await editor.dispatchEvent('drop', { dataTransfer: file })
  await expect(form.getByText('demo.zip')).toHaveCount(7)
  await expect(send).toBeInViewport({ ratio: 1 })
  await expect(form.getByRole('button', { name: 'Attach files' })).toBeInViewport({ ratio: 1 })
})

test('comments retry the same submission and history shows both values in the card', async ({ page }) => {
  const submitted: { id: string; text: string }[] = []
  const path = '**/api/web/records/Order/' + id
  const author = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  await page.route('**/api/web/records/User/' + author + '*', route => route.fulfill({
    json: { id: author, version: 1, values: { name: 'Pat Lane' } },
  }))
  await page.route(path + '/comments', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      items: submitted.length ? [{ ...submitted[0], authorId: author, createdAt: '2026-03-20T08:30:00Z' }] : [],
    } })
    submitted.push(route.request().postDataJSON())
    if (submitted.length === 1) return route.abort()
    return route.fulfill({ status: 201, json: submitted[0] })
  })
  await page.route(path + '/history', route => route.fulfill({ json: { items: [
    { eventId: 2, actorId: author, action: 'update', before: { name: 'Initial' }, after: { name: 'First' }, at: '2026-03-20T08:30:00Z' },
  ] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const comments = card.locator('[data-card-block="comments"]')
  await expect(card.getByRole('tab', { name: 'Comments' })).toHaveCount(0)
  await expect(comments.getByRole('button', { name: 'Comments' })).toHaveAttribute('aria-expanded', 'true')
  await expect(comments.getByRole('article')).toHaveCount(0)
  const editor = comments.getByRole('textbox', { name: 'Record comment' })
  await editor.click()
  await comments.getByRole('button', { name: 'Formatting' }).click()
  await comments.getByRole('button', { name: 'Bold' }).click()
  await editor.pressSequentially('Review')
  await comments.getByRole('button', { name: 'Send', exact: true }).click()
  const failure = page.getByRole('alert').filter({ has: page.getByRole('button', { name: 'Retry sending' }) })
  await expect(failure).toBeVisible()
  await expect(editor).toHaveText('Review')
  await failure.getByRole('button', { name: 'Retry sending' }).click()
  await expect(failure).toHaveCount(0)
  await expect(comments.getByRole('article')).toContainText('Review')
  await expect(comments.getByRole('article').locator('[role=document] strong')).toHaveText('Review')
  expect(submitted[0]).toMatchObject({ format: [{ from: 0, to: 6, bold: true }] })
  await expect(comments.getByText('Pat Lane')).toBeVisible()
  expect(submitted).toHaveLength(2)
  expect(submitted[1]).toEqual(submitted[0])
  await card.getByRole('tab', { name: 'History' }).click()
  const history = card.getByRole('tabpanel', { name: 'History' })
  const change = history.getByRole('listitem')
  await expect(change.getByRole('button', { name: 'Subject', expanded: false })).toBeVisible()
  await expect(change).not.toContainText('Initial')
  await change.getByRole('button', { name: 'Subject' }).click()
  await expect(change).toContainText('Initial → First')
  await expect(change.getByText('Pat Lane')).toBeVisible()
  await expect(change.getByText('PL', { exact: true })).toBeVisible()
  const filter = history.getByRole('button', { name: 'Filter' })
  await filter.press('Enter')
  await expect(history.getByRole('combobox', { name: 'Field', exact: true })).toBeVisible()
  await filter.press('Space')
  await expect(filter).toHaveAttribute('aria-expanded', 'false')
  await expect(comments.getByRole('article')).toContainText('Review')
})

test('shows live discussion viewers and sends only field focus using the open card socket', async ({ page }) => {
  const peer = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const reported: object[] = []
  await page.route('**/api/web/records/User/' + peer + '*', route => route.fulfill({
    json: { id: peer, version: 1, values: { name: 'Alex' } },
  }))
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(message => {
    const body = JSON.parse(String(message))
    if ('field' in body) return void reported.push(body)
    ws.send(JSON.stringify({
      type: 'ready', cursor: 15, selection: 1,
      presence: body.id ? [{ userId: peer, field: 'name' }] : [],
      page: { items: [{ id, version: 1, values: { name: 'First', stage: 'new' } }], order: [id], total: 1, nextCursor: '' },
    }))
  }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const name = card.locator('[data-placement=name]').getByRole('textbox')
  await name.click()
  await expect.poll(() => reported).toEqual([{ field: 'name' }])
  await card.getByRole('button', { name: 'Viewing this record · 1' }).click()
  await expect.poll(() => reported).toEqual([{ field: 'name' }, { field: '' }])
  const viewers = page.getByRole('dialog', { name: 'Viewing this record · 1' })
  await expect(viewers.getByText('Editing · Subject')).toBeVisible()
  await expect(viewers.getByText('Alex', { exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(viewers).toHaveCount(0)
  await expect(card).toBeVisible()
})

test('comment downloads are keyboard accessible only for files with readable metadata', async ({ page }) => {
  const allowed = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const denied = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  await page.route('**/api/web/records/Order/' + id + '/comments', route => route.fulfill({ json: { items: [
    { id, text: 'Approved', attachments: [allowed, denied], createdAt: '2026-03-20T08:30:00Z' },
  ] } }))
  const url = '**/api/web/attachments/'
  await page.route(url + denied + '/info', route => route.fulfill({ status: 403, json: {} }))
  await page.route(url + allowed + '/info', route => route.fulfill({ json: { id: allowed, name: 'review.txt' } }))
  await page.route(url + allowed, route => route.fulfill({ body: 'ok', headers: {
    'Content-Disposition': 'attachment; filename="review.txt"', 'Content-Type': 'text/plain',
  } }))
  await page.goto('/crm/Order/record/' + id)
  const message = page.locator('[data-card-block="comments"]').getByRole('article')
  await expect(message).toContainText('Access denied')
  await expect(message).not.toContainText(denied)
  await expect(message.locator('a')).toHaveCount(1)
  const download = message.getByRole('button', { name: 'Download review.txt' })
  await expect(download).toHaveAttribute('href', '/api/web/attachments/' + allowed)
  await download.focus()
  await expect(page.getByRole('tooltip')).toHaveText('Download review.txt')
  const completed = page.waitForEvent('download')
  await download.press('Enter')
  expect((await completed).suggestedFilename()).toBe('review.txt')
  await expect(message).toBeVisible()
})

test('opens a discussion link on an older page and sends a reply with a mention and attachment', async ({ page }) => {
  const parent = 'ce9100b6-47f4-4d37-b6ee-000000000001'
  const file = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const user = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const createdAt = '2026-03-20T08:30:00Z'
  const sent: object[] = []
  await page.route('**/api/web/records/User/query', route => route.fulfill({
    json: { items: [{ id: user, values: { name: 'Alex' }, version: 1 }] },
  }))
  await page.route('**/api/web/attachments?*', route => {
    const request = route.request()
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    expect(request.headers()['content-type']).toBe('application/octet-stream')
    expect(request.postData()).toBe('test')
    expect(Object.fromEntries(new URL(request.url()).searchParams)).toEqual({
      recordId: id, object: 'Order', field: '$comment', name: 'report.txt',
    })
    return route.fulfill({ status: 201, json: { id: file, name: 'report.txt' } })
  })
  await page.route('**/api/web/records/Order/' + id + '/comments*', route => {
    const request = route.request()
    if (request.method() === 'POST') {
      sent.push(request.postDataJSON())
      return route.fulfill({ status: 201, json: sent[0] })
    }
    if (new URL(request.url()).searchParams.get('before') === 'earlier+/') {
      return route.fulfill({ json: { items: [{ id: parent, text: 'Original request', createdAt }] } })
    }
    return route.fulfill({ json: { items: [{ id: user, text: 'Recent', createdAt }], nextCursor: 'earlier+/' } })
  })
  await page.goto('/crm/Order/record/' + id + '?comment=' + parent)
  const card = page.getByRole('region', { name: 'Record' })
  const article = card.getByRole('article').filter({ hasText: 'Original request' })
  await expect(article).toBeFocused()
  await article.getByRole('button', { name: 'Reply' }).click()
  const editor = card.getByRole('textbox', { name: 'Record comment' })
  await expect(editor).toBeFocused()
  await editor.pressSequentially('@Al')
  await expect(page.getByRole('option', { name: 'Alex' })).toBeVisible()
  await editor.press('Enter')
  await expect(editor.locator('[data-type=mention]')).toHaveText('@Alex')
  expect(sent).toHaveLength(0)
  await page.keyboard.insertText('Ready')
  await card.locator('input[type=file][aria-label="Attach files"]').setInputFiles({
    name: 'report.txt', mimeType: 'text/plain', buffer: Buffer.from('test'),
  })
  await editor.press('Enter')
  await expect(editor).toHaveText('')
  expect(sent).toEqual([{ id: expect.any(String), text: 'Ready', replyTo: parent, attachments: [file], mentions: [user] }])
})

test('uses Shell navigation, menu sizing and view tabs directly in the authenticated app', async ({ page, iam }) => {
  await page.goto('/?view=mine#activity')
  await expect(page).toHaveURL('/crm/Order?view=mine#activity')
  const rail = page.locator('[data-shell=rail]')
  const menu = page.locator('[data-shell=menu]')
  const area = page.getByTestId('work-area')
  await expect(rail).toHaveCSS('width', '64px')
  await expect(menu).toHaveCSS('width', '260px')
  await expect(menu.getByRole('heading', { name: 'Objects' })).toBeVisible()
  await expect(menu.getByRole('button', { name: 'Orders' })).toHaveAttribute('aria-current', 'page')
  await expect(area.getByRole('heading', { name: 'Orders', level: 1 })).toBeVisible()
  const views = page.locator('[data-shell=views]')
  await expect(views.getByRole('tab', { name: 'Table' })).toBeVisible()
  await expect(page.locator('[data-shell=header]')).toHaveCount(0)
  expect((await views.boundingBox())!.y).toBe(0)
  await expect(views.getByRole('button', { name: 'New record' })).toBeVisible()
  await expect(views.getByRole('button', { name: 'Search', exact: true })).toBeVisible()
  await expect(rail.getByRole('button', { name: 'Notifications' })).toBeVisible()
  await menu.getByRole('button', { name: 'Collapse menu' }).click()
  await expect(menu).toHaveCSS('width', '48px')
  await menu.getByRole('button', { name: 'Expand menu' }).click()
  const resize = page.getByRole('separator', { name: 'Menu width' })
  await resize.press('ArrowRight')
  await expect(menu).toHaveCSS('width', '268px')
  await expect.poll(() => iam.preferences['sizes.menu']).toBe(268)
  await page.setViewportSize({ width: 390, height: 800 })
  await expect(menu).toHaveCSS('width', '48px')
  const before = await area.boundingBox()
  await menu.getByRole('button', { name: 'Expand menu' }).click()
  await expect(menu).toHaveCSS('width', '268px')
  expect(await area.boundingBox()).toEqual(before)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCSS('width', '48px')
})

test('dynamic filter combines the current user with a saved comparison to a related field', async ({ page }) => {
  const owner = { type: 'relation', relation: 'one', targets: ['User'], multiple: false, create: true, update: true,
    settings: { label: 'Owner' }, attributes: [{ key: 'ownerId', role: 'id', kind: 'uuid', sortable: false, operators: ['has'] }] }
  const due = { ...fields.name, type: 'date', settings: { label: 'Due' },
    attributes: [{ ...fields.name.attributes[0], key: 'due', kind: 'date' }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { owner, due, ...fields },
  } }))
  await page.route('**/api/web/records/User/schema', route => route.fulfill({ json: {
    ...schema, object: 'User', titleField: 'name', fields: { name: fields.name },
  } }))
  await page.route('**/api/web/records/User/query', route => route.fulfill({ json: {
    items: [{ id, version: 1, values: { name: 'Robin' } }],
  } }))
  const linked = { field: 'name', op: 'eq', value: { field: 'owner.login' } }
  const favorite = '95e42062-6aa6-4f4b-88be-bb32837def93'
  await page.route('**/api/web/records/Order/views', route => route.fulfill({ json: {
    items: [{ id: favorite, name: 'Owner login', scope: 'shared', version: 1, editable: false, filter: linked }],
    preferences: { version: 1, favorites: [favorite] }, canCreatePersonal: true, canCreateShared: false,
  } }))
  let filter: unknown
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      filter = query.filter
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 9, selection: ++selection,
        page: { items: [], order: [], total: 0, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Filter' })
  const value = modal.getByRole('group', { name: 'Value', exact: true })
  const fx = value.getByRole('button', { name: 'Expression mode' })
  await expect(value.getByRole('button')).toHaveCount(2)
  await value.getByRole('button', { name: 'Insert field or dynamic value' }).click()
  await page.getByRole('option', { name: 'Robin' }).click()
  await expect(value.getByRole('combobox')).toHaveValue('Robin')
  await fx.click()
  await expect(value.locator('textarea.inputarea')).toBeFocused()
  await value.getByRole('button', { name: 'Insert field or function' }).click()
  await page.getByRole('menuitem', { name: 'Current user' }).click()
  await expect(value.locator('[data-token-start]')).toHaveText('Current user')
  await fx.click()
  await expect(value.getByRole('combobox')).toHaveValue('Robin')
  await fx.click()
  await expect(value.locator('textarea.inputarea')).toHaveValue('{$context.actor}')
  await fx.click()
  await value.getByRole('button', { name: 'Insert field or dynamic value' }).click()
  await page.getByRole('option', { name: 'Current user' }).click()
  await expect(modal.getByRole('combobox', { name: 'Value' })).toHaveValue('Current user')
  await modal.getByRole('button', { name: 'Condition', exact: true }).click()
  await modal.getByRole('combobox', { name: 'Field', exact: true }).last().click()
  await page.getByRole('option', { name: 'Due', exact: true }).click()
  await modal.getByRole('button', { name: 'Insert field or dynamic value' }).last().click()
  await page.getByRole('option', { name: 'Current year · UTC' }).click()
  await modal.getByRole('button', { name: 'Apply' }).click()
  const mine = { op: 'and', args: [
    { field: 'owner', op: 'has', value: { context: 'actor' } },
    { field: 'due', op: 'eq', value: { context: 'currentYear' } },
  ] }
  await expect.poll(() => filter).toEqual(mine)
  await page.getByRole('group', { name: 'Quick filters' }).getByRole('button', { name: 'Owner login' }).click()
  await expect.poll(() => filter).toEqual({ op: 'and', args: [mine, linked] })
})

test('Russian filter labels distinguish dates from numbers and keep compact group controls', async ({ page, iam }) => {
  iam.preferences = { locale: 'ru' }
  function column(key: string, kind: string, label: string, operators: string[]) {
    return { ...fields.name, type: kind === 'text' ? 'short_text' : kind, settings: { label },
      attributes: [{ key, kind, role: 'value', sortable: true, operators }] }
  }
  const ordered = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'oneOf', 'notOneOf', 'isNull']
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: {
      name: column('name', 'text', 'Название', [...ordered, 'contains', 'startsWith', 'endsWith']),
      due: column('due', 'date', 'Срок', ordered),
      qty: column('qty', 'integer', 'Количество', ordered),
    },
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Фильтр', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Фильтр' })
  const choose = async (label: string, value: string) => {
    await modal.getByRole('combobox', { name: label, exact: true }).last().click()
    await page.getByRole('option', { name: value, exact: true }).click()
  }
  await choose('Условие', 'Не заканчивается на')
  await modal.getByRole('button', { name: 'Условие', exact: true }).click()
  await choose('Поле', 'Срок')
  await choose('Условие', 'Раньше или равно')
  await modal.getByRole('button', { name: 'Группа', exact: true }).click()
  await choose('Поле', 'Количество')
  await choose('Условие', 'Больше или равно')
  await expect(modal.getByRole('group', { name: 'И', exact: true }).getByRole('group', { name: 'ИЛИ', exact: true })).toBeVisible()
  await expect(modal.getByRole('combobox', { name: 'Условие', exact: true })).toHaveText([
    'Не заканчивается на', 'Раньше или равно', 'Больше или равно',
  ])
})

test('filter scopes linked collections and keeps nested AND and OR with negative operators', async ({ page }) => {
  const title = { ...fields.name, attributes: [{ ...fields.name.attributes[0],
    operators: ['eq', 'ne', 'contains', 'startsWith', 'endsWith', 'oneOf', 'notOneOf', 'isNull'] }] }
  const quantity = { ...fields.name, type: 'integer', settings: { label: 'Quantity' },
    attributes: [{ key: 'qty', kind: 'integer', role: 'value', sortable: true, operators: ['eq', 'gte', 'oneOf', 'isNull'] }] }
  const lines = { ...fields.name, type: 'relation_many', relation: 'many', multiple: true, targets: ['Line'],
    settings: { label: 'Lines' }, attributes: [{ key: 'linesIds', kind: 'json', role: 'id', sortable: false, operators: ['has', 'isNull'] }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { name: title, qty: quantity, lines },
  } }))
  const artist = { ...lines, type: 'relation', relation: 'one', multiple: false, targets: ['Artist'],
    settings: { label: 'Artist' }, attributes: [{ key: 'artistId', role: 'id', kind: 'uuid', sortable: false, operators: ['has', 'isNull'] }] }
  await page.route('**/api/web/records/Line/schema', route => route.fulfill({ json: {
    ...schema, object: 'Line', fields: { name: title, qty: quantity, artist },
  } }))
  await page.route('**/api/web/records/Artist/schema', route => route.fulfill({ json: {
    ...schema, object: 'Artist', fields: { name: title, qty: { ...quantity, settings: { label: 'Plays' } }, artist },
  } }))
  let filter: unknown
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      filter = query.filter
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 9, selection: ++selection,
        page: { items: [], order: [], total: 0, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Filter' })
  async function choose(label: string, value: string) {
    await modal.getByRole('combobox', { name: label, exact: true }).last().click()
    await page.getByRole('option', { name: value, exact: true }).click()
  }
  const firstGroup = modal.getByRole('group', { name: 'AND', exact: true })
  await expect(firstGroup.getByRole('combobox', { name: 'Field', exact: true })).toHaveCount(1)
  await expect(firstGroup.getByRole('button', { name: 'Remove group' })).toHaveCount(0)
  await expect(modal.getByRole('combobox', { name: 'Add related fields' })).toHaveCount(0)
  const widths = await firstGroup.locator('[data-field-type]').evaluateAll(fields =>
    fields.map(field => field.getBoundingClientRect().width))
  expect(widths.slice(-3)).toEqual([320, 160, 320])
  await choose('Match', 'OR')
  await expect(modal.getByRole('group', { name: 'OR' })).toBeVisible()
  const root = modal.getByRole('group', { name: 'OR', exact: true })
  await expect(modal.getByRole('button', { name: 'Group', exact: true })).toHaveCount(1)
  await root.getByRole('button', { name: 'Group', exact: true }).click()
  await expect(root.getByRole('group', { name: 'AND', exact: true })).toBeVisible()
  await expect(modal.getByRole('combobox', { name: 'Between groups' })).toHaveCount(0)
  await firstGroup.getByRole('button', { name: 'Remove group' }).click()
  await expect(root.getByRole('button', { name: 'Remove group' })).toHaveCount(0)
  await choose('Match', 'AND')
  await choose('Condition', 'Does not end with')
  await modal.getByRole('combobox', { name: 'Value' }).fill('.tmp')
  await modal.getByRole('button', { name: 'Group', exact: true }).click()
  await choose('Field', 'Quantity')
  await choose('Condition', 'One of')
  await modal.getByRole('button', { name: 'Insert field', exact: true }).last().click()
  const branch = (name: string) => page.getByRole('menuitem', { name, exact: true })
  await page.getByRole('option', { name: 'Lines' }).hover()
  await expect(branch('Quantity')).toBeVisible()
  await expect(branch('Subject')).toHaveCount(0)
  await branch('Artist').hover()
  await expect(branch('Plays')).toBeVisible()
  await expect(branch('Subject')).toHaveCount(0)
  await expect(branch('Artist')).toHaveCount(1)
  await branch('Plays').click()
  await expect(modal.getByRole('combobox', { name: 'Value' }).nth(1)).toHaveValue('Lines.Artist.Plays')
  await modal.getByRole('button', { name: 'Condition', exact: true }).last().click()
  await modal.getByRole('combobox', { name: 'Field', exact: true }).last().click()
  await page.getByRole('option', { name: 'Related fields' }).hover()
  await branch('Lines').hover()
  await branch('Subject').click()
  await choose('Condition', 'Does not contain')
  await modal.getByRole('combobox', { name: 'Value' }).last().fill('Draft')
  await expect(modal.getByRole('button', { name: 'Negate' })).toHaveCount(0)
  await modal.getByRole('button', { name: 'Apply' }).click()
  const expected = { op: 'and', args: [
    { op: 'not', args: [{ field: 'name', op: 'endsWith', value: '.tmp' }] },
    { op: 'or', args: [{ field: 'qty', op: 'oneOf', value: { field: 'lines.artist.qty' } },
      { field: 'lines.name', op: 'notContains', value: 'Draft' }] },
  ] }
  await expect.poll(() => filter).toEqual(expected)
  await page.getByRole('button', { name: 'Filter applied', exact: true }).click()
  await expect(modal.getByRole('combobox', { name: 'Value' }).nth(1)).toHaveValue('Lines.Artist.Plays')
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => modal.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await modal.getByRole('button', { name: 'Apply' }).click()
  await expect.poll(() => filter).toEqual(expected)
})

test('filter switches between the literal, a compatible field and two independent expressions', async ({ page }) => {
  const numeric = (key: string) => ({ type: 'integer', create: true, update: true, multiple: false,
    attributes: [{ key, role: 'value', kind: 'integer', sortable: true, operators: ['eq', 'gte', 'oneOf', 'isNull'] }] })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, fields: { quantity: numeric('quantity'), threshold: numeric('threshold'), ...fields },
  } }))
  let catalogs = 0
  await page.route('**/api/web/expressions/functions', route => {
    catalogs++
    return route.fulfill({ json: { functions: [
      { name: 'ABS', result: 'decimal', arguments: [{ kinds: ['integer', 'decimal'], required: true }], executors: ['sql'] },
      { name: 'Unavailable', result: 'decimal', arguments: [], executors: ['go'] },
    ] } })
  })
  let filter: unknown
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(message => {
      const { query } = JSON.parse(String(message))
      if (!query) return
      filter = query.filter
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: 9, selection: ++selection,
        page: { items: [], order: [], total: 0, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'Table' }).hover()
  await page.getByRole('button', { name: 'Filter', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Filter' })
  const operands = modal.locator('[data-field-type=dynamicFilter]')
  const lhs = operands.first()
  const rhs = operands.last()
  const field = rhs.getByRole('combobox', { name: 'Value' })
  await field.fill('7')
  await rhs.getByRole('button', { name: 'Insert field' }).click()
  await expect(page.getByRole('option', { name: 'Subject' })).toHaveCount(0)
  await page.getByRole('option', { name: 'threshold' }).click()
  await expect(field).toHaveValue('threshold')
  expect(catalogs).toBe(0)
  const fx = rhs.getByRole('button', { name: 'Expression mode' })
  await fx.click()
  await expect(rhs.locator('textarea.inputarea')).toBeFocused()
  const insert = rhs.getByRole('button', { name: 'Insert field or function' })
  await insert.click()
  await page.getByRole('menuitem', { name: 'Formula' }).hover()
  await expect(page.getByRole('menuitem', { name: 'Subject', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'ABS' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Unavailable' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'ABS' }).click()
  await insert.click()
  await page.getByRole('menuitem', { name: 'threshold' }).click()
  await expect(rhs.locator('textarea.inputarea')).toHaveValue('ABS({threshold})')
  await fx.click()
  await expect(field).toHaveValue('threshold')
  await rhs.getByRole('button', { name: 'Clear · Value' }).click()
  await expect(field).toHaveValue('7')
  await fx.click()
  await expect(rhs.locator('textarea.inputarea')).toHaveValue('ABS({threshold})')
  await lhs.getByRole('button', { name: 'Expression mode' }).click()
  await expect(lhs.locator('textarea.inputarea')).toBeFocused()
  await page.keyboard.insertText('{quantity} + 1')
  await modal.getByRole('button', { name: 'Apply' }).click()
  await expect.poll(() => filter).toEqual({ expr: '{quantity} + 1', op: 'eq', value: { expr: 'ABS({threshold})' } })
  expect(catalogs).toBe(1)
})

async function liveCard(page: Page, snapshot: () => { version: number }) {
  const frames = new Set<(relations?: string[]) => void>()
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({
    json: { revision: 'r', items: [{ id, version: snapshot().version, actions }] },
  }))
  await page.routeWebSocket('**/api/web/live', socket => {
    let selection = 0
    let cursor = 0
    const send = (relations?: string[]) => socket.send(JSON.stringify({
      type: cursor ? 'update' : 'ready', selection, cursor: ++cursor, relations,
      page: relations ? undefined : { items: [snapshot()], order: [id], total: 1, nextCursor: '' },
    }))
    frames.add(send)
    socket.onMessage(message => {
      if ('query' in JSON.parse(String(message))) { selection++; send() }
    })
    socket.onClose(() => frames.delete(send))
  })
  return (relations?: string[]) => frames.forEach(send => send(relations))
}

const peopleField = {
  type: 'relation_many', multiple: true, create: true, update: true,
  relation: 'many', targets: ['Person'], settings: { label: 'People' },
  attributes: [
    { key: 'peopleIds', role: 'id', kind: 'json', sortable: false },
    { key: 'peopleNames', role: 'name', kind: 'json', sortable: false },
  ],
}

async function expectTintedHeading(title: Locator) {
  const ratio = await title.evaluate(element => {
    const pixel = document.createElement('canvas').getContext('2d')!
    function luminance(color: string) {
      pixel.fillStyle = color
      pixel.fillRect(0, 0, 1, 1)
      const [r, g, b] = Array.from(pixel.getImageData(0, 0, 1, 1).data, value => {
        const channel = value / 255
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * r + 0.7152 * g + 0.0722 * b
    }
    const header = element.closest('[data-section-heading]')!
    const ink = luminance(getComputedStyle(element).color)
    const fill = luminance(getComputedStyle(header).backgroundColor)
    return (Math.max(ink, fill) + 0.05) / (Math.min(ink, fill) + 0.05)
  })
  expect(ratio).toBeGreaterThanOrEqual(4.5)
}

async function expectRelationActionStyle(button: Locator, toggle: Locator) {
  const icon = button.locator('svg')
  const bounds = (await button.boundingBox())!
  const color = await toggle.evaluate(element => getComputedStyle(element).color)
  const border = () => button.evaluate(element => getComputedStyle(element, '::after').opacity)
  await expect(button).toHaveCSS('opacity', '1')
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(icon).toHaveCSS('color', color)
  await expect(icon).toHaveCSS('opacity', '0.65')
  await expect.poll(border).toBe('0')

  await button.hover()
  const frames = await button.evaluate(async element => {
    const samples = []
    do {
      await new Promise(requestAnimationFrame)
      samples.push(Number(getComputedStyle(element, '::after').opacity))
    } while (element.getAnimations({ subtree: true }).some(animation => animation.playState === 'running'))
    return samples
  })
  expect(frames.at(-1)).toBe(0.3)
  await expect(button).toHaveCSS('color', color)
  expect(frames).toEqual([...frames].sort((a, b) => a - b))
  await expect(icon).toHaveCSS('opacity', '0.8')
  await expect(icon).toHaveCSS('color', color)
  await expect(button).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await toggle.hover()
  await expect.poll(border).toBe('0')
  expect(await button.boundingBox()).toEqual(bounds)
}

async function expectRelationExpandStyle(button: Locator, toggle: Locator) {
  await expect(button).toHaveCSS('opacity', '0')
  const bounds = (await button.boundingBox())!
  await toggle.hover()
  await expectTintedHeading(toggle)
  await expectRelationActionStyle(button, toggle)
  expect([bounds.width, bounds.height]).toEqual([24, 24])
  const glyph = (await button.locator('svg').boundingBox())!
  expect(glyph.y + glyph.height / 2).toBeCloseTo(bounds.y + bounds.height / 2 - 1)
  expect([glyph.width, glyph.height]).toEqual([14, 14])
  expect(await button.boundingBox()).toEqual(bounds)
}

test('imported to-many table shows allowed columns, expands and changes only the chosen links', async ({ page }) => {
  const anna = '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const bob = '27bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const members = [
    { id: anna, name: 'Anna', canOpen: true }, { name: 'Restricted', canOpen: false },
  ]
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  const settings = { people: { relationView: 'table', tables: { Person: { columns: ['name', 'code'], widths: { code: 175 } } } } }
  const customer = { ...schema, object: 'Person', fields: { name: fields.name, code: { ...fields.name,
    settings: { label: 'Code' }, attributes: [{ key: 'code', role: 'value', kind: 'text', sortable: true }] } } }
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: customer }))
  await page.route('**/api/web/records/Person/capabilities', route => {
    const ids: string[] = route.request().postDataJSON().ids
    expect(ids.every(id => id === anna || id === bob)).toBe(true)
    return route.fulfill({ json: { revision: 'r', items: ids.map(id => ({ id, version: 1, actions: ['read'] })) } })
  })
  await page.route('**/api/web/records/Person/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ source: { object: 'Order', id }, candidateField: 'people' })
    return route.fulfill({ json: { items: [{ id: bob, version: 1, values: { name: 'Bob' } }] } })
  })
  for (const [key, name] of [[anna, 'Anna'], [bob, 'Bob']]) {
    await page.route('**/api/web/records/Person/' + key + '*', route => route.fulfill({
      json: { id: key, version: 1, values: { name, code: name + '-42' } },
    }))
  }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['people'], content: [{
      title: 'Details', sections: [{ title: 'Contacts', columns: 1, color: 'yellow' }], groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']], settings,
      }],
    }] },
  } }))
  let version = 1
  const snapshot = () => ({ id, version, values: { name: 'First', stage: 'new', people: members } })
  const publish = await liveCard(page, snapshot)
  await page.route('**/api/web/records/Order/' + id + '/relations/people/delta', route => {
    const member = { object: 'Person', id: bob }
    expect(route.request().postDataJSON()).toEqual({ version, add: version === 1 ? [member] : [], remove: version === 1 ? [] : [member] })
    if (version === 1) members.push({ id: bob, name: 'Bob', canOpen: true })
    else members.pop()
    version++
    publish()
    return route.fulfill({ json: snapshot() })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const table = page.getByRole('table', { name: 'People' })
  await expect(table.getByText('Anna-42')).toBeVisible()
  await expect(table.getByRole('button', { name: /^Edit / })).toHaveCount(0)
  await expect(table.getByRole('columnheader', { name: 'Code' })).toHaveCSS('width', '175px')
  await expect(card.getByRole('button', { name: 'Related records' })).toHaveCount(0)
  await expect(table.getByText('Restricted')).toBeVisible()
  await expect(table.getByRole('button', { name: /Restricted/ })).toHaveCount(0)
  const header = card.locator('[data-section-heading]').filter({ has: page.getByRole('button', { name: 'Contacts', exact: true }) })
  const toggle = header.getByRole('button', { name: 'Contacts', exact: true })
  const expand = header.locator('[data-expand-relation]')
  await expect(table.locator('[data-expand-relation]')).toHaveCount(0)
  await expect(table.getByRole('button', { name: 'Expand People' })).toHaveCount(0)
  await expect(expand).toHaveAccessibleName('Expand People')
  await page.mouse.move(0, 0)
  await expect(expand).toBeVisible()
  await expectRelationExpandStyle(expand, toggle)
  const count = (await header.getByText(String(members.length), { exact: true }).boundingBox())!
  const button = (await expand.boundingBox())!
  const gap = button.x - count.x - count.width
  expect(gap).toBeGreaterThanOrEqual(0)
  expect(gap).toBeLessThanOrEqual(8)
  expect(Math.abs(button.y + button.height / 2 - count.y - count.height / 2)).toBeLessThanOrEqual(1)
  await page.mouse.move(0, 0)
  await expect(expand).toHaveCSS('opacity', '0')
  await toggle.focus()
  await page.keyboard.press('Tab')
  await expect(expand).toBeFocused()
  await expect(expand).toHaveCSS('opacity', '1')
  await page.keyboard.press('Tab')
  const link = header.getByRole('button', { name: 'Attach', exact: true })
  await expect(link).toBeFocused()
  await expect(link).toHaveCSS('opacity', '1')
  await page.keyboard.press('Tab')
  const options = header.getByRole('button', { name: 'Related table options' })
  await expect(options).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Visible fields' })).toBeVisible()
  await expect(options).toHaveCSS('opacity', '1')
  await page.keyboard.press('Escape')
  await expect(options).toBeFocused()
  await options.blur()
  await expect(expand).toHaveCSS('opacity', '0')
  await table.getByText('Anna-42').hover()
  await expect(expand).toHaveCSS('opacity', '1')
  await expectRelationActionStyle(link, toggle)
  await expect(link).toHaveCSS('height', '24px')
  await expectRelationActionStyle(options, toggle)
  await expand.click()
  const modal = page.getByRole('dialog', { name: 'People' })
  await expect(modal.getByText('Anna-42')).toBeVisible()
  await page.mouse.move(0, 0)
  await expect(modal.getByRole('button', { name: 'Attach', exact: true })).toHaveCSS('opacity', '1')
  await modal.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(table.getByText('Anna-42')).toBeVisible()
  await card.getByRole('button', { name: 'Attach', exact: true }).click()
  await modal.getByRole('checkbox', { name: 'Bob' }).click()
  await modal.getByRole('button', { name: 'Apply' }).click()
  await expect(table.getByText('Bob-42')).toBeVisible()
  await table.getByRole('button', { name: 'Unlink Bob' }).click()
  await expect.poll(() => version).toBe(3)
  await expect(table.getByText('Bob-42')).toHaveCount(0)
  await expect(table.getByText('Restricted')).toBeVisible()
})

test('related table menus save personal columns independently and preview shared columns in the layout', async ({ page }) => {
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  const customer = { ...schema, object: 'Person', fields: {
    ...fields, hidden: { ...fields.name, settings: { label: 'Private', presentation: { list: false } } },
    firm: { type: 'relation', settings: { label: 'Employer' }, relation: 'one', targets: ['Firm'],
      multiple: false, create: false, update: false, attributes: [
        { key: 'firmId', role: 'id', kind: 'reference', sortable: false },
      ] },
  } }
  const workspace = await columnWorkspace(page, {}, {
    mode: 'dark', 'relatedTable.Order.compact.people.Person': { widths: { 'firm.name': 218 } },
  })
  let schemaReads = 0
  await page.route('**/api/web/records/Firm/schema', route => {
    schemaReads++
    return route.fulfill({ json: { ...schema, object: 'Firm', fields: {
      name: { ...fields.name, settings: { label: 'Company' } },
    } } })
  })
  const settings = { people: { relationView: 'table', tables: { Person: { columns: ['name', 'stage'] } } } }
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: customer }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['people'], content: [{
      title: 'Details', sections: [{ title: 'Contacts', columns: 1 }], groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']], settings,
      }],
    }] },
  } }))
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const table = page.getByRole('table', { name: 'People' })
  const menu = page.getByRole('button', { name: 'Related table options' })
  const modal = page.getByRole('dialog', { name: 'People' })
  const expand = page.getByRole('button', { name: 'Expand People' })
  const close = modal.getByRole('button', { name: 'Close', exact: true })
  const columns = table.getByRole('columnheader').filter({ hasText: /\S/ })
  async function hide(name: string) {
    await expect(page.getByRole('menuitem', { name: /^(Columns|Include columns from)$/ })).toHaveCount(0)
    await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
    const choices = page.locator('[data-visible-fields]')
    await expect(choices.getByRole('button', { name: 'Private' })).toHaveCount(0)
    await choices.getByRole('textbox').fill(name.slice(0, 3))
    await choices.getByRole('button', { name, pressed: true }).click()
    await expect(choices.getByRole('button', { name, pressed: false })).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
  await expect(columns).toHaveText(['Subject', 'Stage'])
  await menu.click()
  await hide('Stage')
  await expect(columns).toHaveText(['Subject'])
  await expand.click()
  await expect(columns).toHaveText(['Subject', 'Stage'])
  await modal.getByRole('button', { name: 'Related table options' }).click()
  await hide('Subject')
  await expect(columns).toHaveText(['Stage'])
  await menu.click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  const choices = page.locator('[data-visible-fields]')
  const employer = choices.getByRole('menuitem', { name: 'Employer' })
  await expect(employer).toBeVisible()
  expect(schemaReads).toBe(0)
  await employer.hover()
  const related = page.getByRole('menu', { name: 'Employer' })
  await related.getByRole('button', { name: 'Company', pressed: false }).click()
  await expect(related.getByRole('button', { name: 'Company', pressed: true })).toBeVisible()
  await expect(choices.getByRole('button', { pressed: true })).toHaveText(['Stage', 'Employer.Company'])
  await expect(choices.getByRole('button', { name: 'Company', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await expect(columns).toHaveText(['Stage', 'Employer.Company'])
  await expect(columns.last()).toHaveCSS('width', '218px')
  await close.click()
  await expect(columns).toHaveText(['Subject'])
  expect(workspace.personal.values).toMatchObject({
    mode: 'dark',
    'relatedTable.Order.compact.people.Person.embedded': { columns: ['name'] },
    'relatedTable.Order.compact.people.Person': { columns: ['stage', 'firm.name'], widths: { 'firm.name': 218 } },
  })
  await editLayout(page)
  await expect(columns).toHaveText(['Subject', 'Stage'])
  await expect(menu).toHaveCount(0)
  await page.locator('[data-section-kind=table] [data-layout-menu=section]').click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Expanded table' })).toHaveCount(0)
  await hide('Subject')
  await expect(columns).toHaveText(['Stage'])
  await expand.click()
  await expect(columns).toHaveText(['Subject', 'Stage'])
  await menu.click()
  await hide('Stage')
  await expect(columns).toHaveText(['Subject'])
  await close.click()
  await expect(columns).toHaveText(['Stage'])
  await expand.click()
  await expect(columns).toHaveText(['Subject'])
  await close.click()
  await finishLayout(page, 'Cancel')
  await expect(columns).toHaveText(['Subject'])
  await page.reload()
  await expect(columns).toHaveText(['Subject'])
  await expand.click()
  await expect(columns).toHaveText(['Stage', 'Employer.Company'])
  await expect(columns.last()).toHaveCSS('width', '218px')
  expect(workspace.personal.revision).toBe(5)
  expect(workspace.workspace.revision).toBe(3)
})

test('expanded related views keep the saved membership and filter in Kanban and calendar', async ({ page }) => {
  const person = '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const members = [{ id: person, name: 'Anna', canOpen: true }, { name: 'Restricted', canOpen: false }]
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  const customer = { ...schema, object: 'Person', fields: {
    name: { ...fields.name, update: false },
    stage: { ...fields.stage, attributes: [{ ...fields.stage.attributes[0], operators: ['eq', 'isNull'] }] },
    day: { ...fields.name, update: false, type: 'date',
      attributes: [{ key: 'day', role: 'value', kind: 'date', sortable: true, operators: ['lt', 'gte'] }] },
  } }
  const filter = { field: 'name', op: 'ne', value: 'Hidden' }
  const settings = { people: { relationView: 'table', tables: { Person: {
    columns: ['name'], expandedColumns: ['name', 'stage'], expandedWidths: { name: 280 }, preference: person, filter,
    views: ['calendar', 'kanban', 'table'], boardFields: ['name'], calendarFields: ['name', 'stage'],
  } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 3, values: { 'recordViews.Person': { tabs: {
      board: { groupBy: 'stage', boardOrder: 'manual', boardTotal: { field: 'stage', op: 'count' } },
      calendar: { calendar: { startField: 'day', titleField: 'name' } },
    } } } }, personal: { revision: 2, values: { ['relatedTable.' + person]: { widths: { name: 368 } } } }, canManage: true,
  } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: customer }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['people'], content: [{
      title: 'Details', groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']], settings,
      }],
    }] },
  } }))
  // The shared pipeline fixture describes v1. This membership belongs to v2.
  const membersOf = { object: 'Order', id, version: 2, field: 'people' }
  await liveCard(page, () => ({ id, version: membersOf.version, values: { name: 'First', stage: 'new', people: members } }))
  await page.route('**/api/web/records/Order/' + id + '/pipeline', route => route.fulfill({ json: {
    field: 'stage', stage: 'new', kind: 'normal', version: membersOf.version, modelRevision: 'r', transitions: [], history: [],
  } }))
  const scope = { objects: ['Order', 'Person'], revision: 'r', acl: 1, cursor: 9 }
  const item = { id: person, version: 1, values: { name: 'Anna', stage: 'new' } }
  await page.route('**/api/web/records/Person/' + person + '*', route => route.fulfill({ json: item }))
  await page.route('**/api/web/presentation/analytics', route => {
    expect(route.request().postDataJSON()).toMatchObject({ kind: 'records', object: 'Person', membersOf, query: { filter } })
    return route.fulfill({ json: { scope, records: { items: [item], total: 1 } } })
  })
  await page.route('**/api/web/presentation/kanban', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ object: 'Person', groupBy: 'stage', manual: true, membersOf, query: { filter, search: 'Ann' } })
    const columns = body.columns.map(({ value }: { value: string }) =>
      value === 'new' ? { items: [item], total: 1 } : { items: [], total: 0 })
    return route.fulfill({ json: { scope, columns, boardVersion: 1 } })
  })
  await page.route('**/api/web/presentation/calendar', route => {
    const body = route.request().postDataJSON()
    expect(body.sources).toEqual([expect.objectContaining({ object: 'Person', startField: 'day', membersOf,
      query: expect.objectContaining({ filter, fields: ['stage'] }) })])
    expect(body.sources[0].query.search).toBe(settings.people.tables.Person.views.length > 1 ? 'Ann' : undefined)
    const row = { ...item, values: { ...item.values, day: body.from } }
    return route.fulfill({ json: { scope, items: [{ row, source: 0, allDay: true }], sources: [{}] } })
  })
  await page.goto('/crm/Order/record/' + id)
  const table = page.getByRole('table', { name: 'People' })
  await expect(table.getByText('Anna')).toBeVisible()
  await page.getByRole('button', { name: 'Expand People' }).click()
  const modal = page.getByRole('dialog', { name: 'People' })
  await expect(modal.getByRole('button', { name: 'Table', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(table.getByRole('columnheader', { name: 'Subject' })).toHaveCSS('width', '368px')
  await modal.getByRole('button', { name: 'Search records' }).click()
  await page.getByRole('textbox', { name: 'Search records' }).fill('Ann')
  await page.getByRole('dialog', { name: 'Search records' }).getByRole('button', { name: 'Apply' }).click()
  await modal.getByRole('button', { name: 'Kanban', exact: true }).click()
  await expect(modal.getByText('Anna', { exact: true })).toBeVisible()
  await expect(table).toHaveCount(0)
  await modal.getByRole('button', { name: 'Calendar', exact: true }).click()
  await expect(modal.getByText('Anna · new')).toBeVisible()
  await modal.getByRole('button', { name: 'Table', exact: true }).click()
  await expect(table.getByText('Anna')).toBeVisible()

  // An inline table remains available even if only the calendar was enabled in the dialog.
  settings.people.tables.Person.views = ['calendar']
  await page.reload()
  await expect(table.getByText('Anna')).toBeVisible()
  await page.getByRole('button', { name: 'Expand People' }).click()
  await expect(modal.getByText('Anna · new')).toBeVisible()
  await expect(modal.getByRole('button', { name: 'Table', exact: true })).toHaveCount(0)
})

test('a related table filters, sorts, searches and reads expanded paths within one membership', async ({ page }) => {
  await page.clock.install()
  const members = ['Anna', 'Anya', 'Anton', 'Artem', 'Boris'].map((name, i) => ({
    name, id: (i + 1) + '7bd98a1-2db0-4b54-a757-b7afbc4eeb0a', canOpen: true,
  }))
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  const customer = { ...schema, object: 'Person', fields: {
    name: { ...fields.name, update: false },
    firm: { type: 'relation', settings: { label: 'Employer' }, relation: 'one', targets: ['Firm'],
      multiple: false, create: false, update: false, attributes: [
        { key: 'firmId', role: 'id', kind: 'reference', sortable: false },
        { key: 'firmName', role: 'name', kind: 'text', sortable: false },
      ] },
  } }
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: customer }))
  await page.route('**/api/web/records/Firm/schema', route => route.fulfill({ json: {
    ...schema, object: 'Firm', fields: { name: fields.name },
  } }))
  const filter = { field: 'name', op: 'ne', value: 'Hidden' }
  const settings = { people: { relationView: 'table', tables: { Person: {
    columns: ['name'], expandedColumns: ['name', 'firm.name'], expandedWidths: { 'firm.name': 184 },
    filter, sort: [{ field: 'name', desc: true }], totals: { name: 'count' },
  } } } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['people'], content: [{
      title: 'Details', groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']], settings,
      }],
    }] },
  } }))
  const publish = await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people: members } }))
  let suffix = ' Inc.'
  for (const { id, name } of members) {
    await page.route('**/api/web/records/Person/' + id + '*', route => {
      expect(new URL(route.request().url()).searchParams.get('relatedFields')).toBe('firm.name')
      return route.fulfill({ json: { id, version: 1, values: { name }, relatedValues: { 'firm.name': name + suffix } } })
    })
  }
  const counts: boolean[] = []
  let metrics = 0
  let excluded = ''
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ object: 'Person', membersOf: { object: 'Order', field: 'people', id, version: 1 }, query: { filter } })
    const scope = { revision: 'r', acl: 2, objects: ['Order', 'Person'], cursor: excluded ? 3 : 1 }
    const rows = members.filter(item => item.name !== excluded && (!body.query.search || item.name === body.query.search))
    if (body.kind === 'metric') {
      metrics++
      return route.fulfill({ json: { scope, groups: [{ keys: [], values: [rows.length] }] } })
    }
    expect(body.kind).toBe('records')
    expect(body.query.fields).toEqual([])
    if (body.query.sort?.[0]?.desc) rows.reverse()
    const offset = Number(body.query.cursor ?? 0)
    counts.push(!!body.query.includeTotal)
    return route.fulfill({ json: { scope, records: { total: body.query.includeTotal ? rows.length : undefined,
      nextCursor: offset + 1 < rows.length ? String(offset + 1) : '',
      items: rows.slice(offset, offset + 1).map(item => ({ id: item.id, version: 1, values: {} })) } } })
  })
  await page.goto('/crm/Order/record/' + id)
  const table = page.getByRole('table', { name: 'People' })
  await expect(table.locator('tbody tr')).toHaveCount(5)
  await expect(table.locator('tbody tr').first()).toContainText('Boris')
  await expect(table.locator('tfoot')).toContainText('Filled values · 5')
  // The live total reserves all five rows before the cursor reads finish.
  await expect(table.locator('tbody tr').last()).toContainText('Anna')
  expect(counts).toEqual([true, false, false, false, false])
  const baseline = metrics
  await page.clock.fastForward(31000)
  publish(['other'])
  await page.clock.runFor(250)
  expect(counts).toHaveLength(5)
  expect(metrics).toBe(baseline)
  excluded = 'Anton'
  publish(['people'])
  await expect(table.locator('tbody tr')).toHaveCount(4)
  await expect(table.locator('tfoot')).toContainText('Filled values · 4')
  await expect(table.locator('tbody tr').last()).toContainText('Anna')
  expect(counts.slice(5)).toEqual([true, false, false, false])
  expect(metrics).toBe(baseline + 1)
  await expect(table.getByText('Employer.Subject')).toHaveCount(0)
  await table.getByRole('button', { name: 'Subject', exact: true }).click()
  await expect(table.locator('tbody tr').first()).toContainText('Anna')
  await page.getByRole('button', { name: 'Expand People' }).click()
  await expect(table.getByRole('columnheader', { name: 'Employer.Subject' })).toHaveCSS('width', '184px')
  await expect(table.getByText('Anna Inc.')).toBeVisible()
  await expect(table.getByRole('button', { name: /Edit Employer/ })).toHaveCount(0)
  await page.getByRole('dialog', { name: 'People' }).getByRole('button', { name: 'Search records' }).click()
  await page.getByRole('textbox', { name: 'Search records' }).fill('Boris')
  await page.getByRole('dialog', { name: 'Search records' }).getByRole('button', { name: 'Apply' }).click()
  await expect(table.getByText('Boris Inc.')).toBeVisible()
  await expect(table.getByText('Anna Inc.')).toHaveCount(0)
  await expect(table.locator('tfoot')).toContainText('Filled values · 1')
  suffix = ' Ltd.'
  publish(['people'])
  await expect(table.getByText('Boris Ltd.')).toBeVisible()
})

test('a related table edits authorized cells in place and totals the complete saved membership', async ({ page }) => {
  const person = '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const members = [{ id: person, name: 'Anna', canOpen: true }, { name: 'Restricted', canOpen: false }]
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  const amount = { ...fields.name, type: 'integer', settings: { label: 'Hours' },
    attributes: [{ key: 'hours', role: 'value', kind: 'integer', sortable: true, operators: ['eq'] }] }
  const mentor = { type: 'relation', settings: { label: 'Mentor' }, relation: 'one', targets: ['Person'],
    multiple: false, create: false, update: false, attributes: [
      { key: 'mentorId', role: 'id', kind: 'reference', sortable: false },
      { key: 'mentorName', role: 'name', kind: 'text', sortable: false },
    ] }
  const customer = { ...schema, object: 'Person', fields: { name: { ...fields.name, update: false }, hours: amount, mentor } }
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: customer }))
  const row = { id: person, version: 7, values: { name: 'Anna', hours: 2 } }
  let acknowledge!: () => void
  const response = new Promise<void>(resolve => { acknowledge = resolve })
  let cursor = 1
  let patches = 0
  let totals = 0
  await page.route('**/api/web/records/Person/capabilities', route => {
    expect(route.request().postDataJSON()).toEqual({ ids: [person] })
    return route.fulfill({ json: { revision: 'r', items: [{ id: person, version: row.version, actions }] } })
  })
  await page.route('**/api/web/records/Person/' + person + '*', async route => {
    if (route.request().method() === 'PATCH') {
      patches++
      expect(route.request().postDataJSON()).toEqual({ version: 7, values: { hours: patches === 1 ? 3 : 4 } })
      if (patches === 1) return route.fulfill({ status: 400, json: { error: 'invalid_record',
        issues: [{ object: 'Person', id: person, field: 'hours', code: 'max', params: { max: 2 } }] } })
      row.values.hours = 4
      row.version++
      cursor++
      await response
      return route.fulfill({ json: row })
    }
    expect(new URL(route.request().url()).searchParams.get('relatedFields')).toBe('mentor.name')
    return route.fulfill({ json: { ...row, relatedValues: { 'mentor.name': cursor === 1 ? 'Alex' : 'Boris' } } })
  })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['people'], content: [{
      title: 'Details', groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']],
        settings: { people: { relationView: 'table', tables: { Person: {
          columns: ['name', 'hours', 'mentor.name'], totals: { hours: 'sum' },
        } } } },
      }],
    }] },
  } }))
  const publish = await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people: members } }))
  await page.route('**/api/web/presentation/analytics', route => {
    totals++
    expect(route.request().postDataJSON()).toEqual({ object: 'Person', kind: 'metric', query: {},
      membersOf: { object: 'Order', id, version: 1, field: 'people' }, measures: [{ field: 'hours', op: 'sum' }] })
    return route.fulfill({ json: { scope: { revision: 'r', acl: 2, objects: ['Order', 'Person'], cursor },
      groups: [{ keys: [], values: [String(row.values.hours)] }] } })
  })
  await page.goto('/crm/Order/record/' + id)
  const table = page.getByRole('table', { name: 'People' })
  const edit = table.getByRole('button', { name: 'Edit Hours · Anna' })
  await expect(table.locator('tfoot')).toContainText('Sum · 2')
  await expect(table.getByText('Alex')).toBeVisible()
  await expect(table.getByRole('button', { name: /Edit Subject|Restricted/ })).toHaveCount(0)
  await edit.click()
  const input = table.getByRole('textbox', { name: 'Hours' })
  await expect(input).toBeFocused()
  await input.fill('7')
  await input.press('Escape')
  await expect(input).toHaveCount(0)
  expect(patches).toBe(0)
  await edit.click()
  await input.fill('3')
  await input.press('Enter')
  await expect.poll(() => patches).toBe(1)
  await expect(input).toHaveValue('3')
  await input.fill('4')
  await table.getByRole('button', { name: 'Save cell' }).click()
  // The card event refreshes the projection before PATCH returns the same
  // version with only local attributes. The acknowledgement must keep the path.
  try {
    await expect.poll(() => patches).toBe(2)
    publish(['people'])
    await expect(table.getByText('Boris')).toBeVisible()
    await expect(table.locator('tfoot')).toContainText('Sum · 4')
  } finally {
    acknowledge()
  }
  await expect(edit).toBeVisible()
  await expect(input).toHaveCount(0)
  await expect(table.locator('tbody').getByText('4', { exact: true })).toBeVisible()
  await expect(table.getByText('Boris')).toBeVisible()
  await expect(table.locator('tfoot')).toContainText('Sum · 4')
  expect(patches).toBe(2)
  expect(totals).toBe(2)
})

test('a to-many table respects the field restriction on creation independently of linking', async ({ page }) => {
  const people = { ...peopleField, settings: { ...peopleField.settings, allowCreate: false } }
  const owner = { ...schema, fields: { ...fields, people } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions }, { object: 'Person', navigation: false, actions },
  ] } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { name: fields.name },
  } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['people'], content: [{
      title: 'Details', groups: [{
        title: 'Team', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']],
        settings: { people: { relationView: 'table' } },
      }],
    }] },
  } }))
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people: [] } }))
  await page.goto('/crm/Order/record/' + id)
  const widget = page.locator('[data-widget=relations]')
  await expect(widget.getByRole('table', { name: 'Team' }).getByText('Subject')).toBeVisible()
  await expect(widget.getByRole('button', { name: 'Attach', exact: true })).toBeVisible()
  await expect(widget.getByRole('button', { name: 'More relation actions' })).toHaveCount(0)
  await expect(widget.getByRole('button', { name: 'Create', exact: true })).toHaveCount(0)
})

test('adds a to-many table and creates a linked record with the version of the open card', async ({ page, iam }) => {
  await page.setViewportSize(twoColumnViewport)
  iam.preferences = { mode: 'dark' }
  let color = '#16a34a'
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions }, { object: 'Person', navigation: false, color, actions },
  ] } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { name: { ...fields.name, update: false } },
  } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Person/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({ source: { object: 'Order', id }, candidateField: 'people' })
    return route.fulfill({ json: { items: [] } })
  })
  const row = { id, version: 1, values: { name: 'First', stage: 'new', people: [] as object[] } }
  const publish = await liveCard(page, () => row)
  await page.route('**/api/web/records/Order/' + id, route => {
    const body = route.request().postDataJSON()
    const child = body.related[0]
    expect(body).toEqual({ version: 1, values: { people: [{ id: child.id }] },
      related: [{ id: expect.any(String), object: 'Person', values: { name: 'New person' } }] })
    row.values.people.push({ id: child.id, name: 'New person', canOpen: true })
    row.version++
    publish()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand', exact: true }).click()
  await editLayout(page)
  await openCardAddMenu(page)
  const section = card.locator('[data-section-kind=table]')
  await page.getByRole('menuitem', { name: 'Add relation' }).click()
  const modal = page.getByRole('dialog')
  await expect(modal).toHaveAccessibleName('Add relation')
  await modal.getByRole('button', { name: 'People' }).click()
  const embedded = section.getByRole('table', { name: 'People' })
  await expect(embedded).toBeVisible()
  const heading = section.getByRole('heading', { name: 'People' })
  await expect(heading.getByText('0', { exact: true })).toBeVisible()
  const header = section.locator('[data-section-heading]')
  const automatic = await header.evaluate(el => getComputedStyle(el).backgroundColor)
  expect(automatic).not.toBe('rgba(0, 0, 0, 0)')
  await section.locator('[data-layout-menu=section]').click()
  await page.getByRole('menuitem', { name: 'Color', exact: true }).hover()
  async function setColor(previous: string, next: string) {
    await expect(page.getByRole('menuitemradio', { name: previous, exact: true })).toBeChecked()
    await page.getByRole('menuitemradio', { name: next, exact: true }).click()
  }
  await setColor('Object color', 'No color')
  await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await setColor('No color', 'rose')
  await expect(header).not.toHaveCSS('background-color', automatic)
  await expect(header).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await setColor('rose', 'Object color')
  await expect(header).toHaveCSS('background-color', automatic)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  // Returning from object settings in another tab refreshes the catalog.
  // The layout is still a draft and must not cache the previous color.
  color = 'yellow'
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await expect(header).not.toHaveCSS('background-color', automatic)
  await expect(header).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(header).toHaveAttribute('style', /--color-yellow-500/)
  const refreshed = await header.evaluate(el => getComputedStyle(el).backgroundColor)
  const corners = () => embedded.evaluate(element => {
    const wrapper = element.closest('[data-related-table]')!
    const style = getComputedStyle(wrapper)
    return [style.borderBottomLeftRadius, style.borderBottomRightRadius, style.overflow]
  })
  const edited = await corners()
  expect(edited[0]).not.toBe('0px')
  expect(edited[0]).toBe(edited[1])
  expect(edited[2]).toBe('clip')
  await expect(section.locator('[data-placement-handle], [data-layout-position]:not([data-layout-position=section])')).toHaveCount(0)
  await expect(section.locator('[data-layout-menu=section]')).toHaveCount(1)
  await expect(section.locator('.tabler-icon-settings')).toHaveCount(0)
  await section.locator('[data-placement=people]').hover()
  await expect(section.locator('[data-layout-menu=field]')).toHaveCount(0)
  const placement = await section.locator('[data-placement=people]').boundingBox()
  expect(placement!.width).toBe((await section.boundingBox())!.width)
  await section.locator('[data-layout-menu=section]').click()
  await page.getByRole('menuitemcheckbox', { name: 'Hide widget title' }).click()
  await expect(section.getByRole('heading', { name: 'People' })).toHaveCount(0)
  await expect(section.getByRole('table', { name: 'People' })).toBeVisible()
  const hiddenExpand = section.getByRole('button', { name: 'Expand People' })
  await page.mouse.move(0, 0)
  await expect(hiddenExpand).toHaveCSS('opacity', '0')
  await section.getByRole('table', { name: 'People' }).hover()
  await expect(hiddenExpand).toHaveCSS('opacity', '1')
  await hiddenExpand.click()
  const expandedTable = page.getByRole('dialog', { name: 'People' })
  await expect(expandedTable.getByRole('table', { name: 'People' })).toBeVisible()
  await expandedTable.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(hiddenExpand).toBeVisible()
  await section.locator('[data-layout-menu=section]').click()
  await page.getByRole('menuitemcheckbox', { name: 'Hide widget title' }).click()
  await expect(section.getByRole('heading', { name: 'People' })).toHaveCount(1)
  await section.locator('[data-layout-menu=section]').click()
  await expect(page.getByRole('menuitem', { name: 'Visible fields' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: /^(Columns|Include columns from)$/ })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
  await expect(page.locator('[data-visible-fields]').getByRole('button', { name: 'Subject', pressed: true })).toBeDisabled()
  await page.keyboard.press('Escape')
  await section.getByText('People', { exact: true }).click()
  await page.keyboard.press('Escape')
  await finishLayout(page)
  const table = card.getByRole('table', { name: 'People' })
  await expect(table).toBeVisible()
  await expect(header).toHaveCSS('background-color', refreshed)
  expect(await corners()).toEqual(edited)
  const toggle = heading.getByRole('button', { name: 'People', exact: true })
  const expandButton = heading.getByRole('button', { name: 'Expand People' })
  await page.mouse.move(0, 0)
  await expectRelationExpandStyle(expandButton, toggle)
  const area = (await heading.boundingBox())!
  const count = (await heading.getByText('0', { exact: true }).boundingBox())!
  expect(count.x - area.x).toBeLessThan(area.width / 4)
  const blank = { position: { x: area.width - 12, y: area.height / 2 } }
  const motion = await observeSectionMotion(toggle)
  await heading.click(blank)
  await expect(table).toBeHidden()
  await heading.click(blank)
  await expect(table).toBeVisible()
  await expect(section.locator('[data-section-heading] + div')).toHaveCSS('overflow', 'visible')
  expect(await motion.jsonValue()).toEqual(['closing', 'opening'])
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await toggle.click()
  await expect(table).toBeHidden()
  await expect(heading.getByText('0', { exact: true })).toBeVisible()
  await toggle.click()
  await expect(table).toBeVisible()
  expect(await motion.jsonValue()).toEqual(['closing', 'opening'])
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const split = section.locator('[data-control-group]').filter({ has: page.getByRole('button', { name: 'Create', exact: true }) })
  const more = split.getByRole('button', { name: 'More relation actions' })
  await toggle.blur()
  await page.mouse.move(0, 0)
  await expect.poll(() => split.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0)
  const create = split.getByRole('button', { name: 'Create', exact: true })
  const options = header.getByRole('button', { name: 'Related table options' })
  for (const action of [create, more, options]) await expect(action).toHaveCSS('opacity', '0')
  await table.hover()
  await expectRelationActionStyle(create, toggle)
  await expectRelationActionStyle(more, toggle)
  await expectRelationActionStyle(options, toggle)
  const createRect = (await create.boundingBox())!
  const moreRect = (await more.boundingBox())!
  const expandRect = (await expandButton.boundingBox())!
  expect(createRect.height).toBe(expandRect.height)
  expect([moreRect.width, moreRect.height]).toEqual([expandRect.width, expandRect.height])
  expect(createRect.y).toBeCloseTo(expandRect.y)
  expect(moreRect.y).toBeCloseTo(expandRect.y)
  for (const action of [create, more]) await expect(action.locator('svg')).toHaveCSS('height', '14px')
  expect(moreRect.x - (createRect.x + createRect.width)).toBeLessThanOrEqual(1)
  await more.click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await page.mouse.move(0, 0)
  for (const action of [create, more, options]) await expect(action).toHaveCSS('opacity', '1')
  await page.getByRole('menuitem', { name: 'Attach' }).click()
  const attach = page.getByRole('dialog', { name: 'People' })
  await expect(attach).toBeVisible()
  await attach.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(attach).toHaveCount(0)
  const before = await cardGeometry(table)
  await editLayout(page)
  await expect(section.getByRole('button', { name: 'Create', exact: true })).toBeVisible()
  await table.hover()
  await expectRelationActionStyle(header.locator('[data-layout-menu=section]'), heading)
  expect(await cardGeometry(table)).toEqual(before)
  await finishLayout(page, 'Cancel')
  await card.locator('[data-widget=relations]').getByRole('button', { name: 'Create', exact: true }).click()
  await modal.getByRole('textbox', { name: 'Subject' }).fill('New person')
  await modal.getByRole('button', { name: 'Create record' }).click()
  await expect(toggle).toHaveAttribute('aria-expanded', 'true')
  await expect(card.getByRole('table', { name: 'People' }).getByText('New person')).toBeVisible()
  await card.locator('[data-widget=relations]').getByRole('button', { name: 'Create', exact: true }).click()
  await expect(modal.getByRole('button', { name: 'Create record' })).toBeEnabled()
  row.values.people = [{ name: 'Restricted', canOpen: false }]
  publish()
  await expect(modal.getByRole('button', { name: 'Create record' })).toBeDisabled()
  await modal.getByRole('button', { name: 'Cancel' }).click()
  await expect(card.locator('[data-widget=relations]').getByRole('button', { name: 'Create', exact: true })).toHaveCount(0)
})

async function memberForm(page: Page, draft: boolean) {
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions }, { object: 'Person', navigation: false, actions },
  ] } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/' + (draft ? 'create' : 'compact'), route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['name', 'people'], content: [{
      title: 'Details', groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['name']],
      }, {
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']],
        settings: { people: { relationView: 'table', tables: { Person: { columns: ['name'] } } } },
      }],
    }] },
  } }))
  const card = page.getByRole('region', { name: 'Record' })
  return { card, table: card.getByRole('table', { name: 'People' }),
    create: card.locator('[data-widget=relations]').getByRole('button', { name: 'Create', exact: true }) }
}

test('a related draft node can be edited after reload and unlinked before committing the root', async ({ page }) => {
  const { card, table, create } = await memberForm(page, true)
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', schedule: { deadline: 'due' }, fields: { name: fields.name,
      due: { ...fields.name, type: 'date', componentOnly: true, settings: { label: 'Raw due' },
        attributes: [{ key: 'due', role: 'value', kind: 'date', sortable: true }] } },
  } }))
  let revision = 1
  let related: { object: string; id: string; values: { name: string } }[] = []
  let removed = false
  await page.route('**/api/web/records/Order/drafts/' + id, route => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      const body = req.postDataJSON()
      expect(body.revision).toBe(revision)
      if (revision < 3) {
        const child = body.related[0]
        if (revision === 2) expect(child.id).toBe(related[0].id)
        expect(body).toEqual({ revision, values: { people: [{ id: child.id }] },
          related: [{ id: expect.any(String), object: 'Person', values: { name: revision === 1 ? 'New member' : 'Edited member' } }] })
        related = body.related
      } else {
        expect(body).toEqual({ revision, values: { people: [] }, removeRelated: [related[0].id] })
        related = []
        removed = true
      }
      revision++
    }
    return route.fulfill({ json: { id, revision, related, values: { people: related.map(({ id }) => ({ id })) } } })
  })
  await page.goto('/crm/Order/draft/' + id)
  await create.click()
  const modal = page.getByRole('dialog')
  await expect(modal.locator('[data-card-schedule]')).toBeVisible()
  await expect(modal.getByText('Raw due')).toHaveCount(0)
  await modal.getByRole('textbox', { name: 'Subject' }).fill('New member')
  await modal.getByRole('button', { name: 'Add to draft' }).click()
  await expect(table.getByText('New member')).toBeVisible()
  await page.reload()
  await table.getByRole('cell', { name: 'New member', exact: true }).click({ position: { x: 2, y: 2 } })
  await expect(modal).toHaveCount(0)
  await table.getByRole('button', { name: 'New member', exact: true }).click()
  await expect(modal.getByRole('textbox', { name: 'Subject' })).toHaveValue('New member')
  await modal.getByRole('textbox', { name: 'Subject' }).fill('Edited member')
  await modal.getByRole('button', { name: 'Apply' }).click()
  await expect(table.getByText('Edited member')).toBeVisible()
  await table.getByRole('button', { name: 'Unlink Edited member' }).click()
  await card.getByRole('button', { name: 'Save draft' }).click()
  await expect.poll(() => removed).toBe(true)
  await expect(table.getByText('Edited member')).toHaveCount(0)
})

async function memberCandidates(page: Page) {
  const source = '92841ef0-781b-492c-ac03-11aa73433b60'
  const company = '485520a0-e1f0-47c2-9fb5-fef5c4ad4b29'
  const file = 'c72222f6-d4a7-4671-a9c3-a1f4a0f87c4d'
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { name: fields.name, company: {
      type: 'relation', multiple: false, create: true, update: false, relation: 'one', targets: ['Company'],
      settings: { label: 'Company', required: true }, attributes: [
        { key: 'companyId', role: 'id', kind: 'uuid', sortable: false },
        { key: 'companyName', role: 'name', kind: 'text', sortable: false },
      ],
    }, files: { type: 'attachments', create: true, update: false, multiple: false, settings: { label: 'Files' },
      attributes: [{ key: 'files', role: 'value', kind: 'attachments', sortable: false }] } },
  } }))
  let revision = 1
  let discarded = false
  const values = {}
  await page.route('**/api/web/records/Person/drafts**', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'DELETE') {
      expect(url.pathname).toBe('/api/web/records/Person/drafts/' + source)
      expect(url.searchParams.get('revision')).toBe(String(revision))
      discarded = true
      return route.fulfill({ status: 204 })
    }
    if (req.method() === 'PATCH') {
      expect(req.postDataJSON().revision).toBe(revision)
      Object.assign(values, req.postDataJSON().values)
      revision++
    } else {
      expect(req.method()).toBe('POST')
      expect(url.pathname).toBe('/api/web/records/Person/drafts')
    }
    return route.fulfill({ json: { id: source, revision, values } })
  })
  await page.route('**/api/web/records/Company/schema', route => route.fulfill({ json: {
    ...schema, object: 'Company', fields: { name: fields.name },
  } }))
  await page.route('**/api/web/records/Company/query', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      source: { object: 'Person', id: source, draftRevision: revision }, candidateField: 'company',
    })
    return route.fulfill({ json: { items: [{ id: company, version: 1, values: { name: 'Big Company' } }] } })
  })
  await page.route('**/api/web/attachments?*', route => {
    expect(Object.fromEntries(new URL(route.request().url()).searchParams)).toEqual({ name: 'sample.txt', field: 'files', object: 'Person' })
    return route.fulfill({ json: { id: file, name: 'sample.txt' } })
  })
  return { company, file, values, disposed: () => discarded }
}

test('creating a linked member on a saved card stages files and uses an owned draft for required candidates', async ({ page }) => {
  const { create } = await memberForm(page, false)
  const { company, file, disposed } = await memberCandidates(page)
  let committed = false
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', stage: 'new', people: [] } }))
  await page.route('**/api/web/records/Order/' + id, route => {
    const body = route.request().postDataJSON()
    const child = body.related[0]
    expect(body).toEqual({ version: 1, values: { people: [{ id: child.id }] },
      related: [{ object: 'Person', id: child.id, values: { name: 'Person A', companyId: company, files: [file] } }] })
    committed = true
    return route.fulfill({ json: { id, version: 2, values: { people: [{ id: child.id, name: 'Person A', canOpen: true }] } } })
  })
  await page.goto('/crm/Order/record/' + id)
  await create.click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('textbox', { name: 'Subject' }).fill('Person A')
  await modal.getByRole('combobox', { name: /Company/ }).click()
  await page.getByRole('option', { name: 'Big Company' }).click()
  await modal.locator('input[type=file]').setInputFiles({ name: 'sample.txt', mimeType: 'text/plain', buffer: Buffer.from('sample') })
  await expect(modal.getByLabel('Download sample.txt')).toBeVisible()
  await modal.getByRole('button', { name: 'Create record' }).click()
  await expect.poll(() => committed && disposed()).toBe(true)
  await expect(modal).toHaveCount(0)
})

test('editing a reopened related node replaces a required link and preserves unsaved fields on the root', async ({ page }) => {
  const { card, table } = await memberForm(page, true)
  const { company, values, disposed } = await memberCandidates(page)
  const child = '90749bce-acbe-4c50-a1fd-25792df27d3d'
  const original = { name: 'Draft member', companyId: 'aa5ced5e-8769-4c89-9316-b97a0cd917c9' }
  const people = [{ id: child }]
  let revision = 4
  await page.route('**/api/web/records/Order/drafts/' + id, route => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      expect(req.postDataJSON()).toEqual({ revision, values: { people },
        related: [{ object: 'Person', id: child, values: { companyId: company } }] })
      revision++
    }
    return route.fulfill({ json: { id, revision, values: { people },
      related: [{ object: 'Person', id: child, values: revision === 4 ? original : { ...original, companyId: company } }] } })
  })
  await page.goto('/crm/Order/draft/' + id)
  const subject = card.locator('[data-placement=name]').getByRole('textbox')
  await subject.fill('Local change')
  await table.getByText('Draft member').click()
  const modal = page.getByRole('dialog', { name: 'Edit', exact: true })
  await expect(modal.getByRole('link')).toHaveCount(0)
  await modal.getByRole('button', { name: 'Search' }).click()
  const picker = page.getByRole('dialog', { name: 'Company' })
  await picker.getByRole('button', { name: 'Filters' }).click()
  const filter = page.getByRole('dialog', { name: 'Filter', exact: true })
  await filter.getByRole('button', { name: 'Insert field' }).last().click()
  await page.getByRole('option', { name: 'Current card → Subject' }).click()
  const query = page.waitForRequest(request => request.url().endsWith('/records/Company/query') && !!request.postDataJSON().filter)
  await filter.getByRole('button', { name: 'Apply' }).click()
  expect((await query).postDataJSON().filter).toEqual({ field: 'name', op: 'eq', value: { source: 'name' } })
  await picker.getByRole('checkbox', { name: 'Big Company' }).click()
  expect(values).toEqual(original)
  await picker.getByRole('button', { name: 'Apply' }).click()
  await modal.getByRole('button', { name: 'Apply' }).click()
  await expect.poll(() => revision === 5 && disposed()).toBe(true)
  await expect(subject).toHaveValue('Local change')
  await expect(card.getByRole('button', { name: 'Save draft' })).toBeEnabled()
})

test('card analytics table separates the reader selection from layout edits', async ({ page }) => {
  const title = 'Order details'
  const widget = { id: 'summary', object: 'Order', title, kind: 'table', op: 'count', fields: ['name'], currentRecord: true }
  const layout = { revision: 'r', version: 1, fields: [], content: [{
    title: 'Main', sections: [{ title, columns: 1 }], groups: [{
      title: '', hideTitle: true, style: 'tile', width: 'full', labelWidth: 160, widget: 'analytics', analytics: widget, rows: [],
    }],
  }] }
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: { schema, layout } })
  })
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ object: 'Order', kind: 'records', recordId: id })
    return route.fulfill({ json: {
      scope: { revision: 'r', cursor: 1, acl: 1, objects: ['Order'] },
      records: { total: 1, items: [{ id, version: 1, values: { name: 'First', stage: 'new' } }] },
    } })
  })
  await page.goto('/crm/Order/record/' + id)
  const section = page.locator('[data-section-kind=analytics]')
  const table = section.getByRole('table', { name: title })
  const stage = table.getByRole('columnheader', { name: 'Stage' })
  async function toggleStage() {
    await page.getByRole('menuitem', { name: 'Visible fields' }).hover()
    await page.locator('[data-visible-fields]').getByRole('button', { name: 'Stage' }).click()
    await expect(stage).toBeVisible()
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }
  await expect(table.getByRole('cell')).toHaveText('First')
  await section.getByRole('button', { name: 'More · ' + title }).click()
  await toggleStage()
  await page.reload()
  await expect(stage).toBeVisible()
  await editLayout(page)
  await expect(table.getByRole('cell')).toHaveText('First')
  await expect(stage).toHaveCount(0)
  await section.locator('[data-layout-menu=section]').click()
  await toggleStage()
  await finishLayout(page, 'Cancel')
  await expect(stage).toBeVisible()
})

for (const current of [true, false]) test('publishes a ' + (current ? 'current' : 'related') + ' card metric scoped to the open record after reload', async ({ page }) => {
  const parent = await useHeadline(page)
  const link = { type: 'relation', multiple: false, create: true, update: true,
    relation: 'one', targets: ['Order'], settings: { label: 'Order' },
    attributes: [{ key: 'orderId', role: 'id', kind: 'uuid', sortable: true, operators: ['has'] }] }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions },
    { object: 'Line', navigation: true, label: 'Lines', actions },
  ] } }))
  await page.route('**/api/web/records/Line/schema', route => route.fulfill({ json: {
    ...schema, object: 'Line', fields: { name: fields.name, order: link },
  } }))
  let compact: object | undefined
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    const req = route.request()
    if (req.method() === 'GET') return compact
      ? route.fulfill({ json: { layout: compact, schema: parent } })
      : route.fulfill({ status: 404 })
    expect(req.method()).toBe('PUT')
    compact = { ...req.postDataJSON(), version: 1 }
    expect(JSON.stringify(compact)).not.toContain(id)
    expect(req.postDataJSON().content[0].groups[1]).toMatchObject({
      widget: 'analytics', analytics: { kind: 'metric', op: 'count', ...(current
        ? { object: 'Order', currentRecord: true } : { object: 'Line', relationField: 'order' }) },
    })
    return route.fulfill({ json: compact })
  })
  const scope = { revision: 'r', cursor: 1, acl: 1, objects: [current ? 'Order' : 'Line'] }
  const filter = { field: 'order', op: 'has', value: id }
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    if (current) {
      expect(body).toMatchObject({ object: 'Order', kind: 'metric', recordId: id })
      return route.fulfill({ json: { scope, groups: [{ keys: [], values: [1] }] } })
    }
    expect(body.object).toBe('Line')
    expect(body.query.filter).toEqual(filter)
    if (body.kind === 'records') return route.fulfill({ json: { scope, records: { items: [
      { id: '98f585b1-f172-4d4a-8678-5aae34108f96', version: 1, values: { name: 'Selected line' } },
    ] } } })
    return route.fulfill({ json: { scope, groups: [{ keys: [], values: [1], drilldown: { filter } }] } })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await editLayout(page)
  await openCardAddMenu(page)
  await page.getByRole('menuitem', { name: 'Analytics', exact: true }).click()
  const editor = page.getByRole('dialog', { name: 'Add widget' })
  await editor.getByRole('textbox', { name: 'Widget title' }).fill('Order lines')
  await expect(editor.getByRole('combobox', { name: 'Link to this record' })).toContainText('Current record')
  await expect(editor.getByRole('button', { name: 'Apply' })).toBeEnabled()
  if (!current) {
    await editor.getByRole('combobox', { name: 'Data source' }).click()
    await page.getByRole('option', { name: 'Lines', exact: true }).click()
    await expect(editor.getByRole('combobox', { name: 'Link to this record' })).toContainText('Order')
  }
  await editor.getByRole('button', { name: 'Apply' }).click()
  await finishLayout(page)
  const widget = page.locator('[data-widget=analytics]')
  await expect(card.locator('[data-section-kind=analytics]')).toContainText('Order lines')
  await page.reload()
  if (current) {
    await expect(widget.locator('strong')).toHaveText('1')
    await expect(widget.getByRole('button', { name: /Record count/ })).toHaveCount(0)
    return
  }
  await widget.getByRole('button', { name: /Record count/ }).click()
  await expect(page.getByRole('dialog').getByText('Selected line')).toBeVisible()
})

test('chooses a pipeline on creation and keeps the selected graph across draft reloads', async ({ page }) => {
  const pipelines = [
    { field: 'stage', key: 'main', label: 'Sales', selector: 'flow', stages: ['new', 'review', 'won', 'lost'], start: 'new',
      success: 'won', failure: 'lost', startActions: ['review', 'won', 'lost'] },
    { field: 'stage', key: 'support', label: 'Support', selector: 'flow', stages: ['work', 'won', 'lost'], start: 'work',
      success: 'won', failure: 'lost', startActions: ['won', 'lost'], completeLabel: 'Resolve', cancelLabel: 'Decline' },
  ]
  const flow = { ...fields.stage, settings: { options: ['main', 'support'] },
    attributes: [{ key: 'flow', role: 'value', kind: 'text', sortable: true, operators: ['eq'] }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, pipelines, fields: { ...fields, flow },
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const choose = card.getByRole('combobox', { name: 'Pipeline', exact: true })
  await expect(choose).toContainText('Sales')
  const strip = card.getByRole('region', { name: 'Stages' })
  await expect(strip.locator('[aria-current=step]')).toHaveText('new')
  await expect(strip.getByRole('button', { name: 'review', exact: true })).toBeDisabled()
  await expect(strip.getByRole('button', { name: 'Complete', exact: true })).toBeDisabled()
  await expect(card.getByRole('combobox', { name: 'Stage' })).toHaveCount(0)
  await choose.click()
  await page.getByRole('option', { name: 'Support' }).click()
  await expect(strip.locator('[aria-current=step]')).toHaveText('work')
  await expect(strip.getByRole('button', { name: 'Resolve' })).toBeDisabled()
  await expect(strip.getByRole('button', { name: 'Decline' })).toBeDisabled()
  await expect(strip.getByRole('button', { name: 'review', exact: true })).toHaveCount(0)
  await card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' }).fill('Second')
  const saved = page.waitForResponse(response => response.url().endsWith('/drafts/' + id) && response.request().method() === 'PATCH')
  await card.getByRole('button', { name: 'Save draft', exact: true }).click()
  expect((await saved).request().postDataJSON().values).toEqual({ name: 'Second', flow: 'support' })
  await page.reload()
  await expect(choose).toContainText('Support')
  await expect(strip.locator('[aria-current=step]')).toHaveText('work')
})

async function cardWithDescription(page: Page, { paragraphs = 0, calculated = false } = {}) {
  const base = await useHeadline(page)
  const model = { ...base, descriptionField: 'description', tagField: 'tags', fields: { ...base.fields,
    stage: { ...fields.stage, calculated },
    checklist: { type: 'checklist', component: 'checklist', multiple: true, create: true, update: true,
      settings: { label: 'Checklist' },
      attributes: [
        { key: 'checklistText', role: 'text', kind: 'text', sortable: false },
        { key: 'checklistChecked', role: 'checked', kind: 'boolean', sortable: false },
      ] },
    description: { type: 'rich_text', create: true, update: true, multiple: false,
      settings: { label: 'Description', presentation: { layoutEditor: false } },
      attributes: [{ key: 'description', role: 'value', kind: 'json', sortable: false }] },
    tags: { type: 'multi_enum', multiple: true, create: true, update: true,
      attributes: [{ key: 'tags', role: 'value', kind: 'json', sortable: false }] },
  } }
  const description = paragraphs ? { schemaVersion: 1, doc: { type: 'doc',
    content: Array.from({ length: paragraphs }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: 'Line ' + (i + 1) }] })),
  } } : null
  const row = { id, version: 1, values: { headline: 'Order', name: 'First', stage: 'new', checklist: [], description, tags: [] } }
  await page.routeWebSocket('**/api/web/live', socket => {
    let count = 0
    socket.onMessage(message => {
      if ('field' in JSON.parse(String(message))) return
      socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  let layout: object | undefined
  if (paragraphs) {
    // Keep enough content below the tabs to scroll past the first section.
    const tab = (title: string, count: number, main = false) => ({
      title, sections: Array.from({ length: count }, (_, i) => ({ title: main && !i ? '' : 'Section ' + i, columns: 1 })),
      groups: Array.from({ length: count }, (_, section) => ({
        section, title: '', widget: 'fields', style: main && !section ? 'linear' : 'tile', labelWidth: 160, width: 'full',
        rows: main && !section ? [['name'], ['stage']] : [['stage']],
      })),
    })
    layout = { revision: 'r', version: 3, fields: ['name', 'stage'], content: [tab('Main', 14, true), tab('Details', 3)] }
  }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: model }))
  await page.route('**/api/web/tags', route => route.fulfill({ json: { version: 1, items: [] } }))
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    const req = route.request()
    if (req.method() === 'GET') return layout ? route.fulfill({ json: { schema: model, layout } }) : route.fulfill({ status: 404 })
    layout = { ...req.postDataJSON(), version: 1 }
    return route.fulfill({ json: layout })
  })
  await page.route('**/api/web/records/Order/capabilities', route =>
    route.fulfill({ json: { revision: 'r', items: [{ id, version: row.version, actions }] } }))
  await page.route('**/api/web/records/Order/' + id, route => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      Object.assign(row.values, req.postDataJSON().values)
      row.version++
    }
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const main = card.locator('[data-card-block=main]')
  return { row, card, main }
}

test('checklist rows commit on Enter and toggle independently in view mode', async ({ page }) => {
  const { row, card, main } = await cardWithDescription(page)
  const list = main.locator('[data-card-checklist]')
  const entry = list.getByPlaceholder('Add an item')
  await expect(entry).toBeVisible()
  await expect(list.locator('[data-field-caption]')).toHaveCount(0)
  await expect(main.locator('[data-card-checklist] + [data-card-description]')).toBeVisible()
  await expect(list).toHaveCSS('border-top-width', '1px')
  await expect(list).toHaveCSS('border-bottom-width', '0px')
  for (const text of ['Send documents', 'Call back', 'Call back']) {
    await entry.fill(text)
    await entry.press('Enter')
    await expect(entry).toBeFocused()
    await expect(entry).toHaveValue('')
  }
  await card.getByRole('tab', { name: 'Main', exact: true }).click()
  const checks = list.getByRole('checkbox')
  await expect(checks).toHaveCount(3)
  await list.getByRole('textbox').first().hover()
  await expect(list.getByRole('button', { name: 'Copy value' })).toHaveCount(0)
  await expect(list.locator('[data-field-mode=view]')).toBeVisible()
  await checks.nth(1).click()
  await expect(checks.nth(1)).toBeChecked()
  await expect(checks.last()).not.toBeChecked()
  const done = list.getByRole('textbox').nth(1)
  await expect(done).toHaveCSS('text-decoration-line', 'line-through')
  await expect(list.locator('[data-field-mode=view]')).toBeVisible()
  await expect.poll(() => row.values.checklist).toEqual([
    { text: 'Send documents', checked: false },
    { text: 'Call back', checked: true },
    { text: 'Call back', checked: false },
  ])
  await page.reload()
  await expect(checks.nth(1)).toBeChecked()
  const mark = checks.nth(1).locator(':scope > span').first()
  await expect.poll(() => mark.evaluate(el => getComputedStyle(el).backgroundColor))
    .toBe(await done.evaluate(el => getComputedStyle(el).color))
  await checks.nth(1).press('Space')
  await expect(checks.nth(1)).not.toBeChecked()
  await expect(done).toHaveCSS('text-decoration-line', 'none')
  await expect.poll(() => row.values.checklist).toEqual([
    { text: 'Send documents', checked: false },
    { text: 'Call back', checked: false },
    { text: 'Call back', checked: false },
  ])
})

test('fixed card description edits on the first click and lets fields cross the editor', async ({ page }) => {
  const { card, main, row } = await cardWithDescription(page)
  const area = main.locator('[data-card-description]')
  const editor = area.getByRole('textbox')
  const paragraphs = editor.locator(':scope > p')
  const order = () => main.locator('[data-placement]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-placement')))
  await expect(editor).toHaveAttribute('contenteditable', 'true')
  await expect(editor).toHaveAttribute('aria-placeholder', 'Write something or type / to choose a block')
  await expect(area.getByRole('group', { name: 'Formatting' })).toHaveCount(0)
  await expect(area.getByText('Description', { exact: true })).toHaveCount(0)
  await expect(area).toHaveCSS('border-top-width', '1px')
  await expect(area).toHaveCSS('border-bottom-width', '1px')
  expect((await area.boundingBox())!.height).toBe(152)
  expect(await order()).toEqual(['name', 'stage', 'checklist', 'description', 'tags'])
  await editor.click()
  await expect(area.getByRole('group', { name: 'Formatting' })).toBeVisible()
  await page.keyboard.insertText('First block')
  await editor.press('Enter')
  await page.keyboard.insertText('Second block')
  await paragraphs.last().hover()
  await area.locator('[draggable=true]').dragTo(paragraphs.first(), { targetPosition: { x: 1, y: 1 } })
  await expect(paragraphs).toHaveText(['Second block', 'First block'])
  await card.getByRole('tab', { name: 'Main', exact: true }).click()
  await expect.poll(() => row.values.description).toMatchObject({ schemaVersion: 1, doc: { type: 'doc', content: [
    { type: 'paragraph', content: [{ text: 'Second block' }] }, { type: 'paragraph', content: [{ text: 'First block' }] },
  ] } })
  await editLayout(page)
  for (const name of ['checklist', 'description', 'tags']) {
    const fixed = main.locator(`[data-placement="${name}"]`)
    await fixed.hover()
    await expect(fixed).toHaveCSS('outline-style', 'none')
  }
  const field = main.locator('[data-placement=name]')
  await field.hover()
  const bounds = (await field.locator('[data-layout-position=row]').boundingBox())!
  await page.mouse.move(bounds.x + 5, bounds.y + 10)
  await page.mouse.down()
  await page.mouse.move(bounds.x + 42, bounds.y + 13, { steps: 4 })
  const b = (await area.boundingBox())!
  await page.mouse.move(b.x + 36, b.y + b.height * 0.8, { steps: 8 })
  const slot = main.locator('[data-layout-anchor="block:description:after"][data-new-row=block]')
  await expect(slot).toBeVisible()
  const s = (await slot.boundingBox())!
  await page.mouse.move(s.x + 36, s.y + 12, { steps: 8 })
  await expect(slot).toHaveAttribute('data-drop-slot', 'true')
  await page.mouse.up()
  await expect(page.locator('[data-field-preview],[data-dnd-dropping],[data-new-row]')).toHaveCount(0)
  expect(await order()).toEqual(['stage', 'checklist', 'description', 'name', 'tags'])
  await finishLayout(page)
  await page.reload()
  await expect(paragraphs).toHaveText(['Second block', 'First block'])
  expect(await order()).toEqual(['stage', 'checklist', 'description', 'name', 'tags'])
})

test('rapid card description edits preview the latest text and commit immediately on blur', async ({ page }) => {
  const { main, row } = await cardWithDescription(page, { calculated: true })
  const editor = main.locator('[data-card-description]').getByRole('textbox')
  const previews: string[] = []
  await page.route('**/api/web/records/Order/' + id + '/validate', route => {
    const { values, version } = route.request().postDataJSON()
    previews.push(values.description.doc.content[0].content[0].text)
    return route.fulfill({ json: { version, schemaRevision: 'r', preview: [] } })
  })

  const text = 'Quickly typing 1234567890 letters FAST!'
  await editor.pressSequentially(text)
  await expect(editor).toHaveText(text)
  await expect.poll(() => previews.at(-1)).toBe(text)
  expect(row.version).toBe(1)
  await editor.press('Escape')
  await expect(editor).toHaveText('')

  const final = 'Сохраняется сразу после ввода'
  await editor.pressSequentially(final)
  await editor.blur()
  await expect.poll(() => row.values.description).toMatchObject({
    doc: { content: [{ type: 'paragraph', content: [{ type: 'text', text: final }] }] },
  })
  expect(row.version).toBe(2)
})

test('card description grows with typed content and shrinks after clearing it', async ({ page }) => {
  const { main } = await cardWithDescription(page)
  const area = main.locator('[data-card-description]')
  const editor = area.getByRole('textbox')
  const height = () => area.evaluate(el => el.clientHeight)
  await editor.click()
  await expect.poll(height).toBe(150)
  await page.keyboard.insertText('Description with wrapped text. '.repeat(100))
  await expect.poll(height).toBeGreaterThan(150)
  await expect.poll(() => editor.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
  await editor.press('Control+a')
  await editor.press('Backspace')
  await expect.poll(height).toBe(150)
})

test('card description shares one continuous draggable thumb with the outer viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { card, main } = await cardWithDescription(page, { paragraphs: 75 })
  const viewport = card.locator('[data-card-scroll]')
  const editor = main.locator('[data-description-text]')
  const thumb = page.locator('[data-scroll-thumb=vertical]')
  await expect(editor.locator(':scope > p')).toHaveCount(75)
  const width = await editor.evaluate(el => el.clientWidth)
  const track = (await viewport.boundingBox())!
  const textBox = (await editor.boundingBox())!
  const cardOffset = () => viewport.evaluate(el => el.scrollTop)
  const inText = () => editor.evaluate(el => el.scrollTop)
  await editor.hover()
  // Tracing on a busy runner can take longer than the 500 ms idle timer
  // between locating a thumb and measuring it. Advance time with the gesture.
  const now = Date.now()
  await page.clock.install({ time: now })
  await page.clock.pauseAt(now + 1000)
  const wheel = (dy: number) => scrollAndPaint(viewport, () => page.mouse.wheel(0, dy), 32)
  await wheel(40)
  await expect(thumb).toHaveCount(1)
  await expect(thumb).toBeVisible()
  const original = await thumb.elementHandle()
  const initial = (await thumb.boundingBox())!
  expect(initial.x + initial.width).toBeGreaterThan(textBox.x + width)
  expect(initial.x + initial.width).toBeLessThanOrEqual(track.x + track.width)
  expect(await inText()).toBe(0)

  // Crossing from the expanding card into the text keeps the same element
  // on the card edge. Only its position along the track advances.
  await wheel(350)
  await expect.poll(inText).toBeGreaterThan(0)
  await expect.poll(async () => (await thumb.boundingBox())!.y).toBeGreaterThan(initial.y)
  const box = (await thumb.boundingBox())!
  expect(box.x).toBe(initial.x)
  expect(box.height).toBeCloseTo(initial.height, 0)
  expect(await original.isVisible()).toBe(true)
  const before = await inText()
  const x = box.x + box.width / 2
  await page.mouse.move(x, box.y + 5)
  await page.mouse.down()
  await page.clock.runFor(550)
  expect(await original.isVisible()).toBe(true)
  await page.mouse.move(x, box.y + 25)
  await expect.poll(inText).toBeGreaterThan(before)

  // A single drag crosses the rest of the text and all sections, then
  // returns through the same range without losing pointer capture.
  const remaining = (area: Locator) => area.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
  await page.mouse.move(x, track.y + track.height)
  await expect.poll(() => remaining(editor)).toBeLessThanOrEqual(1)
  await expect.poll(() => remaining(viewport)).toBeLessThanOrEqual(1)
  await scrollAndPaint(viewport, () => page.mouse.move(x, track.y), 32)
  await page.mouse.up()
  await expect.poll(cardOffset).toBe(0)
  expect(await inText()).toBe(0)
  await page.clock.runFor(450)
  expect(await original.isVisible()).toBe(true)
  await page.clock.runFor(50)
  await expect(thumb).toHaveCount(0)
  expect(await editor.evaluate(el => el.clientWidth)).toBe(width)

  // A shortcut from mid-document skips only the unread distance. The
  // thumb gets longer without jumping back towards the top.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await editor.hover()
  await wheel(950)
  await expect(thumb).toBeVisible()
  const reading = (await thumb.boundingBox())!
  const read = await inText()
  expect(read).toBeGreaterThan(0)
  await card.getByRole('tab', { name: 'Main', exact: true }).hover()
  await wheel(40)
  await expect.poll(async () => (await thumb.boundingBox())!.height).toBeGreaterThan(reading.height)
  const shortcut = (await thumb.boundingBox())!
  expect(shortcut.x).toBe(initial.x)
  expect(shortcut.y).toBeGreaterThan(reading.y)
  expect(await inText()).toBe(read)
  await page.mouse.move(x, shortcut.y + 5)
  await wheel(-4000)
  await expect.poll(cardOffset).toBe(0)
  expect(await inText()).toBe(0)
  await page.clock.resume()
})

// Sample in the page so polling cannot miss intermediate frames. Wait for
// the input itself even when the card should stay still.
async function cardTabPositions(card: Locator, event: 'wheel' | 'click', act: () => Promise<void>) {
  const motion = await card.evaluateHandle((root, event) => {
    const tabs = root.querySelector('[role=tablist]')!
    const trace = { positions: [] as number[], settled: false }
    function sample() {
      const { positions } = trace
      positions.push(tabs.getBoundingClientRect().top)
      if (positions.length >= 4 && positions.at(-1) === positions.at(-3)) trace.settled = true
      else requestAnimationFrame(sample)
    }
    root.addEventListener(event, () => requestAnimationFrame(sample), { once: true, capture: true })
    return trace
  }, event)
  await act()
  await expect.poll(() => motion.evaluate(trace => trace.settled)).toBe(true)
  const { positions } = await motion.jsonValue()
  await motion.dispose()
  return positions
}

test('clicking the active card tab smoothly reveals the start of a long panel without toggling it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { card, main } = await cardWithDescription(page, { paragraphs: 75 })
  const editor = main.locator('[data-description-text]')
  await expect(editor.locator(':scope > p')).toHaveCount(75)
  const tab = card.getByRole('tab', { name: 'Main', exact: true })
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  const sections = card.getByRole('tabpanel').locator('[data-layout-section]')
  await expect(sections.first()).not.toBeInViewport()
  const top = (await card.locator('[data-card-scroll]').boundingBox())!.y
  const tabs = card.getByRole('tablist')
  const start = (await tabs.boundingBox())!.y
  const click = () => cardTabPositions(card, 'click', () => tab.click())
  const positions = await click()
  const pinned = (await tabs.boundingBox())!
  expect(positions.some(y => y < start && y > pinned.y)).toBe(true)
  expect(Math.abs(pinned.y - top)).toBeLessThanOrEqual(6)
  await expect(sections.first()).toBeInViewport({ ratio: 1 })
  expect((await sections.first().boundingBox())!.y).toBeGreaterThanOrEqual(pinned.y + pinned.height)
  await expect(sections.last()).not.toBeInViewport()
  expect(await editor.evaluate(el => el.scrollTop)).toBe(0)
  expect((await click()).every(y => y === pinned.y)).toBe(true)
  await expect(tab).toHaveAttribute('aria-selected', 'true')
  await expect(sections.first()).toBeInViewport({ ratio: 1 })

  // Switch after scrolling past the first section, not just at the pinning point.
  await page.mouse.wheel(0, 320)
  await expect(sections.first()).not.toBeInViewport()
  expect((await tabs.boundingBox())!.y).toBe(pinned.y)

  // Keep the strip fixed on a shorter tab, with unused space below its last row.
  const details = card.getByRole('tab', { name: 'Details', exact: true })
  const switched = await cardTabPositions(card, 'click', () => details.click())
  expect(switched.every(y => y === pinned.y)).toBe(true)
  const panel = card.getByRole('tabpanel', { name: 'Details' })
  await expect(panel).toBeInViewport({ ratio: 1 })
  const box = (await panel.boundingBox())!
  expect(box.y + box.height).toBeLessThan((await card.locator('[data-card-block=comments]').boundingBox())!.y - 50)
  await page.mouse.wheel(0, -1800)
  await expect.poll(async () => (await tabs.boundingBox())!.y).toBe(start)
})

test('switching card tabs reveals the entire short panel above the discussion', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const { card, main } = await cardWithDescription(page, { paragraphs: 75 })
  const editor = main.locator('[data-description-text]')
  await expect(editor.locator(':scope > p')).toHaveCount(75)
  const details = card.getByRole('tab', { name: 'Details', exact: true })
  await expect(details).toHaveAttribute('aria-selected', 'false')
  const start = (await card.getByRole('tablist').boundingBox())!.y
  const positions = await cardTabPositions(card, 'click', () => details.click())
  await expect(details).toHaveAttribute('aria-selected', 'true')
  const panel = card.getByRole('tabpanel')
  await expect(panel.locator('[data-layout-section]')).toHaveCount(3)
  await expect(panel).toBeInViewport({ ratio: 1 })
  const end = (await card.getByRole('tablist').boundingBox())!.y
  expect(positions.some(y => y < start && y > end)).toBe(true)
  expect(end).toBeGreaterThan((await card.locator('[data-card-scroll]').boundingBox())!.y + 6)
  expect(await editor.evaluate(el => el.scrollTop)).toBe(0)
})

test('card history reveals late entries with long descriptions folded independently', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const before = 'Previous ' + 'a'.repeat(700)
  const after = 'Revised ' + 'b'.repeat(700)
  const doc = (text: string) => ({ schemaVersion: 1, doc: {
    type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  } })
  let load!: () => void
  const ready = new Promise<void>(resolve => { load = resolve })
  await page.route('**/api/web/records/Order/' + id + '/history*', async route => {
    await ready
    return route.fulfill({ json: { items: [2, 1].map(eventId => ({
      eventId, at: '2026-03-20T08:30:00Z', action: 'update',
      before: { name: 'Initial', description: doc(before) }, after: { name: 'First', description: doc(after) },
    })) } })
  })
  const { card, main } = await cardWithDescription(page, { paragraphs: 75 })
  await expect(main.locator('[data-description-text] > p')).toHaveCount(75)
  const tab = card.getByRole('tab', { name: 'History', exact: true })
  await cardTabPositions(card, 'click', () => tab.click())
  const panel = card.getByRole('tabpanel', { name: 'History' })
  load()
  const entries = panel.getByRole('listitem')
  await expect(entries).toHaveCount(2)
  await expect(panel).toBeInViewport({ ratio: 1 })
  await expect(panel.getByRole('button', { name: 'Description', expanded: false })).toHaveCount(2)
  await expect(panel).not.toContainText(before)
  const entry = entries.first()
  const description = entry.getByRole('button', { name: 'Description' })
  await description.click()
  await expect(entry).toContainText(before + ' → ' + after)
  await expect(entry.getByRole('button', { name: 'Subject', expanded: false })).toBeVisible()
  await expect(entries.last()).not.toContainText(after)
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await description.click()
  await expect(entry).not.toContainText(after)
  await expect(entries.last()).toBeInViewport({ ratio: 1 })
})

test('long card description scrolls from fields through text to sticky tabs and skips text from tabs', async ({ page }) => {
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setViewportSize({ width: 1440, height: 900 })
  const { card, main } = await cardWithDescription(page, { paragraphs: 75 })
  const area = main.locator('[data-card-description]')
  await expect(area.getByRole('textbox').locator(':scope > p')).toHaveCount(75)
  await expect(card.getByRole('textbox', { name: 'Record comment' })).toBeVisible()
  await expect(card.getByRole('tab', { name: 'Main', exact: true })).toBeInViewport()
  await expect(card.locator('[data-layout-section="1"]')).toBeAttached()
  await page.evaluate(() => document.fonts.ready)

  // Measure the text relative to the editor so that moving the whole block
  // cannot masquerade as reading the text inside it.
  const measure = () => card.evaluate(root => {
    const box = (selector: string) => root.querySelector(selector)!.getBoundingClientRect()
    const area = box('[data-card-description]')
    const first = box('[data-card-description] [role=textbox] > p:first-of-type')
    const last = box('[data-card-description] [role=textbox] > p:last-of-type')
    const tabs = box('[role=tablist]')
    return {
      top: box('[data-card-body]').top, field: box('[data-card-block=main] [data-placement=name]').top,
      editor: area.top, height: area.height, first: first.top - area.top, last: last.bottom - area.bottom,
      textScroll: root.querySelector('[data-description-text]')!.scrollTop,
      tags: box('[data-card-tags]').top, tabs: tabs.top, tabsBottom: tabs.bottom, chat: box('[data-card-block=comments]').top,
      section: box('[data-layout-section="1"]').top,
    }
  })
  const start = await measure()
  const fixed = { tags: start.tags, tabs: start.tabs, chat: start.chat }
  const step = Math.floor((start.editor - start.top) / 2)
  expect(start.height).toBeGreaterThan(200)
  expect(start.last).toBeGreaterThan(start.height)
  expect(start.tabs).toBeGreaterThan(start.tags)
  expect(start.chat - start.tabsBottom).toBeGreaterThanOrEqual(0)
  expect(start.chat - start.tabsBottom).toBeLessThanOrEqual(12)

  // The checklist moves out from under a stationary pointer. The editor
  // grows upwards first, leaving its first paragraph at the beginning.
  const entry = (await main.getByPlaceholder('Add an item').boundingBox())!
  const point = { x: entry.x + entry.width / 2, y: entry.y + entry.height / 2 }
  await page.mouse.move(point.x, point.y)
  await page.mouse.wheel(0, step)
  await expect.poll(async () => (await measure()).height).toBeGreaterThan(start.height)
  const growing = await measure()
  expect(growing.field).toBeLessThan(start.field)
  expect(growing).toMatchObject({ ...fixed, first: start.first })
  expect(await area.evaluate((el, point) => el.contains(document.elementFromPoint(point.x, point.y)), point)).toBe(true)

  await page.mouse.wheel(0, step * 3)
  await expect.poll(async () => (await measure()).first).toBeLessThan(0)
  const reading = await measure()
  expect(reading).toMatchObject(fixed)
  expect(reading.height).toBeGreaterThan(growing.height)
  expect(reading.editor).toBeLessThanOrEqual(start.top + 6)
  await page.mouse.wheel(0, Math.floor(reading.last / 2))
  await expect.poll(async () => (await measure()).last).toBeLessThan(reading.last)
  const middle = await measure()
  expect(middle).toMatchObject({ ...fixed, height: reading.height })
  expect(middle.last).toBeGreaterThan(0)

  const comment = card.getByRole('textbox', { name: 'Record comment' })
  await comment.click()
  await expect.poll(async () => (await measure()).chat).toBeLessThan(start.chat)
  const writing = await measure()
  expect(writing.first).toBe(middle.first)
  expect(writing.height).toBe(middle.height - (middle.chat - writing.chat))
  await comment.blur()
  await expect.poll(measure).toEqual(middle)
  await page.mouse.move(point.x, point.y)

  // Crossing the end of the document moves the entire main block. Reverse
  // the wheel to return it before scrolling the text back to the start.
  await page.mouse.wheel(0, Math.ceil(middle.last + step * 2))
  await expect.poll(async () => (await measure()).tabs).toBeLessThan(start.tabs)
  const sections = await measure()
  expect(sections.last).toBeLessThanOrEqual(0)
  expect(sections.chat).toBe(start.chat)
  await page.mouse.wheel(0, -step)
  await expect.poll(async () => (await measure()).tabs).toBeGreaterThan(sections.tabs)
  expect((await measure()).first).toBe(sections.first)
  await page.mouse.wheel(0, -step * 3)
  await expect.poll(async () => (await measure()).first).toBeGreaterThan(sections.first)
  const returning = await measure()
  expect(returning).toMatchObject({ ...fixed, height: reading.height })
  expect(returning.first).toBeLessThan(0)
  await page.mouse.wheel(0, -Math.ceil(start.first - returning.first + start.editor - start.top + step))
  await expect.poll(measure).toEqual(start)

  const wheel = (delta: number) => cardTabPositions(card, 'wheel', () => page.mouse.wheel(0, delta))
  await area.hover()
  await wheel(-start.height)
  expect(await measure()).toEqual(start)

  await page.setViewportSize({ width: 1440, height: 770 })
  await expect.poll(async () => (await measure()).height).toBe(start.height - 130)
  await page.setViewportSize({ width: 1440, height: 900 })
  await expect.poll(measure).toEqual(start)

  // One small tick over the tabs reveals the sections without reading the text.
  const unread = { first: start.first, textScroll: start.textScroll, chat: start.chat }
  const skip = async (reduced: boolean) => {
    await page.emulateMedia({ reducedMotion: reduced ? 'reduce' : 'no-preference' })
    await card.getByRole('tab', { name: 'Main', exact: true }).hover()
    const positions = await wheel(40)
    const skipped = await measure()
    expect(start.tabs - skipped.tabs).toBeGreaterThanOrEqual(180)
    expect(start.tabs - skipped.tabs).toBeLessThanOrEqual(210)
    expect(positions.some(y => y < start.tabs && y > skipped.tabs)).toBe(!reduced)
    expect(skipped).toMatchObject(unread)
    expect(Math.abs(skipped.editor - start.top)).toBeLessThanOrEqual(1)
    expect(skipped.height).toBeLessThan(start.height)
    return skipped
  }
  const skipped = await skip(false)
  await wheel(80)
  const shrinking = await measure()
  expect(shrinking).toMatchObject({ ...unread, editor: skipped.editor, height: skipped.height - 80 })

  // Even with the pointer back over the editor, reversing near the start
  // restores the whole card and releases the shortcut.
  await page.mouse.move(point.x, shrinking.editor + shrinking.height / 2)
  await wheel(-40)
  expect(await measure()).toMatchObject({ ...unread, editor: skipped.editor, height: skipped.height - 40 })
  await wheel(-40)
  expect(await measure()).toEqual(start)

  // Two quick ticks still deliver the initial reveal plus the second tick.
  await card.getByRole('tab', { name: 'Main', exact: true }).hover()
  await page.mouse.wheel(0, 40)
  await page.mouse.wheel(0, 40)
  await expect.poll(async () => (await measure()).tabs).toBe(skipped.tabs - 40)
  await wheel(-80)
  expect(await measure()).toEqual(start)

  const reduced = await skip(true)
  await wheel(await area.evaluate(el => el.clientHeight - 150))
  const compact = await measure()
  expect(await area.evaluate(el => el.clientHeight)).toBe(150)
  expect(compact).toMatchObject({ ...unread, editor: reduced.editor })
  await wheel(40)
  expect(await measure()).toMatchObject({ ...unread, editor: compact.editor - 40, height: compact.height })

  // After reaching the minimum the whole main block leaves and tabs stick.
  await page.mouse.wheel(0, Math.ceil(start.tabs - start.top))
  await expect.poll(async () => (await measure()).tabs).toBeLessThanOrEqual(start.top + 6)
  const pinned = await measure()
  await page.mouse.wheel(0, step)
  await expect.poll(async () => (await measure()).section).toBeLessThan(pinned.section)
  expect(await measure()).toMatchObject({ ...unread, tabs: pinned.tabs, height: compact.height })
  await page.mouse.wheel(0, -3000)
  await expect.poll(measure).toEqual(start)
  expect(errors).toEqual([])
})
