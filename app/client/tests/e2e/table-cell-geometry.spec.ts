import { expect, test, type Locator } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ viewport: { width: 1920, height: 1000 } });

async function cellGeometry(row: Locator) {
  return row.locator('td[data-column-key]').evaluateAll((cells) =>
    cells.map((cell) => {
      const key = cell.getAttribute('data-column-key');
      const surface =
        cell.querySelector('.table-value-preview__surface') ??
        cell.querySelector(
          key === 'name'
            ? '.record-table-link'
            : key === 'phone'
              ? '.phone-control'
              : key === 'items'
                ? '.table-collection-preview'
                : key === 'members' || key === 'owner'
                  ? '.relation-table-field__preview, .relation-table-field .record-control'
                  : '.field-suggestion-control, .field-input-control, .field-temporal-control, .boolean-control, .pill-menu-trigger, input, textarea, [role="combobox"]',
        );
      if (!surface) throw new Error(`No control surface for ${key}`);
      const box = cell.getBoundingClientRect();
      const control = surface.getBoundingClientRect();
      return {
        key,
        cell: { x: box.x, y: box.y, width: box.width, height: box.height },
        control: { x: control.x, y: control.y, width: control.width, height: control.height },
      };
    }),
  );
}

async function expectCellBounds(row: Locator, height: number, fields = 7) {
  const geometry = await cellGeometry(row);
  await test.info().attach(`cell-bounds-${height}`, {
    body: JSON.stringify(geometry, null, 2),
    contentType: 'application/json',
  });
  expect(geometry).toHaveLength(fields);
  for (const field of geometry) {
    expect(field.cell.height, `${field.key} row height`).toBeCloseTo(height, 0);
    for (const axis of ['x', 'y', 'width', 'height'] as const)
      expect(
        Math.abs(field.control[axis] - field.cell[axis]),
        `${field.key}: ${axis}`,
      ).toBeLessThanOrEqual(0.1);
  }
  return geometry;
}

async function expectInsetFocus(surface: Locator) {
  const frame = await surface.evaluate((element) => {
    const style = getComputedStyle(element);
    const segmented = element.classList.contains('field-segments');
    const ring = segmented ? style : getComputedStyle(element, '::after');
    const box = element.getBoundingClientRect();
    return {
      radius: style.borderRadius,
      ring: segmented
        ? { inset: ring.outlineOffset, border: ring.outlineWidth, color: ring.outlineColor }
        : {
            top: ring.top,
            right: ring.right,
            bottom: ring.bottom,
            left: ring.left,
            border: ring.borderTopWidth,
            color: ring.borderTopColor,
          },
      segmentsInside: [...element.querySelectorAll('input, button')].every((child) => {
        const rect = child.getBoundingClientRect();
        return (
          rect.left >= box.left - 0.1 &&
          rect.top >= box.top - 0.1 &&
          rect.right <= box.right + 0.1 &&
          rect.bottom <= box.bottom + 0.1
        );
      }),
    };
  });
  expect(frame.radius).toBe('0px');
  if ('inset' in frame.ring) expect(frame.ring).toMatchObject({ inset: '-2px', border: '2px' });
  else
    expect(frame.ring).toMatchObject({
      top: '0px',
      right: '0px',
      bottom: '0px',
      left: '0px',
      border: '2px',
    });
  expect(frame.ring.color).not.toBe('rgba(0, 0, 0, 0)');
  expect(frame.segmentsInside).toBe(true);
}

async function expectNativeInsetFocus(surface: Locator) {
  const frame = await surface.evaluate((element) => {
    const style = getComputedStyle(element);
    return { radius: style.borderRadius, outline: style.outlineStyle, shadow: style.boxShadow };
  });
  expect(frame.radius).toBe('0px');
  expect(frame.outline).toBe('none');
  expect(frame.shadow).toContain('0px 0px 0px 2px inset');
}

async function expectPreviewSurface(cell: Locator) {
  const preview = cell.locator('.table-value-preview, .relation-table-field__preview');
  const expand = cell.locator('.table-record-field__expand, .relation-table-field__expand');
  const bounds = await cell.boundingBox();
  expect(await preview.boundingBox()).toEqual(bounds);
  await cell.hover();
  await expect(preview).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expand.focus();
  await expect(expand).toBeFocused();
  await expect(preview).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expectNativeInsetFocus(preview);
  // The browser may scroll the table to reveal a focused control.
  // Its geometry must still match its own cell, not a stale screen position.
  const focusedBounds = await cell.boundingBox();
  expect(focusedBounds).not.toBeNull();
  expect(await preview.boundingBox()).toEqual(focusedBounds);
  expect(focusedBounds!.width).toBe(bounds!.width);
  expect(focusedBounds!.height).toBe(bounds!.height);
}

