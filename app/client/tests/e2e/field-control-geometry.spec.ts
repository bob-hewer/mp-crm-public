import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_CARD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated card fixture server');
test.use({ viewport: { width: 2560, height: 1440 } });

test.beforeEach(async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html`);
  await page.locator('[data-open-standard]').click();
});

test('hover paints the actual rounded input without painting its larger wrapper', async ({
  page,
}) => {
  const field = page.locator('.record-field-shell[data-field-key="code"]');
  const input = field.getByRole('textbox');
  await expect(field.locator('.field-input-control')).toHaveCSS(
    'background-color',
    'rgba(0, 0, 0, 0)',
  );
  await input.hover();
  await expect(input).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  const wrappers = await input.evaluate((control) => {
    const result: { class: string; background: string }[] = [];
    let element = control.parentElement;
    while (element && !element.classList.contains('card-layout-v5')) {
      if (!element.classList.contains('field-input-control'))
        result.push({
          class: element.className,
          background: getComputedStyle(element).backgroundColor,
        });
      element = element.parentElement;
    }
    return result;
  });
  expect(wrappers.filter((item) => item.background !== 'rgba(0, 0, 0, 0)')).toEqual([]);
  await input.focus();
  const appearance = await input.evaluate((element) => {
    const s = getComputedStyle(element);
    const frame = element.closest('.field-input-control') ?? element;
    const border = getComputedStyle(frame, '::after');
    return {
      paddingLeft: parseFloat(s.paddingLeft),
      outline: s.outlineStyle,
      borderWidth: border.borderLeftWidth,
      borderInset: border.inset,
      shadow: getComputedStyle(frame).boxShadow,
    };
  });
  expect(appearance.paddingLeft).toBe(5);
  expect(appearance.outline).toBe('none');
  expect(appearance.borderWidth).toBe('2px');
  expect(appearance.borderInset).toBe('0px');
  expect(appearance.shadow).toBe('none');
  const title = page.locator('.record-title-field textarea');
  const titlePadding = await title.evaluate((element) => ({
    left: parseFloat(getComputedStyle(element).paddingLeft),
    right: parseFloat(getComputedStyle(element).paddingRight),
  }));
  expect(titlePadding).toEqual({ left: 5, right: 5 });
  await input.hover();
  await page.screenshot({ path: test.info().outputPath('input-hover-focus.png'), fullPage: true });
});

test('email and URL reserve their full label and copy area before and during hover', async ({
  page,
}) => {
  for (const key of ['email', 'url']) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const link = field.locator('a.field-link');
    await expect(link).toBeVisible();
    for (const hovered of [false, true]) {
      if (hovered) await link.hover();
      const geometry = await link.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const control = element.closest('[data-slot="root"]')!;
        const actions = control.querySelector('[data-slot="trailing"]')!;
        return {
          textWidth: range.getBoundingClientRect().width,
          visibleWidth: element.getBoundingClientRect().width,
          labelRight: element.getBoundingClientRect().right,
          actionsLeft: actions.getBoundingClientRect().left,
          actionsRight: actions.getBoundingClientRect().right,
          controlRight: control.getBoundingClientRect().right,
        };
      });
      expect(geometry.visibleWidth).toBeGreaterThanOrEqual(geometry.textWidth - 1);
      expect(geometry.labelRight).toBeLessThanOrEqual(geometry.actionsLeft + 1);
      expect(geometry.actionsRight).toBeLessThanOrEqual(geometry.controlRight + 1);
    }
  }
});

test('filled and empty phones reserve 160px of text space plus country and actions at 28px height', async ({
  page,
}) => {
  for (const key of ['phone', 'emptyPhone']) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const input = field.locator('input[type="tel"]');
    for (const focused of [false, true]) {
      if (focused) await input.focus();
      const countryPicker = field.locator('.phone-control__country');
      if (focused) await expect(countryPicker).toBeVisible();
      else await expect(countryPicker).toHaveCount(0);
      const geometry = await input.evaluate((element) => {
        const input = element as HTMLInputElement;
        const s = getComputedStyle(input);
        const root = input.closest('.phone-control')!;
        const country = root.querySelector('.phone-control__country')?.getBoundingClientRect();
        const actions = root.querySelector('.phone-control__actions')!.getBoundingClientRect();
        const text = input.getBoundingClientRect();
        const frame = root.getBoundingClientRect();
        return {
          textSpace: text.width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
          frameHeight: frame.height,
          inputHeight: text.height,
          countryRight: country?.right ?? frame.left,
          textLeft: text.left,
          textRight: text.right,
          actionsLeft: actions.left,
          actionsRight: actions.right,
          frameRight: frame.right,
        };
      });
      expect(geometry.textSpace).toBeGreaterThanOrEqual(159.5);
      expect(geometry.frameHeight).toBeCloseTo(28, 0);
      expect(geometry.inputHeight).toBeCloseTo(28, 0);
      expect(geometry.countryRight).toBeLessThanOrEqual(geometry.textLeft + 1);
      expect(geometry.textRight).toBeLessThanOrEqual(geometry.actionsLeft + 1);
      expect(geometry.actionsRight).toBeLessThanOrEqual(geometry.frameRight + 1);
    }
  }
});

test('scalar, relation and temporal surfaces keep one vertically centered 28px control', async ({
  page,
}) => {
  for (const key of ['code', 'email', 'amount', 'start', 'deadline', 'duration']) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const control = field
      .locator('input:not([type="hidden"]), [role="group"][data-slot="base"]')
      .first();
    await expect(control).toBeVisible();
    const geometry = await control.evaluate((element) => {
      const box = element.getBoundingClientRect();
      const shell = element.closest('.record-field-shell')!.getBoundingClientRect();
      return {
        height: box.height,
        width: box.width,
        centerOffset: box.y + box.height / 2 - shell.y - shell.height / 2,
      };
    });
    expect(geometry.height, key).toBeCloseTo(28, 0);
    expect(Math.abs(geometry.centerOffset), key).toBeLessThanOrEqual(1);
  }
});

test('editable and read-only user references both fit the avatar and the complete link', async ({
  page,
}) => {
  for (const selector of ['[data-owner-field]', '[data-created-user]']) {
    const owner = page.locator(selector);
    const link = owner.getByRole('link', { name: 'Administrator', exact: true });
    await expect(link).toBeVisible();
    const geometry = await link.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const frame = element.closest('.field-input-control')!;
      const overlay = element.closest('.relation-reference-label')!;
      const actions = frame.querySelector('[data-slot="trailing"]');
      const bounds = frame.getBoundingClientRect();
      return {
        textWidth: range.getBoundingClientRect().width,
        labelWidth: element.getBoundingClientRect().width,
        overlayRight: overlay.getBoundingClientRect().right,
        rightLimit: actions?.getBoundingClientRect().left ?? bounds.right,
        height: bounds.height,
      };
    });
    expect(geometry.labelWidth).toBeGreaterThanOrEqual(geometry.textWidth - 1);
    expect(geometry.overlayRight).toBeLessThanOrEqual(geometry.rightLimit + 1);
    expect(geometry.height).toBeCloseTo(28, 0);
  }
});

test('the actual created-by audit field fits its avatar and label inside the hovered control', async ({
  page,
}) => {
  const owner = page.locator('.record-field-shell[data-field-key="createdBy"]');
  const link = owner.locator('a');
  await expect(link).toContainText('Administrator');
  const input = owner.locator('input');
  await link.hover();
  await expect(input).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  const geometry = await owner.evaluate((element) => {
    const frame = element.querySelector('.field-input-control')!;
    const label = element.querySelector('.relation-reference-label')!;
    const link = label.querySelector('a')!;
    const range = document.createRange();
    range.selectNodeContents(link);
    const bounds = frame.getBoundingClientRect();
    const content = range.getBoundingClientRect();
    return {
      height: bounds.height,
      frameLeft: bounds.left,
      frameRight: bounds.right,
      labelWidth: label.getBoundingClientRect().width,
      contentWidth: content.width,
      contentRight: content.right,
    };
  });
  expect(geometry.height).toBeCloseTo(28, 0);
  expect(geometry.labelWidth).toBeGreaterThanOrEqual(geometry.contentWidth);
  expect(geometry.contentRight).toBeLessThanOrEqual(geometry.frameRight - 4);
});

test('checkbox and choice controls are vertically centered on their linear row', async ({
  page,
}) => {
  for (const key of ['done', 'yesNo', 'status']) {
    const field = page.locator(`.record-field-shell[data-field-key="${key}"]`);
    const control = field
      .locator('.boolean-control, .pill-menu-trigger, button[role="combobox"]')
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
    expect(geometry.height, key).toBeCloseTo(28, 0);
    expect(Math.abs(geometry.centerOffset), key).toBeLessThanOrEqual(1);
    if (key !== 'done') expect(geometry.width, key).toBeGreaterThanOrEqual(199.5);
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

test('autocomplete reserves space for both its picker and copy control', async ({ page }) => {
  const field = page.locator('.record-field-shell[data-field-key="suggestion"]');
  const input = field.locator('input[role="combobox"]');
  await expect(input).toHaveValue('Консультация специалиста');
  const geometry = await input.evaluate((element) => {
    const input = element as HTMLInputElement;
    const s = getComputedStyle(input);
    const frame = input.closest('.field-suggestion-control')!.getBoundingClientRect();
    const actions = input
      .closest('.field-suggestion-control')!
      .querySelector('.field-suggestion-control__actions')!
      .getBoundingClientRect();
    const picker = input
      .closest('.field-input-control')!
      .querySelector('[data-slot="trailing"]')!
      .getBoundingClientRect();
    const text = input.getBoundingClientRect();
    return {
      height: frame.height,
      textRight: text.right,
      pickerLeft: picker.left,
      pickerRight: picker.right,
      actionsLeft: actions.left,
      actionsRight: actions.right,
      frameRight: frame.right,
      textSpace: text.width - parseFloat(s.paddingLeft) - parseFloat(s.paddingRight),
      scrollWidth: input.scrollWidth,
      clientWidth: input.clientWidth,
    };
  });
  expect(geometry.height).toBeCloseTo(28, 0);
  expect(geometry.textSpace).toBeGreaterThanOrEqual(160);
  expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
  expect(geometry.textRight).toBeLessThanOrEqual(geometry.pickerLeft + 1);
  expect(geometry.pickerRight).toBeLessThanOrEqual(geometry.actionsLeft + 1);
  expect(geometry.actionsRight).toBeLessThanOrEqual(geometry.frameRight + 1);
  await input.focus();
  await expect(input).toHaveAttribute('aria-expanded', 'true');
});

test('card editors use the persisted date pattern for order, literals and month names', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html?date-format`);
  await page.locator('[data-open-standard]').click();
  const segments = (key: string) =>
    page.locator(`.record-field-shell[data-field-key="${key}"] [data-segment]`);
  const contents = (key: string) =>
    segments(key).evaluateAll((nodes) => nodes.map((node) => node.textContent).join(''));
  await expect.poll(() => contents('start')).toBe('2028/02/29');
  await expect.poll(() => contents('deadline')).toBe('2026/нояб./30, 11-30');
  const month = segments('deadline').and(page.locator('[data-segment="month"]'));
  await month.click();
  const day = segments('deadline').and(page.locator('[data-segment="day"]'));
  await month.press('ArrowRight');
  await expect(day).toBeFocused();
  await expect.poll(() => contents('deadline')).toBe('2026/нояб./30, 11-30');
});

test('selecting today repairs a partially edited date in the card', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2028-02-29T12:00:00Z'));
  await page.goto(`${fixture}/tests/fixtures/card-geometry.html?date-format`);
  await page.locator('[data-open-standard]').click();
  const date = page.locator('.record-field-shell[data-field-key="start"] .field-temporal-control');
  const month = date.locator('[data-segment="month"]');
  await month.focus();
  await expect(month).toBeFocused();
  const today = page.getByRole('button', { name: /^(Сегодня|Today)$/ });
  await expect(today).toBeVisible();
  await month.press('Backspace');
  await expect(month).toHaveAttribute('data-placeholder', '');
  await today.click();
  await expect(month).toHaveText('02');
  await expect(date).not.toHaveAttribute('aria-invalid', 'true');
});
