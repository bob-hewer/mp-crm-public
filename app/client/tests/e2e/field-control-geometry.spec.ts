import { expect, test, type Locator } from '@playwright/test';

const fixture = process.env['MP_CRM_CARD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated card fixture server');
test.use({ viewport: { width: 2560, height: 1440 } });

test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-standard]').click();
});

async function textGeometry(locator: Locator) {
  return locator.evaluate((element) => {
    const input = element as HTMLInputElement;
    const style = getComputedStyle(input);
    const text = document.createElement('canvas').getContext('2d')!;
    text.font = style.font;
    const control = input.parentElement!;
    const bounds = input.getBoundingClientRect();
    const start = bounds.left + parseFloat(style.paddingLeft);
    const end = bounds.right - parseFloat(style.paddingRight);
    const leading = control.querySelector(':scope > [data-slot="leading"]');
    const trailing = control.querySelector(':scope > [data-slot="trailing"]');
    const leadingBounds = leading?.getBoundingClientRect();
    const trailingBounds = trailing?.getBoundingClientRect();
    return {
      available: end - start,
      textWidth: text.measureText(input.value).width,
      start,
      end,
      height: bounds.height,
      left: bounds.left,
      right: bounds.right,
      leadingEnd: leadingBounds?.right ?? bounds.left,
      trailingStart: trailingBounds?.left ?? bounds.right,
      trailingEnd: trailingBounds?.right ?? bounds.right,
    };
  });
}

test('hover paints the native input and keyboard focus gives it a single ring', async ({
  page,
}) => {
  const field = page.locator('.record-field-shell[data-field-key="code"]');
  const input = field.getByRole('textbox');
  const idleBackground = await input.evaluate(
    (element) => getComputedStyle(element).backgroundColor,
  );
  await input.hover();
  await expect(input).not.toHaveCSS('background-color', idleBackground);
  const wrappers = await input.evaluate((control) => {
    const wrappers: string[] = [];
    let element = control.parentElement;
    while (element && !element.classList.contains('card-layout-v5')) {
      wrappers.push(getComputedStyle(element).backgroundColor);
      element = element.parentElement;
    }
    return wrappers;
  });
  expect(wrappers.every((background) => background === 'rgba(0, 0, 0, 0)')).toBe(true);
  await input.focus();
  await page.keyboard.press('End');
  await expect(input).toBeFocused();
  const appearance = await input.evaluate((element) => {
    const style = getComputedStyle(element);
    return {
      outlinePainted: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0,
      rings: style.boxShadow.match(/0px 0px 0px [1-9][0-9]*px inset/g) ?? [],
      wrapperShadow: getComputedStyle(element.parentElement!).boxShadow,
    };
  });
  expect(appearance.outlinePainted).toBe(false);
  expect(appearance.rings).toHaveLength(1);
  expect(appearance.wrapperShadow).toBe('none');
  const title = page.locator('.record-title-field').getByRole('textbox');
  const titlePadding = await title.evaluate((element) => ({
    left: parseFloat(getComputedStyle(element).paddingLeft),
    right: parseFloat(getComputedStyle(element).paddingRight),
  }));
  expect(titlePadding.left).toBeGreaterThan(0);
  expect(titlePadding.right).toBe(titlePadding.left);
  await page.screenshot({ path: test.info().outputPath('input-hover-focus.png'), fullPage: true });
});

test('email and URL fit their values and separate link and copy actions before and during hover', async ({
  page,
}) => {
  for (const [key, value] of [
    ['email', 'alexey@example.com'],
    ['url', 'https://example.com/record'],
  ] as const) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const input = field.getByRole('textbox');
    await expect(input).toHaveValue(value);
    const link = field.getByRole('link', { name: value, exact: true });
    const copy = field.locator('[data-copy-value]');
    await expect(link).toHaveAttribute('href', key === 'email' ? `mailto:${value}` : value);
    await expect(copy).toBeAttached();
    for (const hovered of [false, true]) {
      if (hovered) await input.hover();
      const bounds = await textGeometry(input);
      expect(bounds.available).toBeGreaterThanOrEqual(bounds.textWidth - 1);
      expect(bounds.end).toBeLessThanOrEqual(bounds.trailingStart + 1);
      expect(bounds.trailingEnd).toBeLessThanOrEqual(bounds.right);
      const linkBounds = (await link.boundingBox())!;
      const copyBounds = (await copy.boundingBox())!;
      expect(linkBounds.x + linkBounds.width).toBeLessThanOrEqual(copyBounds.x + 1);
    }
  }
});

