import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_CONTACT_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated contact field fixture server');
test.use({ viewport: { width: 1440, height: 1100 } });
test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/contact-fields.html`);
  await expect(page.getByRole('heading', { name: 'Контактные поля' })).toBeVisible();
});

test('email and URL link focus stays in view mode while an empty-area click starts editing', async ({
  page,
}) => {
  await expect(page.locator('[data-inline] a[href="mailto:user@example.com"]')).toBeVisible();
  await expect(page.locator('[data-inline] a[href="https://example.com/"]')).toBeVisible();
  const email = page.locator('[data-inline] form').first();
  await email.locator('a').focus();
  await expect(email).not.toHaveAttribute('data-edit-session');
  await email.locator('.record-control').click({ position: { x: 500, y: 12 } });
  await expect(email).toHaveAttribute('data-edit-session', 'true');
  await expect(email.locator('input')).toBeFocused();
  await email.locator('input').press('Escape');
  await expect(email.locator('a')).toBeVisible();
});

test('phone rows meet their add or remove button at a straight edge even while editing', async ({
  page,
}) => {
  const rows = page.locator('[data-form] [data-field-key="phones"] .collection-editor__row');
  await expect(rows).toHaveCount(3);
  for (const row of await rows.all()) {
    const input = row.locator('input[type="tel"]');
    const action = row.locator(':scope > button').last();
    for (const focused of [false, true]) {
      if (focused) await input.click();
      await expect(input).toHaveCSS('border-top-right-radius', '0px');
      await expect(action).toHaveCSS('border-top-left-radius', '0px');
      const field = (await input.boundingBox())!;
      const button = (await action.boundingBox())!;
      expect(Math.abs(button.x - field.x - field.width)).toBeLessThanOrEqual(1);
      expect(button.height).toBe(field.height);
    }
  }
});

test('shared Save normalizes international numbers and pending array items and rejects incomplete numbers', async ({
  page,
}) => {
  const phone = page.locator('[data-form] [data-field-key="phone"] input[type="tel"]');
  await phone.fill('+1 (213) 373-4253');
  await expect(phone).toHaveValue('213 373 4253');
  await expect(
    page.locator('[data-form] [data-field-key="phone"] [data-phone-control]'),
  ).toHaveAttribute('data-phone-country', 'US');
  await page.locator('[data-save]').click();
  await expect(page.locator('[data-result]')).toContainText('"phone":"+12133734253"');
  await page
    .locator('[data-form] [data-field-key="emails"] [data-collection-addition] input')
    .fill('third@EXAMPLE.COM');
  await page.locator('[data-save]').click();
  await expect(page.locator('[data-result]')).toContainText('third@example.com');
  await phone.fill('1234');
  await page.locator('[data-save]').click();
  await expect(page.locator('[data-result]')).toHaveText('null');
  await phone.fill('+7 (987) 654-32-10');
  await page.locator('[data-save]').click();
  await expect(page.locator('[data-result]')).toContainText('+79876543210');
});

test('unchanged migrated errors remain visible and do not enter an unrelated patch; controls fit a narrow screen', async ({
  page,
}, info) => {
  await page.locator('[data-legacy]').click();
  await expect(page.locator('[data-inline] input[type="tel"]')).toHaveValue(
    'старый неверный телефон',
  );
  await page.locator('[data-form] [data-field-key="name"]').getByRole('textbox').fill('Новое имя');
  await page.locator('[data-save]').click();
  await expect(page.locator('[data-result]')).toHaveText('{"name":"Новое имя"}');
  await page.screenshot({ path: info.outputPath('contact-fields-desktop.png'), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.locator('[data-inline] input[type="tel"]')).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
  ).toBe(false);
  await page.screenshot({ path: info.outputPath('contact-fields-narrow.png'), fullPage: true });
});

test('saving the global format immediately updates inherited field display and copied values', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const preview = page.locator('[data-read-field="phone"]');
  await expect(preview.locator('input')).toHaveValue('+7 987 654 32 10');
  await page.getByRole('combobox', { name: 'Формат отображения', exact: true }).click();
  await expect(page.getByRole('option')).toHaveText([
    'Формат страны',
    'Международный',
    'Без разделителей',
    'Пробелы',
    'Скобки и дефисы',
  ]);
  await page.getByRole('option', { name: 'Без разделителей', exact: true }).click();
  await page
    .locator('#phone-defaults')
    .getByRole('button', { name: 'Сохранить', exact: true })
    .click();
  await expect(preview.locator('input')).toHaveValue('+79876543210');
  await preview.hover();
  await preview.locator('[data-copy-value]').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('+79876543210');
});

test('phone settings keep flags and the unified record field uses the calling code in leading', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const defaults = page.locator('#phone-defaults');
  await defaults.locator('[aria-label="Страна по умолчанию"]').click();
  await page.getByRole('option').filter({ hasText: 'Германия +49' }).click();
  await expect(defaults.locator('[aria-label="Страна по умолчанию"]')).toContainText('🇩🇪');
  await expect(defaults.locator('[aria-label="Страна по умолчанию"]')).toHaveCSS(
    'font-family',
    /MP CRM Country Flags/,
  );
  expect(
    await page.evaluate(async () => {
      const faces = await document.fonts.load('16px "MP CRM Country Flags"', '🇩🇪🇷🇺🇺🇸');
      return faces.length > 0 && faces.every((font) => font.status === 'loaded');
    }),
  ).toBe(true);
  await defaults.locator('[aria-label="Страна по умолчанию"]').click();
  await page.getByRole('option', { name: 'Выбрать', exact: true }).click();
  await expect(defaults.locator('[aria-label="Страна по умолчанию"]')).toHaveText('Выбрать');
  const save = defaults.getByRole('button', { name: 'Сохранить', exact: true });
  await save.click();
  await expect(save).toBeDisabled();
  await page.locator('[data-create-field]').click();
  const dialog = page.getByRole('dialog');
  for (const type of ['Телефон', 'Несколько телефонов']) {
    await dialog.getByRole('combobox', { name: 'Тип', exact: true }).click();
    await page.getByRole('option', { name: type, exact: true }).click();
    await expect(dialog.locator('[aria-label="Страна по умолчанию"]')).toBeVisible();
    await dialog.locator('[aria-label="Страна по умолчанию"]').click();
    await page.getByRole('option').filter({ hasText: 'Германия +49' }).click();
    await expect(dialog.locator('[aria-label="Страна по умолчанию"]')).toContainText('🇩🇪');
    await expect(page.locator('[role="listbox"]')).toHaveCount(0);
    await dialog
      .getByRole('combobox', { name: 'Формат отображения', exact: true })
      .press('ArrowDown');
    await page.getByRole('option', { name: 'Из общих настроек', exact: true }).click();
    await expect(page.locator('[role="listbox"]')).toHaveCount(0);
  }
  await page.screenshot({ path: info.outputPath('phone-field-settings.png'), fullPage: true });
  await dialog.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(page.locator('[role="dialog"]')).toHaveCount(0);
  const recordPhone = page.locator('[data-inline] [data-phone-control]').first();
  const phoneInput = recordPhone.locator('input[type="tel"]');
  const country = recordPhone.locator('[data-slot="leading"] [aria-label="Страна и код"]');
  const reservesTrailingSpace = () =>
    phoneInput.evaluate((input) => {
      const trailing = input.parentElement?.querySelector('[data-slot="trailing"]');
      return (
        !!trailing &&
        Number.parseFloat(getComputedStyle(input).paddingInlineEnd) >=
          trailing.getBoundingClientRect().width
      );
    });
  await expect(country).toHaveCount(0);
  await expect(recordPhone.locator('[data-slot="trailing"] a[href^="tel:"]')).toHaveCount(0);
  await expect.poll(reservesTrailingSpace).toBe(true);
  await phoneInput.click();
  await phoneInput.fill('9876543210');
  await expect(recordPhone.locator('[data-slot="trailing"] [data-clear-value]')).toBeVisible();
  await expect.poll(reservesTrailingSpace).toBe(true);
  await expect(country).toHaveCSS('box-shadow', 'none');
  await country.click();
  await expect(recordPhone).toHaveAttribute('data-field-overlay-active', 'true');
  await page.getByRole('option').filter({ hasText: 'Германия +49' }).click();
  await expect(country).toHaveText('+49');
  await expect(phoneInput).toBeFocused();
  await expect
    .poll(() => phoneInput.inputValue().then((value) => value.replace(/\D/g, '')))
    .toBe('9876543210');
  expect(errors).toEqual([]);
});

test('invalid contact drafts stay visibly editable on blur and Enter, and server rejections never change saved values', async ({
  page,
}, info) => {
  const email = page.locator('[data-inline] form').first();
  await email.locator('.record-control').click({ position: { x: 500, y: 12 } });
  await email.locator('input').fill('broken@');
  await email.locator('input').press('Enter');
  await expect(email.locator('[data-field-error]')).toBeVisible();
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(email).toHaveAttribute('data-edit-session', 'true');
  await expect(email.locator('input')).toHaveValue('broken@');
  await expect(email.locator('input')).toHaveAttribute('aria-invalid', 'true');
  await expect(email.locator('a')).toHaveCount(0);
  await page.locator('[data-reject-save]').click();
  await email.locator('input').fill('rejected@example.com');
  await email.locator('input').press('Enter');
  await expect(email.locator('[data-field-error]')).toContainText(
    'Проверьте введённые значения и повторите попытку.',
  );
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(email.locator('input')).toHaveValue('rejected@example.com');
  await expect(email.locator('a')).toHaveCount(0);
  await expect(page.locator('[data-read-field="email"]')).toContainText('user@example.com');
  await expect(page.locator('[data-notification-count]')).toHaveText('0');
  await page.screenshot({ path: info.outputPath('inline-email-error.png'), fullPage: true });
  await email.locator('input').fill('corrected@example.com');
  await email.locator('input').press('Enter');
  await expect(email.locator('[data-field-error]')).toHaveCount(0);
  await expect(page.locator('[data-read-field="email"]')).toContainText('corrected@example.com');
});

test('automatic contact saving preserves a server-rejected draft and has no saved indicator', async ({
  page,
}) => {
  await page.locator('[data-automatic]').click();
  await page.locator('[data-reject-save]').click();
  const email = page.locator('[data-inline] form').first();
  await email.locator('.record-control').click({ position: { x: 500, y: 12 } });
  await email.locator('input').fill('rejected@example.com');
  await email.locator('input').press('Enter');
  await expect(email.locator('[data-field-error]')).toContainText(
    'Проверьте введённые значения и повторите попытку.',
  );
  await page.getByRole('heading', { name: 'Контактные поля' }).click();
  await expect(email.locator('input')).toHaveValue('rejected@example.com');
  await expect(email.locator('a')).toHaveCount(0);
  await expect(email.locator('[role="status"]')).toHaveCount(0);
  await expect(page.locator('[data-read-field="email"]')).toContainText('user@example.com');
  await expect(page.locator('[data-notification-count]')).toHaveText('0');
});

test('field types are localized in Russian and English with each array beside its scalar and explicit email uniqueness', async ({
  page,
}) => {
  for (const language of ['ru', 'en']) {
    await page.goto(`${fixture}/tests/fixtures/contact-fields.html?language=${language}`);
    await page.locator('[data-create-field]').click();
    const dialog = page.getByRole('dialog');
    const russian = language === 'ru';
    await dialog.getByRole('combobox', { name: russian ? 'Тип' : 'Type', exact: true }).click();
    const choices = (await page.getByRole('option').allTextContents()).map((label) => label.trim());
    for (const [scalar, multiple] of russian
      ? [
          ['Строка', 'Массив строк'],
          ['Ссылка', 'Массив ссылок'],
          ['Email', 'Несколько email'],
          ['Телефон', 'Несколько телефонов'],
          ['Список', 'Множественный список'],
        ]
      : [
          ['Text', 'Text array'],
          ['URL', 'Multiple URLs'],
          ['Email', 'Multiple emails'],
          ['Phone', 'Multiple phones'],
          ['Select', 'Multiple select'],
        ]) {
      const position = choices.indexOf(scalar!);
      expect(position).toBeGreaterThanOrEqual(0);
      expect(choices[position + 1]).toBe(multiple);
    }
    expect(choices.some((label) => label.includes('_'))).toBe(false);
    await page.getByRole('option', { name: 'Email', exact: true }).click();
    const unique = dialog.getByRole('checkbox', {
      name: russian ? 'Уникальный' : 'Unique',
      exact: true,
    });
    await expect(unique).toBeChecked();
    await unique.uncheck();
    await dialog
      .getByRole('textbox', { name: russian ? 'Название' : 'Label', exact: true })
      .fill('Email');
    await dialog
      .getByRole('textbox', { name: russian ? 'Ключ' : 'Key', exact: true })
      .fill('contactEmail');
    await dialog.getByRole('button', { name: russian ? 'Сохранить' : 'Save', exact: true }).click();
    await expect(page.locator('[data-field-result]')).toContainText('"unique":false');
  }
});

test('quiet phone fields accept international keyboard entry and clipboard paste', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const phone = page.locator('[data-inline] [data-phone-control]').first();
  const input = phone.locator('input[type="tel"]');

  await input.focus();
  await input.fill('');
  await input.pressSequentially('+442079460018');
  await expect(phone).toHaveAttribute('data-phone-country', 'GB');
  await input.press('Enter');
  await expect(input).toHaveValue(/^\+44/);
  await expect(phone.locator('[data-phone-country-selector]')).toHaveCount(0);

  await input.focus();
  await page.evaluate(() => navigator.clipboard.writeText('+12133734253'));
  await input.press('Control+a');
  await input.press('Control+v');
  await expect(phone).toHaveAttribute('data-phone-country', 'US');
  await input.press('Enter');
  await expect(input).toHaveValue(/^\+1/);
  await expect(phone.locator('[data-phone-country-selector]')).toHaveCount(0);
});
