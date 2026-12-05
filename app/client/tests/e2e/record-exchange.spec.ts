import type * as ExcelJS from 'exceljs-community';
import { test, expect, chromium, firefox, webkit, devices, type Page } from '@playwright/test';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an isolated Vite fixture server');
const samples = process.env['MP_CRM_EXCHANGE_SAMPLE_DIR'];

for (const extension of ['csv', 'xlsx']) {
  test('maps ' + extension + ' columns and configures a new field', async ({ page }) => {
    await page.goto(fixture + '/tests/fixtures/record-exchange.html');
    const dialog = page.getByRole('dialog');
    const upload = dialog.locator('input[type=file]');
    const headers = ['Имя артиста', 'Контакт', 'Дата создания', 'Контакт - Имя'];
    if (samples) await upload.setInputFiles(join(samples, 'Артисты.' + extension));
    else {
      const row = ['Private artist', 'Private contact', '2026-01-01', 'Private name'];
      const { Workbook } = createRequire(import.meta.url)('exceljs-community') as typeof ExcelJS;
      const book = new Workbook();
      book.addWorksheet('Артисты').addRows([headers, row]);
      await upload.setInputFiles({
        name: 'Артисты.' + extension,
        mimeType: 'application/octet-stream',
        buffer:
          extension === 'csv'
            ? Buffer.from([headers, row].map((cells) => cells.join(';')).join('\n'))
            : Buffer.from(await book.xlsx.writeBuffer()),
      });
    }
    await expect(dialog.getByText('Сопоставление столбцов')).toBeVisible();
    await expect(dialog.getByText('Контакт - Имя', { exact: true })).toBeVisible();
    await expect(
      dialog.getByRole('button', { name: 'Поле для столбца 1', exact: true }),
    ).toHaveText(/Имя артиста/);
    await expect(
      dialog.getByText(/Перед импортом рекомендуется выполнить импорт объектов/),
    ).toContainText('Контакты');
    const selectors = dialog.locator('[aria-label^="Действие для столбца"]');
    await expect(selectors).toHaveCount(samples ? 15 : 4);
    await expect(dialog.locator('tbody, [role=row]')).toHaveCount(0);
    await expect(dialog.getByText('Private artist')).toHaveCount(0);
    await selectors.nth(2).click();
    await page.getByRole('option', { name: 'Новое поле' }).click();
    await dialog.getByRole('button', { name: 'Настроить поле' }).click();
    const settings = page.getByRole('dialog', { name: 'Настройки нового поля' });
    const key = settings.locator('input[required]').nth(1);
    await key.fill('dateImported');
    await settings.getByRole('button', { name: 'Применить' }).click();
    await chooseSkip(dialog, page);
    await dialog.getByRole('button', { name: 'Импортировать', exact: true }).click();
    await expect(page.locator('output')).toContainText(
      '"field":"dateImported","newField":{"label":"Дата создания","type":"short_text"}',
    );
  });
}
test('drops one file and separates user substitution from ordinary relations', async ({ page }) => {
  await page.goto(fixture + '/tests/fixtures/record-exchange.html');
  const dialog = page.getByRole('dialog');
  const area = dialog.getByRole('button', { name: /Перетащите файл/ });
  const chooser = page.waitForEvent('filechooser');
  await area.click();
  expect((await chooser).isMultiple()).toBe(false);
  const transfer = await page.evaluateHandle(() => {
    const data = new DataTransfer();
    data.items.add(
      new File(
        ['Ответственный;Менеджер;Контакт;Проект;Имя артиста\nИван;Иван;Иван;Альбом;Артист'],
        'records.csv',
        { type: 'text/csv' },
      ),
    );
    return data;
  });
  const idleBackground = await area.evaluate((el) => getComputedStyle(el).backgroundColor);
  await area.dispatchEvent('dragenter', { dataTransfer: transfer });
  await expect(area).toHaveAttribute('data-dragging', 'true');
  await expect
    .poll(() => area.evaluate((el) => getComputedStyle(el).backgroundColor))
    .not.toBe(idleBackground);
  await area.dispatchEvent('dragleave', { dataTransfer: transfer });
  await expect(area).toHaveAttribute('data-dragging', 'false');
  await area.dispatchEvent('dragenter', { dataTransfer: transfer });
  await area.dispatchEvent('drop', { dataTransfer: transfer });
  await expect(
    dialog.getByText('records.csv', { exact: true }).filter({ visible: true }),
  ).toBeVisible();
  const contact = dialog.getByRole('group', { name: 'Контакт', exact: true });
  const project = dialog.getByRole('group', { name: 'Проект', exact: true });
  const artist = dialog.getByRole('group', { name: 'Имя артиста', exact: true });
  await expect(
    contact.getByText('Перед импортом рекомендуется выполнить импорт объектов: Контакты.'),
  ).toBeVisible();
  await chooseSkip(contact, page);
  await expect(
    contact.getByText('Несопоставленные исходные значения не сохранятся.'),
  ).toBeVisible();
  await expect(project.getByText(/временно сделать поле необязательным/)).toBeVisible();
  await expect(project.getByRole('combobox', { name: /совпадения для поля/ })).toHaveCount(0);
  await expect(artist.getByRole('combobox', { name: /совпадения для поля/ })).toHaveCount(0);
  const userFallback = (name: string) =>
    dialog.getByRole('group', { name, exact: true }).getByRole('combobox', {
      name: /Пользователь подставляется/,
    });
  const fallback = userFallback('Ответственный');
  await expect(fallback).toHaveText('System');
  await fallback.click();
  await page.getByRole('option', { name: 'Текущий пользователь' }).click();
  await expect(userFallback('Менеджер')).toHaveText('Текущий пользователь');
  await dialog.getByRole('button', { name: 'Проверить импорт' }).click();
  await expect(dialog.getByText(/Не найдено: 1/)).toBeVisible();
  await dialog.getByRole('button', { name: 'Импортировать', exact: true }).click();
  await expect(page.locator('output')).toContainText('"userFallback":"currentUser"');
  await expect(page.locator('output')).toContainText(
    '"relationFallbacks":{"contact":{"mode":"skip"}}',
  );
});

