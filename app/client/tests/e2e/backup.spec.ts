import { test, expect, devices } from '@playwright/test';
const fixture = process.env['MP_CRM_WORKFLOW_FIXTURE_URL'];
test.skip(!fixture, 'Requires the local Vite fixture server');
for (const mobile of [false, true])
  test.describe(mobile ? 'mobile' : 'desktop', () => {
    const profile = devices['Pixel 7'];
    if (mobile)
      test.use({
        viewport: profile.viewport,
        hasTouch: true,
        isMobile: true,
        userAgent: profile.userAgent,
        deviceScaleFactor: profile.deviceScaleFactor,
      });
    test('backup export, selective preview, explicit replacement and cancellation', async ({
      page,
    }) => {
      test.setTimeout(90000);
      const exported: string[][] = [],
        restores: Record<string, unknown>[] = [];
      const id = '00000000-0000-4000-8000-000000000022';
      const sections = ['entity:Contact', 'records:Contact', 'credentials'];
      const token = 'records:Contact/' + id;
      const report = {
        sections: [
          { key: sections[0], count: 1 },
          {
            key: sections[1],
            count: 2,
            created: 1,
            updated: 1,
            kept: 0,
            fields: ['name', 'email'],
            required: ['name'],
            dependencies: ['records:User'],
          },
          { key: sections[2], count: 2 },
        ],
        conflicts: [
          {
            section: sections[1],
            item: id,
            token,
            revision: 'r1',
            title: 'Тестовый контакт',
            fields: ['email'],
          },
        ],
        changedRecords: 0,
        skippedConflicts: 1,
      };
      const zip = Buffer.from('UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==', 'base64');
      await page.route('**/__backup_fixture__/*', async (route) => {
        const op = route.request().url().split('/').pop();
        if (op === 'catalogue') return route.fulfill({ json: sections });
        const body = JSON.parse(route.request().postData() ?? '{}');
        if (op === 'export') {
          exported.push(body.selection);
          return route.fulfill({ body: zip, contentType: 'application/octet-stream' });
        }
        expect(body.archive).toBe(zip.toString('base64'));
        if (op === 'restore') restores.push(body);
        return route.fulfill({ json: report });
      });
      await page.goto(`${fixture}/tests/fixtures/backup.html`);
      const data = page.getByRole('checkbox', { name: /Записи/ }).first();
      const credentials = page.getByRole('checkbox', { name: /Хеши паролей/ });
      await expect(data).toBeChecked();
      await expect(credentials).not.toBeChecked();
      const all = page.getByRole('checkbox', { name: 'Выбрать все обычные разделы' });
      await all.uncheck();
      await all.check();
      await expect(credentials).not.toBeChecked();
      await data.uncheck();
      const download = page.waitForEvent('download');
      await page.getByRole('button', { name: 'Скачать ZIP' }).click();
      expect((await download).suggestedFilename()).toMatch(/\.zip$/);
      expect(exported).toEqual([[sections[0]]]);
      await page.getByRole('button', { name: 'Восстановить из архива' }).click();
      const upload = page.locator('input[type=file]');
      const file = { name: 'library.zip', mimeType: 'application/zip', buffer: zip };
      await upload.setInputFiles(file);
      const conflict = page.getByRole('checkbox', { name: new RegExp(id) });
      await expect(conflict).not.toBeChecked();
      await expect(page.getByText('library.zip', { exact: true }).first()).toBeVisible();
      await expect(conflict).toHaveAccessibleName(/Тестовый контакт/);
      await expect(conflict).toHaveAccessibleDescription(/email|почт/i);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      ).toBe(true);
      await expect(credentials).not.toBeChecked();
      await page.getByText('Поля объекта', { exact: true }).click();
      const fields = page.getByRole('group', { name: 'Поля объекта', exact: true });
      await expect(fields.getByRole('checkbox').first()).toBeDisabled();
      await fields.getByRole('checkbox').last().uncheck();
      await conflict.check();
      await page.locator('[data-slot=fileTrailingButton]').click();
      await expect(conflict).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Проверить выбранное' })).toBeDisabled();
      expect(restores).toHaveLength(0);
      await upload.setInputFiles(file);
      await expect(conflict).not.toBeChecked();
      await page.getByText('Поля объекта', { exact: true }).click();
      await fields.getByRole('checkbox').last().uncheck();
      await conflict.check();
      await page.getByRole('button', { name: 'Проверить выбранное' }).click();
      const plan = page.getByRole('region', { name: 'План восстановления' });
      await expect(plan).toBeVisible();
      const recordRow = plan.getByRole('row').filter({ hasText: 'Записи' });
      await expect(recordRow.getByRole('cell')).toHaveText(['1', '1', '0']);
      expect(restores).toHaveLength(0);
      await conflict.uncheck();
      await expect(plan).toHaveCount(0);
      await conflict.check();
      await page.getByRole('button', { name: 'Проверить выбранное' }).click();
      await page.getByRole('button', { name: 'Восстановить выбранное' }).click();
      await expect(page.getByRole('status')).toContainText('Восстановлено');
      expect(restores).toMatchObject([
        {
          selection: sections.slice(0, 2),
          replacements: { [token]: 'r1' },
          fields: { 'records:Contact': ['name'] },
        },
      ]);
    });

    test('uses the accepted schema for implicit and explicit field selections', async ({
      page,
    }) => {
      const section = 'records:MigrationExample';
      const original = ['name', 'fromDiscovery'];
      const installed = ['name', 'oldProfile', 'keepValue', 'skipValue'];
      const accepted = ['name', 'keepValue', 'computedValue', 'newOptional'];
      const reports: Record<string, string[]>[] = [];
      const restored: Record<string, string[]>[] = [];
      await page.route('**/__backup_fixture__/*', async (route) => {
        const op = route.request().url().split('/').pop();
        if (op === 'catalogue') return route.fulfill({ json: [section] });
        const request = route.request().postDataJSON();
        const discovery = request.selection === undefined;
        if (op === 'restore') restored.push(request.fields);
        else if (!discovery) reports.push(request.fields);
        const firstSelection = reports.length === 1;
        const stale = reports.length === 2;
        const fields = discovery ? original : firstSelection ? installed : accepted;
        const issues = stale
          ? [
              { field: 'oldProfile', reason: 'unknownSelectedField', schemaSource: 'archive' },
              { field: 'computedValue', reason: 'missingRequiredField', schemaSource: 'archive' },
            ].map((problem) => ({
              ...problem,
              code: 'dependency',
              section,
              entity: 'MigrationExample',
              identity: null,
              reference: null,
              expected: 'field',
              stage: 'resolveDependencies',
            }))
          : [];
        return route.fulfill({
          json: {
            sections: [
              {
                key: section,
                fields,
                required: fields.includes('computedValue') ? ['name', 'computedValue'] : ['name'],
                count: 2,
                created: 2,
                updated: 0,
                kept: 0,
              },
            ],
            conflicts: [],
            issues,
            changedRecords: 2,
            skippedConflicts: 0,
          },
        });
      });
      await page.goto(`${fixture}/tests/fixtures/backup.html`);
      await page.getByRole('button', { name: 'Восстановить из архива' }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'schema.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('zip'),
      });
      const preview = page.getByRole('button', { name: 'Проверить выбранное' });
      await page.getByText('Поля объекта', { exact: true }).click();
      await expect(page.getByRole('checkbox', { name: 'fromDiscovery' })).toBeChecked();
      await preview.click();
      await expect(page.getByRole('checkbox', { name: 'fromDiscovery' })).toHaveCount(0);
      await expect(page.getByRole('checkbox', { name: 'oldProfile' })).toBeChecked();
      expect(reports).toEqual([{}]);
      await page.getByRole('checkbox', { name: 'skipValue' }).uncheck();
      await preview.click();
      const diagnosis = page.getByRole('alert');
      await expect(diagnosis).toContainText('MigrationExample.oldProfile');
      await expect(diagnosis).toContainText('принятом определении объекта из архива');
      await expect(diagnosis).toContainText('MigrationExample.computedValue');
      const required = page.getByRole('checkbox', { name: 'computedValue' });
      await expect(required).toBeDisabled();
      await expect(required).toBeChecked();
      await expect(page.getByRole('checkbox', { name: 'newOptional' })).not.toBeChecked();
      await expect(page.getByRole('checkbox', { name: 'oldProfile' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Восстановить выбранное' })).toHaveCount(0);
      await preview.click();
      await expect(page.getByRole('region', { name: 'План восстановления' })).toBeVisible();
      expect(reports[1]).toEqual({ [section]: ['name', 'oldProfile', 'keepValue'] });
      expect(reports[2]).toEqual({ [section]: ['name', 'keepValue', 'computedValue'] });
      await page.getByRole('checkbox', { name: 'newOptional' }).check();
      await preview.click();
      await page.getByRole('button', { name: 'Восстановить выбранное' }).click();
      await expect(page.getByRole('status')).toContainText('Восстановлено');
      expect(reports[3]).toEqual({});
      expect(restored).toEqual([{}]);
    });

    test('switches record fields immediately with the object definition choice', async ({
      page,
    }) => {
      const object = 'entity:Contact',
        records = 'records:Contact',
        token = object + '/';
      const sourceFields = ['archivedName', 'shared', 'archiveNote'];
      const destinationFields = ['localName', 'shared', 'localNote'];
      const masks: Record<string, string[]>[] = [];
      await page.route('**/__backup_fixture__/*', async (route) => {
        const op = route.request().url().split('/').pop();
        if (op === 'catalogue') return route.fulfill({ json: [object, records] });
        const request = route.request().postDataJSON();
        if (request.selection) masks.push(request.fields);
        const useArchive =
          request.selection?.includes(object) && request.replacements?.[token] === 'r1';
        return route.fulfill({
          json: {
            sections: [
              { key: object, count: 1 },
              {
                key: records,
                count: 1,
                fields: useArchive ? sourceFields : destinationFields,
                required: [useArchive ? 'archivedName' : 'localName'],
                archiveFields: sourceFields,
                archiveRequired: ['archivedName'],
                schemaSource: useArchive ? 'archive' : 'destination',
              },
            ],
            conflicts: [{ section: object, item: '', token, revision: 'r1' }],
            changedRecords: 0,
            skippedConflicts: 0,
          },
        });
      });
      await page.goto(`${fixture}/tests/fixtures/backup.html`);
      await page.getByRole('button', { name: 'Восстановить из архива' }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'contact.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('zip'),
      });
      await page.getByText('Поля объекта', { exact: true }).click();
      const fields = page.getByRole('group', { name: 'Поля объекта', exact: true });
      const local = fields.getByRole('checkbox', { name: 'localName' }),
        archived = fields.getByRole('checkbox', { name: 'archivedName' });
      await expect(local).toBeDisabled();
      await expect(archived).toHaveCount(0);
      const replace = page
        .getByRole('group', { name: 'Замена существующих данных' })
        .getByRole('checkbox');
      const definition = page.getByRole('checkbox', { name: /.*Контакт.*\(1\)/ }).first();
      await replace.check();
      await expect(archived).toBeDisabled();
      await expect(local).toHaveCount(0);
      await definition.uncheck();
      await expect(local).toBeDisabled();
      await expect(archived).toHaveCount(0);
      await definition.check();
      await expect(archived).toBeDisabled();
      await replace.uncheck();
      await expect(local).toBeDisabled();
      expect(masks).toEqual([]);
      await replace.check();
      await page.getByRole('button', { name: 'Проверить выбранное' }).click();
      await expect(page.getByRole('region', { name: 'План восстановления' })).toBeVisible();
      expect(masks).toEqual([{}]);
      await fields.getByRole('checkbox', { name: 'archiveNote' }).uncheck();
      await replace.uncheck();
      await expect(fields.getByRole('checkbox', { name: 'localNote' })).not.toBeChecked();
      await replace.check();
      await expect(fields.getByRole('checkbox', { name: 'archiveNote' })).not.toBeChecked();
      await page.getByRole('button', { name: 'Проверить выбранное' }).click();
      await expect(page.getByRole('region', { name: 'План восстановления' })).toBeVisible();
      expect(masks[1]).toEqual({ [records]: ['archivedName', 'shared'] });
    });

    test('explains which passwords and preferences are replaced before restoring', async ({
      page,
    }) => {
      const ownerId = '00000000-0000-4000-8000-000000000033';
      const passwordItem = 'auth_credential/' + ownerId;
      const preferenceItem = 'mp_user_preference/' + ownerId;
      const sections = ['preferences', 'credentials'];
      const zip = Buffer.from('UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==', 'base64');
      const restores: Record<string, unknown>[] = [];
      await page.route('**/__backup_fixture__/*', async (route) => {
        const operation = route.request().url().split('/').pop();
        if (operation === 'catalogue') return route.fulfill({ json: sections });
        const body = JSON.parse(route.request().postData() ?? '{}');
        if (operation === 'restore') restores.push(body);
        return route.fulfill({
          json: {
            sections: sections.map((key) => ({ key, count: 1 })),
            conflicts: [
              {
                section: 'credentials',
                item: passwordItem,
                token: 'credentials/' + passwordItem,
                revision: 'r1',
                title: 'admin@destination.test',
              },
              {
                section: 'preferences',
                item: preferenceItem,
                token: 'preferences/' + preferenceItem,
                revision: 'r2',
                title: 'admin@destination.test',
                fields: ['theme', 'accentColor'],
              },
            ],
            changedRecords: 0,
            skippedConflicts: 1,
          },
        });
      });

      await page.goto(`${fixture}/tests/fixtures/backup.html`);
      await page.getByRole('button', { name: 'Восстановить из архива' }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'preferences.zip',
        mimeType: 'application/zip',
        buffer: zip,
      });

      const credentials = page.getByRole('checkbox', { name: 'Хеши паролей пользователей' });
      const password = page.getByRole('checkbox', {
        name: 'Пароль для входа · admin@destination.test',
      });
      const appearance = page.getByRole('checkbox', {
        name: 'Настройки интерфейса · admin@destination.test',
      });
      const replacements = page.getByRole('group', { name: 'Замена существующих данных' });
      await expect(replacements).toContainText('Без отметки сохранятся данные этой установки');
      await expect(replacements).toContainText(
        'Новые данные из выбранных разделов будут добавлены',
      );
      await expect(credentials).not.toBeChecked();
      await expect(credentials).toHaveAccessibleDescription(
        /Новые учётные записи.*пароль из архива/,
      );
      await expect(password).toHaveCount(0);
      await expect(appearance).toHaveAccessibleDescription(/Тема, Акцент/);
      await credentials.check();
      await expect(password).not.toBeChecked();
      await expect(password).toHaveAccessibleDescription(
        /при следующем входе действует пароль из архива.*действует текущий пароль/i,
      );
      await password.check();
      await credentials.uncheck();
      await credentials.check();
      await expect(password).not.toBeChecked();
      await expect(replacements).not.toContainText(ownerId);
      await appearance.check();
      await page.getByRole('button', { name: 'Проверить выбранное' }).click();
      await expect(page.getByRole('region', { name: 'План восстановления' })).toBeVisible();
      await page.getByRole('button', { name: 'Восстановить выбранное' }).click();
      await expect(page.getByRole('status')).toContainText('Восстановлено');
      expect(restores[0]).toMatchObject({
        selection: sections,
        replacements: { ['preferences/' + preferenceItem]: 'r2' },
      });
    });

    test('shows failed archive references and request ID without applying a partial restore', async ({
      page,
    }) => {
      const board = '00000000-0000-4000-8000-000000000033';
      const owner = '00000000-0000-4000-8000-000000000044';
      const requestId = '00000000-0000-4000-8000-000000000055';
      let restores = 0;
      await page.route('**/__backup_fixture__/*', async (route) => {
        const operation = route.request().url().split('/').pop();
        if (operation === 'catalogue') return route.fulfill({ json: ['settings'] });
        if (operation === 'restore') restores++;
        if (!route.request().postDataJSON().selection)
          return route.fulfill({
            json: {
              sections: [{ key: 'settings', count: 1 }],
              conflicts: [],
              changedRecords: 0,
              skippedConflicts: 0,
            },
          });
        return route.fulfill({
          status: 422,
          json: {
            error: {
              code: 'BACKUP_DEPENDENCY_INVALID',
              humanCode: 'W210',
              severity: 'warning',
              title: 'Archive dependency unresolved',
              description: 'Review the selected archive references.',
              message: 'Archive dependencies cannot be resolved',
              correlationId: requestId,
              details: {
                issues: [
                  {
                    stage: 'resolveDependencies',
                    section: 'settings',
                    code: 'dependency',
                    entity: 'mp_task_board',
                    identity: board,
                    field: 'list_id',
                    reference: owner,
                    expected: 'objectKey',
                    reason: 'missingOwnerEvidence',
                  },
                ],
              },
            },
          },
        });
      });
      await page.goto(`${fixture}/tests/fixtures/backup.html`);
      await page.getByRole('button', { name: 'Восстановить из архива' }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'legacy.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from('zip'),
      });
      await page.getByRole('button', { name: 'Проверить выбранное' }).click();
      const diagnosis = page.getByRole('alert').filter({ hasText: board });
      for (const text of [
        'Настройки приложения',
        'ключ объекта',
        'list_id',
        owner,
        'Повторите экспорт',
      ])
        await expect(diagnosis).toContainText(text);
      await expect(page.getByText('Идентификатор запроса: ' + requestId)).toBeVisible();
      expect(restores).toBe(0);
    });

    test('offers exact CRM duplicates and service replacements directly after preview', async ({
      page,
    }) => {
      const selection = [
        'entity:Contact',
        'settings',
        'collaboration',
        'records:Task',
        'instancePreferences',
      ];
      const archive = 'UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==';
      const boardId = '00000000-0000-4000-8000-000000000033';
      const taskId = '00000000-0000-4000-8000-000000000044';
      const sameNameTaskIds = [
        '00000000-0000-4000-8000-000000000055',
        '00000000-0000-4000-8000-000000000066',
      ];
      const boardItem = 'mp_task_board/["' + boardId + '"]';
      const boardToken = 'settings/' + boardItem;
      const taskToken = 'records:Task/' + taskId;
      const serviceToken = 'instancePreferences/';
      const requests: { operation: string | undefined; body: Record<string, unknown> }[] = [];
      await page.route('**/__backup_fixture__/*', async (route) => {
        const operation = route.request().url().split('/').pop();
        if (operation === 'catalogue') return route.fulfill({ json: selection });
        requests.push({ operation, body: JSON.parse(route.request().postData() ?? '{}') });
        return route.fulfill({
          json: {
            sections: selection.map((key) => ({ key, count: 1 })),
            conflicts: [
              {
                section: 'settings',
                item: boardItem,
                token: boardToken,
                revision: 'board-r1',
                title: 'Доска клиентов',
                duplicate: true,
              },
              {
                section: 'records:Task',
                item: taskId,
                token: taskToken,
                revision: 'task-r1',
                title: 'Согласовать договор',
                duplicate: true,
              },
              {
                section: 'instancePreferences',
                item: '',
                token: serviceToken,
                revision: 'service-r1',
                duplicate: false,
              },
              ...sameNameTaskIds.map((id) => ({
                section: 'records:Task',
                item: id,
                token: 'records:Task/' + id,
                revision: 'same-name-r1',
                title: 'Отправить письмо',
                duplicate: true,
              })),
            ],
            changedRecords: 0,
            skippedConflicts: 0,
          },
        });
      });

      await page.goto(`${fixture}/tests/fixtures/backup.html`);
      await page.getByRole('button', { name: 'Восстановить из архива' }).click();
      await page.locator('input[type=file]').setInputFiles({
        name: 'current.zip',
        mimeType: 'application/zip',
        buffer: Buffer.from(archive, 'base64'),
      });
      const restore = page.getByRole('button', { name: 'Проверить выбранное' });
      await expect(
        page.getByRole('checkbox', { name: 'Настройки приложения (1)', exact: true }),
      ).toBeChecked();
      await expect(
        page.getByRole('checkbox', { name: /Файлы, комментарии и история/ }),
      ).toBeChecked();
      await expect(restore).toBeEnabled();
      await expect(page.getByRole('combobox')).toHaveCount(0);
      const board = page.getByRole('checkbox', { name: /Дубликат.*Доска клиентов/ });
      const task = page.getByRole('checkbox', { name: /Дубликат.*Согласовать договор/ });
      const replacements = page.getByRole('group', { name: 'Замена существующих данных' });
      const service = replacements.getByRole('checkbox', { name: 'Настройки экземпляра' });
      await expect(board).not.toBeChecked();
      await expect(task).not.toBeChecked();
      await expect(service).not.toBeChecked();
      await expect(board).toHaveAccessibleDescription(/Данные из архива совпадают/);
      await expect(replacements).not.toContainText(boardId);
      await expect(replacements).not.toContainText(taskId);
      for (const id of sameNameTaskIds) {
        await expect(
          replacements.getByRole('checkbox', {
            name: new RegExp('Дубликат.*Отправить письмо.*' + id),
          }),
        ).not.toBeChecked();
      }
      await board.check();
      await service.check();
      await restore.click();
      await expect(page.getByRole('region', { name: 'План восстановления' })).toBeVisible();
      await page.getByRole('button', { name: 'Восстановить выбранное' }).click();
      await expect(page.getByRole('status')).toContainText('Восстановлено');
      const body = {
        archive,
        selection,
        replacements: { [boardToken]: 'board-r1', [serviceToken]: 'service-r1' },
        fields: {},
      };
      expect(requests).toEqual([
        { operation: 'preview', body: { archive } },
        { operation: 'preview', body },
        { operation: 'restore', body },
      ]);
    });
  });
