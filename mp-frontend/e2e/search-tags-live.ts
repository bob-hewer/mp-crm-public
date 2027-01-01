import { expect, type Page } from '@playwright/test'

// Only the disposable installation may publish objects and shared tags.
export async function checkSearchTags(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const metadata = '/api/web/admin/metadata'
  const { revision } = await (await page.request.get(metadata)).json()
  const published = await page.request.post(metadata, { headers, data: { revision, objects: {
    TaggedSample: { fields: { name: { type: 'short_text' } } },
    TaggedOrder: { fields: { name: { type: 'short_text' } } },
  } } })
  expect(published.status()).toBe(200)
  const tags = '/api/web/tags'
  const { version, items } = await (await page.request.get(tags)).json()
  const option = { key: '', label: 'Замеры', labels: { en: 'Measurements' }, color: 'blue', active: true }
  const second = { key: '', label: 'Samples-B', color: 'orange', active: true }
  const catalog = await page.request.put(tags, { headers, data: { version, items: [...items, option, second] } })
  expect(catalog.status()).toBe(200)
  const [key, other]: string[] = (await catalog.json()).items.slice(-2).map((item: { key: string }) => item.key)
  expect(key).toBeTruthy()
  const records = '/api/web/records/'
  const task = 'task-' + marker
  const record = 'sample-' + marker
  const order = 'order-' + marker
  async function create(object: string, name: string, tags: string[], values?: object) {
    const response = await page.request.post(records + object, { headers, data: { values: { name, tags, ...values } } })
    expect(response.status()).toBe(201)
    return (await response.json()).id as string
  }
  for (const suffix of ['A', 'B']) {
    const list = await page.request.post(records + 'TaskList', { headers, data: { values: { name: 'List ' + suffix } } })
    expect(list.status()).toBe(201)
    await create('Task', task + suffix, [key], { listId: (await list.json()).id })
  }
  await create('TaggedSample', record, [key, other])
  await create('TaggedSample', record + '-single', [key])
  await create('TaggedSample', 'Measurements Замеры', [])
  await create('TaggedOrder', order, [key])
  const view = await page.request.post(records + 'TaggedSample/views', { headers, data: { name: 'Samples', scope: 'personal' } })
  expect(view.status()).toBe(201)
  const { personal, workspace } = await (await page.request.get('/api/web/workspace')).json()
  const preferences = await page.request.put('/api/web/workspace/preferences', { headers, data: {
    revision: personal.revision, workspaceRevision: workspace.revision, values: {
      ...personal.values, 'recordViews.TaggedSample': { tabs: { [(await view.json()).id]: { mode: 'list' } } },
    },
  } })
  expect(preferences.status()).toBe(200)

  const label = /^(Measurements|Замеры)$/
  const heading = page.getByRole('heading', { name: /^(Search by tag · Measurements|Поиск по тегу · Замеры)$/ })
  const table = page.getByRole('table', { name: /^(Records|Записи)$/ })
  const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
  const links = page.getByRole('table').getByRole('link')
  const toolbar = page.locator('[data-shell=filters]')
  const all = toolbar.getByRole('button', { name: /^(Show all|Показать все)$/ })
  await page.goto('/crm/TaggedSample')
  await page.getByRole('tab', { name: 'Samples' }).click()
  const list = page.getByRole('listitem').filter({ hasText: record })
  await list.first().locator('[data-list-tags]').getByRole('button', { name: label }).click()
  await expect(links).toHaveCount(2)
  await expect(all).toHaveCount(1)
  await page.getByRole('link', { name: record, exact: true }).click()
  await card.locator('[data-card-tags]').getByRole('button', { name: 'Samples-B', exact: true }).click()
  await expect(card).toHaveCount(0)
  await expect(links).toHaveText([record])
  await expect(all).toHaveCount(2)
  await toolbar.getByRole('button', { name: / · Samples-B$/ }).click()
  await expect(links).toHaveCount(2)
  await all.click()
  await expect(page).toHaveURL('/crm/search')
  await expect(heading).toBeVisible()
  await expect(table.getByRole('link')).toHaveCount(3)
  await table.getByRole('link', { name: order }).click()
  await card.getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
  await expect(heading).toBeVisible()
  await page.goBack()
  await expect(links).toHaveCount(2)
  await expect(all).toHaveCount(1)

  await page.goto('/crm/tasks/all')
  await page.getByRole('tab', { name: /^(List|Список)$/ }).click()
  const rows = page.getByRole('listitem').filter({ hasText: task })
  await rows.first().locator('[data-list-tags]').getByRole('button', { name: label }).click()
  await expect(page).toHaveURL('/crm/tasks/tag-' + key)
  await expect(rows).toHaveCount(2)
  await page.reload()
  await expect(rows).toHaveCount(2)
  await rows.getByText(task + 'A', { exact: true }).click()
  await card.locator('[data-card-tags]').getByRole('button', { name: label }).click()
  await expect(card).toHaveCount(0)
  await expect(page).toHaveURL('/crm/tasks/tag-' + key)
  await expect(rows).toHaveCount(2)
}
