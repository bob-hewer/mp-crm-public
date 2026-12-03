import { test, expect } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ hasTouch: true });

for (const image of ['none', 'avatar', 'cover'])
  test(`summary card spacing with ${image} image stays stable across compact, mobile and full views`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/api/**', async (route) => {
      errors.push(`Unexpected fixture request: ${new URL(route.request().url()).pathname}`);
      await route.abort();
    });
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto(`${fixture}/tests/fixtures/workspace-continuity.html?summaryImage=${image}`);
    await page.evaluate(() => document.fonts.ready);
    await page.locator('.record-table-link').first().click();
    const pane = page.locator('.docked-record-pane');
    const layout = pane.locator('.widget-layout');
    const main = layout.locator('.record-widget--fixed');
    await expect(main.locator('.record-image-field')).toHaveCount(image === 'none' ? 0 : 1);
    async function spacing(presentation: string, inset: number) {
      await expect(layout).toHaveAttribute('data-presentation', presentation);
      await expect
        .poll(() =>
          main.evaluate((element) => {
            const content = element.querySelector('.record-widget__content')!;
            const title = content.querySelector('.record-workspace-heading')!;
            const image = content.querySelector('.record-image-field');
            return (
              (image ?? title).getBoundingClientRect().top - content.getBoundingClientRect().top
            );
          }),
        )
        .toBe(inset);
      if (image !== 'none') {
        await expect(main.locator('.record-image-field')).toHaveCSS('padding-top', '0px');
        const offset = await main.evaluate((element) => {
          const title = element.querySelector('.record-workspace-heading')!.getBoundingClientRect();
          const image = element.querySelector('.record-image-field')!.getBoundingClientRect();
          return { aligned: title.top - image.top, gap: title.top - image.bottom };
        });
        expect(presentation === 'full' ? offset.aligned : offset.gap).toBe(
          presentation === 'full' ? 0 : 8,
        );
      }
    }
    await spacing('compact', 8);
    await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
    await spacing('full', 12);
    const fullTitle = await main.locator('.record-workspace-heading').boundingBox();
    const fullImage =
      image === 'none' ? null : await main.locator('.record-image-field').boundingBox();
    await pane.getByRole('button', { name: 'Сокращённая карточка', exact: true }).click();
    await spacing('compact', 8);
    await page.setViewportSize({ width: 390, height: 844 });
    await spacing('mobile', 8);
    await page.setViewportSize({ width: 1440, height: 1100 });
    await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
    await spacing('full', 12);
    await expect
      .poll(() => main.locator('.record-workspace-heading').boundingBox())
      .toEqual(fullTitle);
    if (fullImage)
      await expect.poll(() => main.locator('.record-image-field').boundingBox()).toEqual(fullImage);
    expect(errors).toEqual([]);
  });