for (const mode of ['ordinary', 'popup']) {
  test(`${mode} controls fill the cell before hover, while editing and after validation at all densities`, async ({
    page,
  }, info) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=${mode}&suggestions`);
    const row = page.locator('tr[data-virtual-item]').first();
    await expect(page.locator('tr[data-virtual-item]')).toHaveCount(2);
    await expect(row.locator('[data-column-key="owner"]').getByText('Анна Смирнова')).toBeVisible();
    if (mode === 'popup')
      await page.getByRole('dialog').evaluate(async (dialog) => {
        await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
      });
    await expect(page.locator('.record-table')).toHaveAttribute('data-row-height', 'small');
    for (const [density, height, lines] of [
      ['small', 36, 1],
      ['medium', 52, 2],
      ['large', 100, 4],
    ] as const) {
      await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
      const before = await expectCellBounds(row, height);
      const array = row.locator('[data-column-key="items"] .array-editor__row');
      await expect(array).toHaveCount(lines);
      const email = row.locator('[data-column-key="email"]');
      await email.hover();
      await expectCellBounds(row, height);
      await email.locator('.table-value-preview__edit').focus();
      await expect(email.locator('input')).toBeFocused();
      await expectCellBounds(row, height);
      await expectInsetFocus(email.locator('.field-input-control'));
      await email.locator('input').fill('taken@example.com');
      await email.locator('input').press('Enter');
      await expect(email.locator('input')).toHaveAttribute('aria-invalid', 'true');
      await expectCellBounds(row, height);
      await page.getByRole('heading', { name: 'Геометрия ячеек' }).click();
      await expect(email.locator('input')).toHaveValue('taken@example.com');
      await expectCellBounds(row, height);
      await email.locator('input').fill(`valid-${density}@example.com`);
      await email.locator('input').press('Enter');
      await expect(page.locator('[data-saved-email]')).toHaveText(`valid-${density}@example.com`);
      const after = await expectCellBounds(row, height);
      expect(after.map((field) => field.cell)).toEqual(before.map((field) => field.cell));
      await row.locator('[data-column-key="owner"] .table-value-preview__edit').focus();
      await expect(row.locator('[data-column-key="owner"] input')).toBeFocused();
      await expectCellBounds(row, height);
      await page.keyboard.press('Escape');
      const phone = row.locator('[data-column-key="phone"] input[type="tel"]');
      const country = row.locator('[data-column-key="phone"] .phone-control__country');
      const phoneCell = row.locator('[data-column-key="phone"]');
      await expect(phoneCell.getByText('+1 (202) 555-0123', { exact: true })).toBeVisible();
      await expect(phone).toHaveCount(0);
      await expect(country).toHaveCount(0);
      await phoneCell.locator('.table-value-preview__edit').focus();
      await expect(phone).toBeFocused();
      await expect(country).toBeVisible();
      await expectCellBounds(row, height);
      await expectInsetFocus(row.locator('[data-column-key="phone"] .phone-control'));
      await page.getByRole('heading', { name: 'Геометрия ячеек' }).click();
      await page.screenshot({ path: info.outputPath(`${mode}-${density}.png`), fullPage: true });
    }
    const resize = page.locator('th[data-column-key="code"] .table-column-resize');
    await resize.focus();
    await resize.press('ArrowRight');
    await expectCellBounds(row, 100);
    const alignment = await row.locator('[data-column-key]').evaluateAll((cells) =>
      cells.map((cell) => {
        const key = cell.getAttribute('data-column-key');
        const header = cell.closest('table')!.querySelector(`th[data-column-key="${key}"]`)!;
        return Math.abs(cell.getBoundingClientRect().width - header.getBoundingClientRect().width);
      }),
    );
    expect(alignment.every((delta) => delta < 1)).toBe(true);
    expect(errors).toEqual([]);
  });
}

test('the real mini table and its expanded popup use the same minimum row geometry', async ({
  page,
}, info) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/api/**', async (route) => {
    errors.push(`Unexpected fixture request: ${route.request().url()}`);
    await route.abort();
  });
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=mini&suggestions`);
  const mini = page.locator('.related-view-widget--mini');
  const row = mini.locator('tr[data-virtual-item]').first();
  await expect(mini.locator('tr[data-virtual-item]')).toHaveCount(2);
  await expect(row.locator('[data-column-key="owner"]').getByText('Анна Смирнова')).toBeVisible();
  await expectCellBounds(row, 36);
  await row.locator('[data-column-key="email"] .table-value-preview__edit').focus();
  await expect(row.locator('[data-column-key="email"] input')).toBeFocused();
  await expectCellBounds(row, 36);
  await page.setViewportSize({ width: 1500, height: 1000 });
  await expectCellBounds(row, 36);
  await page.setViewportSize({ width: 1920, height: 1000 });
  await expectCellBounds(row, 36);
  await page.screenshot({ path: info.outputPath('mini-small.png'), fullPage: true });
  await mini.getByRole('button', { name: /^Развернуть:/ }).click();
  const popup = page.getByRole('dialog');
  try {
    await expect(popup.locator('tr[data-virtual-item]')).toHaveCount(2);
  } catch (error) {
    console.error('Mini-table diagnostic:', errors, await popup.allTextContents());
    throw error;
  }
  await popup.evaluate(async (dialog) => {
    await Promise.all(dialog.getAnimations().map((animation) => animation.finished));
  });
  await expectCellBounds(popup.locator('tr[data-virtual-item]').first(), 36);
  await page.screenshot({ path: info.outputPath('mini-expanded-small.png'), fullPage: true });
  expect(errors).toEqual([]);
});

