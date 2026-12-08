import { expect, test, type Locator } from '@playwright/test';

const fixture = process.env['MP_CRM_CONTACT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated contact field fixture server');
test.use({ viewport: { width: 1440, height: 1100 } });
test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/contact-fields.html`);
  await expect(page.getByRole('heading', { name: 'Контактные поля' })).toBeVisible();
});
function bounds(locator: Locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return {
      x: rect.x + window.scrollX,
      y: rect.y + window.scrollY,
      width: rect.width,
      height: rect.height,
    };
  });
}

test('autosaved email becomes a mail link after blur and stays editable while dirty or rejected', async ({
  page,
}) => {
  await page.locator('[data-automatic]').click();
  const email = page.locator('[data-inline] form').first();
  const input = email.locator('input');
  await input.focus();
  await input.fill('saved@example.com');
  await expect(email.locator('a')).toHaveCount(0);
  await expect(page.locator('[data-read-field="email"]')).toContainText('saved@example.com');
  await expect(email.locator('a')).toHaveCount(0);
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(email.locator('a[href="mailto:saved@example.com"]')).toBeVisible();
  await page.locator('[data-reject-save]').click();
  await input.focus();
  await input.fill('rejected@example.com');
  await input.press('Enter');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(input).toHaveValue('rejected@example.com');
  await expect(email.locator('a')).toHaveCount(0);
  await expect(email.locator('[role="status"]')).toHaveCount(0);
  await expect(page.locator('[data-read-field="email"]')).toContainText('saved@example.com');
  await input.focus();
  const retry = page.locator('[data-retry-field]');
  await expect(retry).toBeVisible();
  expect(await retry.evaluate((element) => element.closest('.inline-field-editor'))).toBeNull();
  await retry.click();
  await expect(page.locator('[data-read-field="email"]')).toContainText('rejected@example.com');
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(email.locator('a[href="mailto:rejected@example.com"]')).toBeVisible();
});

test('a server field rejection identifies the input and preserves all form edits for retry', async ({
  page,
}) => {
  const form = page.locator('[data-form]');
  const email = form.locator('[data-field-key="email"] input');
  const name = form.locator('[data-field-key="name"] input');
  await name.fill('Несохранённое название');
  await email.fill('rejected@example.com');
  await page.locator('[data-reject-save]').click();
  await form.locator('[data-save]').click();
  const message = page.locator('.page-messages').getByRole('alert');
  await expect(message).toContainText('Ошибка валидации');
  await expect(message).toContainText('Этот email уже используется');
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(name).not.toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveValue('rejected@example.com');
  await expect(name).toHaveValue('Несохранённое название');
  await expect(page.locator('[data-read-field="email"]')).toContainText('user@example.com');
  await email.fill('corrected@example.com');
  await form.locator('[data-save]').click();
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-read-field="email"]')).toContainText('corrected@example.com');
});

test('a validation alert has an opaque theme background fitted to its rounded outline', async ({
  page,
}) => {
  const form = page.locator('[data-form]');
  await form.locator('[data-field-key="email"] input').fill('rejected@example.com');
  await page.locator('[data-reject-save]').click();
  await form.locator('[data-save]').click();
  const alert = page.locator('.page-messages').getByRole('alert');
  const backdrop = alert.locator('..');
  for (const theme of ['light', 'dark']) {
    await page.locator('html').evaluate((html, mode) => (html.dataset.theme = mode), theme);
    const background = await page
      .locator('html')
      .evaluate((html) => getComputedStyle(html).backgroundColor);
    expect(background).toMatch(/^rgb\(/);
    await expect(backdrop).toHaveCSS('background-color', background);
    const radius = await alert.evaluate((element) => getComputedStyle(element).borderRadius);
    expect(parseFloat(radius)).toBeGreaterThan(0);
    await expect(backdrop).toHaveCSS('border-radius', radius);
    const [outline, surface] = await alert.evaluate((element) => [
      element.getBoundingClientRect().toJSON(),
      element.parentElement!.getBoundingClientRect().toJSON(),
    ]);
    expect(surface).toEqual(outline);
  }
});

test('correcting one inline draft clears its cross-field rejection and preserves another failed draft', async ({
  page,
}) => {
  const editors = page.locator('[data-inline] form');
  const email = editors.nth(0).locator('input');
  const website = editors.nth(2).locator('input');
  await website.focus();
  await website.fill('bad url');
  await website.press('Enter');
  await expect(website).toHaveAttribute('aria-invalid', 'true');
  await email.focus();
  await email.fill('crossfield@example.com');
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(editors.nth(1).locator('[aria-invalid=true]').first()).toBeVisible();
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');
  await expect(email).toHaveValue('crossfield@example.com');
  await email.focus();
  await email.fill('corrected@example.com');
  await email.press('Enter');
  await expect(page.locator('[data-read-field="email"]')).toContainText('corrected@example.com');
  await expect(editors.nth(1).locator('[aria-invalid=true]')).toHaveCount(0);
  await expect(website).toHaveAttribute('aria-invalid', 'true');
  await expect(website).toHaveValue('bad url');
});

test('inline errors float over unchanged field and neighbor bounds and return on hover', async ({
  page,
}, info) => {
  const email = page.locator('[data-inline] form').first();
  const input = email.locator('input');
  const next = page.locator('[data-inline] form').nth(1);
  await input.focus();
  const before = {
    field: await bounds(email),
    next: await bounds(next),
    input: await bounds(input),
  };
  await input.fill('broken@');
  await input.press('Enter');
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toBeVisible();
  const colors = await page.locator('.field-error-tooltip').evaluate((element) => {
    const style = getComputedStyle(element);
    const probe = document.createElement('span');
    probe.style.color = 'var(--ui-error)';
    element.append(probe);
    const expected = getComputedStyle(probe).color;
    probe.remove();
    return { background: style.backgroundColor, expected, color: style.color };
  });
  expect(colors.color).toBe('rgb(255, 255, 255)');
  expect(colors.background).toBe(colors.expected);
  expect({
    field: await bounds(email),
    next: await bounds(next),
    input: await bounds(input),
  }).toEqual(before);
  expect(
    await page
      .locator('[data-field-error-tooltip]')
      .evaluate((element) => element.closest('[data-inline]')),
  ).toBeNull();
  const description = await input.getAttribute('aria-describedby');
  expect(description).toBeTruthy();
  await expect(page.locator(`[id="${description}"]`)).toContainText(
    'Нужен корректный адрес электронной почты',
  );
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await input.hover();
  await expect(page.locator('[data-field-error-tooltip]')).toBeVisible();
  await page.screenshot({ path: info.outputPath('inline-validation-tooltip.png') });
});

test('create form scalar and array errors retain exact layout and invalid draft text', async ({
  page,
}, info) => {
  const emailField = page.locator('[data-form] [data-field-key="email"]');
  const phoneField = page.locator('[data-form] [data-field-key="phone"]');
  const input = emailField.locator('input');
  const before = { field: await bounds(emailField), next: await bounds(phoneField) };
  await input.fill('broken@');
  await page.locator('[data-save]').click();
  await expect(input).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toBeVisible();
  expect({ field: await bounds(emailField), next: await bounds(phoneField) }).toEqual(before);
  await input.fill('corrected@example.com');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(0);
  const emails = page.locator('[data-form] [data-field-key="emails"]');
  const phones = page.locator('[data-form] [data-field-key="phones"]');
  const addition = emails.locator('[data-collection-addition] input');
  const arrayBefore = { field: await bounds(emails), next: await bounds(phones) };
  await addition.fill('broken@');
  await addition.press('Enter');
  await expect(addition).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toBeVisible();
  expect({ field: await bounds(emails), next: await bounds(phones) }).toEqual(arrayBefore);
  await expect(addition).toHaveValue('broken@');
  await expect(emails.locator('[data-collection-row] input').first()).not.toHaveAttribute(
    'aria-invalid',
    'true',
  );
  await page.screenshot({ path: info.outputPath('array-validation-tooltip.png') });
});

test('settings field validation floats without moving the type selector', async ({ page }) => {
  await page.locator('[data-create-field]').click();
  const dialog = page.getByRole('dialog');
  const label = dialog.getByRole('textbox', { name: 'Название', exact: true });
  const type = dialog.getByRole('combobox', { name: 'Тип', exact: true });
  // The dialog is centered and animated independently of the fields it contains.
  // Compare the selector to its form, so a newly inserted inline error would move it.
  await type.click({ trial: true });
  const position = () =>
    type.evaluate((element) => {
      const field = element.getBoundingClientRect();
      const form = element.closest('fieldset')!.getBoundingClientRect();
      return {
        top: field.top - form.top,
        left: field.left - form.left,
        width: field.width,
        height: field.height,
      };
    });
  const before = await position();
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await label.focus();
  await expect(label).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toContainText('Введите название поля');
  expect(await position()).toEqual(before);
});

test('numeric field settings errors float without moving controls or replacing the rejected draft', async ({
  page,
}) => {
  await page.locator('[data-create-field]').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Название', exact: true }).fill('Число');
  await dialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill('number');
  await dialog.getByRole('combobox', { name: 'Тип', exact: true }).click();
  await page.getByRole('option', { name: 'Дробное число', exact: true }).click();
  const precision = dialog.getByRole('textbox', { name: 'Знаков после запятой' });
  const format = dialog.getByRole('textbox', { name: 'Формат', exact: true });
  const save = dialog.getByRole('button', { name: 'Сохранить', exact: true });
  await precision.fill('2');
  await dialog.evaluate((element) =>
    Promise.all(
      element
        .getAnimations({ subtree: true })
        .map((animation) => animation.finished.catch(() => undefined)),
    ),
  );
  const before = {
    precision: await bounds(precision),
    format: await bounds(format),
    save: await bounds(save),
  };
  await precision.fill('13');
  await expect(precision).toHaveValue('13');
  await expect(precision).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Введите число от 0 до 12',
  );
  expect({
    precision: await bounds(precision),
    format: await bounds(format),
    save: await bounds(save),
  }).toEqual(before);
  await save.click();
  await expect(dialog).toBeVisible();
  await expect(precision).toHaveValue('13');
  await expect(page.locator('[data-field-result]')).toBeEmpty();
  await precision.fill('3');
  await expect(precision).not.toHaveAttribute('aria-invalid', 'true');
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-field-result]')).toContainText('"precision":3');
});

test('working-hours validation and server rejection keep the dialog layout and draft for retry', async ({
  page,
}, info) => {
  await page.locator('[data-reject-hours]').click();
  await page
    .locator('[data-hours]')
    .getByRole('button', { name: /^Рабочие часы:/ })
    .click();
  const dialog = page.getByRole('dialog');
  const mode = dialog.getByRole('combobox', { name: 'Режим рабочих часов' });
  await mode.click();
  await page.getByRole('option', { name: 'Каждый день', exact: true }).click();
  const end = dialog.getByRole('group', { name: 'Конец интервала' });
  const hour = end.locator('[data-segment="hour"]');
  const minute = end.locator('[data-segment="minute"]');
  async function changeEnd(value: string) {
    await hour.click();
    await hour.pressSequentially(value);
    await minute.click();
    await minute.pressSequentially('00');
  }
  const apply = dialog.getByRole('button', { name: 'Применить', exact: true });
  await changeEnd('17');
  const before = { control: await end.boundingBox(), action: await apply.boundingBox() };
  await apply.click();
  await expect(page.locator('[data-field-error-tooltip]')).toContainText(
    'Рабочие интервалы пересекаются',
  );
  await expect(hour).toHaveAttribute('aria-valuenow', '17');
  await expect(minute).toHaveAttribute('aria-valuenow', '0');
  await expect(page.locator('[data-saved-hours]')).toHaveText('[]');
  expect({ control: await end.boundingBox(), action: await apply.boundingBox() }).toEqual(before);
  await hour.press('Backspace');
  await hour.press('Backspace');
  await expect(end).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-error-tooltip]')).toHaveCount(1);
  await expect(page.locator('[data-field-error-tooltip]')).toContainText('Укажите начало и конец');
  expect({ control: await end.boundingBox(), action: await apply.boundingBox() }).toEqual(before);
  await changeEnd('16');
  await apply.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-saved-hours]')).toContainText('1 09:00-16:00');
  await expect(page.locator('[data-notification-count]')).toHaveText('0');
  await page.screenshot({ path: info.outputPath('working-hours-retry.png') });
});

test('settings preserves an invalid pending array default and saves the corrected addition', async ({
  page,
}) => {
  await page.locator('[data-create-field]').click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Название', exact: true }).fill('Email');
  await dialog.getByRole('textbox', { name: 'Ключ', exact: true }).fill('defaultEmails');
  await dialog.getByRole('combobox', { name: 'Тип', exact: true }).click();
  await page.getByRole('option', { name: 'Несколько email', exact: true }).click();
  await dialog.getByRole('checkbox', { name: 'Значение по умолчанию', exact: true }).check();
  const addition = dialog.locator('[data-collection-addition] input');
  await addition.fill('broken@');
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(addition).toHaveValue('broken@');
  await expect(addition).toHaveAttribute('aria-invalid', 'true');
  await expect(page.locator('[data-field-result]')).toBeEmpty();
  await addition.fill('valid@example.com');
  await dialog.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator('[data-field-result]')).toContainText(
    '"defaultValue":["valid@example.com"]',
  );
});
