import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_CARD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated card fixture server');
test.use({ viewport: { width: 2560, height: 1100 } });

for (const mode of ['standard', 'full', 'modal', 'full-modal']) {
  test(`${mode} card can scroll to its last field without moving comments out of view`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
    await page.locator(`[data-open-${mode}]`).click();
    const pane = page.locator('.docked-record-pane:visible').first();
    await pane.getByRole('button', { name: 'Контакт', exact: true }).click();
    const scroller = pane.locator('.record-workspace-data');
    await expect(scroller).toBeVisible();
    await scroller.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });
    await expect(pane.locator('[data-field-key="extra29"]').last()).toBeInViewport();
    await expect(pane.locator('[data-comments]')).toBeInViewport();
    expect(errors).toEqual([]);
  });
}

test('full drawer snaps to navigation without a gutter and remains resizable', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-full]').click();
  const pane = page.locator('.docked-record-pane--record');
  const separator = pane.getByRole('separator');
  const boundary = (await page.locator('.app-sidebar').boundingBox())!;
  const drag = (await separator.boundingBox())!;
  await page.mouse.move(drag.x + drag.width / 2, drag.y + 80);
  await page.mouse.down();
  await page.mouse.move(boundary.x + boundary.width, drag.y + 80, { steps: 10 });
  await page.mouse.up();
  await expect(pane).toHaveClass(/docked-record-pane--snapped/);
  await expect
    .poll(async () => (await pane.boundingBox())!.x)
    .toBeCloseTo(boundary.x + boundary.width, 0);
  await expect(separator).toBeVisible();
  await pane.getByRole('button', { name: /Открепить карточку от края/ }).click();
  await expect.poll(async () => Math.round((await pane.boundingBox())!.width)).toBe(1290);
});

test('short title and linear input size to content while only the control is highlighted', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-standard]').click();
  const pane = page.locator('.docked-record-pane--record');
  const title = pane.locator('.record-title-field').getByRole('textbox');
  const code = pane.locator('.record-field-shell[data-field-key="code"]');
  const input = code.getByRole('textbox');
  await expect(title).toBeVisible();
  expect((await title.boundingBox())!.width).toBeLessThan(300);
  const widths = await input.evaluate((element) => {
    const input = element as HTMLInputElement;
    const style = getComputedStyle(input);
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d')!;
    context.font = style.font;
    return {
      available:
        input.getBoundingClientRect().width -
        parseFloat(style.borderLeftWidth) -
        parseFloat(style.borderRightWidth) -
        parseFloat(style.paddingLeft) -
        parseFloat(style.paddingRight),
      text: context.measureText(input.value).width,
    };
  });
  expect(widths.available).toBeGreaterThanOrEqual(widths.text - 1);
  const background = await input.evaluate((element) => getComputedStyle(element).backgroundColor);
  await input.hover();
  await expect(input).not.toHaveCSS('background-color', background);
  await expect(code).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
});

test('card title copy is immediately to the right of the field and copies its current text', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-write', 'clipboard-read']);
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-standard]').click();
  const heading = page.locator('.record-title-field');
  const title = heading.getByRole('textbox');
  const copy = heading.getByRole('button', { name: 'Копировать', exact: true });
  const value = await title.inputValue();
  const box = (await title.boundingBox())!;
  const button = (await copy.boundingBox())!;
  expect(button.x - box.x - box.width).toBeGreaterThanOrEqual(-1);
  expect(button.x - box.x - box.width).toBeLessThan(12);
  await copy.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(value);
  await expect(heading.getByRole('button', { name: 'Скопировано', exact: true })).toBeVisible();
  await expect(heading.locator('[data-edit-session]')).toHaveCount(0);
});

test('linear relation fits its avatar and name before the open action', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-standard]').click();
  const owner = page.locator('[data-owner-field]');
  const link = owner.getByRole('link', { name: 'Administrator', exact: true });
  const input = owner.getByRole('combobox');
  await expect(input).toHaveValue('Administrator');
  const avatar = owner.getByRole('img', { name: 'Administrator', exact: true });
  await expect(link).toBeVisible();
  await expect(avatar).toBeVisible();
  await expect(owner.locator('[data-copy-value]')).toHaveCount(0);
  const avatarBox = (await avatar.boundingBox())!;
  const openAction = (await link.boundingBox())!;
  const control = (await input.boundingBox())!;
  expect(avatarBox.x).toBeGreaterThanOrEqual(control.x);
  expect(avatarBox.x + avatarBox.width).toBeLessThan(control.x + control.width);
  expect(Math.abs(openAction.x - control.x - control.width)).toBeLessThanOrEqual(1);
  expect(control.width).toBeLessThan(300);
});

test('computed title keeps the same intrinsic width contract as an editable title', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-readonly-title]').click();
  await page.locator('[data-open-standard]').click();
  const value = page.locator('.record-title-field h1.record-value');
  await expect(value).toHaveText('Алексей Соколов');
  expect((await value.boundingBox())!.width).toBeLessThan(300);
});

test('narrow relation ellipsizes its value on one line', async ({ page }) => {
  const ownerName = 'Administrator with a long display name';
  await page.goto(
    `${fixture}/tests/fixtures/card-geometry.html?${new URLSearchParams({ ownerName })}`,
  );
  await page.locator('[data-open-standard]').click();
  await page.getByRole('button', { name: 'Контакт', exact: true }).click();
  const link = page
    .locator('[data-readonly-owner]')
    .getByRole('link', { name: ownerName, exact: true });
  await link.scrollIntoViewIfNeeded();
  const label = page.locator('[data-readonly-owner] [data-slot="name"]');
  await expect(label).toHaveCSS('white-space', 'nowrap');
  await expect(label).toHaveCSS('text-overflow', 'ellipsis');
  const size = await label.evaluate((element) => ({
    height: element.getBoundingClientRect().height,
    width: element.getBoundingClientRect().width,
    textWidth: element.scrollWidth,
  }));
  expect(size.height).toBeLessThan(25);
  expect(size.width).toBeLessThan(size.textWidth);
});

test('linear phone fits the mask together with country and copy segments', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-standard]').click();
  const phone = page.locator('.record-field-shell[data-field-key="phone"]');
  const input = phone.locator('input[type="tel"]');
  const geometry = await input.evaluate((element: HTMLInputElement) => {
    const style = getComputedStyle(element);
    const context = document.createElement('canvas').getContext('2d')!;
    context.font = style.font;
    const rect = element.getBoundingClientRect();
    const root = element.closest('[data-phone-control]')!;
    return {
      available: rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
      text: context.measureText(element.value).width,
      right: rect.right - parseFloat(style.paddingRight),
      actionsLeft: root.querySelector('[data-slot="trailing"]')!.getBoundingClientRect().left,
      width: root.getBoundingClientRect().width,
    };
  });
  expect(geometry.available).toBeGreaterThanOrEqual(geometry.text - 1);
  expect(geometry.right).toBeLessThanOrEqual(geometry.actionsLeft + 1);
  expect(geometry.width).toBeLessThan(360);
  await input.click();
  const country = phone.locator('[data-phone-country-selector]');
  await expect(country).toBeVisible();
  await country.press('Enter');
  await expect(page.getByRole('listbox')).toBeVisible();
});
