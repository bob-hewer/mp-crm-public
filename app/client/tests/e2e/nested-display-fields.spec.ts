import { test, expect } from '@playwright/test';
const fixture = process.env['MP_CRM_RECORD_FIXTURE_URL'];
test.skip(!fixture, 'Requires the Vite record fixture');

for (const mode of ['mini', 'table', 'kanban', 'analytics', 'edit-table']) {
  test(
    mode + ' displays the selected one-hop field on the actual row or card',
    async ({ page }) => {
      await page.routeWebSocket('**/api/live*', () => {});
      await page.route('**/api/**', (route) =>
        route.fulfill({ status: 404, json: { error: 'Fixture route unavailable' } }),
      );
      const row = {
        objectKey: 'WorkItem',
        id: '00000000-0000-4000-8000-000000000002',
        version: 1,
        values: { name: 'Concert', stage: 'one' },
        deletedAt: null,
      };
      const target = {
        ...row,
        objectKey: 'Producer',
        id: '00000000-0000-4000-8000-000000000003',
        values: { code: 'Studio 42' },
      };
      const board = {
        objectKey: 'WorkItem',
        statusField: 'stage',
        boardRevision: 1,
        policyRevision: 1,
        columns: [
          {
            kind: 'option',
            optionKey: 'one',
            label: 'One',
            count: 1,
            canCreate: false,
            canDrop: false,
          },
        ],
        pages: [
          {
            optionKey: 'one',
            offset: 0,
            items: [row],
            hasMore: false,
            policyRevision: 1,
            boardRevision: 1,
          },
        ],
      };
      await page.route('**/api/relations/Parent/items/query', (route) =>
        route.fulfill({ json: { items: [row], total: 1, policyRevision: 1 } }),
      );
      await page.route('**/api/relations/WorkItem/producer/previews', (route) =>
        route.fulfill({ json: { [row.id]: { items: [target], total: 1, policyRevision: 1 } } }),
      );
      await page.route('**/api/views/WorkItem/kanban/board', (route) =>
        route.fulfill({ json: board }),
      );
      await page.route('**/api/views/WorkItem/table/query', (route) =>
        route.fulfill({
          json: {
            items: [row],
            total: 1,
            policyRevision: 1,
            layout: { formatVersion: 3, entity: 'WorkItem', kind: 'list', fields: ['name'] },
          },
        }),
      );
      await page.goto(fixture + '/tests/fixtures/nested-display-fields.html?' + mode);
      await expect(page.getByText('Concert', { exact: true }).first()).toBeVisible();
      if (mode === 'table' || mode === 'analytics') {
        await expect(page.getByText('Studio 42', { exact: true })).toBeVisible();
        return;
      }
      if (mode === 'kanban' || mode === 'edit-table') {
        await page.getByRole('button', { name: 'Настройки представления' }).click();
        await page.getByText('Отображаемые поля', { exact: true }).click();
      }
      await page.getByRole('button', { name: 'Producer (producer)', exact: true }).click();
      await page.getByRole('checkbox', { name: 'code', exact: true }).check();
      if (mode === 'kanban') await page.keyboard.press('Escape');
      if (mode === 'edit-table') await page.getByRole('button', { name: 'Применить' }).click();
      await expect(page.getByText('Studio 42', { exact: true })).toBeVisible();
    },
  );
}
