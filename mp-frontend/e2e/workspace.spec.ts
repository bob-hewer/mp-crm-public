import { routeLive, unavailableSnapshots, type LiveStream } from './live-route'
import { expectEntrySubmit } from './workspace-fixture'
import { expect, test } from './iam'
import { expectDanger, expectNonDestructive, resolvedColor } from './danger'
import { expectBoardFit } from './board-layout'
import { openUserMenu } from './user-menu'
import type { Locator, Page } from '@playwright/test'
import {
  actions, columnWorkspace, expectColumns, fields, id, orderCardModes, schema, scrollAndPaint, steps, setupWorkspace, workspaceRoutes,
} from './workspace-fixture'

const currentOrder = setupWorkspace()

const twoColumnViewport = { width: 1800, height: 950 }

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

test('settings and administration keep a single workspace inset when switching pages and tabs', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 900 })
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision: 'a'.repeat(64), relationTargets: [], fieldTypes: [{ key: 'short_text', instanceOpen: true }], objects: [],
  } }))
  await page.route('**/api/web/admin/api-keys**', route => route.fulfill({ json: { items: [], more: false } }))
  await page.route('**/api/web/admin/storage/*', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/audit?*', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/web/admin/jobs/*', route => route.fulfill({ json: [] }))
  await page.route('**/api/web/admin/configuration/history?*', route => route.fulfill({ json: [] }))
  const area = page.getByTestId('work-area')
  const navigate = (name: string) => page.locator('[data-shell=menu]').getByRole('button', { name, exact: true }).click()
  async function expectStart(content: Locator, tab?: string) {
    await expect(content).toBeVisible()
    const host = tab ? area.getByRole('tabpanel', { name: tab, exact: true }) : area
    const origin = (await host.boundingBox())!
    expect.soft(await content.boundingBox(), tab).toMatchObject({ x: origin.x + 10, y: origin.y + 5 })
  }

  await page.goto('/crm/profile')
  await expectStart(area.getByRole('group', { name: 'Avatar' }))
  await navigate('Interface and region')
  await expectStart(area.getByRole('heading', { name: 'Appearance', exact: true }))
  await navigate('Objects')
  await expectStart(area.locator('header').filter({ hasText: 'New object' }))
  await navigate('Integrations')
  await expectStart(area.locator('header').filter({ has: page.getByRole('button', { name: 'New integration' }) }), 'API')
  await area.getByRole('tab', { name: 'Storage', exact: true }).click()
  await expectStart(area.getByRole('region', { name: 'Catalog' }), 'Storage')
  await navigate('Data transfer')
  await expectStart(area.getByText(/^Choose a configuration JSON/), 'Import')
  await area.getByRole('tab', { name: 'Export', exact: true }).click()
  await expectStart(area.locator('[data-field-type]').filter({ has: page.getByRole('combobox', { name: 'Transfer mode' }) }), 'Export')
  await expect(area.getByText(/^Choose up to 200 definitions and 200 records/)).toBeVisible()
  await area.getByRole('tab', { name: 'Operation history' }).click()
  await expectStart(area.getByRole('table', { name: 'Operation history' }), 'Operation history')
  await navigate('System')
  await expectStart(area.getByRole('button', { name: 'Storage connections' }), 'Storage')
  await area.getByRole('tab', { name: 'Audit log' }).click()
  await expectStart(area.locator('form'), 'Audit log')
  await area.getByRole('tab', { name: 'Background jobs' }).click()
  await expectStart(area.getByRole('tablist', { name: 'Background jobs' }), 'Background jobs')
  await page.setViewportSize({ width: 360, height: 760 })
  await expect(area.getByRole('button', { name: 'Update one record' })).toBeInViewport({ ratio: 1 })
  await area.getByRole('tab', { name: 'Audit log' }).click()
  await expect(area.getByRole('button', { name: 'Apply', exact: true })).toBeInViewport({ ratio: 1 })
})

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
  expect(await page.locator('[data-crm-highlight]').count()).toBe(0)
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

test('an order explains open subtasks before completing or cancelling and lets the user retry', async ({ page, iam }) => {
  iam.preferences = { locale: 'ru' }
  await page.goto('/crm/Order/record/' + id)
  const strip = page.getByRole('region', { name: 'Стадии' })
  await strip.getByRole('button', { name: 'work', exact: true }).click()
  await expect(strip.locator('[aria-current=step]')).toHaveText('work')
  const path = '**/api/web/records/Order/' + id
  const previews: string[] = []
  const writes: string[] = []
  await page.route(path + '/transition-preview', route => {
    previews.push(route.request().postDataJSON().to)
    return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [{ object: 'Task', code: 'task_open_subtasks' }] } })
  }, { times: 2 })
  await page.route(path + '/transition', route => {
    writes.push(route.request().postDataJSON().to)
    return route.fallback()
  })
  const alert = page.getByRole('alert')
  for (const name of ['Завершить', 'Отмена']) {
    const command = strip.getByRole('button', { name, exact: true })
    expect(await command.evaluate(button => {
      const radius = parseFloat(getComputedStyle(button).borderTopLeftRadius)
      return radius > 0 && radius < button.clientHeight / 2
    })).toBe(true)
    await command.click()
    await expect(alert).toHaveText('Есть незакрытые подзадачи.')
    await expect(alert).toHaveAttribute('data-slot', 'alert')
    await expect(alert).toHaveAttribute('data-tone', 'error')
    await expect(strip.locator('[aria-current=step]')).toHaveText('work')
    await alert.getByRole('button', { name: 'Скрыть сообщение' }).click()
  }
  expect(previews).toEqual(['won', 'lost'])
  expect(writes).toEqual([])
  await strip.getByRole('button', { name: 'Завершить', exact: true }).click()
  await expect(strip.getByRole('status')).toHaveText('won')
  await expect(alert).toHaveCount(0)
  expect(writes).toEqual(['won'])
})

