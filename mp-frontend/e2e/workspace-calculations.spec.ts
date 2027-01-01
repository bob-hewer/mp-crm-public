import { routeLive } from './live-route'
import { expect, test } from './iam'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const actions = ['read', 'create', 'update']
const object = 'Order'
function field(key: string, type: string, kind: string, calculated = false) {
  return { type, multiple: false, create: !calculated, update: !calculated, calculated,
    attributes: [{ key, role: 'value', kind, sortable: true }] }
}
const schema = { revision: 'r', maxHops: 2, object, titleField: 'title', fields: {
  title: field('title', 'short_text', 'text'), qty: field('qty', 'integer', 'integer'),
  caption: field('caption', 'short_text', 'text', true), total: field('total', 'expression', 'decimal', true),
} }

for (const mode of ['record', 'draft']) test('previews text and numeric inputs before leaving a ' + mode + ' field', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const draft = mode === 'draft'
  const source = { title: 'Order', qty: 2 }
  const computed = { caption: 'Order · 2', total: '50' }
  const row = { id, version: 3, values: { ...source, ...computed } }
  const path = '/api/web/records/Order/' + (draft ? 'drafts/' : '') + id
  const checks: unknown[] = []
  const writes: unknown[] = []
  await page.route('**/api/web/favorites*', route => route.fulfill({ json: { items: [] } }))
  await routeLive(page, ws => {
    let selection = 0
    ws.onMessage(message => {
      if ('field' in JSON.parse(String(message))) return
      ws.send(JSON.stringify({ type: selection ? 'update' : 'ready', cursor: ++selection, selection,
        page: { items: [row], order: [id], total: 1, nextCursor: '' } }))
    })
  })
  await page.route(/\/api\/web\/records(\/.*)?$/, async route => {
    const req = route.request()
    const url = new URL(req.url()).pathname
    const send = (json: object) => route.fulfill({ json })
    if (url === '/api/web/records') return send({ revision: 'r', items: [{ object, navigation: true, label: 'Orders', actions }] })
    if (url.endsWith('/schema')) return send(schema)
    if (url.endsWith('/views')) return send({ items: [], preferences: { version: 0, favorites: [] }, canCreatePersonal: true, canCreateShared: false })
    if (url.endsWith('/capabilities')) return send({ revision: 'r', items: [{ id, version: row.version, actions }] })
    if (url.endsWith('/comments')) return send({ canComment: true, canAttach: true, items: [] })
    if (url.includes('/layouts/') || url.endsWith('/pipeline')) return route.fulfill({ status: 404 })
    if (url === path && req.method() === 'GET') return send({ id, revision: 5, values: source, preview: [{ object, id, values: computed }] })
    if (url === path + '/validate') {
      expect(req.method()).toBe('POST')
      expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
      const body = req.postDataJSON()
      checks.push(body)
      const { title, qty } = { ...source, ...body.values }
      return send({ schemaRevision: 'r', ...draft ? { revision: 5 } : { version: 3 },
        preview: [{ object, id, values: { caption: title + ' · ' + qty, total: String(qty * 25) } }] })
    }
    if (url === path && req.method() === 'PATCH') {
      const body = req.postDataJSON()
      writes.push(body)
      const values = { ...source, ...body.values }
      if (draft) Object.assign(row.values, values)
      return send(draft ? { id, revision: 6, values } : { id, version: 4, values })
    }
    if (draft && url === path + '/save') {
      expect(req.method()).toBe('POST')
      expect(req.postDataJSON()).toEqual({ revision: 6 })
      return route.fulfill({ status: 201, json: row })
    }
    return route.fallback()
  })
  await page.goto('/crm/Order/' + mode + '/' + id)
  const card = page.getByRole(draft ? 'dialog' : 'region', { name: 'Record' })
  const qty = card.getByRole('textbox', { name: 'qty' })
  const title = card.getByRole('textbox', { name: 'title' })
  const caption = card.locator('[data-placement=caption]')
  const total = card.locator('[data-placement=total]')
  await expect(caption).toContainText('Order · 2')
  await qty.fill('4')
  await expect(total).toContainText('100')
  await expect(caption).toContainText('Order · 4')
  await expect(qty).toBeFocused()
  expect(checks).toEqual([{ ...draft ? { revision: 5 } : { version: 3 }, values: { qty: 4 } }])
  expect(writes).toEqual([])
  if (!draft) {
    await qty.press('Escape')
    await expect(total).toContainText('50')
  }
  await title.fill('Demo')
  await expect(caption).toContainText(draft ? 'Demo · 4' : 'Demo · 2')
  await expect(title).toBeFocused()
  expect(checks.at(-1)).toEqual(draft ? { revision: 5, values: { qty: 4, title: 'Demo' } } : { version: 3, values: { title: 'Demo' } })
  expect(writes).toEqual([])
  if (draft) {
    await card.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page).toHaveURL('/crm/Order/record/' + id)
  } else await title.press('Enter')
  await expect.poll(() => writes).toEqual([checks.at(-1)])
})
