import { expect, test, type Locator, type Page } from '@playwright/test'

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The isolated record fixture is only served by Vite.')

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const singerId = 'ce9100b6-47f4-4d37-b6ee-000000000003'
const firstId = 'ce9100b6-47f4-4d37-b6ee-000000000001'
const path = '/api/web/records/Album/' + id

function delayResponse() {
  let resolve!: () => void
  const promise = new Promise<void>(release => { resolve = release })
  return { promise, resolve }
}

// Cancelling the modal discards only the choices made inside it.
async function clearAndDismiss(page: Page, field: Locator, escape: boolean, hint: string | null = null) {
  const links = field.locator('a')
  const count = await links.count()
  await field.locator('button[aria-label="Очистить"], .tag-frame button').first().click()
  await expect(links).toHaveCount(count - 1)
  await field.locator('button[aria-haspopup="dialog"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  if (escape) {
    await dialog.getByRole('checkbox').first().click()
    await page.keyboard.press('Escape')
  } else {
    await dialog.getByRole('button', { name: 'Закрыть' }).click()
  }
  await expect(dialog).toBeHidden()
  await expect(field).toHaveAttribute('data-field-mode', 'view')
  await expect(field.getByRole('alert')).toHaveCount(0)
  await expect(links).toHaveCount(count - 1)
  const input = field.locator('input[role="combobox"]')
  await expect(input).not.toBeFocused()
  expect(await input.getAttribute('placeholder')).toBe(hint)
}

for (const poly of [false, true]) {
  const kind = poly ? 'parent' : 'relation'
  for (const presentation of ['link', 'tag']) {
    test(`${kind} ${presentation} keeps the cleared value through picker dismissal and PATCH`, async ({ page }) => {
      const field = page.locator(`[data-presentation="${presentation}"] [data-field-type="${kind}"]`).last()
      const empty = poly ? { relatedId: null, relatedParentType: null } : { ownerId: null }
      const seed = poly && presentation === 'link'
      const updates: unknown[] = []
      const delay = delayResponse()
      await page.route('**' + path, async route => {
        const { version, values } = route.request().postDataJSON()
        if (seed && values.relatedId) {
          await route.fulfill({ json: { id, version: 5, values: { ...values, relatedName: 'Северный звук' },
            relationAccess: { related: { canOpen: true } } } })
          return
        }
        updates.push({ version, values })
        if (!values.name) await delay.promise
        await route.fulfill({ json: { id, version: version + 1, values } })
      })
      await page.goto('/e2e/relations.html?record&all')
      if (seed) {
        await field.locator('input[role="combobox"]').click()
        await page.getByRole('option').filter({ hasText: 'Северный звук' }).first().click()
      }
      await expect(field.getByRole('link')).toHaveCount(1)
      const version = seed ? 5 : 4
      try {
        await clearAndDismiss(page, field, presentation === 'tag')
        await expect.poll(() => updates).toEqual([{ version, values: empty }])
      } finally {
        delay.resolve()
      }
      await editTitle(page)
      await expect.poll(() => updates).toEqual([{ version, values: empty }, { version: version + 1, values: { name: 'Весна' } }])
      await expect(field.locator('a')).toHaveCount(0)
      await expect(field.locator('input[role="combobox"]')).toHaveValue('')
    })
  }

  for (const presentation of ['rows', 'tags']) {
    test(`${kind}_many ${presentation} saves only the cleared member and preserves restricted members`, async ({ page }) => {
      const field = page.locator(`[data-presentation="${presentation}"] [data-field-type="${kind}_many"]`)
      const key = poly ? 'connections' : 'people'
      const object = poly ? 'Project' : 'User'
      const member = poly ? firstId : 'ce9100b6-47f4-4d37-b6ee-000000000002'
      const hidden = poly ? 'Северный звук' : 'Алёна Журавлёва'
      const relation = path + '/relations/' + key
      const calls: string[] = []
      const delay = delayResponse()
      await page.route('**' + path + '**', async route => {
        const request = route.request()
        const url = new URL(request.url())
        calls.push(request.method() + ' ' + url.pathname + url.search)
        expect(request.headers()['idempotency-key']).toBeTruthy()
        if (request.method() === 'POST') {
          expect(request.postDataJSON()).toEqual({ version: 4, add: [], remove: [{ object, id: member }] })
          await delay.promise
          await route.fulfill({ json: { id, version: 9, values: { [key]: [{ name: hidden, canOpen: false }] } } })
        } else {
          expect(request.postDataJSON()).toEqual({ version: 9, values: { name: 'Весна' } })
          await route.fulfill({ json: { id, version: 10, values: { name: 'Весна' } } })
        }
      })
      await page.goto('/e2e/relations.html?record&all&restricted')
      await expect(field.getByRole('link')).toHaveCount(1)
      const deletion = 'POST ' + relation + '/delta'
      try {
        const rows = presentation === 'rows'
        await clearAndDismiss(page, field, rows, rows ? 'Добавить связь' : null)
        await expect.poll(() => calls).toEqual([deletion])
        await expect(field.getByText(hidden, { exact: true })).toBeVisible()
      } finally {
        delay.resolve()
      }
      await editTitle(page)
      await expect.poll(() => calls).toEqual([deletion, 'PATCH ' + path])
      await expect(field.locator('a')).toHaveCount(0)
      await expect(field.getByText(hidden, { exact: true })).toBeVisible()
    })
  }
}

async function editTitle(page: Page) {
  const title = page.locator('[data-field-type="short_text"]').getByRole('textbox')
  await title.fill('Весна')
  await title.press('Enter')
}