test('moving commands into the card menu leaves the list menu and existing widget independent', async ({ page }) => {
  const group = { title: '', style: 'linear', labelWidth: 160, width: 'full' }
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema, layout: { revision: 'r', version: 2, fields: ['stage'], content: [{
      title: 'Main', groups: [
        { ...group, widget: 'fields', rows: [['stage']] },
        { ...group, widget: 'recordActions', rows: [] },
      ],
    }] },
  } }))
  const label = 'Confirm shipment and notify the customer'
  const action = { key: 'ship', object: 'Order', version: 1, scope: 'record', label, placements: ['button'] }
  await page.route('**/api/web/actions', route => route.fulfill({ json: { items: [action] } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const header = card.locator('[data-card-canvas] > header')
  const command = header.getByRole('button', { name: label })
  const widget = card.locator('[data-widget=recordActions]')
  await expect(widget.getByRole('button', { name: label })).toHaveCount(1)
  await expect(widget.getByRole('button', { name: label })).toBeVisible()
  await expect(command).toBeVisible()
  const row = page.getByRole('button', { name: 'Record actions · First' })
  await row.click()
  await expect(page.getByRole('menuitem', { name: label })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Favorite' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await command.focus()
  await page.setViewportSize({ width: 420, height: 800 })
  const more = header.getByRole('button', { name: 'Record actions' })
  await expect(command).toBeHidden()
  await expect(more).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(page.getByRole('menuitem', { name: label })).toBeFocused()
  await expectDanger(page.getByRole('menuitem', { name: 'Delete' }))
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  await expect(widget.getByRole('button', { name: label })).toHaveCount(1)
  await page.setViewportSize({ width: 1300, height: 800 })
  await expect(command).toBeVisible()
  await more.click()
  await expect(page.getByRole('menuitem', { name: label })).toHaveCount(0)
  await expectDanger(page.getByRole('menuitem', { name: 'Delete' }))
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
    await expectDanger(remove)
    await expect(remove.locator('svg.tabler-icon-trash')).toBeVisible()
    await remove.click()
    const confirmation = page.getByRole('alertdialog', { name: operation === 'delete' ? 'Move to trash' : 'Archive' })
    await expect(confirmation).toContainText('Note × 2')
    await expectDanger(confirmation.getByRole('button', { name: 'Confirm' }), 'background-color')
    await expectNonDestructive(confirmation.getByRole('button', { name: 'Cancel' }))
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
    workspace: { formatVersion: 1, revision: 1, values: {} },
    personal: { revision: 1, values: { cardExpanded: true } }, canManage: true,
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
    if (route.request().method() === 'GET') return route.fulfill({ json: { canComment: true, canAttach: true, items } })
    const message = { ...route.request().postDataJSON(), version: 1, createdAt: '2026-03-20T08:30:00Z' }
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
  // EntryFrame shrinks back from the multiline draft after the post.
  await expect.poll(() => form.evaluate(node => node.getAnimations({ subtree: true }).length)).toBe(0)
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
  await routeLive(page, ws => {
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
  await orderCardModes(page, { createCard: 'panel' })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const panel = page.locator('[data-record-panel]')
  await panel.getByRole('textbox', { name: 'Subject' }).fill('Second')
  await expect(panel).toHaveCSS('transform', 'none')
  const motion = await observeCardMotion(page)
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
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
  await routeLive(page, socket => {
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
  await expect(page.getByRole('alertdialog', { name: 'Leave without saving changes?' })).toHaveCount(0)
  await next.click()
  await expect(title).toHaveValue('Second')
  await expect(layoutActions(page)).toBeVisible()
  await addSummarySection(page)
  await first.getByRole('link', { name: 'First' }).click()
  await expect(title).toHaveValue('First')
  await expect(page.getByRole('alertdialog', { name: 'Leave without saving changes?' })).toHaveCount(0)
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
  // The sliding panel can move the field away from a stationary pointer.
  await expect(page.locator('[data-record-panel]')).toHaveCSS('transform', 'none')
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
  const highlighted = page.locator('[data-card-timing] [data-crm-highlight]')
  expect(await highlighted.count()).toBe(0)
  row.values.arrival = '2026-03-11'
  row.version++
  refresh()
  await expect(highlighted).toContainText('03/11/2026')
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
  await routeLive(page, socket => {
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
  const filters = (await page.locator('[data-shell=filters]').boundingBox())!
  expect(bounds.y).toBe(filters.y + filters.height + 5)
  for (const side of ['left', 'right']) {
    await expect(frame).toHaveCSS('border-top-' + side + '-radius', '10px')
    await expect(frame).toHaveCSS('border-bottom-' + side + '-radius', '10px')
  }
  expect(await frame.evaluate(el => getComputedStyle(el, '::after').borderWidth)).toBe('1px')
  await expect(page.locator('[data-shell=views]')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(area.locator('.shell-inset')).toHaveCSS('background-color',
    await frame.locator('table').evaluate(node => getComputedStyle(node).backgroundColor))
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
  const card = page.getByRole('dialog', { name: 'Record' })
  await expect(card.locator('[data-card-canvas]')).toHaveCSS('width', '720px')
  await expect(card.getByText('Record information', { exact: true })).toBeVisible()
  await expect(card.getByText('Stage', { exact: true })).toBeVisible()
  await expect(card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })).toBeVisible()
  await expect(card.locator('[data-placement=name]')).toHaveCount(1)
  await expect(card.locator('[data-widget] [data-placement=name]')).toHaveCount(0)
  await expect(card.getByText('Legacy caption')).toHaveCount(0)
})

test('one direct opening policy covers table rows, new records, search and direct URLs', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await orderCardModes(page, { openCard: 'dialog', createCard: 'panel' })
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 1, values: { 'recordOpening.Order': {
      table: { view: 'expanded', create: 'dialog' }, search: { view: 'panel' }, direct: { view: 'dialog' },
    } } },
    personal: { revision: 0, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/search', route => route.fulfill({ json: {
    items: [{ object: 'Order', row: { id, version: 1, values: { name: 'Second' } } }], totals: { records: 1, tasks: 0 },
  } }))
  await page.goto('/crm/Order')
  await page.getByRole('table').getByRole('link', { name: 'First', exact: true }).click()
  const panel = page.getByRole('region', { name: 'Record' })
  const dialog = page.getByRole('dialog', { name: 'Record' })
  await expect(dialog.locator('[data-card-title]').getByRole('textbox')).toHaveValue('First')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await page.getByRole('button', { name: 'New record' }).click()
  await panel.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' }).fill('Second')
  await panel.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Second')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await page.getByRole('combobox', { name: 'Global search' }).fill('Second')
  await page.getByRole('option', { name: /Show all/ }).click()
  await page.getByRole('table', { name: 'Records' }).getByRole('link', { name: 'Second', exact: true }).click()
  await expect(dialog.locator('[data-card-title]').getByRole('textbox')).toHaveValue('Second')
  await page.goto('about:blank')
  await page.goto('/crm/Order/record/' + id)
  await expect(dialog.getByRole('button', { name: 'User menu' })).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await editLayout(page)
  await page.getByRole('row', { name: /Second/ }).getByRole('link', { name: 'Second', exact: true }).click()
  await expect(dialog.locator('[data-layout-actions]')).toHaveCount(0)
  await expect(layoutActions(page)).toBeVisible()
  await dialog.getByRole('button', { name: 'Main block' }).click()
  await page.getByRole('menuitem', { name: 'Visible fields' }).click()
  await expect(page.getByRole('textbox', { name: 'Find a field' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Escape')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(page.getByRole('row', { name: /Second/ })).toBeVisible()
  await finishLayout(page, 'Cancel')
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

// The form sends a draft patch and the final save in one action. A failed
// final validation must leave the accepted patch available after a reload.
async function rejectOrderSave(page: Page, card: Locator, revision: number) {
  const path = '**/api/web/records/Order/drafts/' + id + '/save'
  await page.route(path, route => route.fulfill({ status: 400,
    json: { error: 'invalid_record', issues: [{ field: 'stage', code: 'required' }] },
  }), { times: 1 })
  const save = page.waitForResponse(path)
  await card.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await save).request().postDataJSON()).toEqual({ revision })
  await expect(card.getByRole('alert').first()).toBeVisible()
  await expect(page).toHaveURL('/crm/Order/draft/' + id)
}

test('creation uses one draft across reload and switches to the saved card', async ({ page }) => {
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('dialog', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await expect(card.locator('[data-card-canvas]')).toHaveCSS('width', '640px')
  await expect(title).toHaveAttribute('placeholder', 'Subject')
  const save = card.getByRole('button', { name: 'Save', exact: true })
  await expect(card.locator('footer').getByRole('button', { name: 'Save', exact: true })).toBeVisible()
  await expect(save).toHaveCount(1)
  await expect(card.locator('header').getByRole('button', { name: /^(Save|Create record|Save draft|Discard draft|User menu)$/ })).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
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
  await rejectOrderSave(page, card, 2)
  await page.reload()
  await expect(title).toHaveValue('Second')
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  const discard = page.getByRole('alertdialog', { name: 'Delete this draft and all of its changes?' })
  await discard.getByRole('button', { name: 'Cancel' }).click()
  await expect(title).toHaveValue('Second')
  await save.click()
  await expect(page).toHaveURL('/crm/Order/record/' + id)
  await expect(card).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Record' }).locator('[data-card-title]').getByRole('textbox')).toHaveValue('Second')
})

for (const status of [404, 409]) test('closing a draft stops after a single conditional delete on ' + status, async ({ page }) => {
  const deletes: string[] = []
  await page.route('**/api/web/records/Order/drafts/' + id + '**', async route => {
    if (route.request().method() !== 'DELETE') return route.fallback()
    deletes.push(new URL(route.request().url()).search)
    await route.fulfill({ status, json: { error: status === 404 ? 'not_found' : 'conflict' } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('dialog', { name: 'Record' })
  await expect(card.locator('[data-card-title]').getByRole('textbox')).toBeVisible()
  await card.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page).toHaveURL('/crm/Order')
  await expect(card).toHaveCount(0)
  expect(deletes).toEqual(['?revision=1'])
})

test('closing a new record in layout mode still asks before discarding unsaved data', async ({ page }) => {
  await columnWorkspace(page)
  await orderCardModes(page, { createCard: 'panel' })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'New record' }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  const close = card.getByRole('button', { name: 'Close', exact: true })
  const leave = page.getByRole('alertdialog', { name: 'Delete this draft and all of its changes?' })
  await expect(title).toBeVisible()
  await editLayout(page)
  await title.fill('Unsaved subject')
  await close.click()
  await leave.getByRole('button', { name: 'Cancel' }).click()
  await expect(title).toHaveValue('Unsaved subject')
  await expect(layoutActions(page)).toBeVisible()
  await close.click()
  await leave.getByRole('button', { name: 'Discard draft' }).click()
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
    expect(route.request().postDataJSON()).toEqual({
      tag: 'design', group: 'snapshot', includeAvatar: false, includeCover: false,
    })
    return route.fulfill({ json: { totals: { records: 1, tasks: 0 },
      items: [{ object: 'Order', row: { id, version: 1, values: { name: 'First' } } }] } })
  })
  await renamed.click()
  await expect(page).toHaveURL('/crm/Order')
  const all = page.locator('[data-shell=filters]').getByRole('button', { name: 'Show all' })
  await all.click()
  await expect(page).toHaveURL('/crm/search')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Search by tag · Design department' })).toBeVisible()
  await expect(page.getByRole('table', { name: 'Records' }).getByRole('link', { name: 'First' })).toBeVisible()
  await page.goBack()
  await expect(all).toBeVisible()
  await page.goBack()
  await expect(renamed).toBeVisible()

  await peer.getByRole('button', { name: 'Add tag' }).click()
  const input = peer.getByRole('combobox')
  await expect(input).toBeFocused()
  await expect(input).toHaveCSS('animation-name', 'tag-input-in')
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
    await route.fulfill({ json: { canComment: true, canAttach: true, items: [] } })
  })
  await page.route('**/api/web/records/Order/capabilities', async route => {
    const ids: string[] = route.request().postDataJSON().ids
    if (ids.length === 1 && ids[0] === second) await grants
    await route.fulfill({ json: { revision: 'r', items: rows.filter(row => ids.includes(row.id))
      .map(({ id, version }) => ({ id, version, actions: id === third ? ['read'] : actions })) } })
  })
  await routeLive(page, socket => {
    let count = 0
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      const items = rows.filter(row => !body.id || row.id === body.id)
      const send = () => socket.send(JSON.stringify({ type: count ? 'update' : 'ready', selection: ++count, cursor: count,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
      if (body.id === second) sendSnapshot = () => {
        rows[1].version++
        send()
      }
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
      for (const selector of ['[data-card-title] textarea', '[data-card-tags] .tag-frame', 'header button[aria-label="Record actions"]',
        '[data-card-block=comments] form']) {
        if (!panel?.querySelector(selector)?.getClientRects().length) missing.add(selector)
      }
      if (!panel?.querySelector('[data-placement=stage]')?.textContent?.includes('*')) missing.add('required')
      if (!watch.done) requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
    return watch
  })
  // The table already cached grants for version 1. A newer snapshot
  // must wait for its own grants before replacing the current card.
  const pending = page.waitForRequest(request => request.url().endsWith('/capabilities') &&
    request.postDataJSON().ids.join() === second)
  if (source === 'table') await page.getByRole('table').getByRole('link', { name: 'Second', exact: true }).click()
  else await next.click()
  await expect.poll(() => !!sendSnapshot).toBe(true)
  await expect(title).toHaveValue('First')
  expect(await title.evaluate(node => !!node.closest('[inert]'))).toBe(true)
  sendSnapshot()
  await pending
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
  const checks: string[][] = []
  page.on('request', request => {
    if (request.url().endsWith('/Order/capabilities')) checks.push(request.postDataJSON().ids)
  })
  await page.goto('/crm/Order')
  await page.getByRole('button', { name: 'Record actions · First' }).click()
  await expect(page.getByRole('menuitem', { name: 'Move to trash', exact: true })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('link', { name: 'First', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record' })
  const title = card.locator('[data-card-title]').getByRole('textbox', { name: 'Subject' })
  await expect(title).toBeEditable()
  expect(checks).toEqual([[id]])
  await title.fill('Updated')
  await title.press('Enter')
  await expect.poll(() => checks).toEqual([[id], [id]])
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
  await routeLive(page, socket => {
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
    const current = mutations.length < 2 ? created : root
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
  expect(mutations).toEqual(['preview', 'apply'])
  await expect(timing.getByRole('checkbox', { name: 'Complete task' })).not.toBeChecked()
  await timing.getByRole('checkbox', { name: 'Complete task' }).click()
  const reopen = timing.getByRole('checkbox', { name: 'Reopen task' })
  await expect(reopen).toBeChecked()
  await expect(reopen).toBeEnabled()
  expect(mutations).toEqual(['preview', 'apply', 'preview', 'apply'])
  expect(root.version).toBe(5)
  await page.route('**/api/web/tasks/apply', route => {
    expect(route.request().postDataJSON()).toEqual({ changes: [{ id: root.id, version: root.version, values: { status: 'open' } }] })
    return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [
      { object: 'Task', id: root.id, field: 'status', code: 'task_pipeline_reopen', severity: 'error' },
    ] } })
  })
  await reopen.click()
  await expect(page.getByRole('alert')).toHaveText('No pipeline transition is available to reopen this task.')
  await expect(reopen).toBeChecked()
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
  const remove = page.getByRole('menuitem', { name: 'Remove tab' })
  await expectDanger(remove)
  await remove.click()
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
  const fieldMenu = page.locator('[data-layout-tools=field]')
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
    // A previous menu finishing its exit must not take focus from this field.
    await expect(fieldMenu).toHaveCount(0)
    await expect(input).toBeFocused()
    expect(await input.evaluate(font)).toBe(size)
    expect(await field.boundingBox()).toEqual(before)
    await input.fill('Discard')
    await input.press('Escape')
    await expect(original).toBeVisible()
    const menu = field.locator('[data-layout-menu=field]')
    const surface = await resolvedColor(menu, 'var(--secondary)')
    const expectMenuFrame = () => expect(menu.locator('..')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await original.hover()
    await expect(menu).toHaveCSS('background-color', surface)
    await expectMenuFrame()
    await menu.hover()
    await expect(menu.locator('svg')).toHaveCSS('opacity', '1')
    await expect(menu).not.toHaveCSS('background-color', surface)
    await expectMenuFrame()
    const triggerBox = await menu.boundingBox()
    await menu.click()
    await expect(fieldMenu).toHaveAttribute('data-expanding-menu', 'vertical')
    expect(await menu.boundingBox()).toEqual(triggerBox)
    const rename = page.getByRole('menuitem', { name: 'Rename', exact: true })
    await rename.hover()
    await expect(menu).toHaveCSS('background-color', surface)
    await expect(menu).toHaveCSS('filter', 'opacity(0)')
    await expectMenuFrame()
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
  await expect(page.getByRole('alertdialog', { name: 'Leave without saving changes?' })).toHaveCount(0)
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
  currentOrder().values.name = ''
  await page.setViewportSize(twoColumnViewport)
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, pipelines: [{ field: 'stage', key: 'main', label: 'Sales', stages: steps, start: 'new',
      success: 'won', failure: 'lost', cancelLabel: 'Decline' }],
  } }))
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  await card.getByRole('button', { name: 'Expand' }).click()
  const preview = page.waitForResponse('**/api/web/records/Order/' + id + '/transition-preview')
  await card.getByRole('button', { name: 'review', exact: true }).click()
  expect((await preview).request().postDataJSON()).toEqual({ version: 1, modelRevision: 'r', to: 'review', values: {} })
  const dialog = page.getByRole('dialog')
  const input = dialog.locator('[data-field-usage=admin] input')
  await expect(dialog.getByRole('button', { name: 'Move' })).toBeDisabled()
  await input.fill('Blocked')
  await dialog.getByRole('button', { name: 'Move' }).click()
  await expect(dialog.locator('[data-field-help=issue]')).toBeVisible()
  await expect(card.locator('[aria-current=step]')).toHaveText('new')
  await expect(input).toBeEditable()
  await expect(input).toHaveValue('Blocked')
  await input.fill('Allowed')
  await dialog.getByRole('button', { name: 'Move' }).click()
  await expect(card.locator('[aria-current=step]')).toHaveText('review')
  await expect(card.getByRole('heading', { name: 'Allowed' })).toBeVisible()
  await card.getByRole('button', { name: 'Decline', exact: true }).click()
  await expect(card.getByRole('button', { name: 'Reopen' })).toBeVisible()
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
  await routeLive(page, ws => {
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
  await expect(page.getByRole('menuitem', { name: 'Save view' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('button', { name: 'Save as…' }).click()
  await modal.getByRole('textbox', { name: 'Filter name' }).fill('Paired')
  await modal.getByRole('button', { name: 'Save filter', exact: true }).click()
  const sidebar = modal.getByRole('region', { name: 'Smart filters' })
  await sidebar.getByRole('textbox', { name: 'Search' }).fill('pair')
  await sidebar.getByRole('button', { name: 'Paired', exact: true }).click()
  await expect(modal.getByRole('textbox', { name: 'Filter name' })).toHaveValue('Paired')
  await modal.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('tab', { name: 'Paired' })).toHaveCount(0)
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
    expect(req.postDataJSON()).toEqual({ name: 'Team filter', scope: 'shared', smartFilter: true, filter: { field: 'name', op: 'eq', value: 'First' } })
    const saved = { ...req.postDataJSON(), version: 1, editable: true, id: '95e42062-6aa6-4f4b-88be-bb32837def94' }
    items.push(saved)
    return route.fulfill({ json: saved, status: 201 })
  })
  await page.goto('/crm/Order')
  await expect(page.getByRole('tab', { name: view.name })).toHaveAttribute('aria-selected', 'true')
  const options = page.getByRole('button', { name: 'View options' })
  await page.getByRole('tab', { name: view.name }).hover()
  await options.click()
  await expect(page.getByRole('menuitemcheckbox', { name: 'Shared' })).toHaveCount(0)
  for (const name of ['Save view', 'Update view', 'Delete view']) await expect(page.getByRole('menuitem', { name })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const modal = page.getByRole('dialog')
  await modal.getByRole('button', { name: 'New smart filter' }).click()
  await modal.getByRole('textbox', { name: 'Filter name' }).fill('Team filter')
  await modal.getByRole('combobox', { name: 'Visibility' }).click()
  await page.getByRole('option', { name: 'Shared' }).click()
  await modal.getByRole('combobox', { name: 'Value' }).fill('First')
  await modal.getByRole('button', { name: 'Save filter', exact: true }).click()
  const sidebar = modal.getByRole('region', { name: 'Smart filters' })
  await expect(sidebar.getByRole('button', { name: 'Team view', exact: true })).toHaveCount(0)
  await sidebar.getByRole('button', { name: 'Team filter', exact: true }).click()
  await expect(modal.getByRole('textbox', { name: 'Filter name' })).toBeEnabled()
  await expectDanger(modal.getByRole('button', { name: 'Delete filter · Team filter' }))
  await modal.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('tab', { name: view.name })).toHaveAttribute('aria-selected', 'true')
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
  // Changing the preview from rows to tags must leave the original drop areas under the pointer.
  expect(await source.locator('[data-placement-handle]').boundingBox()).toEqual(start)
  expect(await target.locator('[data-placement-handle]').boundingBox()).toEqual(end)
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

test('layout moves a multi-relation as tags and adds a main field without replacing or duplicating rows', async ({ page, iam }) => {
  iam.preferences = { mode: 'dark' }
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
  await expect(tags.first().getByRole('link')).toHaveCSS('color', 'oklch(0.623 0.214 259.815)')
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
  const bounds = () => form.evaluate(async node => {
    // Measure the expanded form after the editor and action buttons settle.
    await Promise.all(node.getAnimations({ subtree: true }).map(animation => animation.finished))
    const { top, bottom } = node.getBoundingClientRect()
    return { top, bottom }
  })
  await expect(editor).toBeVisible()
  await expect(page.getByRole('button', { name: 'Data 9' })).toBeVisible()
  await editor.focus()
  await expectEntrySubmit(send, false)
  const attach = form.getByRole('button', { name: 'Attach files' })
  await expect(attach).toHaveCSS('height', '32px')
  await expect(form.getByRole('button', { name: 'Formatting' })).toHaveCSS('height', '32px')
  await editor.blur()
  await expect(send).toBeHidden()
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
  await expectEntrySubmit(send, true)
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
  await expectEntrySubmit(send, true)
  await expect(attach).toBeInViewport({ ratio: 1 })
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
      canComment: true, canAttach: true, items: submitted.length ? [{ ...submitted[0], version: 1, authorId: author, createdAt: '2026-03-20T08:30:00Z' }] : [],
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

test('a saved card restarts the primary inset on each change without interrupting another input or flashing after reconnect', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'no-preference' })
  await page.route('**/api/web/records/Order/' + id + '/pipeline', route => route.fulfill({ status: 404 }))
  const row = { id, version: 1, values: { name: 'First', stage: 'new' } }
  const publish = await liveCard(page, () => row)
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const input = card.locator('[data-placement=name]').getByRole('textbox')
  const stage = card.locator('[data-placement=stage]')
  const marked = card.locator('[data-crm-highlight]')
  await expect(stage).toContainText('new')
  await expect(marked).toHaveCount(0)
  await input.fill('Local draft')
  row.values.stage = 'work'
  row.version++
  publish()
  await expect(marked).toContainText('work')
  await expect(marked).toHaveCSS('box-shadow', /inset/, { pseudo: 'before' })
  const restart = await stage.evaluateHandle(node => {
    const fade = () => node.getAnimations({ subtree: true }).find(item =>
      (item.effect as KeyframeEffect).pseudoElement === '::before')
    const first = fade()!
    first.pause()
    first.currentTime = 1200

    // Capture the first frame in the page. A Playwright round trip can outlast full opacity.
    const sample = { opacity: '', previous: '', current: '' }
    new MutationObserver((_, observer) => {
      if (!node.hasAttribute('data-crm-highlight') || !node.textContent?.includes('won')) return
      sample.opacity = getComputedStyle(node, '::before').opacity
      sample.previous = first.playState
      sample.current = fade()?.playState ?? ''
      observer.disconnect()
    }).observe(node, { attributeFilter: ['data-crm-highlight'] })
    return sample
  })
  await expect.poll(() => stage.evaluate(node => Number(getComputedStyle(node, '::before').opacity))).toBeLessThan(0.5)
  row.values.stage = 'won'
  row.version++
  publish()
  await expect(marked).toContainText('won')
  expect(await restart.jsonValue()).toEqual({ opacity: '1', previous: 'idle', current: 'running' })
  await restart.dispose()
  await expect(input).toBeFocused()
  await expect(input).toHaveValue('Local draft')
  await expect(marked).toHaveCount(0)
  row.values.stage = 'review'
  row.version++
  await unavailableSnapshots(page, 'Order', 'fixture-session-csrf')
  publish('reconnect')
  await expect(stage).toContainText('review')
  expect(await marked.count()).toBe(0)
  await expect(input).toHaveValue('Local draft')
})

test('shows live discussion viewers and sends only field focus using the open card socket', async ({ page }) => {
  const peer = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  const reported: object[] = []
  await page.route('**/api/web/records/User/' + peer + '*', route => route.fulfill({
    json: { id: peer, version: 1, values: { name: 'Alex' } },
  }))
  await routeLive(page, ws => ws.onMessage(message => {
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
  await page.route('**/api/web/records/Order/' + id + '/comments', route => route.fulfill({ json: { canComment: true, canAttach: true, items: [
    { id, version: 1, text: 'Approved', attachments: [allowed, denied], createdAt: '2026-03-20T08:30:00Z' },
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
      return route.fulfill({ json: { canComment: true, canAttach: true, items: [{ id: parent, version: 1, text: 'Original request', createdAt }] } })
    }
    return route.fulfill({ json: { canComment: true, canAttach: true, items: [{ id: user, version: 1, text: 'Recent', createdAt }], nextCursor: 'earlier+/' } })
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
  await expect(page.getByRole('group', { name: 'Filters and search' }).getByRole('button', { name: 'Search', exact: true })).toBeVisible()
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
  await routeLive(page, ws => {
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
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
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
  await page.getByRole('button', { name: 'Фильтры', exact: true }).click()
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
  await routeLive(page, ws => {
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
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
  const modal = page.getByRole('dialog', { name: 'Filter' })
  async function choose(label: string, value: string) {
    await modal.getByRole('combobox', { name: label, exact: true }).last().click()
    await page.getByRole('option', { name: value, exact: true }).click()
  }
  const firstGroup = modal.getByRole('group', { name: 'AND', exact: true })
  await expect(firstGroup.getByRole('combobox', { name: 'Field', exact: true })).toHaveCount(1)
  await expect(firstGroup.getByRole('button', { name: 'Remove group' })).toHaveCount(0)
  await expect(modal.getByRole('combobox', { name: 'Add related fields' })).toHaveCount(0)
  await expect.poll(() => firstGroup.locator('[data-field-type]').evaluateAll(fields =>
    fields.slice(-3).map(field => field.getBoundingClientRect().width))).toEqual([320, 160, 320])
  await choose('Match', 'OR')
  await expect(modal.getByRole('group', { name: 'OR' })).toBeVisible()
  const root = modal.getByRole('group', { name: 'OR', exact: true })
  await expect(modal.getByRole('button', { name: 'Group', exact: true })).toHaveCount(1)
  await root.getByRole('button', { name: 'Group', exact: true }).click()
  await expect(root.getByRole('group', { name: 'AND', exact: true })).toBeVisible()
  await expect(modal.getByRole('combobox', { name: 'Between groups' })).toHaveCount(0)
  const removeGroup = firstGroup.getByRole('button', { name: 'Remove group' })
  await expectDanger(removeGroup)
  await removeGroup.click()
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
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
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
      { name: 'ABS', result: 'decimal', arguments: [{ name: 'value', kinds: ['integer', 'decimal'], required: true, variadic: false }], executors: ['sql'] },
      { name: 'Unavailable', result: 'decimal', arguments: [], executors: ['go'] },
    ] } })
  })
  let filter: unknown
  await routeLive(page, ws => {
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
  await page.getByRole('button', { name: 'Filters', exact: true }).click()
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
  await page.getByRole('menuitem', { name: 'Math' }).hover()
  await expect(page.getByRole('menuitem', { name: 'Subject', exact: true })).toHaveCount(0)
  await expect(page.getByRole('menuitem', { name: 'ABS' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Unavailable' })).toHaveCount(0)
  await page.getByRole('menuitem', { name: 'ABS' }).click()
  await insert.click()
  await page.getByRole('menuitem', { name: 'threshold' }).click()
  await expect(rhs.locator('textarea.inputarea')).toHaveValue('ABS({threshold})')
  await fx.click()
  await expect(field).toHaveValue('threshold')
  const clear = rhs.getByRole('button', { name: 'Clear · Value' })
  await expectNonDestructive(clear)
  await clear.click()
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
  const frames = new Set<(relations?: string[] | 'reconnect') => void>()
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({
    json: { revision: 'r', items: [{ id, version: snapshot().version, actions: [...actions, 'relate'] }] },
  }))
  await routeLive(page, socket => {
    let selection = 0
    let cursor = 0
    const send = (relations?: string[] | 'reconnect') => socket.send(JSON.stringify(relations === 'reconnect' ? { type: 'unavailable' } : {
      type: cursor ? 'update' : 'ready', selection, cursor: ++cursor, relations,
      page: relations ? undefined : { items: [snapshot()], order: [id], total: 1, nextCursor: '' },
    }))
    frames.add(send)
    socket.onMessage(message => {
      if ('query' in JSON.parse(String(message))) { selection++; send() }
    })
    socket.onClose(() => frames.delete(send))
  })
  return (relations?: string[] | 'reconnect') => frames.forEach(send => send(relations))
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
  const icon = button.locator('svg:visible')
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
  expect(glyph.x + glyph.width / 2).toBeCloseTo(bounds.x + bounds.width / 2)
  expect(glyph.y + glyph.height / 2).toBeCloseTo(bounds.y + bounds.height / 2)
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
  await table.getByRole('button', { name: 'More relation actions · Bob' }).click()
  const unlink = page.getByRole('menuitem', { name: 'Unlink' })
  await expectNonDestructive(unlink)
  await unlink.click()
  await expect.poll(() => version).toBe(3)
  await expect(table.getByText('Bob-42')).toHaveCount(0)
  await expect(table.getByText('Restricted')).toBeVisible()
})

test('related table menus save personal columns independently and preview shared columns in the layout', async ({ page }) => {
  await page.route('**/api/web/records/Person/views', route => route.fulfill({ json: { items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false } }))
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
  const choices = page.locator('[data-visible-fields]')
  const visibleFields = page.getByRole('menuitem', { name: 'Visible fields' })
  async function closeChoices() {
    // Wait for focus to return to the parent before dismissing that menu.
    // A second Escape while the submenu unmounts can close the table dialog.
    await page.keyboard.press('Escape')
    await expect(choices).toBeHidden()
    await expect(visibleFields).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(visibleFields).toBeHidden()
  }
  async function hide(name: string) {
    await expect(page.getByRole('menuitem', { name: /^(Columns|Include columns from)$/ })).toHaveCount(0)
    await visibleFields.hover()
    await expect(choices.getByRole('button', { name: 'Private' })).toHaveCount(0)
    await choices.getByRole('textbox').fill(name.slice(0, 3))
    await choices.getByRole('button', { name, pressed: true }).click()
    await expect(choices.getByRole('button', { name, pressed: false })).toBeVisible()
    await closeChoices()
  }
  await expect(columns).toHaveText(['Subject', 'Stage'])
  const viewport = table.locator('..')
  await viewport.evaluate(node => { node.style.width = '155px' })
  await expect.poll(() => viewport.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true)
  for (const end of [false, true]) {
    const overflow = await viewport.evaluate((node, end) => {
      node.scrollLeft = end ? node.scrollWidth : 0
      return node.scrollHeight - node.clientHeight
    }, end)
    expect(overflow).toBe(0)
    await expect(table.getByText('No results')).toBeInViewport({ ratio: 1 })
  }
  await viewport.evaluate(node => { node.style.width = '' })
  await menu.click()
  await hide('Stage')
  await expect(columns).toHaveText(['Subject'])
  await expand.click()
  await expect(columns).toHaveText(['Subject', 'Stage'])
  await modal.getByRole('button', { name: 'Related table options' }).click()
  await hide('Subject')
  await expect(columns).toHaveText(['Stage'])
  await menu.click()
  await visibleFields.hover()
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
  await expect(related).toBeHidden()
  await expect(employer).toBeFocused()
  await closeChoices()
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
  for (const name of ['Filter', 'Sort order']) {
    await page.getByRole('menuitem', { name, exact: true }).click()
    const dialog = page.getByRole('dialog', { name, exact: true })
    await expect(dialog).toBeVisible()
    await expect(page.locator('[data-layout-tools=section]')).toBeHidden()
    await page.keyboard.press('ArrowDown')
    await page.keyboard.press('Escape')
    await expect(dialog).toBeHidden()
    await page.locator('[data-section-kind=table] [data-layout-menu=section]').click()
    await expect(page.getByRole('menuitemcheckbox', { name: 'Expanded on open' })).toBeChecked()
  }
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

test('pipeline columns stay inside the workspace while a record card changes width', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  await columnWorkspace(page)
  await orderCardModes(page, { openBoardCard: 'panel' })
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: {
    ...schema, pipelines: [{ key: '', label: 'Sales', field: 'stage', start: 'new', stages: steps }],
    fields: { ...fields, stage: { ...fields.stage, attributes: [{ ...fields.stage.attributes[0], operators: ['eq', 'isNull'] }] } },
  } }))
  await page.route('**/api/web/presentation/kanban', route => {
    const first = { id, version: 1, values: { name: 'First', stage: 'new' } }
    const columns = route.request().postDataJSON().columns.map(({ value }: { value: string }) =>
      value === 'new' ? { items: [first], total: 1 } : { items: [], total: 0 })
    return route.fulfill({ json: { scope: { objects: ['Order'], revision: 'r', acl: 1, cursor: 1 }, columns } })
  })
  await page.goto('/crm/Order')
  await page.getByRole('tab', { name: 'Sales', exact: true }).click()
  const panel = page.getByRole('tabpanel').filter({ has: page.getByRole('region', { name: 'Kanban' }) })
  await expectBoardFit(panel)
  await panel.getByRole('button', { name: 'First', exact: true }).click()
  const card = page.getByRole('region', { name: 'Record', exact: true })
  await expectColumns(card, 1)
  await expect(card).toHaveCSS('transform', 'none')
  await expectBoardFit(panel)
  await card.getByRole('button', { name: 'Expand', exact: true }).click()
  await expectColumns(card, 2)
  await expectBoardFit(panel)
})

for (const inherited of [false, true]) test('expanded related views keep the saved membership and filter in Kanban and calendar · ' +
  (inherited ? 'object defaults' : 'explicit grouping'), async ({ page }) => {
  const person = '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a'
  const other = '2a8f0d78-a4fd-4a26-8f2e-053b7066517e'
  const members = [{ id: person, name: 'Anna', canOpen: true }, { id: other, name: 'Annette', canOpen: true },
    { name: 'Restricted', canOpen: false }]
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  const defaultField = inherited ? 'stage' : 'priority'
  const views = { kanbanField: defaultField, kanbanTotalField: defaultField, kanbanTotalOperation: 'count' }
  const customer = { ...schema, object: 'Person', views, fields: {
    priority: { ...fields.stage, attributes: [{ ...fields.stage.attributes[0], key: 'priority', operators: ['eq', 'isNull'] }] },
    name: { ...fields.name, update: false },
    stage: { ...fields.stage, attributes: [{ ...fields.stage.attributes[0], operators: ['eq', 'isNull'] }] },
    day: { ...fields.name, update: false, type: 'date',
      attributes: [{ key: 'day', role: 'value', kind: 'date', sortable: true, operators: ['lt', 'gte'] }] },
  } }
  const filter = { field: 'name', op: 'ne', value: 'Hidden' }
  const settings = { people: { relationView: 'table', tables: { Person: {
    columns: ['name'], expandedColumns: ['name', 'stage'], expandedWidths: { name: 280 }, preference: person, filter,
    views: ['calendar', 'kanban', 'table'], boardFields: ['name', 'day', 'stage'], calendarFields: ['name', 'stage'],
  } } } }
  await page.route('**/api/web/workspace', route => route.fulfill({ json: {
    workspace: { formatVersion: 1, revision: 3, values: { kanbanColumnWidth: 340, 'recordViews.Person': { tabs: {
      board: { boardOrder: 'manual', ...!inherited && { groupBy: 'stage', boardTotal: { field: 'stage', op: 'count' } } },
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
  const second = { ...item, id: other, values: { ...item.values, name: 'Annette' } }
  await page.route('**/api/web/records/Person/' + person + '*', route => route.fulfill({ json: item }))
  await page.route('**/api/web/records/Person/' + other + '*', route => route.fulfill({ json: second }))
  await page.route('**/api/web/presentation/analytics', route => {
    const body = route.request().postDataJSON()
    if (body.kind === 'chart') {
      expect(body).toMatchObject({ object: 'Person', membersOf, query: { filter, search: 'Ann' },
        groupBy: ['stage'], measures: [{ field: 'stage', op: 'count' }] })
      return route.fulfill({ json: { scope, groups: [{ keys: ['new'], values: [2] }] } })
    }
    expect(body).toMatchObject({ kind: 'records', object: 'Person', membersOf, query: { filter } })
    return route.fulfill({ json: { scope, records: { items: [item, second], total: 2 } } })
  })
  await page.route('**/api/web/presentation/kanban', route => {
    const body = route.request().postDataJSON()
    expect(body).toMatchObject({ object: 'Person', groupBy: 'stage', manual: true, membersOf, query: { filter, search: 'Ann' } })
    expect(body.query.fields).toContain('day')
    const columns = body.columns.map(({ value, cursor }: { value: string; cursor?: string }) => {
      if (value !== 'new') return { items: [], total: 0 }
      if (!cursor) return { items: [item], total: 2, nextCursor: 'more' }
      expect(body.columns).toEqual([{ value: 'new', cursor: 'more' }])
      return { items: [{ ...second, values: { ...second.values, day: '2026-10-22' } }], total: 2 }
    })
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
  await expect(modal.getByText('Annette', { exact: true })).toBeVisible()
  await expect(modal.getByRole('article').filter({ hasText: 'Annette' }).locator('dd')).toHaveText(['10/22/2026'])
  const lane = modal.locator('[data-column]').first()
  await expect(lane.locator('header').getByText('2', { exact: true })).toHaveCount(2)
  await expect(lane).toHaveCSS('width', '340px')
  await expect(table).toHaveCount(0)
  await expectBoardFit(modal)
  await page.setViewportSize({ width: 400, height: 310 })
  await expectBoardFit(modal)
  await expect(modal.getByText('Anna', { exact: true })).toBeInViewport()
  // The viewport fits the dialog. Columns keep their width and scroll inside it.
  const board = modal.getByRole('region', { name: 'Kanban', exact: true })
  const lastLane = board.locator('[data-column]').last()
  await expect(lane).toHaveCSS('width', '340px')
  await expect(lastLane).not.toBeInViewport()
  await board.hover()
  await page.mouse.wheel(await board.evaluate(node => node.scrollWidth), 0)
  await expect(lastLane).toBeInViewport({ ratio: 1 })
  await expectBoardFit(modal)
  await expect(modal.getByRole('button', { name: 'Close', exact: true })).toBeInViewport()
  await page.setViewportSize({ width: 1280, height: 720 })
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
  const marked = page.locator('[data-layout-section][data-crm-highlight]')
  await page.clock.fastForward(31000)
  publish(['other'])
  await page.clock.runFor(250)
  expect(counts).toHaveLength(5)
  expect(metrics).toBe(baseline)
  expect(await marked.count()).toBe(0)
  excluded = 'Anton'
  publish(['people'])
  await expect(table.locator('tbody tr')).toHaveCount(4)
  await expect(table.locator('tfoot')).toContainText('Filled values · 4')
  await expect(marked.getByRole('table')).toHaveAccessibleName('People')
  await expect(marked).toHaveCSS('box-shadow', /inset/, { pseudo: 'before' })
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

for (const concurrent of [false, true, 'minimal', 'early', 'late', 'conflict'] as const) test(concurrent === 'early' || concurrent === 'late'
  ? 'a related table receives a minimal receipt with ' + concurrent + ' revocation'
  : concurrent === 'conflict'
  ? 'a related table reconciles a conflicting response before its socket update'
  : concurrent === 'minimal'
  ? 'a minimal receipt closes a related table cell after a lost response'
  : concurrent ? 'a related table highlights a concurrent change in the same live update as its own save'
  : 'a related table edits authorized cells in place and totals the complete saved membership', async ({ page }) => {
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
  let reads = 0
  let totals = 0
  let key: string | undefined
  const revoke = () => {
    members[0] = { name: 'Restricted', canOpen: false }
    publish()
  }
  await page.route('**/api/web/records/Person/capabilities', route => {
    expect(route.request().postDataJSON()).toEqual({ ids: [person] })
    return route.fulfill({ json: { revision: 'r', items: [{ id: person, version: row.version, actions }] } })
  })
  await page.route('**/api/web/records/Person/' + person + '*', async route => {
    if (route.request().method() === 'PATCH') {
      patches++
      expect(route.request().postDataJSON()).toEqual({ version: concurrent === 'conflict' && patches === 3 ? 8 : 7,
        values: { hours: patches === 1 ? 3 : 4 } })
      if (concurrent === 'conflict' && patches === 2) {
        row.values.hours = 12
        row.version++
        return route.fulfill({ status: 409, json: { error: 'record_version_conflict', current: row } })
      }
      if (patches === 1) return route.fulfill({ status: 400, json: { error: 'invalid_record',
        issues: [{ object: 'Person', id: person, field: 'hours', code: 'max', params: { max: 2 } }] } })
      if (concurrent === 'minimal' || concurrent === 'early' || concurrent === 'late') {
        if (patches === 2) {
          key = route.request().headers()['idempotency-key']
          row.values.hours = 4
          row.version++
          return route.abort()
        }
        expect(key).toBeTruthy()
        expect(route.request().headers()['idempotency-key']).toBe(key)
        expect(route.request().headers().prefer).toBe('return=minimal')
        if (concurrent === 'early') {
          revoke()
          await expect(input).toHaveCount(0)
        }
        return route.fulfill({ status: 204, headers: { 'Preference-Applied': 'return=minimal' } })
      }
      row.values.hours = 4
      row.version++
      cursor++
      const saved = structuredClone(row)
      await response
      return route.fulfill({ json: saved })
    }
    reads++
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
  await expect(table.locator('[data-field-help=issue]')).toHaveCount(1)
  expect(await page.getByRole('alert').count()).toBe(1)
  await input.fill('4')
  await table.getByRole('button', { name: 'Save cell' }).click()
  if (concurrent === 'conflict') {
    const dialog = page.getByRole('dialog')
    await expect(dialog).toContainText('12')
    await dialog.getByRole('button', { name: 'Replace with mine' }).click()
    acknowledge()
    await expect(input).toHaveCount(0)
    await expect(table.locator('tbody').getByText('4', { exact: true })).toBeVisible()
    expect(patches).toBe(3)
    return
  }
  if (concurrent === 'early' || concurrent === 'late') {
    await expect(page.getByText(/Changes saved/)).toBeVisible()
    if (concurrent === 'late') revoke()
    await expect(input).toHaveCount(0)
    await expect(table.getByText('Anna')).toHaveCount(0)
    await expect(page.getByText(/data has changed/i)).toHaveCount(0)
    if (concurrent === 'early') expect(reads).toBe(1)
    expect(patches).toBe(3)
    return
  }
  if (concurrent === 'minimal') {
    await expect(page.getByText(/Changes saved/)).toBeVisible()
    await expect(input).toHaveCount(0)
    await expect(table.locator('tbody').getByText('4', { exact: true })).toBeVisible()
    expect(patches).toBe(3)
    return
  }
  // The hint arrives before the PATCH response. Its refreshed projection can
  // already include another writer's change to the very same member.
  const expected = concurrent ? '5' : '4'
  try {
    await expect.poll(() => patches).toBe(2)
    if (concurrent) {
      row.values.hours = 5
      row.version++
      cursor++
    }
    publish(['people'])
    await expect(table.getByText('Boris')).toBeVisible()
    await expect(table.locator('tfoot')).toContainText('Sum · ' + expected)
  } finally {
    acknowledge()
  }
  await expect(edit).toBeVisible()
  await expect(input).toHaveCount(0)
  await expect(table.locator('tbody').getByText(expected, { exact: true })).toBeVisible()
  await expect(table.getByText('Boris')).toBeVisible()
  await expect(table.locator('tfoot')).toContainText('Sum · ' + expected)
  expect(patches).toBe(2)
  expect(totals).toBe(2)
  const section = page.locator('[data-layout-section][data-crm-highlight]')
  if (!concurrent) {
    expect(await section.count()).toBe(0)
    row.values.hours = 5
    row.version++
    cursor++
    publish(['people'])
  }
  await expect(section.getByRole('table')).toHaveAccessibleName('People')
  await expect(table.locator('tfoot')).toContainText('Sum · 5')
  await expect(section).toHaveCount(0)
  row.values.hours = 6
  row.version++
  cursor++
  await unavailableSnapshots(page, 'Order', 'fixture-session-csrf')
  publish('reconnect')
  await expect(table.locator('tfoot')).toContainText('Sum · 6')
  await expect(table.locator('tbody').getByText('6', { exact: true })).toBeVisible()
  expect(await section.count()).toBe(0)
})

test('field and section menus edit one creation setting across placements', async ({ page }) => {
  let revision = 'a'.repeat(64)
  let allowCreateRelation = false
  const saved: unknown[] = []
  const owner = () => ({ ...schema, revision, fields: { ...fields,
    people: { ...peopleField, inverseField: 'owner', createTargets: allowCreateRelation ? ['Person'] : [], allowCreateEditable: true, settings: { ...peopleField.settings, allowCreateRelation } },
  } })
  const field = { type: 'relation_many', settings: { label: 'People', allowCreateRelation, description: 'Address book' } }
  const relations = { people: { targets: ['Person'], inverseOf: 'owner' } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [
    { object: 'Order', navigation: true, label: 'Orders', actions }, { object: 'Person', navigation: false, actions },
  ] } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, revision, object: 'Person', fields: { name: fields.name,
      owner: { type: 'parent', relation: 'parent', targets: ['Order', 'Project'], multiple: false, create: true, update: true,
        attributes: [{ key: 'ownerId', role: 'id', kind: 'uuid', sortable: false },
          { key: 'ownerParentType', role: 'type', kind: 'text', sortable: false },
          { key: 'ownerName', role: 'name', kind: 'text', sortable: false }] },
    },
  } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner() }))
  await page.route('**/api/web/admin/metadata', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      revision, fieldTypes: [], relationTargets: ['Person'], objects: [{
        key: 'Order', open: true, instance: true, addRelations: true, addFields: true,
        fields: [{ key: 'people', open: true, properties: [
          { path: '/settings/allowCreateRelation', editable: true, value: allowCreateRelation },
        ] }],
      }],
    } })
    const body = route.request().postDataJSON()
    saved.push(body)
    allowCreateRelation = body.objects.Order.fields.people.settings.allowCreateRelation
    revision = 'b'.repeat(64)
    return route.fulfill({ json: { revision } })
  })
  await page.route('**/api/web/admin/configuration/export', route => route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, records: [], objects: { Order: { fields: { people: field }, relations } },
  } }))
  const base = { title: '', style: 'linear', labelWidth: 160, width: 'full', rows: [['people']] }
  await page.route('**/api/web/records/Order/layouts/compact', route => {
    expect(route.request().method()).toBe('GET')
    return route.fulfill({ json: { schema: owner(), layout: { revision, version: 1, fields: ['people'], content: [{
      title: 'Details', sections: [{ title: '', columns: 1 }, { title: 'Contacts', columns: 1 }],
      groups: [{ ...base, widget: 'fields' }, { ...base, section: 1, widget: 'relations',
        settings: { people: { relationView: 'table' } } }],
    }] } } })
  })
  await liveCard(page, () => ({ id, version: 1, values: { name: 'First', people: [] } }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: {
    revision, items: [{ id, version: 1, actions: [...actions, 'relate'] }],
  } }))
  await page.goto('/crm/Order/record/' + id)
  const cell = page.locator('[data-card-block=main] [data-placement=people]')
  const section = page.locator('[data-section-kind=table]')
  const toggle = page.getByRole('menuitemcheckbox', { name: 'Allow creation' })
  const add = page.getByRole('menuitemcheckbox', { name: 'Allow adding records' })
  await expect(section.getByRole('button', { name: 'Attach', exact: true })).toBeVisible()
  await editLayout(page)
  await cell.hover()
  await cell.locator('[data-layout-menu=field]').click()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(add).toBeChecked()
  await page.keyboard.press('Escape')
  await section.locator('[data-layout-menu=section]').click()
  await expect(toggle).toBeChecked()
  await page.keyboard.press('Escape')
  await finishLayout(page, 'Cancel')
  expect(saved).toEqual([])
  await editLayout(page)
  await section.locator('[data-layout-menu=section]').click()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await page.keyboard.press('Escape')
  await finishLayout(page)
  expect(saved).toEqual([{ revision: 'a'.repeat(64), objects: { Order: { relations, fields: {
    people: { ...field, settings: { ...field.settings, allowCreateRelation: true } },
  } } } }])
  await expect(section.getByRole('button', { name: 'Create', exact: true })).toBeVisible()
  await editLayout(page)
  await cell.hover()
  await cell.locator('[data-layout-menu=field]').click()
  await expect(toggle).toBeChecked()
})

for (const restriction of ['field', 'inverse'] as const) {
  test('a to-many table respects the ' + restriction + ' restriction on creation independently of linking', async ({ page }) => {
    const people = restriction === 'field' ? { ...peopleField, settings: { ...peopleField.settings, allowCreateRelation: false } } :
      { ...peopleField, createTargets: [] }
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
}

test('adds a to-many table and creates a linked record with the version of the open card', async ({ page, iam }) => {
  await memberCardRoutes(page)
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
  await expect(table.getByText('No results')).toBeInViewport({ ratio: 1 })
  const viewport = await table.evaluate(node => {
    const pane = node.parentElement!
    return [pane.clientHeight, pane.scrollHeight]
  })
  expect(viewport).toEqual([81, 81])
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
  expect(moreRect.height).toBe(expandRect.height)
  const plus = create.locator('svg:visible')
  const arrow = more.locator('svg:visible')
  const icon = (await arrow.boundingBox())!
  const divider = createRect.x + createRect.width
  expect(icon.x - divider).toBe(6)
  expect(moreRect.x + moreRect.width - icon.x - icon.width).toBe(8)
  expect((await plus.boundingBox())!.x - createRect.x).toBe(5)
  await expect(create).toHaveCSS('padding-inline-end', '12px')
  for (const [button, side] of [[create, 'borderStartStartRadius'], [more, 'borderStartEndRadius']] as const) {
    const radius = await button.evaluate((node, side) => parseFloat(getComputedStyle(node, '::after')[side]), side)
    expect(radius).toBeGreaterThanOrEqual(createRect.height / 2)
  }
  expect(createRect.y).toBeCloseTo(expandRect.y)
  expect(moreRect.y).toBeCloseTo(expandRect.y)
  for (const glyph of [plus, arrow]) await expect(glyph).toHaveCSS('height', '14px')
  expect(moreRect.x - divider).toBeLessThanOrEqual(1)
  // Resize the widget without changing the card's active layout.
  await section.evaluate(node => { node.style.width = '245px' })
  try {
    await expect(create).toHaveCSS('width', '28px')
    await expect(split).toHaveCSS('width', '56px')
    const start = (await split.boundingBox())!.x
    expect((await plus.boundingBox())!.x - start).toBe(8)
    expect((await arrow.boundingBox())!.x - start).toBe(34)
    await expect(table.getByText('No results')).toBeInViewport({ ratio: 1 })
  } finally {
    await section.evaluate(node => { node.style.removeProperty('width') })
  }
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

async function memberCardRoutes(page: Page, defaults = {}, object = 'Person') {
  const source = crypto.randomUUID()
  await page.route('**/api/web/records/' + object + '/layouts/*', route => route.fulfill({ status: 404 }))
  let revision = 1
  let values = {}
  await page.route('**/api/web/records/' + object + '/drafts**', route => {
    const req = route.request()
    if (req.method() === 'DELETE') return route.fulfill({ status: 204 })
    if (req.method() === 'POST') { revision = 1; values = {} }
    if (req.method() === 'PATCH') {
      expect(req.postDataJSON().revision).toBe(revision)
      revision++
      Object.assign(values, req.postDataJSON().values)
    }
    return route.fulfill({ json: { id: source, revision, values, preview: [{ id: source, object, values: defaults }] } })
  })
  return () => values
}

for (const [view, source, target] of [
  ['tags', 'panel', 'panel'], ['one', 'dialog', 'panel'], ['table', 'dialog', 'dialog'], ['table', 'panel', 'dialog'],
] as const) {
  test('opens the target from ' + view + ' in a ' + source + ' as a ' + target, async ({ page }) => {
    const person = { id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', version: 1, values: { name: 'Anna' } }
    const single = view === 'one'
    const other = target === 'dialog' ? 'panel' : 'dialog'
    const people = { ...peopleField, settings: { label: 'People', allowCreateRelation: true }, ...single && {
      type: 'relation', relation: 'one', multiple: false, attributes: [
        { key: 'personId', role: 'id', kind: 'uuid', sortable: false },
        { key: 'personName', role: 'name', kind: 'text', sortable: false },
      ],
    } }
    const owner = { ...schema, fields: { ...fields, people } }
    const values = { name: 'Source', ...single ? { personId: person.id, personName: 'Anna' } : {
      people: [{ id: person.id, name: 'Anna', canOpen: true }, { name: 'Restricted', canOpen: false }],
    } }
    const order = { id, version: 1, values, relationAccess: { people: { canOpen: true } } }
    await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
      { object: 'Order', navigation: true, actions, openCard: source, openRelatedCard: other },
      { object: 'Person', navigation: false, actions: ['read'], openCard: other, openRelatedCard: target },
    ] } }))
    await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
    const group = { title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['stage']] }
    const sections = Array.from({ length: 11 }, (_, i) => ({ title: 'Section ' + i, columns: 1 }))
    await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
      schema: owner, layout: { revision: 'r', version: 1, fields: ['stage', 'people'], content: [{
        title: 'Overview', groups: [group],
      }, {
        title: 'Details', sections, groups: [...sections.slice(1).map((_, section) => ({ ...group, section })),
          { ...group, section: sections.length - 1,
            widget: view === 'table' ? 'relations' : 'fields', rows: [['people']],
            settings: single ? {} : { people: { relationView: view, tables: { Person: { columns: ['name'] } } } } }],
      }] },
    } }))
    await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
      ...schema, object: 'Person', fields: { name: fields.name },
    } }))
    await page.route('**/api/web/records/Person/layouts/compact', route => route.fulfill({ status: 404 }))
    await page.route('**/api/web/records/Person/' + person.id + '*', route => route.fulfill({ json: person }))
    await page.route('**/api/web/records/Person/' + person.id + '/pipeline', route => route.fulfill({ status: 404 }))
    await page.route('**/api/web/records/Person/capabilities', route => route.fulfill({ json: {
      revision: 'r', items: [{ id: person.id, version: 1, actions: ['read'] }],
    } }))
    await routeLive(page, ws => {
      let selection = 0
      ws.onMessage(message => {
        const request = JSON.parse(String(message))
        if (!request.query) return
        const row = request.object === 'Person' ? person : order
        ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
          page: { items: [row], order: [row.id], total: 1, nextCursor: '' } }))
      })
    })
    await page.goto('/crm/Order/record/' + id)
    const card = (mode: string) => page.getByRole(mode === 'dialog' ? 'dialog' : 'region', { name: 'Record', exact: true })
    const parent = card(source)
    const details = parent.getByRole('tab', { name: 'Details' })
    await expect(details).toBeVisible()
    await details.click()
    const link = parent.getByRole('link', { name: 'Anna' })
    await expect(link).toBeVisible()
    await expect(parent.getByRole('button', { name: 'Previous record' })).toBeVisible()
    await expect(parent.getByRole('button', { name: 'Next record' })).toBeVisible()
    await expect(parent.getByRole('link', { name: 'Restricted' })).toHaveCount(0)
    await expect(parent.getByRole('button', { name: 'Create record' })).toHaveCount(0)
    const comment = parent.getByRole('textbox', { name: 'Record comment' })
    await comment.fill('Unsent comment')
    await comment.blur()
    await link.scrollIntoViewIfNeeded()
    await link.hover()
    const position = () => parent.locator('[data-card-scroll]').evaluate(element => element.scrollTop)
    const offset = await position()
    expect(offset).toBeGreaterThan(0)
    await link.click()
    await expect(page).toHaveURL('/crm/Person/record/' + person.id)
    await expect(card(target).locator('[data-card-title]')).toContainText('Anna')
    await expect(card(target).getByRole('button', { name: /^(Previous|Next) record$/ })).toHaveCount(0)
    const back = card(target).getByRole('button', { name: 'Back', exact: true })
    if (target === 'dialog') {
      await expect(back).toHaveCount(0)
      await card(target).getByRole('button', { name: 'Close', exact: true }).click()
    } else await back.click()
    await expect(page).toHaveURL('/crm/Order/record/' + id)
    await expect(link).toBeVisible()
    await expect(details).toHaveAttribute('aria-selected', 'true')
    await expect(comment).toHaveText('Unsent comment')
    await expect.poll(position).toBe(offset)
  })
}

for (const view of ['tags', 'rows', 'one', 'draft', 'parent', 'parents'] as const) {
  test('opens the configured related create card from ' + view, async ({ page }) => {
    const preview = await memberCardRoutes(page, { note: 'Default note', stage: 'new' })
    const docked = view === 'draft' || view === 'rows'
    const single = view === 'one'
    const draft = view === 'draft'
    const submit = draft ? 'Add to draft' : 'Create record'
    const people = { ...peopleField, inverseField: 'orders',
      settings: { label: 'People', ...view !== 'tags' && view !== 'rows' && { allowCreateRelation: true } },
      ...single && { type: 'relation', relation: 'one', multiple: false, attributes: [
        { key: 'personId', role: 'id', kind: 'uuid', sortable: false },
        { key: 'personName', role: 'name', kind: 'text', sortable: false },
      ] } }
    const owner = { ...schema, fields: { ...fields, people } }
    const polymorphic = view === 'parent' || view === 'parents'
    const orders = { ...peopleField, targets: ['Order'], settings: { label: 'Orders' }, inverseField: 'people',
      ...polymorphic && { targets: ['Order', 'Project'], inverseField: undefined, relation: view,
        type: view === 'parent' ? 'parent' : 'parent_many', multiple: view === 'parents',
        attributes: [
          { key: 'orderId', role: 'id', kind: 'uuid', sortable: false },
          { key: 'orderName', role: 'name', kind: 'text', sortable: false },
          { key: 'orderParentType', role: 'type', kind: 'text', sortable: false },
        ].map(a => view === 'parent' ? a : { ...a, key: a.key + 's', kind: 'json' }) },
      ...view === 'rows' && { type: 'relation', relation: 'one', multiple: false, attributes: [
        { key: 'orderId', role: 'id', kind: 'uuid', sortable: false },
        { key: 'orderName', role: 'name', kind: 'text', sortable: false },
      ] } }
    const target = { ...schema, object: 'Person', fields: { ...fields, orders,
      note: { ...fields.name, settings: { label: 'Note' }, attributes: [{ ...fields.name.attributes[0], key: 'note' }] },
      other: { ...orders, settings: { label: 'Other orders' }, inverseField: undefined },
    }, pipelines: [{ field: 'stage', key: 'main', label: 'Sales', stages: steps, start: 'new', success: 'won', failure: 'lost' }] }
    await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
      { object: 'Order', navigation: true, label: 'Orders', actions, createRelatedCard: docked ? 'dialog' : 'panel' },
      { object: 'Person', navigation: false, allowCreateManual: false, actions, createRelatedCard: docked ? 'panel' : 'dialog' },
    ] } }))
    const base = { title: '', style: 'tile', labelWidth: 160, width: 'full', widget: 'fields' }
    await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
    await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: target }))
    await page.route('**/api/web/records/Person/query', route => route.fulfill({ json: { items: [] } }))
    await page.route('**/api/web/records/Order/layouts/' + (draft ? 'create' : 'compact'), route => route.fulfill({ json: {
      schema: owner, layout: { revision: 'r', version: 1, fields: ['name', 'people'], content: [{
        title: 'Details', groups: [{ ...base, rows: [['name'], ['people']],
          settings: single ? {} : { people: { units: 4, relationView: draft || polymorphic ? 'tags' : view } } }],
      }] },
    } }))
    await page.route('**/api/web/records/Person/layouts/create', route => route.fulfill({ json: {
      schema: target, layout: { revision: 'r', version: 1, fields: ['name', 'orders', 'note'], content: [{
        title: 'Details', groups: [{ ...base, rows: [['name'], ['orders'], ['note']] }],
      }] },
    } }))
    const first = { id: '17bd98a1-2db0-4b54-a757-b7afbc4eeb0a', name: 'Anna', canOpen: true }
    const values = { name: 'Source order', ...single ? { personId: null, personName: null } : { people: [draft ? { id: first.id } : first] } }
    const row = { id, version: 1, values }
    const publish = draft ? undefined : await liveCard(page, () => row)
    let committed = false
    await page.route('**/api/web/records/Order/' + (draft ? 'drafts/' : '') + id, route => {
      if (draft && route.request().method() === 'GET') return route.fulfill({ json: { id, revision: 1, values } })
      const body = route.request().postDataJSON()
      const child = body.related[0]
      expect(body).toEqual({ [draft ? 'revision' : 'version']: 1,
        values: single ? { personId: child.id } : { people: [{ id: first.id }, { id: child.id }] },
        related: [{ id: expect.any(String), object: 'Person', values: { name: 'New person' } }] })
      committed = true
      if (draft) return route.fulfill({ json: { id, revision: 2, values: { ...values, ...body.values }, related: body.related } })
      row.version++
      if ('people' in row.values) {
        row.values.people.push({ id: child.id, name: child.values.name, canOpen: true })
      } else {
        Object.assign(row.values, { personId: child.id, personName: child.values.name })
        Object.assign(row, { relationAccess: { people: { canOpen: true } } })
      }
      publish?.()
      return route.fulfill({ json: row })
    })
    await page.goto('/crm/Order/' + (draft ? 'draft/' : 'record/') + id)
    const field = page.locator('[data-placement=people]')
    if (view === 'rows' || view === 'tags') {
      await field.getByRole('button', { name: 'Search' }).click()
      const picker = page.getByRole('dialog', { name: 'People' })
      if (view === 'tags') await picker.getByRole('textbox').fill('New person')
      await picker.getByRole('button', { name: 'Create', exact: true }).click()
    } else {
      await field.getByRole('combobox').fill('New person')
      await page.getByRole('option', { name: 'Create', exact: true }).click()
    }
    const child = page.getByRole(docked ? 'region' : 'dialog', { name: submit })
    await expect(child).toBeVisible()
    await expect(child.getByRole('button', { name: /^(Previous|Next) record$/ })).toHaveCount(0)
    await expect(child.getByRole('button', { name: 'Back', exact: true })).toHaveCount(docked ? 1 : 0)
    if (docked) {
      await expect(page.getByRole('dialog', { name: 'Record', exact: true })).toHaveCount(0)
      await expect(page.getByRole('region', { name: 'Record', exact: true })).toHaveCount(0)
      await expectColumns(child, 1)
    } else {
      await expect(child.locator('[data-card-columns]')).toHaveCSS('width', '640px')
      await expect(child).toHaveCSS('width', '660px')
    }
    await expect(child.locator('[aria-current=step]')).toHaveText('new')
    await expect(child.getByRole('textbox', { name: 'Note' })).toHaveValue('Default note')
    await expect(child.locator('[data-placement=other]')).toHaveCount(0)
    await expect(child.locator('[data-placement=orders]')).toContainText('Source order')
    if (draft) expect(preview()).toEqual({ name: 'New person' })
    else if (view === 'parent') expect(preview()).toMatchObject({ orderId: id, orderParentType: 'Order' })
    else if (view === 'parents') expect(preview()).toMatchObject({ orders: [{ id, parentType: 'Order' }] })
    else expect(preview()).toMatchObject(view === 'rows' ? { orderId: id } : { orders: [{ id }] })
    const title = child.getByRole('textbox', { name: 'Subject' })
    if (view === 'rows') await title.fill('New person')
    else await expect(title).toHaveValue('New person')
    await child.getByRole('button', { name: submit }).click()
    await expect.poll(() => committed).toBe(true)
    await expect(child).toHaveCount(0)
    await expect(field).toContainText('New person')
    if (draft) {
      await expect(field.getByRole('combobox')).toHaveAttribute('aria-expanded', 'false')
      await expect(field.getByRole('button', { name: 'New person', exact: true })).toBeVisible()
    } else if (!single) await expect(field).toContainText('Anna')
  })
}

