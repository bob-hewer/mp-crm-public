import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ viewport: { width: 1920, height: 1000 } });

test('first relation focus resumes editing after the baseline finishes loading', async ({
  page,
}) => {
  await page.goto(
    `${fixture}/tests/fixtures/table-cell-geometry.html?mode=ordinary&holdOwnerSnapshot`,
  );
  const row = page.locator('tr[data-virtual-item]').first();
  const cell = row.locator('[data-column-key="owner"]');
  const input = cell.locator('input');
  await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
  await expect(input).toHaveCount(0);
  await cell.locator('.table-value-preview__edit').click({ position: { x: 190, y: 12 } });
  await expect(page.locator('html')).toHaveAttribute(
    'data-pending-owner-snapshot',
    (await row.getAttribute('data-virtual-item'))!,
  );
  await expect(input).toHaveAttribute('readonly');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Анна Смирнова');
  await page.evaluate(() => window.dispatchEvent(new Event('release-owner-snapshot')));
  await expect(input).not.toHaveAttribute('readonly');
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('Анна Смирнова');
  await expect(cell.locator('[data-clear-value]')).toBeVisible();
  await expect(cell.locator('a')).toHaveCount(0);
});

for (const mode of ['ordinary', 'popup', 'mini']) {
  test(`${mode} relation rejection keeps the edited draft and row bounds with a floating tooltip`, async ({
    page,
  }, info) => {
    await page.goto(`${fixture}/tests/fixtures/table-cell-geometry.html?mode=${mode}`);
    const rows = page.locator('tr[data-virtual-item]');
    await expect(rows).toHaveCount(2);
    const row = rows.first();
    const cell = row.locator('[data-column-key="owner"]');
    const input = cell.locator('input');
    await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
    await expect(input).toHaveCount(0);
    if (mode === 'popup')
      await page
        .getByRole('dialog')
        .evaluate((element) =>
          Promise.all(
            element
              .getAnimations({ subtree: true })
              .map((animation) => animation.finished.catch(() => undefined)),
          ),
        );
    const before = {
      row: await row.boundingBox(),
      next: await rows.nth(1).boundingBox(),
      cell: await cell.boundingBox(),
    };
    await cell.locator('.table-value-preview__edit').focus();
    await expect(input).toBeFocused();
    await expect(input).not.toHaveAttribute('readonly');
    await cell.locator('[data-clear-value]').click();
    await rows
      .nth(1)
      .locator('[data-column-key="code"] .record-control')
      .click({ position: { x: 80, y: 12 } });
    await expect(cell.locator('input')).toHaveAttribute('aria-invalid', 'true');
    await cell.locator('input').focus();
    await expect(cell.locator('input')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.locator('[data-field-error-tooltip]')).toContainText(
      'Проверьте введённые значения и повторите попытку.',
    );
    await expect(cell.locator('input')).toHaveValue('');
    expect({
      row: await row.boundingBox(),
      next: await rows.nth(1).boundingBox(),
      cell: await cell.boundingBox(),
    }).toEqual(before);
    expect(
      await page.locator('[data-field-error-tooltip]').evaluate((element) => element.closest('td')),
    ).toBeNull();
    await rows
      .nth(1)
      .locator('[data-column-key="code"] .record-control')
      .click({ position: { x: 80, y: 12 } });
    await cell.locator('input').hover();
    await expect(page.locator('[data-field-error-tooltip]')).toContainText(
      'Проверьте введённые значения и повторите попытку.',
    );
    await page.screenshot({ path: info.outputPath(`${mode}-relation-validation.png`) });
    await cell.locator('input').focus();
    await page.keyboard.press('Escape');
    await expect(cell.locator('input')).toHaveAttribute('aria-expanded', 'false');
    await page.keyboard.press('Escape');
    await expect(cell.locator('input')).toHaveCount(0);
    await expect(cell.getByText('Анна Смирнова', { exact: true })).toBeVisible();
  });
}
