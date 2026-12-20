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
// Register the handlers before editing an existing object. Its first change
// starts publication without a separate button click.
export async function saveDeal(page: Page, { ru, tab, fieldTypes = [], destination = '/crm/settings/Deal', change }: {
  ru?: boolean; tab?: string; fieldTypes?: object[]; destination?: string; change?: () => Promise<void>
} = {}) {
  const path = '**/api/web/admin/metadata'
  let revision = 'a'.repeat(64)
  let document: Definition | undefined
  // Keep the first write in flight during a compound edit. Each subsequent
  // write must use the revision returned for the preceding document.
  let release!: () => void
  const editing = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/web/admin/configuration/export', route => document ? route.fulfill({ json: {
    format: 'mpcrm.configuration', version: 1, objects: { Deal: document }, records: [],
  } }) : route.fallback())
  await page.route(path, async route => {
    if (route.request().method() === 'GET') return document ? route.fulfill({ json: {
      revision, relationTargets: [], fieldTypes, objects: [savedDealEntry(document)],
    } }) : route.fallback()
    const request = route.request()
    expect(request.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    const body = request.postDataJSON()
    expect(body.revision).toBe(revision)
    expect(Object.keys(body.objects)).toEqual(['Deal'])
    await editing
    document = body.objects.Deal
    revision = (revision === 'a'.repeat(64) ? 'b' : 'c').repeat(64)
    return route.fulfill({ json: { revision } })
  })
  const save = page.getByRole('button', { name: ru ? 'Сохранить' : 'Save', exact: true })
  if (change) await expect(save).toHaveCount(0)
  try {
    if (change) await change()
    else await save.click()
  } finally {
    release()
  }
  await expect(page.getByText(ru ? 'Изменения сохранены' : 'Changes saved', { exact: true })).toBeVisible()
  await expect(page).toHaveURL(destination)
  if (tab) await expect(page.getByRole('tab', { name: tab, exact: true, selected: true })).toBeVisible()
  await expect(save).toHaveCount(0)
  if (!document?.fields || !document.settings) throw new Error('Missing complete document in publication')
  return { ...document, fields: document.fields, settings: document.settings }
}