test('numeric, temporal, boolean and choice controls keep the same cell frame across densities', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls`);
  const row = page.locator('tr[data-virtual-item]').first();
  await expect(page.locator('tr[data-virtual-item]')).toHaveCount(2);
  await expect(
    row.locator('[data-column-key="start"] .table-value-preview__surface'),
  ).toBeVisible();
  for (const [density, height] of [
    ['small', 36],
    ['medium', 52],
    ['large', 100],
  ] as const) {
    await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
    await expectCellBounds(row, height, 8);
    await row.locator('[data-column-key="amount"] .table-value-preview__edit').focus();
    await expect(row.locator('[data-column-key="amount"] input')).toBeFocused();
    await expectCellBounds(row, height, 8);
    await page.getByRole('heading', { name: 'Геометрия ячеек' }).click();
    const status = row.locator('[data-column-key="status"] .pill-menu-trigger');
    await row.locator('[data-column-key="status"] .table-value-preview__edit').focus();
    await expect(status).toBeFocused();
    await expectCellBounds(row, height, 8);
    await expectNativeInsetFocus(status);
    const enabled = row.locator('[data-column-key="enabled"] [role="combobox"]');
    await row.locator('[data-column-key="enabled"] .table-value-preview__edit').focus();
    await expect(enabled).toBeFocused();
    await expectCellBounds(row, height, 8);
    await expectNativeInsetFocus(enabled);
    await page.getByRole('heading', { name: 'Геометрия ячеек' }).click();
    await page.screenshot({ path: info.outputPath(`controls-${density}.png`), fullPage: true });
  }
});

test('relation collections show one, two and four complete centered lines without shrinking their cell frame', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?relations`);
  const row = page.locator('tr[data-virtual-item]').first();
  const cell = row.locator('[data-column-key="members"]');
  await expect(page.locator('tr[data-virtual-item]')).toHaveCount(2);
  await expect(cell.locator('[data-relation-link]')).toHaveCount(5);
  for (const [density, height, lines] of [
    ['small', 36, 1],
    ['medium', 52, 2],
    ['large', 100, 4],
  ] as const) {
    await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
    await expectCellBounds(row, height);
    await expectPreviewSurface(cell);
    const visible = cell.locator('[data-relation-link]:not([aria-hidden="true"])');
    await expect(visible).toHaveCount(lines);
    const center = await cell.evaluate((element) => {
      const cell = element.getBoundingClientRect();
      const items = [
        ...element.querySelectorAll('[data-relation-link]:not([aria-hidden="true"])'),
      ].map((item) => item.getBoundingClientRect());
      return {
        visible: (items[0]!.top + items.at(-1)!.bottom) / 2,
        cell: (cell.top + cell.bottom) / 2,
      };
    });
    expect(Math.abs(center.visible - center.cell)).toBeLessThanOrEqual(1);
    await page.screenshot({
      path: info.outputPath(`relation-collection-${density}.png`),
      fullPage: true,
    });
  }
});