test('filled and empty phones keep their linear width when editing', async ({
  page,
}) => {
  const nativeHeight = (await page.locator('[data-field-key="code"] input').boundingBox())!.height;
  for (const key of ['code', 'email', 'url']) {
    const input = page.locator(`.record-field-shell[data-field-key="${key}"] input`).first();
    await input.fill('');
    await expect(input).toHaveCSS('width', '270px');
    await input.press('Escape');
  }
  for (const key of ['phone', 'emptyPhone']) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const input = field.locator('input[type="tel"]');
    const countryPicker = field.locator('[data-phone-country-selector]');
    for (const editing of [false, true]) {
      if (editing) {
        await input.click();
        await expect(countryPicker).toBeVisible();
      } else {
        await expect(countryPicker).toHaveCount(0);
      }
      const bounds = await textGeometry(input);
      expect((await input.boundingBox())!.width).toBe(270);
      expect(bounds.available).toBeGreaterThanOrEqual(bounds.textWidth - 1);
      expect(bounds.height).toBeCloseTo(nativeHeight, 0);
      expect(bounds.leadingEnd).toBeLessThanOrEqual(bounds.start + 1);
      expect(bounds.end).toBeLessThanOrEqual(bounds.trailingStart + 1);
      expect(bounds.trailingEnd).toBeLessThanOrEqual(bounds.right + 1);
    }
    await page.keyboard.press('Escape');
  }
});

test('scalar, relation and temporal surfaces use the same vertically centered control height', async ({
  page,
}) => {
  const nativeHeight = (await page.locator('[data-field-key="code"] input').boundingBox())!.height;
  for (const key of ['code', 'email', 'amount', 'owner', 'start', 'deadline', 'duration']) {
    const field = page.locator(
      key === 'owner' ? '[data-owner-field]' : `.record-field-shell[data-field-key="${key}"]`,
    );
    const control = field
      .locator('input:not([type="hidden"]), [role="group"][data-slot="base"]')
      .first();
    await expect(control).toBeVisible();
    const geometry = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const shell = element.closest('.record-field-shell')!.getBoundingClientRect();
      return {
        height: box.height,
        centerOffset: box.y + box.height / 2 - shell.y - shell.height / 2,
      };
    });
    expect(geometry.height, key).toBeCloseTo(nativeHeight, 0);
    expect(Math.abs(geometry.centerOffset), key).toBeLessThanOrEqual(1);
  }
});

test('editable and read-only user references both fit their avatar and complete label', async ({
  page,
}) => {
  const owner = page.locator('[data-owner-field]');
  const ownerInput = owner.getByRole('combobox');
  await expect(ownerInput).toHaveValue('Administrator');
  const avatar = owner.getByRole('img', { name: 'Administrator', exact: true });
  await expect(avatar).toBeVisible();
  const value = await textGeometry(ownerInput);
  expect(value.available).toBeGreaterThanOrEqual(value.textWidth - 1);
  const avatarBounds = (await avatar.boundingBox())!;
  expect(avatarBounds.x + avatarBounds.width).toBeLessThanOrEqual(value.start + 1);
  expect(value.end).toBeLessThanOrEqual(value.trailingStart + 1);
  await expect(owner.getByRole('link', { name: 'Administrator', exact: true })).toBeVisible();

  const readOnly = page.locator('[data-created-user]');
  const link = readOnly.getByRole('link', { name: 'Administrator', exact: true });
  const image = readOnly.locator('.record-image');
  const label = readOnly.locator('[data-slot="name"]');
  await expect(link).toBeVisible();
  await expect(image).toBeVisible();
  expect(await label.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    (await label.boundingBox())!.width + 1,
  );
  expect((await image.boundingBox())!.x + (await image.boundingBox())!.width).toBeLessThanOrEqual(
    (await link.boundingBox())!.x,
  );
});

test('the created-by audit field keeps the complete link beside its avatar on hover', async ({
  page,
}) => {
  const owner = page.locator('.record-field-shell[data-field-key="createdBy"]');
  const link = owner.getByRole('link', { name: 'Administrator', exact: true });
  await expect(link).toBeVisible();
  await link.hover();
  const geometry = await link.evaluate((element) => {
    const label = element.querySelector('[data-slot="name"]')!;
    const image = element.querySelector('.record-image')!;
    const content = label.getBoundingClientRect();
    const avatar = image.getBoundingClientRect();
    const frame = element.getBoundingClientRect();
    const row = element.closest('.record-field-shell')!.getBoundingClientRect();
    return {
      labelWidth: content.width,
      textWidth: label.scrollWidth,
      contentLeft: content.left,
      contentRight: content.right,
      avatarRight: avatar.right,
      frameRight: frame.right,
      centerOffset: frame.y + frame.height / 2 - row.y - row.height / 2,
    };
  });
  expect(geometry.labelWidth).toBeGreaterThanOrEqual(geometry.textWidth - 1);
  expect(geometry.contentLeft).toBeGreaterThanOrEqual(geometry.avatarRight);
  expect(geometry.contentRight).toBeLessThanOrEqual(geometry.frameRight);
  expect(Math.abs(geometry.centerOffset)).toBeLessThanOrEqual(1);
  await link.focus();
  await expect(link).toBeFocused();
});

