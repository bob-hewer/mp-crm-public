import type { Locator, Page } from '@playwright/test'
import type { NavigationEntry } from '../src/workspace/navigation-model'
import { expect, test } from './iam'
import { openUserMenu } from './user-menu'

test.use({ locale: 'en-US' })

test.beforeEach(({ iam }) => {
  iam.state = 'authenticated'
  iam.canManageTheme = true
})

async function navigationEditor(page: Page) {
  const record = { id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc', version: 1, values: { name: 'One' } }
  const snapshot = {
    workspace: { revision: 1, formatVersion: 1, values: { defaultCountry: 'RU' } as Record<string, unknown> },
    personal: { revision: 2, values: { accentColor: 'blue' } as Record<string, unknown> }, canManage: true,
  }
  const writes: string[] = []
  let releaseDisclosure!: () => void
  const pendingDisclosure = new Promise<void>(resolve => { releaseDisclosure = resolve })
  let published = false
  await page.route(/\/api\/web\/(admin\/)?workspace(\/preferences)?$/, async route => {
    const req = route.request()
    if (req.method() === 'GET') return route.fulfill({ json: snapshot })
    expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const data = req.postDataJSON()
    const path = new URL(req.url()).pathname
    writes.push(path)
    if (path === '/api/web/admin/workspace') {
      expect(data).toMatchObject({ formatVersion: 1, revision: 1, values: { defaultCountry: 'RU' } })
      const entries: NavigationEntry[] = data.values.navigation
      const folder = entries.find(row => row.kind === 'folder')
      expect(entries.filter(row => row.parentId === null)).toMatchObject([
        { kind: 'section', label: 'Reports' },
        { kind: 'folder', label: 'Sales', icon: 'briefcase', color: 'rose' },
        { kind: 'separator', id: expect.any(String) },
        { kind: 'object', objectKey: 'Customer' },
      ])
      expect(entries.filter(row => row.parentId !== null)).toEqual([
        { kind: 'object', id: 'object-Order', objectKey: 'Order', parentId: folder?.id },
      ])
      snapshot.workspace = { ...data, revision: 2 }
      published = true
    } else {
      expect(data).toMatchObject({ workspaceRevision: 2, revision: 2, values: { accentColor: 'blue' } })
      expect(Object.values(data.values.sidebarFolders)).toEqual([false])
      await pendingDisclosure
      snapshot.personal = { revision: 3, values: data.values }
    }
    return route.fulfill({ json: snapshot })
  })
  await page.routeWebSocket('**/api/web/live', ws => {
    let selection = 0
    ws.onMessage(() => ws.send(JSON.stringify({
      type: selection === 0 ? 'ready' : 'update', cursor: ++selection, selection,
      page: { items: [record], order: [record.id], total: 1, nextCursor: '' },
    })))
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, route => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/web/records') return route.fulfill({ json: { revision: 'r',
      items: [...(published ? ['Invoice'] : []), 'Order', 'Customer', 'User'].map(object => ({
        object, actions: ['read'], navigation: object !== 'User',
      })),
    } })
    if (path.endsWith('/views')) return route.fulfill({ json: { items: [], preferences: { version: 0, favorites: [] },
      canCreatePersonal: false, canCreateShared: false } })
    if (path.endsWith('/schema')) return route.fulfill({ json: {
      object: path.split('/').at(-2), revision: 'r', maxHops: 1, titleField: 'name', fields: {
        name: { type: 'short_text', create: false, update: false, multiple: false,
          attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] },
      },
    } })
    return route.fallback()
  })
  await page.goto('/crm/Order')
  const menu = page.locator('[data-shell=menu]')
  const logo = menu.locator('[data-shell=logo]')
  const layout = menu.locator('[data-shell=layout]')
  const cancel = layout.getByRole('button', { name: 'Cancel' })
  const save = layout.getByRole('button', { name: 'Save' })
  const button = (name: string) => menu.getByRole('button', { name, exact: true })
  const command = (name: string) => page.getByRole('menuitem', { name, exact: true })
  const objects = menu.getByRole('group', { name: 'Objects', exact: true })
  const reports = menu.getByRole('group', { name: 'Reports', exact: true })
  const order = button('Order')
  const folder = button('Sales')
  const add = button('Add · Objects')
  const more = button('More · Order')
  const reportActions = button('More · Reports')
  const nameInput = menu.getByRole('textbox', { name: 'Menu label', exact: true })
  const shown = (action: Locator) => action.evaluate(node => node.checkVisibility({ checkOpacity: true }))
  const avatar = button('User menu')
  const views = page.locator('[data-shell=views]')
  const geometry = (rows = [objects.getByRole('heading'), order, button('Customer')]) =>
    Promise.all([menu, avatar, views, ...rows].map(row => row.boundingBox()))
  async function checkMenuEnd() {
    const viewport = page.viewportSize()!
    await page.setViewportSize({ ...viewport, height: 260 })
    const nav = menu.getByRole('navigation')
    await nav.evaluate(node => { node.scrollTop = node.scrollHeight })
    const last = (await nav.getByRole('button').last().boundingBox())!
    expect(last.y + last.height).toBeLessThan((await layout.boundingBox())!.y)
    await page.setViewportSize(viewport)
  }
  async function edit() {
    const account = await openUserMenu(page)
    await account.getByRole('button', { name: 'Layout settings' }).click()
    await expect(cancel).toBeVisible()
    await expect(save).toBeVisible()
    await expect(layout.getByRole('button')).toHaveCount(2)
    const toolbar = (await layout.boundingBox())!
    const sidebar = (await menu.boundingBox())!
    expect(toolbar.y + toolbar.height).toBeLessThan((await avatar.boundingBox())!.y)
    expect(toolbar.x).toBeGreaterThanOrEqual(sidebar.x)
    expect(toolbar.x + toolbar.width).toBeLessThanOrEqual(sidebar.x + sidebar.width)
    await expect(page).toHaveURL(/\/crm\/Order$/)
  }
  async function addNamed(trigger: Locator, kind: 'Section' | 'Folder', label: string, finish: 'Enter' | 'Escape' | 'blur' = 'Enter') {
    await trigger.click()
    await command('Add ' + kind.toLowerCase()).click()
    await expect(nameInput).toBeFocused()
    await expect(nameInput).toHaveValue(kind)
    await expect(nameInput).toHaveJSProperty('selectionStart', 0)
    await expect(nameInput).toHaveJSProperty('selectionEnd', kind.length)
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await page.keyboard.insertText(label)
    if (finish === 'blur') await objects.getByRole('heading').click()
    else await nameInput.press(finish)
    await expect(nameInput).toHaveCount(0)
  }

  await expect(order).toBeVisible()
  await expect(menu.getByText('Administration', { exact: true })).toHaveCount(0)
  await expect(button('Menu settings')).toHaveCount(0)
  await expect(add).toHaveCount(0)
  await expect(layout).toHaveCount(0)
  await page.evaluate(() => document.fonts.ready)
  return {
    menu, logo, layout, cancel, save, button, command, objects, reports, order, folder, add, more, reportActions,
    nameInput, shown, geometry, checkMenuEnd, edit, addNamed, writes, releaseDisclosure,
  }
}

