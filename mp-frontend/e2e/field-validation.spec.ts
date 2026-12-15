import { expect, test, type Locator, type Page } from '@playwright/test'
import feedback from '../resources/i18n/ru/feedback.json' with { type: 'json' }

test.skip(!!process.env.PLAYWRIGHT_BASE_URL, 'The field gallery is only served by Vite.')

const field = (page: Page, type: string) => page.locator('[data-field-type="' + type + '"]')

async function replaceAddress(editor: Locator, text: string) {
  // fill() selects before focusing. Enter edit mode first so it selects
  // the address that replaces the link, including after a failed commit.
  await editor.focus()
  await editor.fill(text)
}

test('pinned messages follow language changes and keep both linear values visible', async ({ page }) => {
  await page.goto('/e2e/components.html?fields&linear')
  const email = field(page, 'email').getByRole('textbox')
  const url = field(page, 'url').getByRole('textbox')
  for (const input of [email, url]) {
    await replaceAddress(input, input === url ? 'not valid' : 'not-valid')
    await input.press('Enter')
  }
  const popups = page.getByRole('tooltip').filter({ hasText: /email|http/ })
  await expect(popups).toHaveCount(2)
  await page.getByRole('radio', { name: 'English' }).click()
  await page.mouse.move(0, 0)
  await email.scrollIntoViewIfNeeded()
  await expect(popups.filter({ hasText: 'Check the email address.' })).toBeVisible()
  await expect(email).toHaveValue('not-valid')
  for (const width of [1100, 390]) {
    await page.setViewportSize({ width, height: 780 })
    await email.evaluate(node => node.scrollIntoView({ block: 'center' }))
    await expect.poll(() => page.evaluate(() => {
      const inputs = [...document.querySelectorAll('[data-field-type=email] input, [data-field-type=url] input')]
      return [...document.querySelectorAll('[role=tooltip][data-tone=danger]')].filter(el => {
        const box = el.getBoundingClientRect()
        return box.width && !inputs.some(input => {
          const value = input.getBoundingClientRect()
          return box.left < value.right && box.right > value.left && box.top < value.bottom && box.bottom > value.top
        })
      }).length
    })).toBe(2)
  }
  await email.fill('me@example.org')
  await expect(popups).toHaveCount(1)
  await replaceAddress(url, 'https://example.org')
  await expect(popups).toHaveCount(0)
})

const addresses = [
  {
    type: 'email', invalid: 'Studio <Mix@example.org>', message: feedback.invalid_email,
    input: ' Mix@ПРИМЕР.РФ ', normalized: 'Mix@пример.рф',
  },
  {
    type: 'url', invalid: 'https://example.org/%ZZ', message: feedback.invalid_url,
    input: '\u00a0https://Пример.РФ/Mix%20One?q=100%\u00a0', normalized: 'https://Пример.РФ/Mix%20One?q=100%',
  },
]

