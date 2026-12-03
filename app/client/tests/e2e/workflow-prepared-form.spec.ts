import { expect, test } from '@playwright/test';

declare global {
  interface Window {
    confirmFixtureInvocation(): void;
  }
}

const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires the workflow Vite fixture server');

test('opening an action allows typing before the run arrives and preserves focus on confirmation', async ({
  page,
}) => {
  await page.goto(
    `${fixture}/tests/fixtures/workflow-editor.html?inline-form&actions&delayed-invoke`,
  );
  await page.getByRole('button', { name: 'До создания', exact: true }).click();
  const preview = page.getByRole('dialog', { name: 'Заготовка' });
  const input = preview.getByRole('textbox');
  await input.fill('Черновик песни');
  await expect(preview.locator('button[type="submit"]')).toBeDisabled();
  await page.evaluate(() => window.confirmFixtureInvocation());
  const confirmed = page.getByRole('dialog', { name: 'Подтверждённая форма' });
  await expect(confirmed.getByRole('textbox')).toHaveValue('Черновик песни');
  await expect(confirmed.getByRole('textbox')).toBeFocused();
  await confirmed.locator('button[type="submit"]').click();
  await expect(confirmed).toHaveCount(0);
});

test('a different published version opens with a fresh draft', async ({ page }) => {
  await page.goto(
    `${fixture}/tests/fixtures/workflow-editor.html?inline-form&actions&delayed-invoke&republished`,
  );
  await page.getByRole('button', { name: 'До создания', exact: true }).click();
  await page.getByRole('dialog', { name: 'Заготовка' }).getByRole('textbox').fill('Старая версия');
  await page.evaluate(() => window.confirmFixtureInvocation());
  const confirmed = page.getByRole('dialog', { name: 'Подтверждённая форма' });
  await expect(confirmed.getByRole('textbox')).toHaveValue('');
});
