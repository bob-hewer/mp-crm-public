import { randomUUID } from 'node:crypto';
import {
  expect,
  test,
  type APIRequestContext,
  type APIResponse,
  type Locator,
} from '@playwright/test';

import entities from '../fixtures/order-payments.json' with { type: 'json' };

async function json(response: APIResponse) {
  await expect(response).toBeOK();
  return response.json();
}

async function details(card: Locator) {
  const section = card.getByRole('button', { name: 'Подробности', exact: true });
  await expect(section).toBeVisible();
  if ((await section.getAttribute('aria-expanded')) === 'false') await section.click();
}

async function signIn(request: APIRequestContext, baseURL: string | undefined) {
  if (process.env['MP_CRM_DISPOSABLE_BROWSER'] !== '1' || !baseURL)
    throw new Error('Payment allocation scenarios require the disposable lifecycle installation');
  const login = await json(
    await request.post('/api/auth/login', {
      headers: { Origin: baseURL },
      data: {
        email: process.env['MP_CRM_BROWSER_EMAIL'],
        password: process.env['MP_CRM_BROWSER_PASSWORD'],
      },
    }),
  );
  return { Origin: baseURL, 'X-CSRF-Token': String(login.csrfToken) };
}

test.beforeAll(async ({ request, baseURL }) => {
  const headers = await signIn(request, baseURL);
  const config = '/api/admin/configuration';
  const { bundle } = await json(await request.get(`${config}/export`));
  // Playwright starts a fresh worker after a failure. Reuse this suite's published
  // objects and seed records when exercising the second scenario independently.
  if (
    entities.every((entity) =>
      bundle.entities.some((other: { key: string }) => other.key === entity.key),
    )
  )
    return;
  for (const entity of entities)
    expect(bundle.entities.some((other: { key: string }) => other.key === entity.key)).toBe(false);
  bundle.entities.push(...entities);
  const plan = await json(await request.post(`${config}/plan`, { headers, data: { bundle } }));
  await json(
    await request.post(`${config}/publish`, {
      headers,
      data: {
        bundle,
        expectedRevision: plan.baseRevision,
        expectedSourceDigest: plan.sourceDigest,
      },
    }),
  );
  async function create(key: string, values: Record<string, unknown>) {
    const { modelRevision } = await json(await request.get(`/api/metadata/objects/${key}`));
    const result = await json(
      await request.post(`/api/records/${key}`, {
        headers: {
          ...headers,
          'Idempotency-Key': `v1.${Math.floor(Date.now() / 1000)}.${randomUUID().replaceAll('-', '')}`,
        },
        data: { modelRevision, values },
      }),
    );
    return String(result.id);
  }
  const mainOrder = await create('Order', { name: 'Main order' });
  const foreignOrder = await create('Order', { name: 'Other order' });
  const service = await create('Service', { name: 'Catalog service', price: '10.00' });
  const lineA = await create('ServiceItem', {
    name: 'Line A',
    service,
    order: mainOrder,
    quantity: 3,
  });
  const lineB = await create('ServiceItem', {
    name: 'Line B',
    service,
    order: mainOrder,
    quantity: 2,
  });
  const paidLine = await create('ServiceItem', {
    name: 'Paid line',
    service,
    order: mainOrder,
    quantity: 1,
  });
  await create('ServiceItem', { name: 'Foreign line', service, order: foreignOrder, quantity: 2 });
  const completed = await create('Payment', {
    name: 'Completed payment',
    order: mainOrder,
    status: 'completed',
  });
  await create('PaymentItem', { payment: completed, serviceItem: paidLine, amount: '10.00' });
  const savedPayment = await create('Payment', {
    name: 'Existing payment',
    order: mainOrder,
    status: 'draft',
  });
  await create('PaymentItem', {
    name: 'Existing allocation',
    payment: savedPayment,
    serviceItem: lineA,
    amount: '5.00',
  });
  for (const [id, due] of [
    [lineA, 30],
    [lineB, 20],
    [paidLine, 0],
  ] as const) {
    const row = await json(await request.get(`/api/records/ServiceItem/${id}`));
    expect(row.values.dueAmount, row.values.name).toBeDefined();
    expect(row.values.dueAmount, row.values.name).not.toBeNull();
    expect(Number(row.values.dueAmount), row.values.name).toBe(due);
  }
});

test.beforeEach(async ({ page, baseURL }) => {
  await signIn(page.request, baseURL);
});

test('unsaved payment allocations inherit their payment and exclude another allocation of the same line', async ({
  page,
}) => {
  await page.goto('/records/Payment');
  await page.getByRole('button', { name: 'Создать', exact: true }).click();
  const payment = page.getByRole('complementary', { name: 'Payment', exact: true });
  await payment.getByRole('textbox', { name: 'name', exact: true }).first().fill('Split payment');
  await details(payment);
  await payment.locator('[data-field-key="order"]').getByRole('combobox').click();
  await page.getByRole('option', { name: 'Main order', exact: true }).click();
  const item = page.getByRole('dialog', { name: 'PaymentItem', exact: true });
  const add = payment
    .locator('[data-field-key="paymentItems"]')
    .getByRole('button', { name: 'Создать', exact: true });
  async function openItem(name: string) {
    await add.click();
    await item.getByRole('textbox', { name: 'name', exact: true }).first().fill(name);
    await details(item);
    const parentField = item.locator('[data-field-key="payment"]');
    await expect(
      parentField.getByRole('combobox'),
      'the required payment is inherited from the unsaved parent',
    ).toHaveValue('Split payment');
    await item.locator('[data-field-key="serviceItem"]').getByRole('combobox').click();
  }
  await openItem('First allocation');
  await expect(page.getByRole('option', { name: 'Line B', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Paid line', exact: true })).toHaveCount(0);
  await expect(page.getByRole('option', { name: 'Foreign line', exact: true })).toHaveCount(0);
  await page.getByRole('option', { name: 'Line A', exact: true }).click();
  await item.locator('[data-field-key="amount"] input').fill('5.00');
  await item.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(item).toBeHidden();
  await openItem('Second allocation');
  await expect(page.getByRole('option', { name: 'Line B', exact: true })).toBeVisible();
  await expect(page.getByRole('option', { name: 'Line A', exact: true })).toHaveCount(0);
});

test('a saved payment offers only outstanding lines of its order that it has not already allocated', async ({
  page,
}) => {
  await page.goto('/records/PaymentItem');
  await page.getByRole('button', { name: 'Создать', exact: true }).click();
  const item = page.getByRole('complementary', { name: 'PaymentItem', exact: true });
  await details(item);
  await item.locator('[data-field-key="payment"]').getByRole('combobox').click();
  await page.getByRole('option', { name: 'Existing payment', exact: true }).click();
  await item.locator('[data-field-key="serviceItem"]').getByRole('combobox').click();
  await expect(page.getByRole('option', { name: 'Line B', exact: true })).toBeVisible();
  for (const name of ['Line A', 'Paid line', 'Foreign line'])
    await expect(page.getByRole('option', { name, exact: true })).toHaveCount(0);
});