test('the schedule trigger and record title fill their table cells at every density', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?extended`);
  const row = page.locator('tr[data-virtual-item]').first();
  await expect(row.getByRole('button', { name: 'Сроки' })).toBeVisible();
  for (const density of ['small', 'medium', 'large']) {
    await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
    for (const key of ['start', 'name']) {
      const cell = row.locator(`[data-column-key="${key}"]`);
      const trigger = cell.getByRole('button');
      await trigger.hover();
      await expect(trigger).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      expect(await trigger.boundingBox()).toEqual(await cell.boundingBox());
      await trigger.focus();
      expect(await trigger.boundingBox()).toEqual(await cell.boundingBox());
      await expectNativeInsetFocus(trigger);
    }
  }
});

test('multi-enum and attachments keep one, two and four complete centered table lines', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?extended`);
  const row = page.locator('tr[data-virtual-item]').first();
  await expect(row.locator('[data-column-key="files"] button').first()).toContainText('Документ 1');
  for (const [density, lines] of [
    ['small', 1],
    ['medium', 2],
    ['large', 4],
  ] as const) {
    await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
    for (const [key, selector] of [
      ['choices', '.option-pill'],
      ['files', '.table-collection-preview button'],
    ] as const) {
      const cell = row.locator(`[data-column-key="${key}"]`);
      await expectPreviewSurface(cell);
      await expect(cell.locator(selector!)).toHaveCount(lines);
      const geometry = await cell.evaluate((element, selector) => {
        const cell = element.getBoundingClientRect();
        const items = [...element.querySelectorAll(selector)].map((item) => {
          const box = item.getBoundingClientRect();
          return { top: box.top, bottom: box.bottom, left: box.left, right: box.right };
        });
        return {
          cell: { top: cell.top, bottom: cell.bottom, left: cell.left, right: cell.right },
          items,
        };
      }, selector!);
      const { items, cell: bounds } = geometry;
      for (const [index, item] of items.entries()) {
        expect(item.top).toBeGreaterThanOrEqual(bounds.top);
        expect(item.bottom).toBeLessThanOrEqual(bounds.bottom);
        expect(item.left).toBeGreaterThanOrEqual(bounds.left);
        expect(item.right).toBeLessThanOrEqual(bounds.right - 28);
        if (index) expect(item.top).toBeGreaterThanOrEqual(items[index - 1]!.bottom);
      }
      expect(
        Math.abs((items[0]!.top + items.at(-1)!.bottom - bounds.top - bounds.bottom) / 2),
      ).toBeLessThanOrEqual(1);
    }
    await page.screenshot({ path: info.outputPath(`extended-collections-${density}.png`) });
  }
});

test('custom table cells center text and retain the natural status badge height', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?slots`);
  const row = page.locator('tr[data-virtual-item]').first();
  await expect(row.locator('[data-slot-text]')).toHaveText('Активен');
  for (const density of ['small', 'medium', 'large']) {
    await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
    const text = await row.locator('[data-column-key="code"]').evaluate((cell) => {
      const bounds = cell.getBoundingClientRect();
      const range = document.createRange();
      range.selectNodeContents(cell.querySelector('[data-slot-text]')!);
      const text = range.getBoundingClientRect();
      return { cell: bounds.top + bounds.height / 2, text: text.top + text.height / 2 };
    });
    expect(Math.abs(text.text - text.cell)).toBeLessThanOrEqual(1);
    for (const key of ['email', 'phone']) {
      const cell = row.locator(`[data-column-key="${key}"]`);
      const badge = (await cell.locator('.option-pill').boundingBox())!;
      const bounds = (await cell.boundingBox())!;
      expect(badge.height).toBe(22);
      expect(badge.width).toBeLessThan(bounds.width);
      expect(badge.y + badge.height / 2).toBeCloseTo(bounds.y + bounds.height / 2, 0);
    }
  }
});

test('rich-text previews and read-only images fit the cell while full text remains editable in its dialog', async ({
  page,
}, info) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?extended`);
  const row = page.locator('tr[data-virtual-item]').first();
  const rich = row.locator('[data-column-key="rich"]');
  const picture = row.locator('[data-column-key="picture"]');
  await expect(rich.locator('.rich-text-document')).toBeVisible();
  await expect(rich.getByRole('button', { name: 'Полужирный', exact: true })).toHaveCount(0);
  for (const [density, lines] of [
    ['small', 1],
    ['medium', 2],
    ['large', 4],
  ] as const) {
    await page.getByRole('combobox', { name: 'Высота строки' }).selectOption(density);
    await expectPreviewSurface(rich);
    await expectPreviewSurface(picture);
    const text = rich.locator('.tiptap');
    await expect(text).toContainText('Первая строка');
    const textBox = (await text.boundingBox())!;
    const cellBox = (await rich.boundingBox())!;
    expect(textBox.height).toBeCloseTo(lines * 20, 0);
    expect(textBox.y + textBox.height / 2).toBeCloseTo(cellBox.y + cellBox.height / 2, 0);
    const imageBox = (await picture.locator('.record-image').boundingBox())!;
    const imageCell = (await picture.boundingBox())!;
    expect(imageBox.height).toBeLessThanOrEqual(imageCell.height);
    expect(imageBox.y + imageBox.height / 2).toBeCloseTo(imageCell.y + imageCell.height / 2, 0);
    await page.screenshot({ path: info.outputPath(`extended-content-${density}.png`) });
  }
  const expand = rich.getByRole('button', { name: 'Раскрыть rich', exact: true });
  await expand.focus();
  await expand.evaluate((button) => {
    button.addEventListener(
      'keydown',
      () => {
        performance.mark('rich-field-open');
        const observer = new MutationObserver(() => {
          if (!document.querySelector('[role="dialog"] .tiptap[contenteditable="true"]')) return;
          performance.measure('rich-field-editor-ready', 'rich-field-open');
          observer.disconnect();
        });
        observer.observe(document.body, { childList: true, subtree: true, attributes: true });
      },
      { once: true },
    );
  });
  await expand.press('Enter');
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('button', { name: 'Полужирный', exact: true })).toBeVisible();
  await expect(dialog.locator('.tiptap')).toHaveAttribute('contenteditable', 'true');
  await expect(dialog.locator('.tiptap')).toContainText('Четвёртая строка');
  const editorReady = await page.evaluate(
    () => performance.getEntriesByName('rich-field-editor-ready')[0]?.duration,
  );
  expect(editorReady).toBeDefined();
  await info.attach('rich-editor-ready-ms', {
    body: String(editorReady),
    contentType: 'text/plain',
  });
});

