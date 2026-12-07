import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated Vite fixture server');

test('sidebar previews row reordering and moving into an empty folder before publishing the tree', async ({
  page,
}) => {
  await page.goto(fixture + '/tests/fixtures/workspace-continuity.html?sidebar');
  const nav = page.getByRole('navigation', { name: 'Основная навигация' });
  const section = nav.getByRole('separator', { name: 'Production' });
  const folder = nav.getByRole('button', { name: 'Schedule', exact: true });
  const row = (n: number) =>
    nav.locator(
      '[data-navigation-row="00000000-0000-4000-8000-' + String(n).padStart(12, '0') + '"]',
    );
  await expect(section).toBeVisible();
  await expect(folder).toHaveAttribute('aria-expanded', 'false');
  await folder.click();
  await expect(nav.getByText('Папка пуста')).toBeVisible();
  await page.getByRole('button', { name: 'Режим редактора' }).click();
  await expect(nav.getByRole('button', { name: 'Действия: Schedule' })).toBeVisible();
  async function drag(source: number, target: number, fraction: number, position: string) {
    const from = (await row(source).boundingBox())!;
    const to = (await row(target).boundingBox())!;
    await page.mouse.move(from.x + 20, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + 20, to.y + to.height * fraction, { steps: 12 });
    await expect(row(target)).toHaveAttribute('data-drop-position', position);
    const slot = nav.locator('.hierarchical-drop-slot');
    await expect(slot).toBeVisible();
    if (position === 'before') {
      const gap = (await slot.boundingBox())!;
      const next = (await row(target).boundingBox())!;
      expect(Math.abs(gap.y + gap.height - next.y)).toBeLessThanOrEqual(2);
      expect(Math.abs(gap.x - next.x)).toBeLessThanOrEqual(1);
    } else {
      await expect(row(target)).toHaveClass(/sidebar-navigation__item--active/);
    }
    await page.mouse.up();
  }
  await drag(5, 2, 0.15, 'before');
  await expect
    .poll(async () => (await row(5).boundingBox())!.y < (await row(2).boundingBox())!.y)
    .toBe(true);
  const calendar = row(4).getByRole('link', { name: 'Calendar link' });
  await calendar.focus();
  await drag(4, 3, 0.5, 'inside');
  await expect(calendar).toBeFocused();
  await expect(nav.getByText('Папка пуста')).toHaveCount(0);
  expect((await row(4).boundingBox())!.x).toBeGreaterThan((await row(3).boundingBox())!.x);
  await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(nav.getByRole('button', { name: 'Действия: Schedule' })).toHaveCount(0);
  await page.reload();
  await expect(section).toBeVisible();
  if ((await folder.getAttribute('aria-expanded')) === 'false') await folder.click();
  await expect(
    nav
      .getByRole('group', { name: 'Schedule', exact: true })
      .getByRole('link', { name: 'Calendar link' }),
  ).toBeVisible();
  const archive = await nav.getByRole('link', { name: 'Archive link' }).boundingBox();
  const sessions = await nav.getByRole('link', { name: 'Sessions' }).boundingBox();
  expect(archive!.y).toBeLessThan(sessions!.y);
});