test('saving a main contact refreshes ordered contacts without exposing restricted links', async ({ page }) => {
  const anna = { id: crypto.randomUUID(), name: 'Anna', parentType: 'Person', canOpen: true }
  const beta = { id: crypto.randomUUID(), name: 'Beta', parentType: 'Company', canOpen: true }
  const restricted = { name: 'Restricted', canOpen: false }
  const targets = ['Person', 'Company']
  const contact = { ...peopleField, targets, type: 'parent', relation: 'parent', multiple: false,
    settings: { label: 'Contact' }, attributes: [
      { key: 'contactId', role: 'id', kind: 'uuid', sortable: false },
      { key: 'contactName', role: 'name', kind: 'text', sortable: false },
      { key: 'contactParentType', role: 'type', kind: 'text', sortable: false },
    ] }
  const contacts = { ...peopleField, targets, type: 'parent_many', relation: 'parents',
    settings: { label: 'Contacts' }, attributes: contact.attributes.map(attr =>
      ({ ...attr, key: attr.key.replace('contact', 'contacts') + 's', kind: 'json' })) }
  const owner = { ...schema, fields: { name: fields.name, contact, contacts } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/compact', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['contact', 'contacts'], content: [{
      title: 'Details', groups: [{ title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields',
        rows: [['contact'], ['contacts']], settings: { contacts: { relationView: 'tags' } } }],
    }] },
  } }))
  for (const member of [anna, beta]) {
    await page.route('**/api/web/records/' + member.parentType + '/query', route => route.fulfill({ json: {
      items: [{ id: member.id, version: 1, values: { name: member.name } }],
    } }))
  }
  const row = { id, version: 1, values: { name: 'Order', contactId: anna.id, contactName: anna.name,
    contactParentType: anna.parentType, contacts: [anna, restricted, beta] }, relationAccess: { contact: { canOpen: true } } }
  const publish = await liveCard(page, () => row)
  await page.route('**/api/web/records/Order/' + id, route => {
    expect(route.request().postDataJSON()).toEqual({ version: 1, values: { contactId: beta.id, contactParentType: 'Company' } })
    row.version++
    row.values = { name: 'Order', contactId: beta.id, contactName: beta.name, contactParentType: beta.parentType,
      contacts: [beta, anna, restricted] }
    publish()
    return route.fulfill({ json: row })
  })
  await page.goto('/crm/Order/record/' + id)
  const card = page.getByRole('region', { name: 'Record' })
  const links = card.getByRole('link', { name: /Anna|Beta|Restricted/ })
  await expect(links).toHaveText(['Anna', 'Anna', 'Beta'])
  await card.getByRole('button', { name: 'Search', exact: true }).first().click()
  const picker = page.getByRole('dialog', { name: 'Contact', exact: true })
  await picker.getByRole('checkbox', { name: /Beta/ }).click()
  await picker.getByRole('button', { name: 'Apply' }).click()
  await expect(links).toHaveText(['Beta', 'Beta', 'Anna'])
  await expect(card.getByText('Restricted', { exact: true })).toBeVisible()
})