test('table phone copy matches the displayed value and row hover preserves the divider', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?suggestions`);
  const row = page.locator('tr[data-virtual-item]').first();
  const cell = row.locator('[data-column-key="phone"]');
  const value = cell.getByText('+1 (202) 555-0123', { exact: true });
  await expect(value).toBeVisible();
  await expect(cell.locator('input[type="tel"]')).toHaveCount(0);
  const displayed = await value.textContent();
  const surface = cell.locator('.table-value-preview__surface');
  await cell.hover();
  await expect(surface).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect(await cell.evaluate((element) => getComputedStyle(element, '::after').height)).toBe('1px');
  await cell.locator('[data-copy-value]').click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(displayed);
  await expect(cell.locator('.phone-control__country')).toHaveCount(0);
});

test('modal table uses 320px automatic columns, accepts smaller manual widths and hides idle scrollbars', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=popup&autoWidths`);
  const table = page.getByRole('dialog').locator('.record-table');
  const headers = table.locator('th[data-column-key]');
  await expect(headers).toHaveCount(7);
  await expect
    .poll(() =>
      headers.evaluateAll((items) =>
        items.map((item) => Math.round(item.getBoundingClientRect().width)),
      ),
    )
    .toEqual([320, 320, 320, 320, 320, 320, 320]);

  const track = table.locator('.record-table-scrollbar[data-orientation="horizontal"]');
  const content = table.locator('.record-table-content');
  await page.mouse.move(10, 10);
  await expect(track).toBeVisible();
  await expect(track).toHaveCSS('opacity', '0');
  await content.evaluate((element) => {
    element.scrollLeft = 100;
  });
  await expect(track).toHaveCSS('opacity', '1');
  await expect(track).toHaveCSS('opacity', '0');

  await content.evaluate((element) => {
    element.scrollLeft = 0;
  });
  const first = headers.first();
  const resize = first.locator('.table-column-resize');
  await resize.focus();
  await resize.press('ArrowLeft');
  await expect.poll(async () => Math.round((await first.boundingBox())!.width)).toBe(310);
});

