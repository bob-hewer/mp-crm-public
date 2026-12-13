import { expect, type Page } from '@playwright/test'

export async function record(page: Page, { restricted = false } = {}) {
  const updates: unknown[] = []
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  await page.route('**/api/web/records/Album/' + id, async route => {
    const request = route.request()
    expect(request.method()).toBe('PATCH')
    expect(request.headers()['x-csrf-token']).toBe('fixture')
    const body = request.postDataJSON()
    updates.push(body)
    if (body.values.name === '') {
      await route.fulfill({ status: 400, json: { error: 'invalid_record' } })
    } else {
      await route.fulfill({ json: { id, version: body.version + 1, values: body.values } })
    }
  })
  await page.goto('/e2e/relations.html?record' + (restricted ? '&restricted' : ''))
  return updates
}