async function polymorphicCreation(page: Page, createTargets: string[], table = false, mode?: 'panel' | 'dialog') {
  const targets = ['Person', 'Company', 'Place']
  const contact = { ...peopleField, type: table ? 'parent_many' : 'parent', relation: table ? 'parents' : 'parent',
    multiple: table, targets, createTargets, settings: { label: 'Contact' }, attributes: [
      { key: 'contactId', role: 'id', kind: 'uuid', sortable: false },
      { key: 'contactName', role: 'name', kind: 'text', sortable: false },
      { key: 'contactParentType', role: 'type', kind: 'text', sortable: false },
    ].map(attr => table ? { ...attr, key: attr.key + 's', kind: 'json' } : attr) }
  const owner = { ...schema, fields: { name: fields.name, contact } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, actions },
    { object: 'Person', label: 'Individual', navigation: false, actions, createRelatedCard: mode ?? 'dialog' },
    { object: 'Company', label: 'Business', navigation: false, actions, createRelatedCard: mode ?? 'panel' },
    { object: 'Place', label: 'Office', navigation: false, actions: ['read'] },
  ] } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  const group = { title: '', style: 'linear', labelWidth: 160, width: 'full' }
  await page.route('**/api/web/records/Order/layouts/create', route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['name', 'contact'], content: [{
      title: 'Details', groups: [{ ...group, widget: 'fields', rows: [['name']] },
        { ...group, widget: table ? 'relations' : 'fields', rows: [['contact']],
          settings: table ? { contact: { relationView: 'table' } } : {} }],
    }] },
  } }))
  for (const object of targets) {
    await memberCardRoutes(page, {}, object)
    const title = object === 'Person' ? 'Full name' : 'Trading name'
    await page.route('**/api/web/records/' + object + '/schema', route => route.fulfill({ json: {
      ...schema, object, fields: { name: { ...fields.name, settings: { label: title } },
        orders: { ...peopleField, targets: ['Order'], inverseField: 'contact', settings: { label: 'Orders' } } },
    } }))
    await page.route('**/api/web/records/' + object + '/query', route => route.fulfill({ json: {
      items: [{ id: crypto.randomUUID(), object, version: 1, values: { name: 'Existing ' + object } }],
    } }))
  }
  const path = '**/api/web/records/Order/drafts/' + id
  const values = { name: 'Original', ...table && { contact: [] } }
  await page.route(path, route => route.fulfill({ json: { id, revision: 1, values } }))
  await page.goto('/crm/Order/draft/' + id)
  const parent = page.getByRole('dialog', { name: 'Record', exact: true })
  const subject = parent.getByRole('textbox', { name: 'Subject' })
  await subject.fill('Unsaved parent')
  return { parent, subject, path, values }
}