test('an earlier save cannot restore the link while a clear is waiting for its turn', async ({ page }) => {
  const field = page.locator('[data-presentation="link"] [data-field-type="relation"]').last()
  const delay = delayResponse()
  const requests: unknown[] = []
  const secondId = 'ce9100b6-47f4-4d37-b6ee-000000000002'
  await page.route('**' + path, async route => {
    const { version, values } = route.request().postDataJSON()
    requests.push({ version, values })
    if (values.ownerId) {
      await delay.promise
      await route.fulfill({ json: { id, version: 5, values: { ...values, ownerName: 'Максим Котов' },
        relationAccess: { owner: { canOpen: true } } } })
      return
    }
    await route.fulfill({ json: { id, version: version + 1, values } })
  })
  await page.goto('/e2e/relations.html?record')
  await field.getByRole('button', { name: 'Поиск' }).click()
  await page.getByRole('checkbox', { name: 'Максим Котов' }).click()
  await page.getByRole('button', { name: 'Применить' }).click()
  await expect(field.getByRole('link')).toHaveText('Максим Котов')
  try {
    await clearAndDismiss(page, field, false)
    expect(requests).toEqual([{ version: 4, values: { ownerId: secondId } }])
  } finally {
    delay.resolve()
  }
  await editTitle(page)
  await expect.poll(() => requests).toEqual([
    { version: 4, values: { ownerId: secondId } },
    { version: 5, values: { ownerId: null } },
    { version: 6, values: { name: 'Весна' } },
  ])
  await expect(field.locator('a')).toHaveCount(0)
})

test('a rejected clear keeps an editable error and Escape can restore the saved relation', async ({ page }) => {
  const field = page.locator('[data-presentation="tag"] [data-field-type="relation"]').last()
  const delay = delayResponse()
  await page.route('**' + path, async route => {
    expect(route.request().postDataJSON()).toEqual({ version: 4, values: { ownerId: null } })
    await delay.promise
    await route.fulfill({ status: 400, json: {
      error: 'validation_failed', issues: [{ object: 'Album', id, field: 'owner', code: 'required', severity: 'error' }],
    } })
  })
  await page.goto('/e2e/relations.html?record&all')
  await expect(field.getByRole('link')).toHaveCount(1)
  try {
    await clearAndDismiss(page, field, false)
  } finally {
    delay.resolve()
  }
  await expect(field.getByRole('alert')).toHaveClass('sr-only')
  await expect(field.locator('[data-field-help=issue]')).toBeVisible()
  await expect(field.locator('a')).toHaveCount(0)
  await field.getByRole('combobox').press('Escape')
  await expect(field.getByRole('alert')).toHaveCount(0)
  await expect(field.getByRole('link')).toHaveText('Алёна Журавлёва')
})

test('one polymorphic delta replaces a studio without removing a contact with the same ID', async ({ page }) => {
  const field = page.locator('[data-presentation="tags"] [data-field-type="parent_many"]')
  const calls: string[] = []
  const relation = path + '/relations/connections'
  const members = [
    { id: firstId, parentType: 'Company', name: 'Северный звук', canOpen: true },
    { id: 'ce9100b6-47f4-4d37-b6ee-000000000002', parentType: 'Project', name: 'Девять песен', canOpen: true },
    { id: firstId, parentType: 'Contact', name: 'Алёна Журавлёва', canOpen: true },
  ]
  await page.route('**' + path + '**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    calls.push(request.method() + ' ' + url.pathname + url.search)
    expect(request.headers()['idempotency-key']).toBeTruthy()
    expect(request.postDataJSON()).toEqual({
      version: 4, add: [{ object: 'Contact', id: singerId }], remove: [{ object: 'Company', id: firstId }],
    })
    members[0] = { id: singerId, parentType: 'Contact', name: 'Соня Левина', canOpen: true }
    await route.fulfill({ json: { id, version: 5, values: { connections: members } } })
  })
  await page.goto('/e2e/relations.html?record&all')
  await field.getByRole('button', { name: 'Поиск' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('checkbox', { name: 'Северный звук, Компания' }).click()
  await dialog.getByRole('checkbox', { name: 'Соня Левина, Контакт' }).click()
  expect(calls).toEqual([])
  await dialog.getByRole('button', { name: 'Применить' }).click()
  await expect.poll(() => calls).toEqual(['POST ' + relation + '/delta'])
  await expect(field.getByRole('link', { name: 'Соня Левина' })).toHaveAttribute('href', '#/records/Contact/' + singerId)
  await expect(field.getByRole('link', { name: 'Алёна Журавлёва' })).toHaveAttribute('href', '#/records/Contact/' + firstId)
  await expect(field.getByRole('link')).toHaveCount(3)
})

test('removing a row and selecting another member stages one delta until Enter', async ({ page }) => {
  const changes: unknown[] = []
  await page.route('**' + path + '/relations/people/delta', route => {
    changes.push(route.request().postDataJSON())
    return route.fulfill({ json: { id, version: 5, values: { people: [
      { id: 'ce9100b6-47f4-4d37-b6ee-000000000002', name: 'Максим Котов', canOpen: true },
      { id: singerId, name: 'Соня Левина', canOpen: true },
    ] } } })
  })
  await page.goto('/e2e/relations.html?record&all')
  const field = page.locator('[data-presentation=rows] [data-field-type=relation_many]')
  await field.getByRole('button', { name: 'Очистить' }).first().click()
  const input = field.getByRole('combobox')
  await expect(input).toBeFocused()
  expect(changes).toEqual([])
  await input.fill('Соня')
  await page.getByRole('option', { name: /Соня Левина/ }).click()
  await expect(input).toBeFocused()
  expect(changes).toEqual([])
  await input.press('Enter')
  await expect.poll(() => changes).toEqual([{
    version: 4, add: [{ object: 'User', id: singerId }], remove: [{ object: 'User', id: firstId }],
  }])
  await expect(input).not.toBeFocused()
})
