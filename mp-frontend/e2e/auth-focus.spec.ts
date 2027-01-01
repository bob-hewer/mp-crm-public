import { expect, registration, test } from './iam'

test.use({ locale: 'en-US' })

for (const mode of ['login', 'setup', 'email', 'username'] as const) {
  test(`${mode} skips field hints between submit and password visibility in both directions`, async ({ page, iam }) => {
    const login = mode === 'login'
    const invited = !login && mode !== 'setup'
    if (mode === 'setup') iam.state = 'setup_required'
    if (mode === 'username') iam.invitation = { login: registration.login }
    await page.goto(login ? '/login' : invited ? '/register#invitationKey=fixture' : '/register')
    const form = page.getByRole('form')
    await expect(form).toBeVisible()
    const names = login ? ['Login', 'Password']
      : ['Full Name', ...(mode === 'email' ? [] : ['Email']), ...(mode === 'username' ? [] : ['Login']), 'Password']
    const remember = form.getByRole('checkbox', { name: 'Remember me' })
    await expect(remember).not.toBeChecked()
    const hints = form.locator('button[data-field-help=info]')
    await expect(hints).toHaveCount(login ? 1 : invited ? 2 : 3)
    const sequence = [
      ...names.map(name => form.getByLabel(name, { exact: true })), remember,
      form.getByRole('button', { name: login ? 'Sign in' : 'Register', exact: true }),
      form.getByRole('button', { name: 'Show password' }),
      page.getByRole('radio', { name: 'System theme' }), page.getByRole('radio', { name: 'English' }),
    ]
    for (const item of sequence) {
      await page.keyboard.press('Tab')
      await expect(item).toBeFocused()
      if (login && item === sequence[0]) {
        const hint = page.getByRole('tooltip')
        await expect(hint).toBeVisible()
        await expect(item).toHaveAccessibleDescription(await hint.innerText())
      }
      if (item === remember) {
        await page.keyboard.press('Space')
        await expect(remember).toBeChecked()
      }
    }
    for (const item of sequence.slice(0, -1).reverse()) {
      await page.keyboard.press('Shift+Tab')
      await expect(item).toBeFocused()
    }
    const eye = form.getByRole('button', { name: 'Show password' })
    const password = form.getByLabel('Password', { exact: true })
    const inputBox = await password.boundingBox()
    const eyeBox = await eye.boundingBox()
    expect(eyeBox!.x).toBeGreaterThan(inputBox!.x)
    expect(Math.abs(eyeBox!.y + eyeBox!.height / 2 - inputBox!.y - inputBox!.height / 2)).toBeLessThan(2)
    await eye.click()
    await expect(password).toHaveAttribute('type', 'text')
    await expect(password).toBeFocused()
    expect(iam.requests.some(request => request.url().endsWith('/register'))).toBe(false)
  })
}

test('inline actions follow narrow fields, errors and language changes without CSS anchors', async ({ page, iam }) => {
  iam.state = 'setup_required'
  await page.addInitScript(() => {
    const supports = CSS.supports.bind(CSS)
    CSS.supports = (property: string, value?: string) =>
      property === 'top' && value === 'anchor(top)' ? false :
        value === undefined ? supports(property) : supports(property, value)
  })
  await page.setViewportSize({ width: 320, height: 700 })
  await page.goto('/register')
  const form = page.getByRole('form')
  await form.getByRole('button', { name: 'Register' }).click()
  await expect(form.locator('button[data-field-help=issue]')).toHaveCount(4)
  const panels = page.locator('[role=tooltip][data-tone=danger]')
  await expect(panels).toHaveCount(1)
  await form.getByLabel('Password', { exact: true }).focus()
  await expect(panels).toHaveCount(1)
  const checkSlots = async () => {
    await expect.poll(() => form.evaluate(node => {
      const slots = [...node.querySelectorAll('span[style*="anchor-name"]')].map(el => el.getBoundingClientRect())
      const actions = [...node.querySelectorAll('span[style*="position-anchor"] button')]
      return actions.filter(el => {
        const rect = el.getBoundingClientRect()
        return slots.some(slot => Math.abs(slot.x - rect.x) < 1 && Math.abs(slot.y - rect.y) < 1)
      }).length
    })).toBe(5)
  }
  await checkSlots()
  await page.getByRole('radio', { name: 'Русский' }).click()
  await page.setViewportSize({ width: 280, height: 700 })
  await checkSlots()
  await form.getByRole('button', { name: 'Показать пароль' }).click()
  await expect(form.getByLabel('Пароль', { exact: true })).toBeFocused()
  await expect(form.getByLabel('Пароль', { exact: true })).toHaveAttribute('type', 'text')
})