for (const mode of ['ordinary', 'popup']) {
  test(`last column fills the ${mode} table and resizes only down to its viewport boundary`, async ({
    page,
  }) => {
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=${mode}`);
    const table = page.locator('.record-table:visible');
    const content = table.locator('.record-table-content');
    const last = table.locator('th[data-column-key]').last();
    const handle = last.locator('.table-column-resize');
    const overflow = () => content.evaluate((el) => el.scrollWidth - el.clientWidth);
    const gap = () =>
      last.evaluate((el) => {
        const viewport = el.closest('.record-table-content')!;
        return Math.round(
          viewport.getBoundingClientRect().right - el.getBoundingClientRect().right,
        );
      });
    await expect.poll(gap).toBe(0);
    await handle.focus();
    await handle.press('ArrowLeft');
    await expect.poll(gap).toBe(0);
    await handle.press('ArrowRight');
    await expect.poll(overflow).toBe(10);
    await content.evaluate((el) => {
      el.scrollLeft = el.scrollWidth;
    });
    const bounds = (await handle.boundingBox())!;
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x - 100, y, { steps: 4 });
    await page.mouse.up();
    await expect.poll(gap).toBe(0);
    await expect.poll(overflow).toBe(0);
  });
}

test('holding the rightmost resize handle at the viewport edge grows and scrolls until release', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=popup`);
  const table = page.getByRole('dialog').locator('.record-table');
  const content = table.locator('.record-table-content');
  const header = table.locator('th[data-column-key]').last();
  const handle = header.locator('.table-column-resize');
  // Wait for the popup transition and pointer hit target before recording drag coordinates.
  await handle.click({ trial: true });
  const start = (await handle.boundingBox())!;
  const viewport = (await content.boundingBox())!;
  const width = () => header.evaluate((el) => el.getBoundingClientRect().width);
  const position = () => content.evaluate((el) => el.scrollLeft);
  const initialWidth = await width();
  const initialScroll = await position();
  const y = start.y + start.height / 2;
  await page.mouse.move(start.x + start.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(viewport.x + viewport.width + 3, y);
  await expect.poll(position).toBeGreaterThan(initialScroll + 36);
  await page.mouse.up();
  const finalWidth = await width();
  const finalScroll = await position();
  expect(finalWidth).toBeGreaterThan(initialWidth + 36);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
  expect(await width()).toBe(finalWidth);
  expect(await position()).toBe(finalScroll);
});

test('choice and long text cells open their actual editor with one click', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls`);
  const row = page.locator('tr[data-virtual-item]').first();
  const choice = row.locator('[data-column-key="status"]');
  await expect(choice.getByText('В работе', { exact: true })).toBeVisible();
  await expect(choice.locator('.inline-field-editor')).toHaveCount(0);
  await choice.locator('.table-value-preview__edit').click();
  await expect(page.getByRole('menu').getByText('В работе', { exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  const note = row.locator('[data-column-key="note"]');
  await expect(note.locator('textarea')).toHaveCount(0);
  await note.locator('.table-value-preview__edit').click();
  await page.keyboard.press('ControlOrMeta+A');
  await page.keyboard.type('Полный текст');
  await expect(note.locator('textarea')).toBeFocused();
  await expect(note.locator('textarea')).toHaveValue('Полный текст');
  await page.keyboard.press('Escape');
  await expect(note.locator('textarea')).toHaveCount(0);
});

test('inline values keep their table geometry and typography when editing a painted row', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?inlineAlignment&suggestions`);
  await page.evaluate(() => document.fonts.ready);
  const row = page.locator('tr[data-virtual-item]').first();
  const background = await row.evaluate((element) => getComputedStyle(element).backgroundColor);
  expect(background).not.toBe('rgba(0, 0, 0, 0)');
  const outside = page.getByRole('heading', { name: 'Геометрия ячеек' });
  const metrics = (value: Locator) =>
    value.evaluate((element) => {
      const cell = element.closest('td')!.getBoundingClientRect();
      const bounds = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      const range = document.createRange();
      range.selectNodeContents(element);
      const x =
        element instanceof HTMLInputElement
          ? bounds.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth)
          : range.getBoundingClientRect().left;
      return {
        origin: [
          x - cell.left,
          bounds.top + (bounds.height - parseFloat(style.lineHeight)) / 2 - cell.top,
        ],
        font: [
          style.fontFamily,
          style.fontSize,
          style.fontWeight,
          style.fontVariantNumeric,
          style.lineHeight,
        ],
      };
    });

  for (const [key, previewSelector, editorSelector] of [
    ['amount', '.field-currency', 'input[inputmode=decimal]'],
    [
      'status',
      '.table-value-preview__text .option-pill > span',
      '.pill-menu-trigger .option-pill > span',
    ],
    ['owner', '[data-relation-link] a', 'input[role=combobox]'],
    ['count', '.table-value-preview__text > span', 'input[inputmode=decimal]'],
    ['ratio', '.table-value-preview__text > span', 'input[inputmode=decimal]'],
    ['code', '.table-value-preview__text > span', '.field-suggestion-control input'],
    ['phone', '.table-value-preview__text > span', 'input[type=tel]'],
  ] as const) {
    await test.step(key, async () => {
      const cell = row.locator(`[data-column-key="${key}"]`);
      const preview = cell.locator(previewSelector);
      await expect(preview).toBeVisible();
      const text = await preview.textContent();
      const before = await metrics(preview);
      const copy = cell.locator('[data-copy-value]');
      if (key !== 'status' && key !== 'owner') await expect(copy).toHaveCount(1);
      await cell.locator('.table-value-preview__edit').focus();
      if (key === 'status') {
        const trigger = cell.locator('.pill-menu-trigger');
        await expect(trigger).toBeFocused();
        await expectNativeInsetFocus(trigger);
        await trigger.click();
        await expect(page.getByRole('menu')).toBeVisible();
      }
      const editor = cell.locator(editorSelector);
      await expect(editor).toBeVisible();
      const active = await metrics(editor);
      expect.soft(active.origin, key).toEqual(before.origin);
      expect.soft(active.font, key).toEqual(before.font);
      const frame = cell
        .locator(
          '.field-segments, .field-input-control, .field-suggestion-control, .phone-control, .pill-menu-trigger',
        )
        .first();
      await expect(frame).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      expect(await frame.boundingBox()).toEqual(await cell.boundingBox());
      if (key !== 'status') {
        await expect(editor).toBeFocused();
        await expectInsetFocus(frame);
      }
      if (key === 'phone') {
        const country = cell.locator('.phone-control__country');
        await country.click();
        await expect(page.getByRole('listbox')).toBeVisible();
      }
      await page.keyboard.press('Escape');
      await outside.click();
      await expect(preview).toHaveText(text!);
      if (key !== 'status' && key !== 'owner') await expect(copy).toHaveCount(1);
      expect(await row.evaluate((element) => getComputedStyle(element).backgroundColor)).toBe(
        background,
      );
    });
  }
});

