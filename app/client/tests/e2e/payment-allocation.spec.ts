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

interface SavedRow {
  id: string;
  values: Record<string, unknown>;
}

async function rows(
  request: APIRequestContext,
  headers: Record<string, string>,
  entity: string,
  filters: Record<string, unknown>[],
): Promise<SavedRow[]> {
  const page = await json(
    await request.post(`/api/records/${entity}/query`, {
      headers,
      data: { filters, limit: 10 },
    }),
  );
  expect(page.total).toBe(page.items.length);
  return page.items;
}

function relationIs(field: string, objectKey: string, recordId: string) {
  return { field, op: 'has', value: { objectKey, recordId } };
}

for (const action of ['save', 'cancel'] as const) {
  test(`two staged allocations inherit their payment and follow its ${action}`, async ({
    page,
    baseURL,
  }) => {
    const headers = await signIn(page.request, baseURL);
    const paymentName = `Split ${action} ${randomUUID()}`;
    const itemNames = [`${paymentName} A`, `${paymentName} B`];
    const payments = () =>
      rows(page.request, headers, 'Payment', [{ field: 'name', op: 'eq', value: paymentName }]);
    const allocations = () =>
      rows(page.request, headers, 'PaymentItem', [{ field: 'name', op: 'in', value: itemNames }]);
    async function expectUnpublished() {
      expect(await payments()).toEqual([]);
      expect(await allocations()).toEqual([]);
    }

    await page.goto('/records/Payment');
    await page.getByRole('button', { name: 'Создать', exact: true }).click();
    const payment = page.getByRole('complementary', { name: 'Payment', exact: true });
    await payment.getByRole('textbox', { name: 'name', exact: true }).first().fill(paymentName);
    await details(payment);
    await payment.locator('[data-field-key="order"]').getByRole('combobox').click();
    await page.getByRole('option', { name: 'Main order', exact: true }).click();
    const item = page.getByRole('dialog', { name: 'PaymentItem', exact: true });
    const add = payment.locator('[data-field-key="paymentItems"]').getByRole('button', {
      name: 'Создать',
      exact: true,
    });
    const lineNames = ['Line A', 'Line B'];
    const amounts = ['5.01', '3.02'];
    for (const [index, line] of lineNames.entries()) {
      await add.click();
      await item
        .getByRole('textbox', { name: 'name', exact: true })
        .first()
        .fill(itemNames[index]!);
      await details(item);
      const parent = item.locator('[data-field-key="payment"]').getByRole('textbox');
      await expect(parent).toHaveValue(paymentName);
      await expect(parent).toBeDisabled();
      await item.locator('[data-field-key="serviceItem"]').getByRole('combobox').click();
      const option = (name: string) => page.getByRole('option', { name, exact: true });
      await expect(option('Line B')).toBeVisible();
      if (index === 0) await expect(option('Line A')).toBeVisible();
      else await expect(option('Line A')).toHaveCount(0);
      await expect(option('Paid line')).toHaveCount(0);
      await expect(option('Foreign line')).toHaveCount(0);
      await option(line).click();
      await item.locator('[data-field-key="amount"] input').fill(amounts[index]!);
      await item.getByRole('button', { name: 'Сохранить', exact: true }).click();
      await expect(item).toBeHidden();
      await expectUnpublished();
    }

    if (action === 'cancel') {
      await payment.getByRole('button', { name: 'Отмена', exact: true }).click();
      await expect(payment).toBeHidden();
      await expectUnpublished();
      return;
    }
    await payment.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect.poll(async () => (await payments()).length).toBe(1);
    const [saved] = await payments();
    expect(saved!.values.status).toBe('draft');
    expect(Number(saved!.values.amount)).toBe(8.03);
    const children = await allocations();
    expect(children).toHaveLength(2);
    const linked = await rows(page.request, headers, 'PaymentItem', [
      relationIs('payment', 'Payment', saved!.id),
    ]);
    expect(linked.map((child) => child.id).sort()).toEqual(
      children.map((child) => child.id).sort(),
    );
    for (const [index, name] of lineNames.entries()) {
      const [line] = await rows(page.request, headers, 'ServiceItem', [
        { field: 'name', op: 'eq', value: name },
      ]);
      const allocation = await rows(page.request, headers, 'PaymentItem', [
        relationIs('payment', 'Payment', saved!.id),
        relationIs('serviceItem', 'ServiceItem', line!.id),
      ]);
      expect(allocation).toHaveLength(1);
      expect(allocation[0]!.values.name).toBe(itemNames[index]);
      expect(Number(allocation[0]!.values.amount)).toBe(Number(amounts[index]));
    }
  });
}

test('a saved payment offers only outstanding lines of its order that it has not already allocated', async ({
  page,
  baseURL,
}) => {
  await signIn(page.request, baseURL);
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

test('editing a staged allocation refreshes the payment preview and routes a rejected field back to the same draft', async ({
  page,
  baseURL,
}) => {
  const headers = await signIn(page.request, baseURL);
  const title = 'Preview payment ' + randomUUID();
  const childName = title + ' allocation';
  await page.goto('/records/Payment');
  await page.getByRole('button', { name: 'Создать', exact: true }).click();
  const payment = page.getByRole('complementary', { name: 'Payment', exact: true });
  await payment.getByRole('textbox', { name: 'name', exact: true }).first().fill(title);
  await details(payment);
  await payment.locator('[data-field-key="order"]').getByRole('combobox').click();
  await page.getByRole('option', { name: 'Main order', exact: true }).click();
  const links = payment.locator('[data-field-key="paymentItems"]');
  await links.getByRole('button', { name: 'Создать', exact: true }).click();
  const child = page.getByRole('dialog', { name: 'PaymentItem', exact: true });
  await child.getByRole('textbox', { name: 'name', exact: true }).first().fill(childName);
  await details(child);
  const serviceItem = child.locator('[data-field-key="serviceItem"]');
  await serviceItem.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Line A', exact: true }).click();
  const amount = child.locator('[data-field-key="amount"] input');
  await amount.fill('3.14');
  await child.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(child).toBeHidden();
  const preview = payment.locator('[data-field-key="amount"] input');
  await expect(preview).toHaveValue(/3[,.]14/);

  await links.getByRole('button', { name: childName, exact: true }).click();
  await details(child);
  await expect(amount).toHaveValue(/3[,.]14/);
  await amount.fill('300.00');
  await child.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(child).toBeHidden();
  await payment.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(child).toBeVisible();
  await details(child);
  await expect(amount).toHaveValue(/300/);
  await expect(serviceItem.locator('[aria-invalid=true]').first()).toBeVisible();
  await expect(child.getByRole('textbox', { name: 'name', exact: true }).first()).toHaveValue(
    childName,
  );
  expect(
    await rows(page.request, headers, 'Payment', [{ field: 'name', op: 'eq', value: title }]),
  ).toEqual([]);
  expect(
    await rows(page.request, headers, 'PaymentItem', [
      { field: 'name', op: 'eq', value: childName },
    ]),
  ).toEqual([]);
  await amount.fill('4.25');
  await child.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(child).toBeHidden();
  await expect(preview).toHaveValue(/4[,.]25/);
  await payment.getByRole('button', { name: 'Отмена', exact: true }).click();
  await expect(payment).toBeHidden();
});
