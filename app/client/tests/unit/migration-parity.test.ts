import { describe, expect, it, vi } from 'vitest';
import { parseFormula } from '@core/formulas/expression-parser';
import {
  readRecordView,
  readStringList,
  workspacePreferenceKey,
  writePreference,
} from '@core/records/record-workspace-preferences';
import { calendarCreateValues } from '@core/presentation/calendar/event-projection';
import { PresentationsApi } from '@core/presentation/presentations-api';
import type { IHttpClient } from '@core/http/i-http-client';
import { field, object } from './fixtures';
import { bundle } from './fixtures';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import {
  createEntity,
  ensureConfigurationDefaults,
} from '@platform/configuration/application/source-operations';
import { bundleSchema } from '@platform/configuration/application/contracts';
import { colorForeground, mixHex } from '@core/ui/color-palette';
import { calculationPathChoices } from '@platform/configuration/application/calculation-paths';
import { sourceFieldDescriptor } from '@platform/configuration/application/source-field-descriptor';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import { objectSchema } from '@core/metadata/contracts';
import { optimisticKanbanRows } from '@core/presentation/kanban/optimistic-move';
import { buildMenu } from '@core/shell/navigation';

describe('migration parity contracts', () => {
  it('parses formula programs and returns external dependencies only', () => {
    expect(
      parseFormula('let subtotal = items.amount * quantity; return round(subtotal, 2)'),
    ).toEqual(['items.amount', 'quantity']);
  });

  it('rejects unsafe or server-invalid formula shapes immediately', () => {
    expect(() => parseFormula('fetch(secret)')).toThrow('formulaUnknownFunction');
    expect(() => parseFormula('account.owner.team.name')).toThrow('formulaFieldPathDepth');
    expect(() => parseFormula('round(1, 2, 3)')).toThrow('formulaArgumentCount');
  });

  it('keeps workspace preferences isolated by user and object and tolerates bad storage', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    };
    const columns = workspacePreferenceKey('columns', 'user-1', 'WorkItem');
    const view = workspacePreferenceKey('view', 'user-1', 'WorkItem');
    writePreference(storage, columns, ['name', 'status', 'name']);
    writePreference(storage, view, 'kanban');
    expect(readStringList(storage, columns)).toEqual(['name', 'status']);
    expect(readRecordView(storage, view)).toBe('kanban');
    values.set(columns, '{broken');
    expect(readStringList(storage, columns)).toBeUndefined();
  });

  it('maps an inclusive date selection and timed duration into create values', () => {
    const dateDescriptor = object([field('start', 'date'), field('end', 'date')]);
    expect(
      calendarCreateValues(
        dateDescriptor,
        {
          enabled: true,
          startField: 'start',
          endField: 'end',
          defaultView: 'month',
        },
        '2026-09-19',
        '2026-09-22',
        true,
        'Europe/Moscow',
      ),
    ).toEqual({ start: '2026-09-19', end: '2026-09-21' });

    const timedDescriptor = object([
      field('start', 'datetime'),
      field('duration', 'duration'),
      field('allDay', 'boolean'),
    ]);
    expect(
      calendarCreateValues(
        timedDescriptor,
        {
          enabled: true,
          startField: 'start',
          durationField: 'duration',
          allDayField: 'allDay',
          defaultView: 'week',
        },
        '2026-09-19T10:00:00Z',
        '2026-09-19T11:30:00Z',
        false,
        'UTC',
      ),
    ).toEqual({ start: '2026-09-19T10:00:00Z', duration: 5400, allDay: false });
  });

  it('sends optimistic revisions and an idempotency key for kanban moves', async () => {
    const request = vi.fn(async () => ({ record: {}, boardRevision: 8 }));
    const api = new PresentationsApi({ request } as unknown as IHttpClient);
    await api.move('WorkItem', 'record-1', 3, 'model-r7', 7, 'done', {
      kind: 'end',
    });
    expect(request).toHaveBeenCalledWith(
      '/api/views/WorkItem/kanban/move',
      expect.anything(),
      expect.objectContaining({
        body: {
          recordId: 'record-1',
          expectedVersion: 3,
          modelRevision: 'model-r7',
          expectedBoardRevision: 7,
          optionKey: 'done',
          placement: { kind: 'end' },
        },
        headers: { 'Idempotency-Key': expect.any(String) },
      }),
    );
  });

  it('keeps accepting edits while a background configuration save is running', () => {
    const state = new ConfigurationDraftState();
    state.replace('revision-1', bundle);
    state.busy.value = true;
    const navigation = [...(bundle.navigation ?? [])].reverse();
    state.change({ ...bundle, navigation });
    expect(state.session.value?.dirty).toBe(true);
    expect(state.session.value?.bundle.navigation).toEqual(navigation);
  });

  it('builds a transport-valid configuration bundle for object creation', () => {
    const created = createEntity(bundle, {
      key: 'TestObject',
      locale: 'ru',
      singular: 'Тест',
      plural: 'Тесты',
      titleFieldLabel: 'Название',
      icon: 'tools',
      color: '#f59e0b',
    });
    expect(bundleSchema.parse(created).entities.at(-1)).toMatchObject({
      key: 'TestObject',
      titleField: 'name',
      ui: { icon: 'tools', color: '#f59e0b' },
    });
    expect(created.translations['ru']?.entities['TestObject']).toEqual({
      singular: 'Тест',
      plural: 'Тесты',
      fields: { name: 'Название', assignee: 'Ответственный' },
    });
    expect(created.entities.at(-1)).toMatchObject({
      fields: { assignee: { type: 'relation' } },
      relations: {
        assignee: {
          kind: 'many_to_one',
          sourceField: 'assignee',
          target: 'User',
        },
      },
      access: { ownerField: 'assignee' },
    });
    expect(created.layouts.filter((layout) => layout.entity === 'TestObject')).toHaveLength(5);
    expect(
      created.layouts.flatMap((layout) =>
        layout.kind === 'kanban'
          ? (layout.fields ?? [])
          : (layout.blocks ?? []).flatMap((block) =>
              block.rows.flatMap((row) => row.columns.flatMap((column) => column.fields)),
            ),
      ),
    ).toEqual(['assignee', 'assignee', 'assignee', 'name', 'assignee', 'name', 'assignee']);
  });

  it('uses assignee as the English CRM owner default without a legacy duplicate', () => {
    const created = createEntity(bundle, {
      key: 'AssignedWork',
      locale: 'en',
      singular: 'Work',
      plural: 'Work',
      titleFieldLabel: 'Name',
      icon: 'tools',
      color: '#f59e0b',
    });
    expect(created.translations['en']?.entities['AssignedWork']?.fields['assignee']).toBe(
      'Assignee',
    );
    const upgraded = ensureConfigurationDefaults(created);
    const entity = upgraded.entities.find((item) => item.key === 'AssignedWork')!;
    expect(entity.fields).not.toHaveProperty('responsible');
    expect(entity.relations).not.toHaveProperty('responsible');
    expect(entity.access?.ownerField).toBe('assignee');
    expect(ensureConfigurationDefaults(upgraded)).toEqual(upgraded);
  });

  it('keeps user layouts authoritative while filling only missing defaults', () => {
    const customDetail = {
      formatVersion: 2 as const,
      entity: 'WorkItem',
      kind: 'detail' as const,
      blocks: [
        {
          key: 'user-block',
          title: 'Мой макет',
          rows: [
            {
              key: 'user-row',
              columns: [{ key: 'user-column', fields: ['name'] }],
            },
          ],
        },
      ],
    };
    const source: ConfigurationBundle = {
      ...bundle,
      entities: [{ ...bundle.entities[0]!, persistence: 'physical' as const }],
      layouts: [customDetail],
      translations: {
        ru: {
          common: {},
          entities: {
            WorkItem: {
              singular: 'Задача',
              plural: 'Задачи',
              fields: { name: 'Название' },
            },
          },
        },
      },
    };
    const upgraded = ensureConfigurationDefaults(source);
    expect(upgraded.layouts.find((layout) => layout.kind === 'detail')).toEqual(customDetail);
    expect(upgraded.layouts.filter((layout) => layout.entity === 'WorkItem')).toHaveLength(5);
    expect(upgraded.entities[0]).toMatchObject({
      fields: {
        name: { type: 'short_text' },
        assignee: { type: 'relation' },
      },
      relations: {
        assignee: { target: 'User', sourceField: 'assignee' },
      },
      access: { ownerField: 'assignee' },
    });
    expect(upgraded.translations['ru']?.entities['WorkItem']?.fields).toEqual({
      name: 'Название',
      assignee: 'Ответственный',
    });
  });

  it('projects a kanban move immediately without duplicating the card', () => {
    const first = {
      objectKey: 'WorkItem',
      id: '00000000-0000-4000-8000-000000000001',
      version: 1,
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
      values: { name: 'First' },
    };
    const second = { ...first, id: '00000000-0000-4000-8000-000000000002' };
    const move = {
      record: first,
      sourceOption: 'todo',
      targetOption: 'done',
      placement: { kind: 'before' as const, recordId: second.id },
      sequence: 1,
    };
    expect(optimisticKanbanRows([first], 'todo', move)).toEqual([]);
    expect(optimisticKanbanRows([second], 'done', move).map((record) => record.id)).toEqual([
      first.id,
      second.id,
    ]);
  });

  it('keeps folders collapsible resources instead of flattening them into sections', () => {
    const groups = buildMenu([
      {
        id: 'folder',
        kind: 'folder',
        label: 'Продажи',
        parentId: null,
        icon: 'briefcase',
        color: '#f59e0b',
      },
      {
        id: 'object',
        kind: 'object',
        label: 'Сделки',
        parentId: 'folder',
        objectKey: 'WorkItem',
      },
    ]);
    expect(groups[0]).toMatchObject({
      kind: 'folder',
      icon: 'briefcase',
      color: '#f59e0b',
      items: [{ objectKey: 'WorkItem' }],
    });
  });

  it('chooses readable text for light and dark accent backgrounds', () => {
    expect(colorForeground('#fef3c7')).toBe('#09090b');
    expect(colorForeground('#1e40af')).toBe('#ffffff');
    expect(colorForeground('#7e22ce')).toBe('#ffffff');
    expect(colorForeground(mixHex('#7e22ce', '#ffffff', 0.14))).toBe('#09090b');
  });

  it('reuses the authored field type and config for its default-value editor', () => {
    expect(
      sourceFieldDescriptor('status', {
        type: 'enum',
        config: { options: [{ key: 'open', label: 'Открыто' }] },
      }),
    ).toMatchObject({
      key: 'status',
      type: 'enum',
      resultType: 'enum',
      config: { options: expect.any(Array) },
    });
  });

  it('offers collection paths needed by count rollups and infers nested derived types', () => {
    const source: ConfigurationBundle = {
      formatVersion: 1 as const,
      layouts: [],
      navigation: null,
      translations: {},
      entities: [
        {
          formatVersion: 2 as const,
          key: 'Invoice',
          titleField: 'name',
          fields: {
            name: { type: 'short_text' },
            lines: { type: 'relation_many' },
            labels: { type: 'lookup', config: { calculation: { path: 'lines.name' } } },
          },
          relations: {
            lineRelation: {
              kind: 'one_to_many' as const,
              sourceField: 'lines',
              target: 'Line',
              targetField: 'invoice',
            },
          },
        },
        {
          formatVersion: 2 as const,
          key: 'Line',
          titleField: 'name',
          fields: {
            name: { type: 'short_text' },
            amount: { type: 'currency' },
            invoice: { type: 'relation' },
          },
        },
      ],
    };
    const choices = calculationPathChoices(source, source.entities[0]!, (_, key) => key);
    expect(choices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ value: 'lines', many: true }),
        expect.objectContaining({ value: 'lines.amount', many: true, type: 'currency' }),
        expect.objectContaining({ value: 'labels', type: 'string_array' }),
      ]),
    );
    expect(choices.find((choice) => choice.value === 'lines')?.type).toBeUndefined();
    expect(calculationPathChoices(source, source.entities[1]!, (_, key) => key)).toEqual(
      expect.arrayContaining([expect.objectContaining({ value: 'invoice.name' })]),
    );
  });

  it('preserves the model revision separately from the schema revision', () => {
    const descriptor = object();
    const parsed = objectSchema.parse(descriptor);
    expect(parsed.modelRevision).toBe('model-revision');
    expect(parsed.schemaRevision).toBe('schema-revision');
  });
});
