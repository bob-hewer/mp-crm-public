import { expect, test } from '@playwright/test';

const fixture = process.env['MP_CRM_USER_CREATION_FIXTURE_URL'];
test.skip(!fixture, 'Requires the isolated user creation fixture server');

test('invitation email validation preserves the draft and allows correction', async ({ page }) => {
  const submitted: string[] = [];
  await page.route('**/api/records/User/creation-title-number', (route) =>
    route.fulfill({ json: { number: 1 } }),
  );
  await page.route('**/api/iam/invitations', async (route) => {
    const { email, values } = route.request().postDataJSON();
    submitted.push(email);
    expect(values).toEqual({ displayName: 'Draft name' });
    if (email === 'draft@example.test') {
      await route.fulfill({
        status: 422,
        json: {
          error: {
            code: 'VALIDATION_FAILED',
            message: 'email must be a valid mailbox address of at most 254 characters',
            humanCode: 'W202',
            title: 'Invalid input',
            description: 'Check the form.',
            severity: 'warning',
            details: {
              validationMessages: [
                { field: 'email', key: 'apiValidationAccountEmail', values: [], row: null },
              ],
            },
          },
        },
      });
      return;
    }
    await route.fulfill({
      status: 201,
      json: {
        user: {
          objectKey: 'User',
          id: '00000000-0000-4000-8000-000000000011',
          version: 1,
          values: { displayName: 'Draft name', email },
          createdAt: '',
          updatedAt: '',
          createdBy: null,
          updatedBy: null,
          deletedAt: null,
        },
        url: 'https://crm.example.org/invite#token=fixture',
        expiresAt: '2027-01-05T10:00:00Z',
      },
    });
  });
  await page.goto(`${fixture}/tests/fixtures/user-create-close.html?invitation`);
  const dialog = page.getByRole('dialog');
  const email = dialog.locator('input[type=email]');
  const name = dialog.getByRole('textbox', { name: /^(Имя|Name)$/ });
  const submit = dialog.getByRole('button', { name: /^(Создать|Create)$/ });
  await name.fill('Draft name');
  await email.fill('draft@');
  await submit.click();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(
    dialog.getByText(/^(Нужен корректный адрес электронной почты|Enter a valid email address)$/),
  ).toBeVisible();
  expect(submitted).toEqual([]);

  await email.fill('draft@example.test');
  await submit.click();
  await expect(email).toHaveAttribute('aria-invalid', 'true');
  await expect(
    dialog.getByText(
      /^(Введите корректный email для аккаунта\.|Enter a valid email address for the account\.)$/,
    ),
  ).toBeVisible();
  const alert = page.locator('.page-messages').getByRole('alert');
  await expect(alert).toContainText(/Ошибка валидации|Validation error/i);
  await expect(alert).toContainText(
    /Введите корректный email для аккаунта|Enter a valid email address for the account/,
  );
  await expect(email).toBeFocused();
  await expect(email).toHaveValue('draft@example.test');
  await expect(name).toHaveValue('Draft name');

  await email.fill('draft@example.org');
  await submit.click();
  await expect(
    dialog.getByText(/Передайте пользователю одноразовую ссылку|Share the one-time link/),
  ).toBeVisible();
  expect(submitted).toEqual(['draft@example.test', 'draft@example.org']);
});
