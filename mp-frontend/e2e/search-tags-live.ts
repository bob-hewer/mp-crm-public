import { expect, type Page } from '@playwright/test'

// Only the disposable installation may publish an object and a shared tag.
export async function checkSearchTags(page: Page, marker: string) {
  const auth = await page.request.get('/api/web/iam/auth')
  expect(auth.status()).toBe(200)
  const headers = { origin: new URL(page.url()).origin, 'x-csrf-token': (await auth.json()).csrfToken }
  const metadata = '/api/web/admin/metadata'
  const { revision } = await (await page.request.get(metadata)).json()
  const published = await page.request.post(metadata, { headers, data: { revision, objects: {
    TaggedSample: { fields: { name: { type: 'short_text' } } },
  } } })
  expect(published.status()).toBe(200)
  const tags = '/api/web/tags'
  const { version, items } = await (await page.request.get(tags)).json()
  const option = { key: '', label: 'Замеры', labels: { en: 'Measurements' }, color: 'blue', active: true }
  const catalog = await page.request.put(tags, { headers, data: { version, items: [...items, option] } })
  expect(catalog.status()).toBe(200)
  const key: string = (await catalog.json()).items.at(-1).key
  expect(key).toBeTruthy()
  const records = '/api/web/records/'
  const task = 'task-' + marker
  const record = 'sample-' + marker
  async function create(object: string, name: string, tagged: boolean) {
    const response = await page.request.post(records + object, { headers, data: { values: { name, tags: tagged ? [key] : [] } } })
    expect(response.status()).toBe(201)
  }
  await create('Task', task, true)
  await create('TaggedSample', record, true)
  await create('TaggedSample', 'Measurements Замеры', false)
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
  const tasks = page.getByRole('tab', { name: /^(Tasks|Задачи)$/ })
  const card = page.getByRole('region', { name: /^(Record|Карточка)$/ })
  for (const isTask of [false, true]) {
    await page.goto(isTask ? '/crm/tasks/all' : '/crm/TaggedSample')
    await page.getByRole('tab', { name: isTask ? /^(List|Список)$/ : 'Samples' }).click()
    const item = page.getByRole('listitem').filter({ hasText: isTask ? task : record })
    await item.locator('[data-list-tags]').getByRole('button', { name: label }).click()
    await expect(page).toHaveURL('/crm/search')
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(heading).toBeVisible()
    await expect(table.getByRole('link')).toHaveText([record])
    if (isTask) await tasks.click()
    const results = isTask ? page.getByRole('table', { name: /^(Tasks|Задачи)$/ }) : table
    await expect(results.getByRole('link')).toHaveText([isTask ? task : record])
    await results.getByRole('link').click()
    await card.getByRole('button', { name: /^(Close|Закрыть)$/ }).click()
    await expect(heading).toBeVisible()
    await expect(results.getByRole('link')).toHaveText([isTask ? task : record])
    await results.getByRole('link').click()
    await card.locator('[data-card-tags]').getByRole('button', { name: label }).click()
    await expect(page).toHaveURL('/crm/search')
    await expect(card).toHaveCount(0)
    await expect(heading).toBeVisible()
    await expect(table.getByRole('link')).toHaveText([record])
  }
}
