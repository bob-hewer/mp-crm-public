import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires an explicitly started isolated Vite fixture server');
test.use({ launchOptions: { ignoreDefaultArgs: ['--hide-scrollbars'] } });

for (const image of ['none', 'avatar', 'cover', 'avatar-reduced-motion']) {
  test(`compact card scrolls its whole content and pins its original title with ${image} image`, async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const reduced = image.endsWith('-reduced-motion');
    if (reduced) await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.route('**/api/**', async (route) => {
      errors.push(`Unexpected fixture request: ${new URL(route.request().url()).pathname}`);
      await route.abort();
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(
      `${fixture}/tests/fixtures/workspace-continuity.html?summaryImage=${image.split('-')[0]}`,
    );
    // Exercise a native track that consumes width, as in the desktop in-app browser.
    await page.addStyleTag({
      content: '.record-workspace-data::-webkit-scrollbar { width: 6px; height: 6px; }',
    });
    await page.locator('.record-table-link').first().click();
    const pane = page.getByRole('complementary', { name: 'Карточка записи', exact: true });
    const workspace = pane.locator('.record-card-host .record-workspace');
    const data = workspace.locator('.record-workspace-data');
    const title = data.locator('.record-workspace-heading');
    const sectionHeading = data.getByRole('button', { name: 'Подробности', exact: true });
    await expect(title).toBeVisible();
    await expect(sectionHeading).toHaveAttribute('aria-expanded', 'false');
    await sectionHeading.click();
    const section = data
      .locator('[data-card-section]')
      .filter({ has: page.getByRole('button', { name: 'Подробности', exact: true }) });
    await expect(section).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    // Give the real card a bounded viewport and enough section content to cross the main block.
    await pane.evaluate((element) => (element.style.height = '620px'));
    await section.evaluate((element) => (element.style.minHeight = '1300px'));
    await expect(data).toHaveCSS('overflow-y', 'auto');
    await expect(section).toHaveCSS('overflow-y', 'visible');
    await expect
      .poll(() => data.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeGreaterThan(300);
    await expect
      .poll(() =>
        data.evaluate(
          (element) =>
            element.clientWidth -
            element.closest('.record-workspace')!.querySelector('header')!.clientWidth,
        ),
      )
      .toBe(0);
    const initial = await data.evaluate((element) => {
      const heading = element.querySelector<HTMLElement>('.record-workspace-heading')!;
      heading.dataset.sameHeading = 'true';
      const control = heading.querySelector<HTMLElement>('textarea, input, h1, .record-value')!;
      control.dataset.sameTitleControl = 'true';
      return {
        titleOffset: heading.getBoundingClientRect().top - element.getBoundingClientRect().top,
        mainTop:
          element.querySelector('.record-widget--fixed')!.getBoundingClientRect().top -
          element.getBoundingClientRect().top,
        scrollTop: element.scrollTop,
        headerTop: element
          .closest('.record-workspace')!
          .querySelector('header')!
          .getBoundingClientRect().top,
        width: element.clientWidth,
        headerWidth: element.closest('.record-workspace')!.querySelector('header')!.clientWidth,
        left: element.getBoundingClientRect().left,
        contentRight: element.getBoundingClientRect().left + element.clientWidth,
        headerLeft: element
          .closest('.record-workspace')!
          .querySelector('header')!
          .getBoundingClientRect().left,
        headerRight: element
          .closest('.record-workspace')!
          .querySelector('header')!
          .getBoundingClientRect().right,
        scrollbar: (element as HTMLElement).offsetWidth - element.clientWidth,
      };
    });
    expect(initial.scrollbar).toBe(6);
    await expect
      .poll(() => data.evaluate((element) => element.clientWidth))
      .toBe(initial.headerWidth);
    expect(initial.left).toBeCloseTo(initial.headerLeft, 1);
    expect(initial.contentRight).toBeCloseTo(initial.headerRight, 1);
    const scroll = await data.evaluate(
      (element, requested) => Math.min(requested, element.scrollHeight - element.clientHeight),
      initial.titleOffset + 160,
    );
    expect(scroll).toBeGreaterThan(initial.titleOffset);
    await data.evaluate((element, amount) => (element.scrollTop = amount), scroll);
    await expect(title).toHaveClass(/record-workspace-heading--pinned/);
    await expect(title.locator('textarea, input, h1, .record-value').first()).toHaveCSS(
      'text-align',
      'left',
    );
    await expect
      .poll(() =>
        data.evaluate((element) => {
          const heading = element.querySelector('.record-workspace-heading')!;
          return Math.abs(
            heading.getBoundingClientRect().top - element.getBoundingClientRect().top,
          );
        }),
      )
      .toBeLessThanOrEqual(0.5);
    const moved = await data.evaluate((element) => ({
      mainTop:
        element.querySelector('.record-widget--fixed')!.getBoundingClientRect().top -
        element.getBoundingClientRect().top,
      scrollTop: element.scrollTop,
      headerTop: element
        .closest('.record-workspace')!
        .querySelector('header')!
        .getBoundingClientRect().top,
    }));
    expect(moved.scrollTop - initial.scrollTop).toBeGreaterThan(100);
    expect(initial.mainTop - moved.mainTop).toBeCloseTo(moved.scrollTop - initial.scrollTop, 0);
    expect(moved.headerTop).toBe(initial.headerTop);
    await expect(data.locator('[data-same-heading]')).toHaveCount(1);
    await expect(data.locator('[data-same-title-control]')).toHaveCount(1);
    if (reduced)
      expect(
        await title
          .locator('[data-same-title-control]')
          .evaluate((element) => element.getAnimations().length),
      ).toBe(0);
    await data.evaluate((element) => (element.scrollTop = 0));
    await expect(title).not.toHaveClass(/record-workspace-heading--pinned/);
    await expect(title.locator('textarea, input, h1, .record-value').first()).toHaveCSS(
      'text-align',
      'start',
    );
    // Removing overflow must also remove its width compensation; restoring it
    // must keep both visible content edges aligned with the fixed action bar.
    await pane.evaluate((element) => (element.style.height = '3000px'));
    await expect
      .poll(() => data.evaluate((element) => element.scrollHeight - element.clientHeight))
      .toBeLessThanOrEqual(0);
    await expect
      .poll(() => data.evaluate((element) => element.clientWidth))
      .toBe(initial.headerWidth);
    await pane.evaluate((element) => (element.style.height = '620px'));
    await expect
      .poll(() => data.evaluate((element) => element.clientWidth))
      .toBe(initial.headerWidth);
    await pane.getByRole('button', { name: 'Полная карточка', exact: true }).click();
    await expect(workspace).toHaveAttribute('data-presentation', 'full');
    await expect(title).not.toHaveClass(/record-workspace-heading--pinned/);
    // The full variant has its own section defaults.
    await expect(sectionHeading).toHaveAttribute('aria-expanded', 'false');
    await sectionHeading.click();
    await expect(sectionHeading).toHaveAttribute('aria-expanded', 'true');
    await expect(section).toHaveCSS('overflow-y', 'visible');
    await expect(data).toHaveCSS('overflow-y', 'auto');
    expect(errors).toEqual([]);
  });
}