for (const { type, invalid, message, input, normalized } of addresses) {
  const visible = (text: string) => type === 'url' ? text.replace(/^\s*https:\/\//, '') : text
  test(type + ' checks on commit, keeps rejected text and normalizes only the accepted value', async ({ page }) => {
    await page.goto('/e2e/components.html?fields')
    const row = field(page, type)
    const editor = row.getByRole('textbox')
    const alert = row.getByRole('alert')
    await expect(editor).toHaveAttribute('inputmode', type)
    await replaceAddress(editor, invalid)
    await expect(alert).toHaveCount(0)
    if (type === 'email') await editor.press('Enter')
    else await editor.blur()
    await expect(alert).toHaveText(message)
    await expect(editor).toHaveValue(invalid)
    await expect(row.getByRole('link')).toHaveCount(0)
    await expect(editor).toHaveAttribute('aria-invalid', 'true')
    await expect(row.locator('[data-field-help=issue]')).toHaveAccessibleName(message)

    await replaceAddress(editor, input)
    await expect(alert).toHaveCount(0)
    await expect(editor).toHaveValue(visible(input))
    if (type === 'url') await expect(editor).toHaveAttribute('aria-description', 'https://')
    await editor.press('Enter')
    if (type === 'url') await expect(row.getByRole('link')).toHaveAttribute('href', normalized)
    else await expect(editor).toHaveValue(normalized)
    await expect(editor).not.toHaveAttribute('aria-invalid', 'true')

    await replaceAddress(editor, invalid)
    await expect(alert).toHaveCount(0)
    await editor.blur()
    await expect(alert).toHaveText(message)
    await editor.press('Escape')
    if (type === 'url') await expect(row.getByRole('link')).toHaveText(normalized)
    else await expect(editor).toHaveValue(normalized)
    await expect(alert).toHaveCount(0)
  })

  test('multi_' + type + ' blocks adding an invalid row and retains the last confirmed collection', async ({ page }) => {
    await page.goto('/e2e/components.html?fields')
    const list = field(page, 'multi_' + type)
    const rows = list.getByRole('textbox')
    const pending = rows.last()
    const alert = list.getByRole('alert')
    await expect(pending).toHaveAttribute('inputmode', type)
    await pending.fill(invalid)
    await expect(alert).toHaveCount(0)
    if (type === 'email') await pending.press('Enter')
    else await list.getByRole('button', { name: 'Добавить', exact: true }).click()
    await expect(alert).toHaveText('Строка 2. ' + message)
    await expect(rows).toHaveCount(2)
    await expect(pending).toHaveValue(visible(invalid))
    await expect(pending).toBeFocused()

    await pending.fill(input)
    await expect(alert).toHaveCount(0)
    await pending.press('Enter')
    await expect(rows).toHaveCount(3)
    await expect(rows.nth(1)).toHaveValue(visible(normalized))
    await expect(pending).toHaveValue('')

    await rows.nth(1).fill(invalid)
    await pending.fill(input)
    await pending.press('Enter')
    await expect(alert).toHaveText('Строка 2. ' + message)
    await expect(rows).toHaveCount(3)
    await expect(pending).toHaveValue(visible(input))
    await pending.press('Escape')
    if (type === 'url') await expect(list.getByRole('link').nth(1)).toHaveText(normalized)
    else await expect(rows.nth(1)).toHaveValue(normalized)
    await expect(pending).toHaveValue('')
    await expect(alert).toHaveCount(0)
  })
}

test('a contact validates against the selected kind and cancels all segments together', async ({ page }) => {
  await page.goto('/e2e/components.html?fields&linear')
  const row = field(page, 'contact')
  const kind = row.getByRole('combobox', { name: 'Способ связи' })
  const note = row.getByRole('textbox', { name: 'Метка контакта' })
  const alert = row.getByRole('alert')
  const url = row.locator('input[inputmode=url]')
  await note.fill('Временная')
  await kind.click()
  await page.getByRole('option', { name: 'Сайт' }).click()
  await expect(url).toHaveValue('studio@example.org')
  await expect(alert).toHaveCount(0)
  await url.press('Enter')
  await expect(alert).toHaveText(feedback.invalid_url)
  await expect(note).toHaveValue('Временная')
  await note.press('Escape')
  await expect(kind).toHaveText('Почта', { useInnerText: true })
  await expect(note).toHaveValue('Рабочий')
  await expect(row.locator('input[inputmode=email]')).toHaveValue('studio@example.org')
  await expect(alert).toHaveCount(0)
})

test('multi_contact keeps an invalid entry and its note until a valid address is confirmed', async ({ page }) => {
  await page.goto('/e2e/components.html?fields')
  const list = field(page, 'multi_contact')
  const emails = list.locator('input[inputmode=email]')
  const notes = list.getByRole('textbox', { name: 'Метка контакта' })
  const alert = list.getByRole('alert')
  await emails.last().fill('Mix@')
  await notes.last().fill('Вторая почта')
  await expect(alert).toHaveCount(0)
  await notes.last().blur()
  await expect(alert).toHaveText('Строка 2. ' + feedback.invalid_email)
  await expect(emails).toHaveCount(2)
  await expect(emails.last()).toHaveValue('Mix@')
  await expect(notes.last()).toHaveValue('Вторая почта')
  await emails.last().fill('Mix@EXAMPLE.ORG')
  await expect(alert).toHaveCount(0)
  await emails.last().press('Enter')
  await expect(emails).toHaveCount(3)
  await expect(emails.nth(1)).toHaveValue('Mix@example.org')
  await expect(notes.nth(1)).toHaveValue('Вторая почта')
  await expect(emails.last()).toHaveValue('')
  await expect(notes.last()).toHaveValue('')
})

for (const kind of ['decimal', 'currency']) {
  test(kind + ' keeps incomplete input, checks scale and commits a decimal comma without losing zeros', async ({ page }) => {
    await page.goto('/e2e/components.html?fields&linear')
    const row = field(page, kind)
    const input = row.getByRole('textbox')
    await input.fill('12,')
    await input.press('Enter')
    await expect(row.getByRole('alert')).toHaveText(feedback.incomplete_value)
    await expect(input).toHaveValue('12,')
    await input.fill('12,345')
    await input.press('Enter')
    await expect(row.getByRole('alert')).toHaveText(feedback.precision.replace('{precision}', '2'))
    await input.fill('12,30')
    await input.press('Enter')
    await expect(row.getByRole('alert')).toHaveCount(0)
    await expect(input).toHaveValue('12.30')
  })
}

for (const kind of ['integer', 'decimal', 'currency']) {
  test(kind + ' blocks invalid amounts on commit without losing the previous value', async ({ page }) => {
    await page.goto('/e2e/components.html?fields&linear')
    const row = field(page, kind)
    const input = row.getByRole('textbox')
    const previous = await input.inputValue()
    const alert = row.getByRole('alert')
    await input.fill('123x')
    await expect(alert).toHaveCount(0)
    await input.press('Enter')
    await expect(alert).toHaveText(kind === 'integer' ? feedback.invalid_integer : feedback.invalid_decimal)
    await expect(input).toHaveValue('123x')
    await input.fill('25')
    await expect(alert).toHaveCount(0)
    await input.press('Escape')
    await expect(input).toHaveValue(previous)
  })
}

test('unknown email and URL zones warn without blocking the edit or changing the saved value', async ({ page }) => {
  await page.goto('/e2e/components.html?fields')
  for (const [kind, text] of [['email', 'studio@example.orgваиваиватв'], ['url', 'example.orgsdvsdvsdv']]) {
    const row = field(page, kind)
    const input = row.getByRole('textbox')
    const warning = row.locator('[data-field-help=warning]')
    await replaceAddress(input, text)
    await expect(warning).toHaveCount(0)
    await input.press('Enter')
    await expect(row.getByRole('alert')).toHaveCount(0)
    await expect(warning).toHaveAccessibleName(new RegExp(text.split('.')[1]))
    await replaceAddress(input, kind === 'email' ? 'studio@example.org' : 'example.org')
    await expect(warning).toHaveCount(0)
    await input.press('Escape')
    if (kind === 'url') await expect(row.getByRole('link')).toHaveText('https://' + text)
    else await expect(input).toHaveValue(text)
    await expect(warning).toHaveCount(1)
  }
})

test('URL uses a separate, read-only protocol and preserves the complete address when copied', async ({ page }) => {
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'])
  await page.goto('/e2e/components.html?fields')
  const row = field(page, 'url')
  const input = row.getByRole('textbox')
  const link = row.getByRole('link')
  await expect(link).toHaveText('https://example.org')
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(row.getByText('https://', { exact: true })).toHaveCount(0)
  await input.click()
  await expect(link).toHaveCount(0)
  await input.clear()
  await input.pressSequentially('http://example.org/Mix')
  await expect(input).toHaveValue('example.org/Mix')
  await expect(input).toHaveAttribute('aria-description', 'http://')
  await input.press('Enter')
  await expect(link).toHaveAttribute('href', 'http://example.org/Mix')
  await row.getByRole('button', { name: 'Копировать значение' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('http://example.org/Mix')
  for (const protocol of ['ftp://', 'wss://']) {
    await replaceAddress(input, protocol + 'example.org')
    await expect(input).toHaveValue('example.org')
    await expect(input).toHaveAttribute('aria-description', protocol)
    await input.blur()
    await expect(row.getByRole('alert')).toHaveText(feedback.invalid_url)
    await expect(link).toHaveCount(0)
  }
  await input.press('Escape')
  await expect(link).toHaveText('http://example.org/Mix')
  await input.focus()
  await expect(input).toHaveValue('example.org/Mix')
  await expect(input).toHaveAttribute('aria-description', 'http://')
  await input.clear()
  await input.press('Enter')
  await expect(input).toHaveValue('')
  await expect(link).toHaveCount(0)
  await expect(row.getByText('https://', { exact: true })).toHaveCount(0)
})