test('checkbox and choice controls are vertically centered on their linear row', async ({
  page,
}) => {
  const nativeHeight = (await page.locator('[data-field-key="code"] input').boundingBox())!.height;
  for (const key of ['done', 'yesNo', 'status']) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const control = field
      .locator('button[role="checkbox"], button[aria-haspopup="listbox"], button[role="combobox"]')
      .first();
    await control.scrollIntoViewIfNeeded();
    const geometry = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const shell = element.closest('.record-field-shell')!.getBoundingClientRect();
      return {
        height: box.height,
        width: box.width,
        centerOffset: box.y + box.height / 2 - shell.y - shell.height / 2,
      };
    });
    expect(Math.abs(geometry.centerOffset), key).toBeLessThanOrEqual(1);
    if (key === 'done') {
      expect(geometry.width).toBeCloseTo(geometry.height, 0);
      expect(geometry.height).toBeLessThan(nativeHeight);
    } else {
      expect(geometry.height, key).toBeCloseTo(nativeHeight, 0);
      expect(geometry.width, key).toBeGreaterThanOrEqual(199.5);
    }
    if (key === 'yesNo') {
      const parts = await control.evaluate((element) => {
        const trailing = element.querySelector('[data-slot="trailing"]')!.getBoundingClientRect();
        const frame = element.getBoundingClientRect();
        return {
          trailingLeft: trailing.left,
          trailingRight: trailing.right,
          frameLeft: frame.left,
          frameRight: frame.right,
        };
      });
      expect(parts.trailingLeft).toBeGreaterThan(parts.frameLeft + 25);
      expect(parts.trailingRight).toBeLessThanOrEqual(parts.frameRight);
    }
  }
  await page.screenshot({ path: test.info().outputPath('linear-controls.png'), fullPage: true });
});

test('autocomplete keeps the complete label beside copy and picker actions', async ({ page }) => {
  const field = page.locator('.record-field-shell[data-field-key="suggestion"]');
  const read = field.getByRole('textbox');
  await expect(read).toHaveValue('Консультация специалиста');
  await expect(field.locator('[data-copy-value]')).toBeAttached();
  const readBounds = await textGeometry(read);
  expect(readBounds.available).toBeGreaterThanOrEqual(160);
  expect(readBounds.available).toBeGreaterThanOrEqual(readBounds.textWidth - 1);
  expect(readBounds.end).toBeLessThanOrEqual(readBounds.trailingStart + 1);
  await read.click();
  const edit = field.getByRole('combobox');
  await expect(edit).toHaveValue('Консультация специалиста');
  await expect(edit).toBeFocused();
  await expect(edit).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('option', { name: 'Консультация специалиста' })).toBeVisible();
  const editBounds = await textGeometry(edit);
  expect(editBounds.available).toBeGreaterThanOrEqual(160);
  expect(editBounds.available).toBeGreaterThanOrEqual(editBounds.textWidth - 1);
  expect(editBounds.height).toBeCloseTo(readBounds.height, 0);
  expect(editBounds.end).toBeLessThanOrEqual(editBounds.trailingStart + 1);
});

test('card dates display their authored format and edit in the locale segment order', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html?date-format`);
  await page.locator('[data-open-standard]').click();
  const segments = (key: string) =>
    page.locator(`.record-field-shell[data-field-key="${key}"] [data-segment]`);
  const contents = (key: string) =>
    segments(key).evaluateAll((nodes) => nodes.map((node) => node.textContent).join(''));
  const display = (key: string) =>
    page.locator(`.record-field-shell[data-field-key="${key}"]`).getByRole('textbox');
  await expect(display('start')).toHaveValue('2028/02/29');
  await expect(display('deadline')).toHaveValue('2026/нояб./30, 11-30');
  await display('deadline').click();
  const month = segments('deadline').and(page.locator('[data-segment="month"]'));
  await month.click();
  const next = segments('deadline').and(page.locator('[data-segment="year"]'));
  await month.press('ArrowRight');
  await expect(next).toBeFocused();
  await expect.poll(() => contents('deadline')).toMatch(/^30\.11\.2026.*11:30$/);
});

test('selecting today repairs a partially edited date in the card', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2028-02-29T12:00:00Z'));
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html?date-format`);
  await page.locator('[data-open-standard]').click();
  const field = page.locator('.record-field-shell[data-field-key="start"]');
  await field.getByRole('textbox').focus();
  const date = field.locator('.field-temporal-control');
  const month = date.locator('[data-segment="month"]');
  await month.focus();
  await expect(month).toBeFocused();
  const today = page.getByRole('button', { name: /^(Сегодня|Today)$/ });
  await expect(today).toBeVisible();
  await month.press('Backspace');
  await expect(month).toHaveAttribute('data-placeholder', '');
  await today.click();
  await expect(field.getByRole('textbox')).toHaveValue('2028/02/29');
  await expect(field.locator('[aria-invalid="true"]')).toHaveCount(0);
});