test('the layout editor keeps the menu geometry and cancels inline changes without writing', async ({ page }) => {
  const { menu, layout, cancel, save, button, command, objects, reports, order, add, more, reportActions,
    nameInput, shown, geometry, checkMenuEnd, edit, addNamed, writes } = await navigationEditor(page)
  const initial = await geometry()
  await edit()
  await page.mouse.move(0, 0)
  for (const action of [save, cancel]) await expect.poll(() => shown(action)).toBe(true)
  expect(await geometry()).toEqual(initial)
  expect((await cancel.boundingBox())!.y).toBe((await save.boundingBox())!.y)
  await checkMenuEnd()
  await expect.poll(() => shown(add)).toBe(false)
  await expect.poll(() => shown(more)).toBe(false)
  await objects.getByRole('heading').hover()
  await expect.poll(() => shown(add)).toBe(true)
  await order.hover()
  await expect.poll(() => shown(add)).toBe(false)
  await expect.poll(() => shown(more)).toBe(true)
  expect(await geometry()).toEqual(initial)
  await order.press('Shift+ArrowDown')
  await expect(objects.getByRole('button', { name: /^(Order|Customer)$/ })).toHaveText(['Customer', 'Order'])
  await order.press('Shift+ArrowUp')
  await expect(objects.getByRole('button', { name: /^(Order|Customer)$/ })).toHaveText(['Order', 'Customer'])
  await more.click()
  await command('Remove from menu').click()
  await expect(order).toHaveCount(0)
  await addNamed(add, 'Folder', 'Discarded', 'Escape')
  await expect(button('Discarded')).toHaveCount(0)
  await expect(button('Folder')).toHaveCount(0)
  const caption = 'Folder with a very long title that should truncate'
  await addNamed(add, 'Folder', caption)
  const trigger = button('More · ' + caption)
  await button(caption).hover()
  await trigger.click()
  await expect(command('Rename')).toBeVisible()
  await expect(command('Menu icon')).toHaveCount(0)
  await expect(command('Move')).toHaveCount(0)
  const label = (await button(caption).getByText(caption, { exact: true }).boundingBox())!
  expect(label.x + label.width).toBeLessThanOrEqual((await trigger.boundingBox())!.x)
  await command('Rename').click()
  await expect(nameInput).toBeFocused()
  await expect(nameInput).toHaveValue(caption)
  await nameInput.fill('Discarded')
  await nameInput.press('Escape')
  await expect(button(caption)).toBeVisible()
  await trigger.click()
  await command('Rename').click()
  await nameInput.fill('Temporary')
  await nameInput.press('Enter')
  await button('More · Temporary').click()
  await command('Add link').click()
  await menu.getByRole('textbox', { name: 'Destination' }).fill('/crm/Unknown')
  await expect(save).toBeDisabled()
  await button('More · Temporary').click()
  await command('Delete').click()
  await expect(save).toBeEnabled()
  await expect(button('Temporary')).toHaveCount(0)

  await add.click()
  await command('Add link').click()
  await expect(nameInput).toBeFocused()
  await nameInput.fill('Overview')
  await nameInput.press('Enter')
  const destination = menu.getByRole('textbox', { name: 'Destination' })
  await expect(destination).toBeFocused()
  await destination.fill('/crm/Unknown')
  await destination.press('Enter')
  await expect(destination).toHaveAttribute('aria-invalid', 'true')
  await expect(save).toBeDisabled()
  await destination.fill('/crm/Customer')
  await destination.press('Enter')
  await expect(button('Overview')).toBeVisible()
  await expect(save).toBeEnabled()

  await addNamed(add, 'Section', 'Reports')
  await addNamed(reportActions, 'Section', 'Archive', 'blur')
  await expect(menu.getByRole('button', { name: /^Add · / })).toHaveCount(1)
  await reportActions.click()
  for (const action of ['Add object', 'Add folder', 'Add link', 'Add separator', 'Add section', 'Rename', 'Delete']) {
    await expect(command(action)).toBeVisible()
  }
  await expect(command('Move')).toHaveCount(0)
  await page.keyboard.press('Escape')
  const archive = menu.getByRole('heading', { name: 'Archive', exact: true })
  await archive.dragTo(reports.getByRole('heading'), { steps: 12 })
  await expect(menu.getByRole('heading')).toHaveText(['CRM', 'Objects', 'Archive', 'Reports'])
  await cancel.click()
  await expect(layout).toHaveCount(0)
  await expect(order).toBeVisible()
  await expect(button('Overview')).toHaveCount(0)
  await expect(more).toHaveCount(0)
  expect(writes).toEqual([])
  await edit()
  await expect(button('Overview')).toHaveCount(0)
  await expect(reports).toHaveCount(0)
})

