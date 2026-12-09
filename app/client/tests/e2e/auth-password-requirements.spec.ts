import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_AUTH_FORMS_FIXTURE_URL'];
test.skip(!fixture, 'Requires the auth forms browser fixture');

test('shows the available update and release distance next to the installed version', async ({
  page,
}) => {
  const url = new URL('/tests/fixtures/auth-forms.html', fixture);
  url.searchParams.set('page', 'version');
  url.searchParams.set('language', 'en');
  await page.goto(url.href);
  await expect(page.getByText('Update 1.2.0 available · 3 newer releases')).toBeVisible();
  await expect(page.getByText(/^v\d+\.\d+\.\d+(?:-\w+\.\d+)?(?:-dev)?$/)).toBeVisible();
});

test('discovers and claims first administrator setup from sign-in', async ({ page }) => {
  const url = new URL('/tests/fixtures/auth-forms.html', fixture);
  url.searchParams.set('page', 'setup');
  url.searchParams.set('language', 'en');
  await page.goto(url.href);

  await expect(page.getByRole('heading', { name: 'Set up the first administrator' })).toBeVisible();
  await expect(page.getByLabel('Setup code')).toHaveCount(0);
  const email = page.getByLabel('Email', { exact: true });
  await email.fill('rejected@example.com');
  await page.getByLabel('Full name').fill('First administrator');
  await page.locator('input[name="password"]').fill('a disposable setup password');
  await page.getByLabel('Confirm password').fill('a disposable setup password');
  const create = page.getByRole('button', { name: 'Create administrator' });
  await create.click();
  await expect(page.getByText('Enter a valid email address for the account.')).toBeVisible();

  await email.fill('setup@example.com');
  await create.click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.locator('input[name="password"]')).toBeEmpty();
});

test('a direct visit to completed setup returns to sign-in', async ({ page }) => {
  const url = new URL('/tests/fixtures/auth-forms.html', fixture);
  url.searchParams.set('page', 'setup-closed');
  url.searchParams.set('language', 'en');
  await page.goto(url.href);

  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Create administrator' })).toHaveCount(0);
});

test('setup returns to sign-in when another browser creates the administrator first', async ({
  page,
}) => {
  const url = new URL('/tests/fixtures/auth-forms.html', fixture);
  url.searchParams.set('page', 'setup-race');
  url.searchParams.set('language', 'en');
  await page.goto(url.href);

  await expect(page.getByRole('heading', { name: 'Set up the first administrator' })).toBeVisible();
  await page.getByLabel('Email', { exact: true }).fill('setup@example.com');
  await page.getByLabel('Full name').fill('First administrator');
  await page.locator('input[name="password"]').fill('a disposable setup password');
  await page.getByLabel('Confirm password').fill('a disposable setup password');
  await page.getByRole('button', { name: 'Create administrator' }).click();
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
});

for (const words of [
  {
    page: 'invite',
    language: 'ru',
    minimum: 'Не менее 14 символов',
    maximum: 'Не более 1024 символов',
    met: 'Выполнено',
    unmet: 'Не выполнено',
    obsolete: /Сильный пароль|Сила пароля/,
  },
  {
    page: 'reset',
    language: 'en',
    minimum: 'At least 14 characters',
    maximum: 'No more than 1024 characters',
    met: 'Met',
    unmet: 'Not met',
    obsolete: /Strong password|Password strength/i,
  },
]) {
  test(
    'checks password requirements in the ' + words.language + ' ' + words.page + ' form',
    async ({ page }) => {
      const url = new URL('/tests/fixtures/auth-forms.html', fixture);
      url.searchParams.set('page', words.page);
      url.searchParams.set('language', words.language);
      await page.goto(url.href);
      const password = page.locator('input[name="password"]');
      const requirements = page.locator('[data-slot="help"]').getByRole('list');
      const minimum = requirements.getByRole('listitem').filter({ hasText: words.minimum });
      const maximum = requirements.getByRole('listitem').filter({ hasText: words.maximum });
      await expect(password).toHaveValue('');
      await expect(password).toHaveAccessibleDescription(
        new RegExp(words.minimum + '.*' + words.maximum),
      );
      await expect(minimum).toHaveText(words.minimum);
      await expect(maximum).toHaveText(words.maximum);

      await password.fill('🔑'.repeat(7));
      await expect(minimum).toHaveText(words.minimum + ' ' + words.unmet);
      await expect(maximum).toHaveText(words.maximum + ' ' + words.met);
      await expect(password).toHaveAccessibleDescription(
        new RegExp(words.minimum + ' ' + words.unmet + '.*' + words.maximum + ' ' + words.met),
      );

      for (const value of ['Password123456', 'several familiar words together']) {
        await password.fill(value);
        await expect(minimum).toHaveText(words.minimum + ' ' + words.met);
        await expect(maximum).toHaveText(words.maximum + ' ' + words.met);
        await expect(page.getByText(words.obsolete)).toHaveCount(0);
      }

      const tooLong = '🔑'.repeat(1025);
      await password.fill(tooLong);
      await expect(password).toHaveValue(tooLong);
      await expect(maximum).toHaveText(words.maximum + ' ' + words.unmet);
    },
  );
}