for (const mode of ['panel', 'dialog', undefined] as const) test('the related creation header switches the permitted type and form without saving the parent in ' + (mode ?? 'mixed modes'), async ({ page }) => {
  const { parent, subject, path, values } = await polymorphicCreation(page, ['Person', 'Company'], false, mode)
  await page.route(path, route => {
    const body = route.request().postDataJSON()
    expect(body).toEqual({ revision: 1, values: { contactId: body.related[0].id, contactParentType: 'Company' },
      related: [{ id: expect.any(String), object: 'Company', values: { name: 'Acme' } }] })
    return route.fulfill({ json: { id, revision: 2, values: { ...values, ...body.values }, related: body.related } })
  })
  await parent.getByRole('combobox', { name: 'Contact', exact: true }).fill('Acme')
  await page.getByRole('option', { name: 'Create', exact: true }).click()
  const first = page.getByRole(mode === 'panel' ? 'region' : 'dialog', { name: 'Add to draft' })
  const fullName = first.getByRole('textbox', { name: 'Full name' })
  await expect(fullName).toHaveValue('Acme')
  await fullName.fill('Sam')
  const type = first.locator('header').getByRole('combobox', { name: 'Object type' })
  await expect(type).toHaveText('Individual')
  const frame = await type.evaluateHandle(select => [select.closest('[data-card-columns]'), select.closest('header'), select])
  await type.click()
  await expect(page.getByRole('option')).toHaveText(['Individual', 'Business'])
  await page.getByRole('option', { name: 'Business' }).click()
  const second = page.getByRole(mode === 'dialog' ? 'dialog' : 'region', { name: 'Add to draft' })
  await expect(second.getByRole('textbox', { name: 'Trading name' })).toHaveValue('Acme')
  if (mode) {
    await expect(type).toHaveText('Business')
    expect(await frame.evaluate(nodes => nodes.every(node => node?.isConnected))).toBe(true)
  }
  await second.locator('header').getByRole('combobox', { name: 'Object type' }).click()
  await page.getByRole('option', { name: 'Individual' }).click()
  await expect(fullName).toHaveValue('Sam')
  if (mode) expect(await frame.evaluate(nodes => nodes.every(node => node?.isConnected))).toBe(true)
  await type.click()
  await page.getByRole('option', { name: 'Business' }).click()
  await expect(second.locator('[data-placement=orders]')).toContainText('Unsaved parent')
  await second.getByRole('button', { name: 'Add to draft' }).click()
  await expect(subject).toHaveValue('Unsaved parent')
  await parent.getByRole('button', { name: 'Acme', exact: true }).click()
  const edit = page.getByRole(mode === 'dialog' ? 'dialog' : 'region', { name: 'Edit', exact: true })
  await expect(edit.getByRole('textbox', { name: 'Trading name' })).toHaveValue('Acme')
  await expect(edit.locator('header').getByRole('combobox')).toHaveCount(0)
})