test('the persisted date pattern matches table display and editing without changing seconds', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls&date-format`);
  const cell = page
    .locator('tbody tr')
    .filter({ hasText: 'Запись 1' })
    .locator('[data-column-key="start"]');
  const segments = cell.locator('[data-segment]');
  const contents = () =>
    segments.evaluateAll((nodes) => nodes.map((node) => node.textContent).join(''));
  await expect(page.locator('[data-date-view]').getByRole('textbox')).toHaveValue(
    '2026/ноября/30 - 10.00',
  );
  await expect(cell.locator('.table-value-preview__text')).toHaveText('2026/ноября/30 - 10.00');
  await expect(segments).toHaveCount(0);
  await cell.locator('.table-value-preview__edit').click();
  await expect.poll(contents).toBe('2026/ноября/30 - 10.00');
  await cell.locator('[data-segment="minute"]').click();
  await expect.poll(contents).toBe('2026/ноября/30 - 10.00');
  await page.getByRole('heading', { name: 'Геометрия ячеек' }).click();
  await expect(page.locator('[data-saved-date]')).toHaveText('2026-11-30T10:00:43Z');
});

test('the persisted date pattern updates the named month from keyboard editing', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls&date-format`);
  const cell = page
    .locator('tbody tr')
    .filter({ hasText: 'Запись 1' })
    .locator('[data-column-key="start"]');
  const month = cell.locator('[data-segment="month"]');
  const outside = page.getByRole('heading', { name: 'Геометрия ячеек' });
  await cell.locator('.table-value-preview__edit').click();
  await month.click();
  await month.press('ArrowUp');
  await expect(month).toHaveText('декабря');
  await outside.click();
  await expect(page.locator('[data-saved-date]')).toHaveText('2026-12-30T10:00:43Z');
  await expect(page.locator('[data-date-view]').getByRole('textbox')).toHaveValue(
    '2026/декабря/30 - 10.00',
  );
  await cell.locator('.table-value-preview__edit').click();
  await month.click();
  await month.press('0');
  await month.press('1');
  await expect(month).toHaveText('января');
  await outside.click();
  await expect(page.locator('[data-saved-date]')).toHaveText('2026-01-30T10:00:43Z');
});

test('the persisted date pattern keeps a partial time as a draft until explicitly cleared', async ({
  page,
}) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls&date-format`);
  const cell = page
    .locator('tbody tr')
    .filter({ hasText: 'Запись 1' })
    .locator('[data-column-key="start"]');
  const empty = page
    .locator('tbody tr')
    .filter({ hasText: 'Запись 2' })
    .locator('[data-column-key="start"]');
  const minute = cell.locator('[data-segment="minute"]');
  const outside = page.getByRole('heading', { name: 'Геометрия ячеек' });
  await expect(empty.locator('.table-value-preview__text')).toBeEmpty();
  await empty.locator('.table-value-preview__edit').click();
  await expect(empty.locator('[data-segment="month"]')).toHaveAttribute('data-placeholder', '');
  await cell.locator('.table-value-preview__edit').click();
  await minute.click();
  await minute.press('Backspace');
  await expect(minute).toHaveAttribute('data-placeholder', '');
  await outside.click();
  await expect(cell.locator('[data-slot="base"][aria-invalid="true"]')).toBeVisible();
  await expect(page.locator('[data-saved-date]')).toHaveText('2026-11-30T10:00:43Z');
  await minute.click();
  await cell.locator('[data-clear-value]').click();
  await outside.click();
  await expect(page.locator('[data-saved-date]')).toHaveText('null');
  await expect(cell.locator('.table-value-preview__text')).toBeEmpty();
  await cell.locator('.table-value-preview__edit').click();
  await expect(cell.locator('[data-segment="month"]')).toHaveAttribute('data-placeholder', '');
});

test('the persisted date pattern does not save an incomplete new date', async ({ page }) => {
  await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls&date-format`);
  const cell = page
    .locator('tbody tr')
    .filter({ hasText: 'Запись 2' })
    .locator('[data-column-key="start"]');
  const year = cell.locator('[data-segment="year"]');
  await expect(cell.locator('.table-value-preview__text')).toBeEmpty();
  await cell.locator('.table-value-preview__edit').click();
  await expect(year).toHaveAttribute('data-placeholder', '');
  await year.click();
  await year.press('2');
  await expect(year).toHaveText('0002');
  await page.getByRole('heading', { name: 'Геометрия ячеек' }).click();
  await expect(year).toHaveText('0002');
  await expect(cell.locator('[data-slot=base][aria-invalid=true]')).toBeVisible();
  await expect(page.locator('[data-empty-date]')).toHaveText('null');
});

