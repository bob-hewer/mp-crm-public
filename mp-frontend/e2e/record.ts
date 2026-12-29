import { expect, type Page } from '@playwright/test'
import labels from '../resources/i18n/ru/fields.json' with { type: 'json' }

export async function record(page: Page, { restricted = false, createdName = '' } = {}) {
  const updates: unknown[] = []
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  await page.route('**/api/web/records/Album/' + id, async route => {
    const request = route.request()
    expect(request.method()).toBe('PATCH')
    expect(request.headers()['x-csrf-token']).toBe('fixture')
    const body = request.postDataJSON()
    updates.push(body)
    if (body.values.name === '') {
      await route.fulfill({ status: 400, json: {
        error: 'validation_failed', issues: [{ object: 'Album', id, field: 'name', code: 'required', severity: 'error' }],
      } })
    } else {
      const values = { ...body.values }
      const relationAccess: Record<string, { canOpen: boolean }> = {}
      if (values.relatedId) {
        relationAccess.related = { canOpen: true }
        values.relatedName = values.relatedId.endsWith('000000000001') ? labels.studio
          : values.relatedId.endsWith('000000000002') ? labels.name : createdName
      }
      if (values.ownerId) {
        relationAccess.owner = { canOpen: true }
        values.ownerName = values.ownerId.endsWith('000000000002') ? labels.producer : labels.artist
      }
      await route.fulfill({ json: { id, version: body.version + 1, values, relationAccess } })
    }
  })
  await page.goto('/e2e/relations.html?record' + (restricted ? '&restricted' : ''))
  return updates
}