test('an unfiltered polymorphic table opens its only eligible creation form directly', async ({ page }) => {
  const { parent, subject, path, values } = await polymorphicCreation(page, ['Company'], true)
  await page.route(path, route => {
    const body = route.request().postDataJSON()
    expect(body).toEqual({ revision: 1, values: { contact: [{ id: body.related[0].id, parentType: 'Company' }] },
      related: [{ id: expect.any(String), object: 'Company', values: { name: 'Acme' } }] })
    return route.fulfill({ json: { id, revision: 2, values: { ...values, ...body.values }, related: body.related } })
  })
  await parent.locator('[data-widget=relations]').getByRole('button', { name: 'Create', exact: true }).click()
  const child = page.getByRole('region', { name: 'Add to draft' })
  await child.getByRole('textbox', { name: 'Trading name' }).fill('Acme')
  await expect(child.locator('header').getByRole('combobox')).toHaveCount(0)
  await child.getByRole('button', { name: 'Add to draft' }).click()
  await expect(subject).toHaveValue('Unsaved parent')
  await expect(parent.getByRole('button', { name: 'Acme', exact: true })).toBeVisible()
})

test('a revoked related creation grant leaves the child and parent input available', async ({ page }) => {
  const { parent, subject, path } = await polymorphicCreation(page, ['Person', 'Company'])
  await page.route(path, route => route.fulfill({ status: 403, json: { error: 'forbidden' } }))
  await parent.getByRole('button', { name: 'Search', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Contact' })
  await picker.getByRole('tab', { name: 'Business' }).click()
  await picker.getByRole('button', { name: 'Create', exact: true }).click()
  const child = page.getByRole('region', { name: 'Add to draft' })
  const title = child.getByRole('textbox', { name: 'Trading name' })
  await title.fill('Acme')
  const save = child.getByRole('button', { name: 'Add to draft' })
  await save.click()
  await expect(page.getByRole('alert').first()).toContainText('Access denied')
  await expect(title).toHaveValue('Acme')
  await expect(save).toBeDisabled()
  await child.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(subject).toHaveValue('Unsaved parent')
  await expect(parent.getByRole('button', { name: 'Acme' })).toHaveCount(0)
})

test('a polymorphic field with no creation targets can still select an existing record', async ({ page }) => {
  const { parent, subject } = await polymorphicCreation(page, [])
  await parent.getByRole('button', { name: 'Search', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Contact' })
  const existing = picker.getByRole('checkbox', { name: 'Existing Place, Office' })
  await expect(existing).toBeVisible()
  await expect(picker.getByRole('button', { name: 'Create', exact: true })).toHaveCount(0)
  await existing.click()
  await picker.getByRole('button', { name: 'Apply' }).click()
  await expect(parent.getByRole('link', { name: 'Existing Place' })).toBeVisible()
  await expect(subject).toHaveValue('Unsaved parent')
})

async function memberForm(page: Page, draft: boolean, companyMode?: 'panel' | 'dialog', totals = false) {
  await memberCardRoutes(page)
  const owner = { ...schema, fields: { ...fields, people: peopleField } }
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision: 'r', items: [
    { object: 'Order', navigation: true, label: 'Orders', actions }, { object: 'Person', navigation: false, actions },
    { object: 'Company', navigation: false, actions, openRelatedCard: companyMode, createRelatedCard: companyMode },
  ] } }))
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: owner }))
  await page.route('**/api/web/records/Order/layouts/' + (draft ? 'create' : 'compact'), route => route.fulfill({ json: {
    schema: owner, layout: { revision: 'r', version: 1, fields: ['name', 'people'], content: [{
      title: 'Details', groups: [{
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'fields', rows: [['name']],
      }, {
        title: '', style: 'linear', labelWidth: 160, width: 'full', widget: 'relations', rows: [['people']],
        settings: { people: { relationView: 'table', tables: { Person: { columns: totals ? ['name', 'amount'] : ['name'], ...totals && { totals: { amount: 'sum' } } } } } },
      }],
    }] },
  } }))
  const card = page.getByRole(draft ? 'dialog' : 'region', { name: 'Record', exact: true })
  return { card, table: card.getByRole('table', { name: 'People' }),
    create: card.locator('[data-widget=relations]').getByRole('button', { name: 'Create', exact: true }) }
}

