import { expect, type Page } from '@playwright/test'
import type { Definition } from '../src/workspace/builder-model'

export function savedDealEntry(document: Definition) {
  const properties = (settings: Definition['settings']) => Object.entries(settings ?? {})
    .map(([key, value]) => ({ path: '/settings/' + key, editable: true, value }))
  return {
    key: 'Deal', instance: true, open: true, addFields: true, addRelations: true,
    properties: properties(document.settings),
    fields: Object.entries(document.fields ?? {}).map(([key, field]) => ({
      key, open: true, properties: [{ path: '/type', editable: false, value: field.type }, ...properties(field.settings)],
    })),
  }
}

// Keep the manager and the exported source on the same revision when the
// editor refreshes in place, including the first load after object creation.
// Register the handlers before editing an existing object. Its last change
// starts publication without a separate button click.
export async function saveDeal(page: Page, { ru, tab, fieldTypes = [], destination = '/crm/settings/Deal', change }: {
  ru?: boolean; tab?: string; fieldTypes?: object[]; destination?: string; change?: () => Promise<void>
} = {}) {
  const path = '**/api/web/admin/metadata'
  const revision = 'b'.repeat(64)
  let document: Definition | undefined
  await page.route('**/api/web/admin/configuration/export', route => document ? route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }) : route.fallback())
  await page.route(path, route => {
    if (route.request().method() === 'GET') return document ? route.fulfill({ json: {
      revision, relationTargets: [], fieldTypes, objects: [savedDealEntry(document)],
    } }) : route.fallback()
    document = route.request().postDataJSON().objects.Deal
    return route.fulfill({ json: { revision } })
  })
  const save = page.getByRole('button', { name: ru ? 'Сохранить' : 'Save', exact: true })
  if (change) await expect(save).toHaveCount(0)
  const [saved] = await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/api/web/admin/metadata') &&
      response.request().method() === 'POST'),
    change ? change() : save.click(),
  ])
  const request = saved.request()
  expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
  const body = request.postDataJSON()
  expect(body.revision).toBe('a'.repeat(64))
  expect(Object.keys(body.objects)).toEqual(['Deal'])
  await expect(page.getByText(ru ? 'Изменения сохранены' : 'Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(destination)
  if (tab) await expect(page.getByRole('tab', { name: tab, exact: true, selected: true })).toBeVisible()
  await expect(save).toHaveCount(0)
  return body.objects.Deal
}