async function chooseSkip(dialog: ReturnType<Page['getByRole']>, page: Page) {
  await dialog.getByRole('combobox', { name: /совпадения для поля «Контакт»/ }).click();
  await page.getByRole('option', { name: 'Оставить несопоставленные связи пустыми' }).click();
}

test('chooses a new fallback text field without submitting a synthetic field key', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/record-exchange.html');
  const dialog = page.getByRole('dialog');
  await dialog.locator('input[type=file]').setInputFiles({
    name: 'links.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Имя артиста;Контакт\nA;B'),
  });
  const contact = dialog.getByRole('group', { name: 'Контакт', exact: true });
  const policy = contact.getByRole('combobox', { name: /совпадения для поля «Контакт»/ });
  await policy.click();
  await page.getByRole('option', { name: 'Сохранить исходное значение как текст' }).click();
  expect(
    await policy.evaluate((element) => {
      const row = element.closest('[role="group"]')!;
      const value = element.querySelector<HTMLElement>('[data-slot="value"]')!;
      return (
        element.getBoundingClientRect().right <= row.getBoundingClientRect().right + 1 &&
        value.scrollWidth <= value.clientWidth + 1
      );
    }),
  ).toBe(true);
  const textField = contact.getByRole('combobox', { name: 'Текстовое поле для «Контакт»' });
  await expect(textField).toHaveText('Выберите поле');
  await textField.click();
  await page.getByRole('option', { name: 'Создать поле contactString' }).click();
  await dialog.getByRole('button', { name: 'Импортировать', exact: true }).click();
  await expect(page.locator('output')).toContainText(
    '"relationFallbacks":{"contact":{"mode":"text"}}',
  );
});

test('searches, reorders and renames export columns', async ({ page }) => {
  await page.goto(fixture + '/tests/fixtures/record-exchange.html?export');
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('textbox', { name: 'Поиск поля' }).fill('insta');
  await dialog.getByRole('checkbox', { name: 'Instagram' }).check();
  await dialog.getByRole('button', { name: 'Порядок и названия' }).click();
  await dialog.getByRole('textbox', { name: 'Заголовок для Контакт' }).fill('Представитель');
  const source = dialog.getByRole('button', { name: 'Контакт', exact: true });
  const from = (await source.boundingBox())!;
  const to = (await dialog
    .getByRole('button', { name: 'Имя артиста', exact: true })
    .boundingBox())!;
  await page.mouse.move(from.x + 8, from.y + from.height / 2);
  await page.mouse.down();
  await page.mouse.move(to.x + 8, to.y + 2, { steps: 10 });
  await page.mouse.up();
  await expect(dialog.locator('li[data-export-column]').first()).toHaveAttribute(
    'data-export-column',
    'contact',
  );
  await dialog.getByRole('button', { name: 'Экспортировать' }).click();
  await expect(page.locator('output')).toContainText(
    '"headers":["Представитель","Имя артиста","Instagram"]',
  );
});

const pixel = devices['Pixel 7'];
for (const profile of [
  { name: 'Android Chromium', engine: chromium, options: pixel },
  { name: 'iPhone WebKit', engine: webkit, options: devices['iPhone 13'] },
  {
    name: 'Android Firefox',
    engine: firefox,
    options: {
      viewport: pixel.viewport,
      hasTouch: true,
      userAgent: 'Mozilla/5.0 (Android 14; Mobile; rv:145.0) Gecko/145.0 Firefox/145.0',
    },
  },
]) {
  test('mobile import and export with touch on ' + profile.name, async () => {
    const browser = await profile.engine.launch();
    try {
      await checkMobile(await browser.newPage(profile.options));
    } finally {
      await browser.close();
    }
  });
}
async function checkMobile(page: Page) {
  await page.goto(fixture + '/tests/fixtures/record-exchange.html?failure');
  const dialog = page.getByRole('dialog');
  const upload = dialog.locator('input[type=file]');
  await upload.setInputFiles({
    name: 'invalid.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Имя артиста;\nA;B'),
  });
  await expect(dialog.getByRole('alert')).toContainText('У каждой колонки должен быть заголовок');
  await upload.setInputFiles({
    name: 'valid.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from('Имя артиста;Контакт\nA;B'),
  });
  await chooseSkip(dialog, page);
  await dialog.getByRole('button', { name: 'Импортировать', exact: true }).tap();
  await expect(dialog.getByRole('alert').filter({ hasText: 'Строка' })).toContainText(
    'Строка 2, поле contact. Обязательная связь не найдена однозначно.',
  );
  await expect(dialog.getByRole('button', { name: 'Поле для столбца 2' })).toHaveText('Контакт');
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(
    true,
  );
  await page.goto(fixture + '/tests/fixtures/record-exchange.html?export');
  await dialog.getByRole('checkbox', { name: 'Instagram' }).tap();
  await dialog.getByRole('button', { name: 'Порядок и названия' }).tap();
  await dialog.getByRole('textbox', { name: 'Заголовок для Instagram' }).fill('Профиль');
  await dialog.getByRole('button', { name: 'Экспортировать' }).tap();
  await expect(page.locator('output')).toContainText('Профиль');
}