for (const mode of ['panel', 'dialog'] as const) test('nested creation keeps both new records local until the source links them via ' + mode, async ({ page }) => {
  const { create, card } = await memberForm(page, false, mode)
  await memberCardRoutes(page, {}, 'Company')
  let previewOwner: unknown
  page.on('request', request => {
    if (request.method() === 'PATCH' && request.url().includes('/records/Company/drafts/')) {
      previewOwner = request.postDataJSON().related
    }
  })
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { name: fields.name, company: {
      type: 'relation', multiple: false, create: true, update: true, relation: 'one', targets: ['Company'],
      settings: { label: 'Company', allowCreateRelation: true }, attributes: [
        { key: 'companyId', role: 'id', kind: 'uuid', sortable: false },
        { key: 'companyName', role: 'name', kind: 'text', sortable: false },
      ],
    } },
  } }))
  await page.route('**/api/web/records/Company/schema', route => route.fulfill({ json: {
    ...schema, object: 'Company', fields: { name: fields.name },
  } }))
  await page.route('**/api/web/records/Company/query', route => route.fulfill({ json: { items: [] } }))
  await liveCard(page, () => ({ id, version: 1, values: { name: 'Source', people: [] } }))
  let committed = false
  let rejected: string[] | undefined
  await page.route('**/api/web/records/Order/' + id, route => {
    const body = route.request().postDataJSON()
    const [person, company] = body.related
    if (mode === 'panel' && !rejected) {
      rejected = [person.id, company.id]
      return route.fulfill({ status: 400, json: { error: 'invalid_record', issues: [
        { object: 'Person', id: person.id, field: 'name', code: 'invalid_value', severity: 'error' },
      ] } })
    }
    if (rejected) expect([person.id, company.id]).toEqual(rejected)
    expect(body).toEqual({ version: 1, values: { people: [{ id: person.id }] }, related: [
      { id: person.id, object: 'Person', values: { name: 'New person', companyId: company.id } },
      { id: company.id, object: 'Company', values: { name: 'New company' } },
    ] })
    committed = true
    return route.fulfill({ json: { id, version: 2, values: { people: [{ id: person.id, name: 'New person', canOpen: true }] } } })
  })
  await page.goto('/crm/Order/record/' + id)
  await create.click()
  const person = page.getByRole('dialog', { name: 'Create record' })
  await person.getByRole('textbox', { name: 'Subject' }).fill('New person')
  const startCompany = async () => {
    await person.getByRole('combobox', { name: 'Company' }).fill('New company')
    await page.getByRole('option', { name: 'Create', exact: true }).click()
  }
  await startCompany()
  const company = page.getByRole(mode === 'panel' ? 'region' : 'dialog', { name: 'Add to draft' })
  await expect(company.getByRole('textbox', { name: 'Subject' })).toHaveValue('New company')
  await expect.poll(() => previewOwner).toEqual([
    { object: 'Person', id: expect.any(String), values: { name: 'New person', companyId: expect.any(String) } },
  ])
  if (mode === 'panel') {
    await expect(card).toHaveCount(0)
    await expect(person).toHaveCount(0)
    await company.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(person.getByRole('textbox', { name: 'Subject' })).toHaveValue('New person')
    await expect(person.getByRole('button', { name: 'New company', exact: true })).toHaveCount(0)
    await startCompany()
  }
  await company.getByRole('button', { name: 'Add to draft' }).click()
  await expect(person.getByRole('button', { name: 'New company', exact: true })).toBeVisible()
  expect(committed).toBe(false)
  await person.getByRole('button', { name: 'Create record' }).click()
  if (mode === 'panel') {
    await expect(page.getByRole('alert').first()).toBeVisible()
    await expect(person.getByRole('textbox', { name: 'Subject' })).toHaveValue('New person')
    await expect(person.getByRole('button', { name: 'New company', exact: true })).toBeVisible()
    await person.getByRole('button', { name: 'Create record' }).click()
  }
  await expect.poll(() => committed).toBe(true)
})

for (const mixed of [false, true]) test('a draft table reorders links without rewriting the rows, mixed: ' + mixed, async ({ page }) => {
  const { table, card } = await memberForm(page, true, undefined, true)
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { name: fields.name, amount: { type: 'decimal', create: true, update: true, multiple: false,
      settings: { label: 'Amount' }, attributes: [{ key: 'amount', role: 'value', kind: 'decimal', operators: ['eq'], sortable: true }] } },
  } }))
  const related = ['Anna', 'Ben'].map((name, index) => ({ id: crypto.randomUUID(), object: 'Person',
    values: { name, amount: index ? '0.20' : '0.10' } }))
  const saved = crypto.randomUUID()
  let reads = 0
  let people = related.map(({ id }) => ({ id }))
  if (mixed) {
    people.push({ id: saved })
    await page.route('**/api/web/records/Person/query', route => {
      expect(route.request().postDataJSON()).toMatchObject({ id: saved, fields: ['name', 'amount'] })
      if (++reads === 1) return route.fulfill({ status: 403, json: { error: 'forbidden' } })
      return route.fulfill({ json: { items: [{ id: saved, version: 3, values: { name: 'Chris', amount: '2.34' } }] } })
    })
  }
  await page.route('**/api/web/records/Order/drafts/' + id, route => {
    const req = route.request()
    if (req.method() === 'PATCH') {
      expect(req.postDataJSON()).toEqual({ revision: 1, values: { people: [people[1], people[0], ...people.slice(2)] } })
      people = [people[1], people[0], ...people.slice(2)]
    }
    return route.fulfill({ json: { id, revision: req.method() === 'PATCH' ? 2 : 1, related, values: { people } } })
  })
  await page.goto('/crm/Order/draft/' + id)
  if (mixed) {
    await expect(card.getByRole('button', { name: 'Retry', exact: true })).toBeVisible()
    await expect(table.getByRole('button', { name: 'Move down Ben' })).toHaveCount(0)
  }
  await table.getByRole('button', { name: 'Move up Ben' }).click()
  if (mixed) {
    const retry = card.getByRole('button', { name: 'Retry', exact: true })
    await expect(retry).toBeVisible()
    await expect(table).not.toContainText('Sum')
    await retry.click()
    await expect(table.getByRole('row').nth(3)).toContainText('Chris')
    expect(reads).toBe(2)
  }
  await expect(table).toContainText(mixed ? 'Sum · 2.64' : 'Sum · 0.30')
  await expect(table.getByRole('row').nth(1)).toContainText('Ben')
  await rejectOrderSave(page, card, 2)
})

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
  const modal = page.getByRole('dialog', { name: /^(Add to draft|Edit)$/ })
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
  await table.getByRole('button', { name: 'More relation actions · Edited member' }).click()
  await page.getByRole('menuitem', { name: 'Unlink' }).click()
  await rejectOrderSave(page, card, 4)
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

for (const mode of ['panel', 'dialog'] as const) {
  test('returns from a saved ' + mode + ' to the same child draft and cancels only that child', async ({ page }) => {
    const { card, create } = await memberForm(page, true, mode)
    const { company, disposed } = await memberCandidates(page)
    await page.route('**/api/web/records/Company/layouts/compact', route => route.fulfill({ status: 404 }))
    await page.route('**/api/web/records/Company/' + company + '/pipeline', route => route.fulfill({ status: 404 }))
    await page.route('**/api/web/records/Company/capabilities', route => route.fulfill({ json: {
      revision: 'r', items: [{ id: company, version: 1, actions: ['read'] }],
    } }))
    await routeLive(page, socket => {
      let cursor = 0
      socket.onMessage(message => {
        const request = JSON.parse(String(message))
        if (!request.query) return
        const row = request.object === 'Company' ? { id: company, version: 1, values: { name: 'Big Company' } }
          : { id, version: 1, values: { name: 'First' } }
        socket.send(JSON.stringify({ type: cursor ? 'update' : 'ready', cursor: ++cursor, selection: cursor,
          page: { items: [row], order: [row.id], total: 1, nextCursor: '' } }))
      })
    })
    await page.goto('/crm/Order/draft/' + id)
    const subject = card.getByRole('textbox', { name: 'Subject' })
    await subject.fill('Unsaved order')
    await create.click()
    const member = page.getByRole('dialog', { name: 'Add to draft' })
    const title = member.getByRole('textbox', { name: 'Subject' })
    await title.fill('Unsaved person')
    await member.getByRole('combobox', { name: /Company/ }).click()
    await page.getByRole('option', { name: 'Big Company' }).click()
    for (let visit = 0; visit < 2; visit++) {
      await member.getByRole('link', { name: 'Big Company' }).click()
      await expect(page).toHaveURL('/crm/Company/record/' + company)
      const saved = page.getByRole(mode === 'panel' ? 'region' : 'dialog', { name: 'Record', exact: true })
      await expect(saved.locator('[data-card-title]')).toContainText('Big Company')
      await saved.getByRole('button', { name: mode === 'panel' ? 'Back' : 'Close', exact: true }).click()
      await expect(page).toHaveURL('/crm/Order/draft/' + id)
      await expect(title).toHaveValue('Unsaved person')
      expect(disposed()).toBe(false)
    }
    await member.getByRole('button', { name: 'Cancel' }).click()
    await expect(subject).toHaveValue('Unsaved order')
    await expect(card.getByText('Unsaved person')).toHaveCount(0)
    await expect.poll(disposed).toBe(true)
  })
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
  await expect(card.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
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
  await expect(section.getByRole('heading', { name: title, exact: true })).toBeVisible()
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
  const card = page.getByRole('dialog', { name: 'Record' })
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
  await rejectOrderSave(page, card, 2)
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
  await routeLive(page, socket => {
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
  await main.waitFor()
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
  // Hover waits for the opening slide to settle before both edge measurements.
  await editor.hover()
  const width = await editor.evaluate(el => el.clientWidth)
  const track = (await viewport.boundingBox())!
  const textBox = (await editor.boundingBox())!
  const cardOffset = () => viewport.evaluate(el => el.scrollTop)
  const inText = () => editor.evaluate(el => el.scrollTop)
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
  // The comment composer animates to its final height after gaining focus.
  await expect.poll(async () => {
    const writing = await measure()
    return { first: writing.first, gap: writing.chat - writing.height }
  }).toEqual({ first: middle.first, gap: middle.chat - middle.height })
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

// P0: viewers receive a fresh authorized projection through the open card socket.
test('comment edits and deletion reach a second reader and retain replies after reopening', async ({ page, browser, baseURL, iam }) => {
  const reader = await browser.newPage({ baseURL })
  await iam.attach(reader)
  await workspaceRoutes(reader)
  const path = '**/api/web/records/Order/' + id + '/comments'
  const root = 'ce9100b6-47f4-4d37-b6ee-000000000001'
  const response = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  const createdAt = '2026-03-20T08:30:00Z'
  const url = '/crm/Order/record/' + id
  const subject = 'ce9100b6-47f4-4d37-b6ee-000000000003'
  await reader.route('**/api/web/iam/auth', route => route.fulfill({ json: {
    state: 'authenticated', subjectId: subject, csrfToken: 'fixture-session-csrf',
  } }))
  await reader.route('**/api/web/profile', route => route.fulfill({ json: {
    ...iam.profile, subjectId: subject, version: 1,
  } }))
  let version = 1
  let remaining = true
  let invalidate: (() => void) | undefined
  await routeLive(reader, ws => {
    let selection = 0
    let cursor = 0
    ws.onMessage(message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++cursor, selection: ++selection,
        page: { items: [{ id, version: 1, values: { name: 'First', stage: 'new' } }], order: [id], total: 1, nextCursor: '' },
      }))
      if (body.id === id) invalidate = () => ws.send(JSON.stringify({ type: 'update', cursor: ++cursor, selection, comments: true }))
    })
  })
  for (const tab of [page, reader]) {
    const writable = tab === page
    await tab.route(path, route => route.fulfill({ json: {
      canComment: writable, canAttach: false, items: remaining ? [
        { id: response, replyTo: root, createdAt, version: 1, text: 'Answer', canEdit: writable, canDelete: writable },
        { id: root, createdAt, version, text: version === 1 ? 'Review' : version === 2 ? 'Corrected' : '',
          format: version < 3 ? [{ from: 0, to: version === 1 ? 6 : 9, bold: true }] : undefined,
          deleted: version === 3, canEdit: writable && version < 3, canDelete: writable && version < 3 },
      ] : [],
    } }))
  }
  await page.route(path + '/*', async route => {
    const req = route.request()
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    if (req.method() === 'PATCH') {
      expect(req.url()).toContain('/comments/' + root)
      expect(req.postDataJSON()).toEqual({ version: 1, text: 'Corrected', format: [{ from: 0, to: 9, bold: true }] })
      version++
    } else {
      expect(req.method()).toBe('DELETE')
      if (version === 2) {
        expect(req.url()).toContain('/comments/' + root + '?version=2')
        version++
      } else {
        expect(req.url()).toContain('/comments/' + response + '?version=1')
        remaining = false
      }
    }
    await route.fulfill({ status: 204 })
    invalidate!()
  })
  const thread = (tab: Page) => tab.locator('[data-card-block=comments]')
  // Navigation finishes before the workspace loads the record and mounts its discussion.
  await Promise.all([reader, page].map(async tab => {
    await tab.goto(url)
    await thread(tab).waitFor()
  }))
  const first = (tab: Page) => thread(tab).getByRole('article').first()
  await expect(first(reader)).toContainText('Review')
  await expect(thread(reader).getByRole('textbox')).toHaveCount(0)
  await expect(first(reader).getByRole('button')).toHaveCount(0)
  await expect.poll(() => !!invalidate).toBeTruthy()
  await first(page).getByRole('button', { name: 'Edit comment' }).click()
  const dialog = page.getByRole('dialog', { name: 'Edit comment' })
  const editor = dialog.getByRole('textbox')
  await expect(editor.locator('strong')).toHaveText('Review')
  await editor.press('Control+a')
  await editor.pressSequentially('Corrected')
  await editor.press('Control+a')
  await dialog.getByRole('button', { name: 'Bold' }).click()
  await dialog.getByRole('button', { name: 'Save' }).click()
  for (const tab of [page, reader]) {
    await expect(first(tab)).toContainText('Corrected')
    await expect(first(tab)).toContainText('Edited')
    await expect(thread(tab).getByRole('article').last()).toContainText('Answer')
  }
  async function remove(text: string) {
    const button = thread(page).getByRole('article').filter({ hasText: text }).getByRole('button', { name: 'Delete comment' })
    await expectDanger(button)
    await button.click()
    await page.getByRole('alertdialog').getByRole('button', { name: 'Delete comment' }).click()
  }
  await remove('Corrected')
  for (const tab of [page, reader]) {
    await expect(first(tab)).toContainText('Comment deleted')
    await expect(thread(tab)).not.toContainText('Corrected')
    await thread(tab).getByRole('button', { name: 'Reply to message' }).click()
    await expect(first(tab)).toBeFocused()
  }
  await reader.reload()
  await thread(reader).waitFor()
  await expect(first(reader)).toContainText('Comment deleted')
  await expect(thread(reader)).toContainText('Answer')
  await remove('Answer')
  for (const tab of [page, reader]) await expect(thread(tab).getByRole('article')).toHaveCount(0)
  await reader.close()
})

