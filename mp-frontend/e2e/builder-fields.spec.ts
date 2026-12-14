import { expect, test } from './iam'

test('finds a field type by its description and tries local choices without changing the default', async ({ iam, page }) => {
  iam.state = 'authenticated'
  const revision = 'a'.repeat(64)
  await page.routeWebSocket('**/api/web/live', ws => ws.onMessage(() => ws.send(JSON.stringify({ type: 'ready', cursor: 1 }))))
  await page.route('**/api/web/records', route => route.fulfill({ json: { revision, items: [] } }))
  await page.route('**/api/web/theme', route => route.fulfill({ json: {
    theme: { formatVersion: 1, revision: 1, values: {} }, personal: { revision: 1, values: {} }, canManage: true,
  } }))
  await page.route('**/api/web/admin/metadata', route => route.fulfill({ json: {
    revision, relationTargets: [], objects: [],
    fieldTypes: ['short_text', 'enum', 'multi_enum'].map(key => ({
      key, instanceOpen: true,
      properties: ['description', 'defaultValue'].map(name => ({ path: '/settings/' + name, editable: true })),
      composition: { attributes: [{ kind: 'text', role: 'value', suffix: '', storage: 'column' }] },
    })),
  } }))
  await page.route('**/api/web/admin/metadata/preview', route => route.fulfill({ json: {
    revision, candidate: 'b'.repeat(64),
    objects: [{ key: 'Deal', open: true, addFields: true, addRelations: true, fields: [{ key: 'priority', open: true }] }],
  } }))
  await page.goto('/crm/settings')
  const input = (name: string) => page.getByRole('textbox', { name, exact: true })
  const box = (name: string) => page.getByRole('combobox', { name, exact: true })
  await input('Object name').fill('Deals')
  await input('Object key').fill('Deal')
  await page.getByRole('button', { name: 'Add field' }).click()
  await input('Field name').fill('Priority')
  await input('Field key').fill('priority')
  await box('Field type').fill('multi_enum')
  await expect(page.getByRole('option')).toHaveCount(1)
  await box('Field type').fill('one option')
  await expect(page.getByRole('option')).toHaveCount(1)
  await expect(page.getByRole('option')).toContainText('Choose one option')
  await box('Field type').press('Enter')
  await expect(box('Field type')).toHaveValue('Single choice')
  await input('Description').last().fill('Delivery priority')
  await page.getByRole('textbox', { name: /Options/ }).fill('normal = Normal\nhigh = High')
  await box('Default value').click()
  await page.getByRole('option', { name: 'Normal' }).click()
  await page.getByRole('button', { name: 'Try field' }).click()
  await expect(box('Priority')).toContainText('Normal')
  await box('Priority').click()
  await page.getByRole('option', { name: 'High' }).click()
  await expect(box('Priority')).toContainText('High')
  await expect(box('Default value')).toContainText('Normal')
  await expect(page.locator('[data-field-usage=card]')).toHaveCount(0)
  const review = page.waitForRequest('**/api/web/admin/metadata/preview')
  await page.getByRole('button', { name: 'Preview', exact: true }).click()
  expect((await review).postDataJSON().objects.Deal.fields.priority).toEqual({ type: 'enum', settings: {
    label: 'Priority', description: 'Delivery priority', defaultValue: 'normal',
    options: [{ key: 'normal', label: 'Normal' }, { key: 'high', label: 'High' }],
  } })
  await expect(page.getByRole('button', { name: 'Publish', exact: true })).toBeVisible()
})