for (const dateOnly of [true, false]) {
  const format = dateOnly ? 'date-only' : 'date-format';
  test(`inline date keeps its text spacing and highlights the active segment (${format})`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'dark', reducedMotion: 'reduce' });
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?controls&${format}`);
    await page.evaluate(() => {
      document.documentElement.classList.add('dark');
      document.documentElement.dataset['theme'] = 'dark';
    });
    await page.addStyleTag({
      content: `.record-table-grid tbody tr:first-child {
        background-color: rgb(66, 27, 38);
        font-family: Ubuntu Sans, Ubuntu, sans-serif;
        font-variant-numeric: proportional-nums;
      }`,
    });
    await page.evaluate(() => document.fonts.ready);
    const row = page.locator('tbody tr').filter({ hasText: 'Запись 1' });
    const cell = row.locator('[data-column-key="start"]');
    const preview = cell.locator('.table-value-preview__text > span, .field-temporal-control');
    const characterPositions = (value: Locator) =>
      value.evaluate((element) => {
        const cell = element.closest('td')!.getBoundingClientRect();
        const parts = [...element.querySelectorAll(':scope > [data-segment]')];
        const range = document.createRange();
        return (parts.length ? parts : [element]).flatMap((part) => {
          const text = document.createTreeWalker(part, NodeFilter.SHOW_TEXT);
          const positions = [];
          for (let node = text.nextNode(); node; node = text.nextNode()) {
            let offset = 0;
            for (const character of node.textContent ?? '') {
              range.setStart(node, offset);
              offset += character.length;
              range.setEnd(node, offset);
              const { x, y } = range.getBoundingClientRect();
              positions.push({ character, x: x - cell.x, y: y - cell.y });
            }
          }
          return positions;
        });
      });
    const paintedPixels = async (active?: Locator) => {
      const target = await active?.boundingBox();
      const cellBox = (await cell.boundingBox())!;
      const points = [
        [Math.floor(cellBox.width * 0.75), 4],
        ...(target
          ? [
              [
                Math.floor(target.x - cellBox.x + target.width / 2),
                Math.floor(target.y - cellBox.y + 1),
              ],
            ]
          : []),
      ];
      const png = await cell.screenshot({ scale: 'css', animations: 'disabled' });
      return page.evaluate(
        async ({ encoded, points }) => {
          const bytes = Uint8Array.from(atob(encoded), (character) => character.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
          const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d')!;
          context.drawImage(bitmap, 0, 0);
          return points.map(([x, y]) => [...context.getImageData(x!, y!, 1, 1).data]);
        },
        { encoded: png.toString('base64'), points },
      );
    };
    await expect(preview).toContainText(dateOnly ? '11.12.2026' : '2026/ноября/30 - 10.00');
    const before = await characterPositions(preview);
    const beforeBounds = (await cell.boundingBox())!;
    const rowColor = [66, 27, 38, 255];
    expect(await paintedPixels()).toEqual([rowColor]);
    await cell.click({ position: { x: 14, y: Math.round(beforeBounds.height / 2) } });
    const editor = cell.locator('.field-temporal-control:has([data-reka-date-field-segment])');
    const active = editor.locator(`[data-segment="${dateOnly ? 'day' : 'year'}"]`);
    const month = editor.locator('[data-segment="month"]');
    await expect(active).toBeFocused();
    const focused = await characterPositions(editor);
    expect(focused.map(({ character }) => character)).toEqual(
      before.map(({ character }) => character),
    );
    for (const [index, position] of focused.entries()) {
      expect
        .soft(position.x, `horizontal position of character ${index}`)
        .toBeCloseTo(before[index]!.x, 0);
      expect
        .soft(position.y, `vertical position of character ${index}`)
        .toBeCloseTo(before[index]!.y, 0);
    }
    await expect.soft(active).toHaveCSS('min-width', 'max-content');
    await expect.soft(editor).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    await expect.soft(month).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    const [paintedRow, paintedSegment] = await paintedPixels(active);
    expect.soft(paintedRow).toEqual(rowColor);
    expect.soft(paintedSegment).not.toEqual(rowColor);
    expect(await editor.boundingBox()).toEqual(beforeBounds);
    await expectNativeInsetFocus(editor);
    await expect(editor.locator('[data-clear-value]')).toBeVisible();
    await expect(editor.getByRole('button', { name: 'Календарь', exact: true })).toBeVisible();
  });
}