test('card history keeps relation details after filtering and distinguishes an unavailable target from a clear', async ({ page }) => {
  await page.setViewportSize(twoColumnViewport)
  const base = await useHeadline(page)
  const buyer = { type: 'relation', relation: 'one', multiple: false, targets: ['Order'],
    create: true, update: true, settings: { label: 'Buyer' },
    attributes: [{ key: 'buyerId', kind: 'uuid', role: 'id', sortable: false },
      { key: 'buyerName', kind: 'text', role: 'name', sortable: false }] }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...base, fields: { ...base.fields, buyer } } }))
  const old = { object: 'Order', id, name: 'Payment' }
  const next = { ...old, id: 'ce9100b6-47f4-4d37-b6ee-000000000002' }
  let restricted = false
  await page.route('**/api/web/records/Order/' + id + '/history*', route => {
    const filtered = new URL(route.request().url()).searchParams.get('field') === 'buyer'
    const change = filtered ? { removed: [old], added: [], hiddenAfter: restricted } : { removed: [old], added: [next] }
    return route.fulfill({ json: { items: [{ eventId: filtered ? 1 : 2, at: '2026-03-20T08:30:00Z', action: 'update',
      before: { buyerId: id }, after: { buyerId: filtered ? null : next.id }, relationChanges: { buyer: change } }] } })
  })
  const rows = [id, next.id].map(id => ({ id, version: 1, values: { name: 'Payment' } }))
  await page.route('**/api/web/records/Order/capabilities', route => route.fulfill({ json: { revision: 'r',
    items: rows.filter(row => route.request().postDataJSON().ids.includes(row.id)).map(({ id, version }) => ({ id, version, actions })) } }))
  await routeLive(page, socket => {
    let selection = 0
    socket.onMessage(message => {
      const body = JSON.parse(String(message))
      if ('field' in body) return
      const items = rows.filter(row => !body.id || row.id === body.id)
      socket.send(JSON.stringify({ type: selection ? 'update' : 'ready', selection: ++selection, cursor: selection,
        page: { items, order: items.map(row => row.id), total: items.length, nextCursor: '' } }))
    })
  })
  await page.goto('/crm/Order/record/' + id)
  const panel = page.getByRole('tabpanel', { name: 'History' })
  const entry = panel.getByRole('listitem')
  const expand = entry.getByRole('button', { name: 'Buyer' })
  for (restricted of [false, true]) {
    if (restricted) await page.reload()
    await page.getByRole('tab', { name: 'History', exact: true }).click()
    await expand.press('Enter')
    await expect(entry).toContainText(next.id)
    await expect(entry).toContainText(id)
    if (!restricted) {
      await entry.getByRole('link', { name: new RegExp(next.id) }).click()
      await expect(page).toHaveURL(new RegExp(next.id))
      await page.goBack()
      await expect(page).toHaveURL(new RegExp(id))
      await page.getByRole('tab', { name: 'History', exact: true }).click()
    }
    await panel.getByRole('button', { name: 'Filter' }).click()
    await panel.getByRole('combobox', { name: 'Field' }).click()
    await page.getByRole('option', { name: 'Buyer' }).click()
    await expect(entry).not.toContainText(next.id)
    await expand.press('Space')
    await expect(entry).toContainText(restricted ? 'Payment → Unavailable' : 'Payment → No link')
  }
})

test('a retained incompatible selection in a nested draft blocks creation until corrected', async ({ page }) => {
  const { card, table } = await memberForm(page, true)
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: { ...schema, object: 'Person', fields: { name: fields.name } } }))
  const child = crypto.randomUUID()
  await page.route('**/api/web/records/Order/drafts/' + id, route => {
    if (route.request().method() === 'PATCH') {
      expect(route.request().postDataJSON()).toEqual({ revision: 2, values: { people: [] }, removeRelated: [child] })
      return route.fulfill({ json: { id, revision: 3, values: { people: [] } } })
    }
    return route.fulfill({ json: { id, revision: 2, values: { people: [{ id: child }] },
      related: [{ object: 'Person', id: child, values: { name: 'Retained member' } }],
      issues: [{ object: 'Person', id: child, field: 'orders', code: 'relation_filtered' }],
    } })
  })
  await page.goto('/crm/Order/draft/' + id)
  const save = card.getByRole('button', { name: 'Save', exact: true })
  await expect(table.getByText('Retained member')).toBeVisible()
  await expect(save).toBeDisabled()
  await expect(card.getByRole('alert').first()).toBeVisible()
  await table.getByRole('button', { name: 'More relation actions · Retained member' }).click()
  await page.getByRole('menuitem', { name: 'Unlink' }).click()
  await expect(save).toBeEnabled()
  await expect(card.getByRole('alert')).toHaveCount(0)
})


test('retires a revoked card once and leaves the list subscribed', async ({ page }) => {
  let reads = 0
  await routeLive(page, socket => socket.onMessage(message => {
    if (JSON.parse(String(message)).id === id) {
      reads++
      socket.send(JSON.stringify({ type: 'revoked' }))
    } else socket.send(JSON.stringify({ type: 'ready', selection: 1, cursor: 1,
      page: { items: [], order: [], total: 0, nextCursor: '' } }))
  }))
  await page.goto('/crm/Order/record/' + id)
  await expect(page).toHaveURL('/crm/Order')
  await expect(page.getByText(/Record unavailable/)).toBeVisible()
  await expect(page.getByRole('region', { name: 'Record' })).toHaveCount(0)
  expect(reads).toBe(1)
})

for (const mode of ['new', 'saved']) test('card conditions flip from the base while typing in a ' + mode + ' record', async ({ page }) => {
  await orderCardModes(page, { createCard: 'panel' })
  const when = (value: string) => [{ field: 'name', op: 'eq', value }]
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: {
    name: fields.name,
    memo: { ...fields.name, settings: { label: 'Memo' }, attributes: [{ ...fields.name.attributes[0], key: 'memo' }],
      rules: { visible: when('Hide'), editable: when('Lock'), required: when('Need') } },
    inverse: { ...fields.name, settings: { label: 'Inverse', visible: false, editability: 'read_only' },
      attributes: [{ ...fields.name.attributes[0], key: 'inverse' }], rules: { visible: when('Lock'), editable: when('Lock') } },
  } } }))
  if (mode === 'new') {
    await page.goto('/crm/Order')
    await page.getByRole('button', { name: 'New record' }).click()
  } else {
    Object.assign(currentOrder().values, { memo: 'North', inverse: 'Original' })
    Object.assign(currentOrder(), { ruleStates: { memo: { editable: true, visible: true }, inverse: { editable: false, visible: false } } })
    await page.goto('/crm/Order/record/' + id)
  }
  const panel = page.locator('[data-record-panel]')
  const gate = panel.getByRole('textbox', { name: 'Subject' })
  const memo = panel.getByRole('textbox', { name: 'Memo' })
  const inverse = panel.getByRole('textbox', { name: 'Inverse' })
  await expect(memo).toBeEditable()
  const commands: string[] = []
  page.on('request', request => {
    if (request.method() === 'PATCH' || request.url().endsWith('/validate')) commands.push(request.url())
  })
  await gate.fill('Lock')
  await expect(memo).toHaveCount(0)
  await expect(panel.getByText('Memo', { exact: true })).toBeVisible()
  await expect(inverse).toBeEditable()
  await expect(gate).toBeFocused()
  await gate.fill('Hide')
  await expect(panel.getByText('Memo', { exact: true })).toHaveCount(0)
  await expect(inverse).toHaveCount(0)
  await gate.fill('Need')
  await expect(memo).toHaveAttribute('required', '')
  await gate.fill('Open')
  await expect(memo).not.toHaveAttribute('required')
  await expect(memo).toBeEditable()
  await expect(inverse).toHaveCount(0)
  await expect(gate).toBeFocused()
  await gate.fill('Lock')
  await expect(inverse).toBeEditable()
  await page.keyboard.press('Escape')
  await expect(memo).toBeEditable()
  await expect(inverse).toHaveCount(0)
  expect(commands).toEqual([])
})

for (const draft of [true, false]) test('unsaved input can permit related creation on a ' + (draft ? 'draft' : 'saved card'), async ({ page }) => {
  const { card, create } = await memberForm(page, draft)
  const people = { ...peopleField, conditionalCreation: true, createTargets: ['Person'],
    settings: { ...peopleField.settings, allowCreateRelation: false },
    rules: { allowCreateRelation: [{ field: 'name', op: 'eq', value: 'Ready' }] } }
  await page.route('**/api/web/records/Order/schema', route => route.fulfill({ json: { ...schema, fields: { ...fields, people } } }))
  await page.route('**/api/web/records/Person/schema', route => route.fulfill({ json: {
    ...schema, object: 'Person', fields: { name: fields.name },
  } }))
  const source = { id, values: { name: 'Waiting', people: [] }, ruleStates: { people: { allowCreateRelation: false } } }
  if (draft) await page.route('**/api/web/records/Order/drafts/' + id, route => route.fulfill({ json: { ...source, revision: 1 } }))
  else await liveCard(page, () => ({ ...source, version: 1 }))
  await page.goto('/crm/Order/' + (draft ? 'draft/' : 'record/') + id)
  const title = card.getByRole('textbox', { name: 'Subject' })
  await expect(title).toHaveValue('Waiting')
  await expect(create).toHaveCount(0)
  await title.fill('Ready')
  await expect(create).toBeEnabled()
  await expect(title).toBeFocused()
  await title.press('Escape')
  await expect(create).toHaveCount(0)
})
