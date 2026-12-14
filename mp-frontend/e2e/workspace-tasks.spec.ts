import { expect, test } from './iam'

const task = 'ede08886-c59e-434d-bf36-30bf12e06c07'
const previous = 'b92ac30f-b9b4-43c9-b3f0-159831937f46'
const list = '95e91ce9-57c4-4858-8ff6-a30d92759293'
const folder = '7edf48d1-ec71-4383-8120-c0a2004ead72'
const member = '70856c2e-d298-4a59-9ef7-04ca5f558b96'

function field(key: string, type = 'short_text') {
  return { type, multiple: false, create: true, update: true,
    attributes: [{ key, role: 'value', kind: 'text', sortable: true }] }
}
function relation(key: string, target: string, multiple = false) {
  return { ...field(key, multiple ? 'relation_many' : 'relation'), relation: multiple ? 'many' : 'one', multiple,
    targets: [target], attributes: [
      { key: key + 'Id', role: 'id', kind: 'uuid', sortable: false },
      { key: key + 'Name', role: 'name', kind: 'text', sortable: false },
    ] }
}

const actions = ['read', 'create', 'update', 'relate', 'assign']
const shared = { revision: 'r', maxHops: 2, titleField: 'name' }
const schema = { ...shared, object: 'Task', fields: {
  name: field('name'), list: relation('list', 'TaskList'), assignee: relation('assignee', 'User'),
  status: { ...field('status', 'enum'), settings: { options: ['open', 'completed'] } },
  outcome: field('outcome', 'long_text'), predecessors: relation('predecessors', 'Task', true),
} }

test('a private list uses real task drafts, eligible members, predecessor preview and completion result', async ({ page, iam }) => {
  iam.state = 'authenticated'
  const path = '/api/web/records'
  const values: Record<string, unknown> = {}
  let version = 0
  let proposal: object | undefined
  const projected = () => ({ id: task, version, values, relationAccess: { list: { canOpen: true }, assignee: { canOpen: true } } })
  await page.route(/\/api\/web\/(records|tasks)(\/|$)/, async route => {
    const req = route.request()
    const endpoint = new URL(req.url()).pathname
    const send = (json: object) => route.fulfill({ json })
    const key = req.headers()['idempotency-key']
    if (req.method() !== 'GET') expect(req.headers()['x-csrf-token']).toBe('fixture-session-csrf')
    switch (req.method() + ' ' + endpoint) {
      case 'GET ' + path: return send({ revision: 'r', items: ['Task', 'TaskList', 'TaskFolder'].map(object =>
        ({ object, actions, navigation: object === 'Task' })) })
      case 'GET ' + path + '/Task/schema': return send(schema)
      case 'GET ' + path + '/TaskList/' + list:
        return send({ id: list, version: 3, values: { name: 'Production', private: true, members: [{ id: member }] } })
      case 'POST ' + path + '/TaskList/query':
        return send({ items: [{ id: list, version: 3, values: { name: 'Production', folderId: folder, folderName: 'Art studio' } }] })
      case 'POST ' + path + '/TaskFolder/query': return send({ items: [{ id: folder, version: 1, values: { name: 'Art studio' } }] })
      case 'POST ' + path + '/Task/drafts':
        expect(key).toBeTruthy()
        return send({ id: task, revision: 1, values: {} })
      case 'POST ' + path + '/User/query':
        expect(req.postDataJSON()).toMatchObject({ candidateField: 'assignee', source: { object: 'Task', id: task, draftRevision: 1 } })
        return send({ items: [{ id: member, version: 1, values: { name: 'Anna' } }, { id: previous, version: 2, values: { name: 'Ben' } }] })
      case 'PATCH ' + path + '/Task/drafts/' + task:
        expect(req.postDataJSON()).toEqual({ revision: 1, values: { name: 'Send designs', listId: list, assigneeId: member } })
        Object.assign(values, req.postDataJSON().values)
        return send({ id: task, revision: 2, values })
      case 'POST ' + path + '/Task/drafts/' + task + '/save':
        expect(key).toBeUndefined()
        expect(req.postDataJSON()).toEqual({ revision: 2 })
        Object.assign(values, { status: 'open', listName: 'Production', assigneeName: 'Anna', predecessors: [] })
        version = 1
        return send(projected())
      case 'POST ' + path + '/Task/capabilities': return send({ revision: 'r', items: [{ id: task, version, actions }] })
      case 'POST ' + path + '/Task/query':
        expect(req.postDataJSON()).toMatchObject({ candidateField: 'predecessors', source: { object: 'Task', id: task } })
        return send({ items: [{ id: previous, version: 2, values: { name: 'Approve draft' } }] })
      case 'POST /api/web/tasks/query':
        expect(req.postDataJSON()).toMatchObject({ scope: 'list', id: list })
        return send({ items: version ? [projected()] : [], total: version ? 1 : 0 })
      case 'POST /api/web/tasks/preview':
        expect(key).toBeUndefined()
        proposal = req.postDataJSON()
        expect(proposal).toEqual({ changes: [{ id: task, version, values: version === 1 ?
          { predecessors: [{ id: previous }] } : { status: 'completed', outcome: 'Delivered' } }] })
        return send({ items: [{ ...projected(), version: version + 1,
          values: { ...values, ...req.postDataJSON().changes[0].values } }] })
      case 'POST /api/web/tasks/apply':
        expect(key).toBeTruthy()
        expect(req.postDataJSON()).toEqual(proposal)
        version++
        Object.assign(values, req.postDataJSON().changes[0].values)
        return send({ items: [projected()] })
      default: return route.fallback()
    }
  })
  await page.goto('/crm/tasks/' + list)
  await expect(page.locator('[data-shell=menu]')).toContainText('Production')
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  await button('Task settings').click()
  await page.getByRole('menuitem', { name: 'Folders' }).click()
  await expect(page.getByRole('dialog')).toContainText('Art studio')
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
  await button('Quick task').click()
  await page.getByRole('textbox', { name: 'Name' }).fill('Send designs')
  await page.getByRole('combobox', { name: 'Assignee' }).click()
  await expect(page.getByRole('option', { name: 'Anna' })).toBeVisible()
  await expect(page.getByRole('option', { name: 'Ben' })).toHaveCount(0)
  await page.getByRole('option', { name: 'Anna' }).click()
  await button('Create').click()
  await expect(page.getByRole('listitem').filter({ hasText: 'Send designs' })).toContainText('Anna')
  await button('Task actions · Send designs').click()
  await page.getByRole('menuitem', { name: 'Dependencies' }).click()
  await page.getByRole('combobox', { name: 'Predecessors' }).click()
  await page.getByRole('option', { name: 'Approve draft' }).click()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('link', { name: 'Approve draft' })).toBeVisible()
  await button('Preview changes').click()
  await button('Apply changes').click()
  await button('Task actions · Send designs').click()
  await page.getByRole('menuitem', { name: 'Complete task' }).click()
  await page.getByRole('textbox', { name: 'Result' }).fill('Delivered')
  await button('Preview changes').click()
  await expect(page.getByRole('dialog')).toContainText('Delivered')
  await button('Apply changes').click()
  await expect(page.getByRole('listitem').filter({ hasText: 'Send designs' })).toContainText('Completed')
  expect(version).toBe(3)
})