test('the layout editor moves menu items between sections and folders and keeps disclosure personal', async ({ page }) => {
  const { logo, layout, cancel, save, button, command, objects, reports, order, folder, add, reportActions,
    shown, geometry, checkMenuEnd, edit, addNamed, writes, releaseDisclosure } = await navigationEditor(page)
  await edit()
  await addNamed(add, 'Section', 'Reports')
  await addNamed(reportActions, 'Folder', 'Sales', 'blur')
  await folder.hover()
  await button('Menu icon · Sales').click()
  await page.getByRole('combobox', { name: 'Search icons' }).fill('briefcase')
  await page.getByRole('option', { name: 'briefcase', exact: true }).click()
  const glyph = reports.locator('.tabler-icon-briefcase').first()
  await expect(glyph).toBeVisible()
  await button('More · Sales').click()
  await command('Icon color').hover()
  const rose = page.getByRole('menuitemradio', { name: 'rose', exact: true })
  const swatch = await rose.locator('span').first().evaluate(element => getComputedStyle(element).backgroundColor)
  await rose.click()
  await expect(glyph).toHaveCSS('stroke', swatch)

  await reportActions.click()
  await command('Add separator').click()
  await button('More · Separator').click()
  await expect(page.getByRole('menuitem')).toHaveText(['Delete'])
  await page.keyboard.press('Escape')
  await reportActions.click()
  await command('Add object').hover()
  await expect(command('Customer')).toBeVisible()
  await expect(command('User')).toHaveCount(0)
  await command('Customer').click()
  await expect(reports.getByRole('button', { name: 'Customer', exact: true })).toBeVisible()
  await expect(reports.getByRole('separator')).toBeVisible()

  await order.dragTo(reports.getByRole('heading'), { steps: 12 })
  await expect(reports.getByRole('button', { name: 'Order', exact: true })).toBeVisible()
  const source = (await order.boundingBox())!
  const target = (await folder.boundingBox())!
  const rowStyle = (item: Locator) => item.evaluate(node => {
    const text = getComputedStyle(node.querySelector('.truncate')!)
    const { width, height } = node.querySelector('svg')!.getBoundingClientRect()
    return { size: text.fontSize, weight: text.fontWeight, lineHeight: text.lineHeight, width, height }
  })
  const style = await rowStyle(order)
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 12 })
  const preview = page.locator('[data-menu-preview]')
  await expect(preview).toBeVisible()
  const bounds = (await preview.boundingBox())!
  expect(bounds.width).toBeCloseTo(source.width)
  expect(bounds.height).toBeCloseTo(source.height)
  expect(await rowStyle(preview)).toEqual(style)
  await expect(preview).toHaveCSS('opacity', '0.8')
  await page.mouse.up()
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  await folder.click()
  await expect(order).toHaveCount(0)
  await page.mouse.move(0, 0)
  await expect.poll(() => shown(button('More · Sales'))).toBe(false)
  await expect.poll(() => shown(save)).toBe(true)
  await expect(logo.locator('p')).toBeVisible()
  await folder.hover()
  await expect.poll(() => shown(button('More · Sales'))).toBe(true)
  await expect(logo.locator('p')).toBeVisible()
  await folder.click()
  await expect(order).toBeVisible()
  await order.dragTo(objects.getByRole('heading'), { steps: 12 })
  await expect(objects.getByRole('button', { name: 'Order', exact: true })).toBeVisible()
  await order.dragTo(folder, { steps: 12 })
  await expect(reports.getByRole('button', { name: 'Order', exact: true })).toBeVisible()
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  await folder.click()
  await expect(order).toHaveCount(0)
  await folder.click()
  expect(writes).toEqual([])
  await save.click()
  await expect(layout).toHaveCount(0)
  await expect(add).toHaveCount(0)
  await page.reload()
  await expect(reports.getByRole('separator')).toBeVisible()
  await expect(folder).toHaveAttribute('aria-expanded', 'true')
  await expect(folder.locator('.tabler-icon-briefcase')).toHaveCSS('stroke', swatch)
  await expect(order).toBeVisible()
  await expect(button('Invoice')).toBeVisible()
  await expect(button('User')).toHaveCount(0)
  await button('Collapse menu').click()
  await expect(reports.getByRole('separator').locator('div')).toBeVisible()
  const collapsed = await geometry([folder])
  await edit()
  expect(await geometry([folder])).toEqual(collapsed)
  expect((await cancel.boundingBox())!.y).toBeLessThan((await save.boundingBox())!.y)
  await checkMenuEnd()
  await cancel.click()
  await expect(layout).toHaveCount(0)
  await button('Expand menu').click()
  const saved = page.waitForResponse('**/api/web/workspace/preferences')
  await folder.click()
  await expect.poll(() => writes.at(-1)).toBe('/api/web/workspace/preferences')
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
  await expect(folder).toBeEnabled()
  await expect(folder).toHaveCSS('cursor', 'pointer')
  await expect(order).toHaveCount(0)
  releaseDisclosure()
  await saved
  await page.reload()
  await expect(folder).toHaveAttribute('aria-expanded', 'false')
  await expect(order).toHaveCount(0)
  expect(writes).toEqual(['/api/web/admin/workspace', '/api/web/workspace/preferences'])
})
