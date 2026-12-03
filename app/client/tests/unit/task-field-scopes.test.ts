// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import RecordForm from '@core/forms/RecordForm.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';
import { describe, expect, it, vi } from 'vitest';
import { layoutFields, layoutSchema, type LayoutDocument } from '../../src/core/layouts/contracts';
import type { LayoutWidget } from '../../src/core/layouts/widget-contracts';
import {
  saveTaskTemplateLayout,
  taskTemplateChildren,
  taskCreationList,
  taskScopedLayout,
} from '../../src/core/layouts/task-field-scopes';

const layout: LayoutDocument = {
  formatVersion: 4,
  kind: 'detail',
  entity: 'Task',
  startTab: 'base',
  tabs: [{ id: 'base', widgets: [] }],
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [
      { id: 'old', field: 'legacy', kind: 'field', x: 0, y: 0, width: 12, height: 1 },
      { id: 'placed', field: 'boardField', kind: 'field', x: 0, y: 1, width: 12, height: 1 },
      ...['common', 'listField', 'inboxOnly'].map((field, index) => ({
        id: `authored-${field}`,
        field,
        kind: 'field' as const,
        x: 0,
        y: index + 2,
        width: 12,
        height: 1,
      })),
    ],
  },
  taskFieldScopes: {
    common: 'all',
    listField: 'list:l',
    boardField: 'board:b',
    inboxOnly: 'inbox',
  },
};

describe('task field visibility', () => {
  it('retains existing placements and evaluates the list and board independently after a move', () => {
    expect(layoutFields(taskScopedLayout(layout, 'list:l', 'b'))).toEqual([
      'legacy',
      'boardField',
      'common',
      'listField',
    ]);
    expect(layoutFields(taskScopedLayout(layout, 'list:l', 'other'))).toEqual([
      'legacy',
      'common',
      'listField',
    ]);
    expect(layoutFields(taskScopedLayout(layout, 'inbox'))).toEqual([
      'legacy',
      'common',
      'inboxOnly',
    ]);
    expect(layoutFields(taskScopedLayout(layout))).toEqual(['legacy', 'common']);
    expect(layoutFields(layout)).toEqual([
      'legacy',
      'boardField',
      'common',
      'listField',
      'inboxOnly',
    ]);
  });
  it('uses the creation destination and avoids guessing an ambiguous list', () => {
    expect(taskCreationList(['id'])).toBe('list:id');
    expect(taskCreationList(['id'], 'Project')).toBe('crm:Project');
    expect(taskCreationList([])).toBe('inbox');
    expect(taskCreationList(['one', 'two'])).toBeUndefined();
  });
});

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));

it('creates tasks with the destination fields and omits stale values after selecting another board', async () => {
  const descriptor = {
    ...object([field('common'), field('listField'), field('boardField'), field('inboxOnly')]),
    key: 'Task',
  };
  const form = mount(RecordForm, {
    props: {
      descriptor,
      layout,
      preset: {
        boardField: 'board value',
        listField: 'list value',
        common: 'shared',
        lists: ['l'],
      },
      taskBoardId: 'b',
    },
    global: {
      provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} },
      stubs: { LayoutRenderer: true, UButton: true },
    },
  });
  expect(layoutFields(form.getComponent(LayoutRenderer).props('layout')!)).toContain('boardField');
  expect(form.vm.collect()).toMatchObject({
    common: 'shared',
    listField: 'list value',
    boardField: 'board value',
  });
  await form.setProps({ taskBoardId: 'other' });
  expect(layoutFields(form.getComponent(LayoutRenderer).props('layout')!)).not.toContain(
    'boardField',
  );
  expect(form.vm.collect()).toMatchObject({ common: 'shared', listField: 'list value' });
  expect(form.vm.collect()).not.toHaveProperty('boardField');
  form.unmount();
});

it.each(['all', 'board:b'])(
  'keeps a %s field hidden across saved templates and creation',
  (scope) => {
    const initial: LayoutDocument = {
      ...layout,
      main: { ...layout.main!, children: [] },
      taskFieldScopes: {},
      taskListTemplates: { 'list:l': [], 'list:other': [] },
    };
    const placement = {
      kind: 'field' as const,
      id: 'custom-field',
      field: 'custom',
      x: 0,
      y: 0,
      width: 12,
      height: 1,
    };
    const edit = {
      ...initial,
      main: { ...initial.main!, labelWidth: 196, children: [placement] },
      taskFieldScopes: { custom: scope },
    };
    const readable = new Set(['custom']);
    const saved = saveTaskTemplateLayout(initial, edit, 'list:l', 'b', readable);
    expect(saved.main?.labelWidth).toBe(196);
    const reopen = (source: LayoutDocument, template?: string) =>
      taskScopedLayout(
        {
          ...source,
          main: { ...source.main!, children: taskTemplateChildren(source, template) },
        },
        template,
        'b',
      );
    expect(layoutFields(reopen(saved, 'list:l'))).toContain('custom');
    expect(layoutFields(reopen(saved, 'list:other'))).toContain('custom');
    expect(layoutFields(reopen(saved))).toContain('custom');
    const hidden = saveTaskTemplateLayout(
      saved,
      { ...edit, main: { ...edit.main, children: [] } },
      'list:l',
      'b',
      readable,
    );
    expect(hidden.taskFieldScopes?.custom).toBe(scope);
    const persisted = JSON.parse(JSON.stringify(hidden)) as LayoutDocument;
    for (const template of ['list:l', 'list:other', undefined])
      expect(layoutFields(reopen(persisted, template))).not.toContain('custom');
  },
);

it('omits legacy deadline control even when no explicit task scopes exist', () => {
  const legacy = {
    ...layout,
    taskFieldScopes: undefined,
    main: {
      ...layout.main!,
      children: [
        {
          id: 'old',
          kind: 'field' as const,
          field: 'rollUpDueDate',
          x: 0,
          y: 0,
          width: 12,
          height: 1,
        },
      ],
    },
  };
  expect(taskScopedLayout(legacy).main?.children).toEqual([]);
});

it('persists edited task sections and left widgets when saving a list template', () => {
  const extra = {
    id: 'audit-left',
    kind: 'field' as const,
    field: '$updatedAt',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
  };
  const edited: LayoutDocument = {
    ...layout,
    startTab: 'info',
    tabs: [{ id: 'info', title: 'Information', widgets: [extra] }],
    leftWidgets: [{ ...extra, id: 'left-created', field: '$createdAt' }],
  };
  const saved = saveTaskTemplateLayout(
    layout,
    edited,
    'list:l',
    'b',
    new Set(layoutFields(edited)),
  );
  const reopened = JSON.parse(JSON.stringify(saved)) as LayoutDocument;
  expect(reopened.tabs).toEqual(edited.tabs);
  expect(reopened.leftWidgets).toEqual(edited.leftWidgets);
  expect(reopened.startTab).toBe('info');
  expect(taskTemplateChildren(reopened, 'list:l')).toEqual(edited.main?.children);
});

it.each(['$createdAt', '$updatedAt', '$createdBy', '$updatedBy'])(
  'removes readable %s while preserving a genuinely inaccessible main field',
  (key) => {
    const placement = (field: string, y: number) => ({
      id: `field-${field.replace('$', '')}`,
      kind: 'field' as const,
      field,
      x: 0,
      y,
      width: 12,
      height: 1,
    });
    const source: LayoutDocument = {
      ...layout,
      main: {
        ...layout.main!,
        children: [placement('name', 0), placement(key, 1), placement('secret', 2)],
      },
      taskFieldScopes: {},
    };
    const edited = { ...source, main: { ...source.main!, children: [placement('name', 0)] } };
    const saved = saveTaskTemplateLayout(
      source,
      edited,
      'list:l',
      undefined,
      new Set(['name', key]),
    );
    const reopened = JSON.parse(JSON.stringify(saved)) as LayoutDocument;
    expect(taskTemplateChildren(reopened, 'list:l').map((item) => item.field)).toEqual([
      'name',
      'secret',
    ]);
  },
);

it('retains inaccessible fields in global regions while applying visible layout edits', () => {
  const placement = (field: string) => ({
    id: `global-${field}`,
    kind: 'field' as const,
    field,
    x: 0,
    y: 0,
    width: 12,
    height: 1,
  });
  const source: LayoutDocument = {
    ...layout,
    leftWidgets: [placement('secret')],
    tabs: [
      { id: 'visible', title: 'Old name', widgets: [placement('ordinary')] },
      { id: 'private-tab', widgets: [placement('privateField')] },
      { id: 'other-list', widgets: [placement('otherListField')] },
    ],
    taskFieldScopes: { ...layout.taskFieldScopes, otherListField: 'list:other' },
  };
  const edited: LayoutDocument = {
    ...source,
    startTab: 'visible',
    leftWidgets: [],
    tabs: [{ id: 'visible', title: 'Renamed', widgets: [] }],
  };
  const saved = saveTaskTemplateLayout(
    source,
    edited,
    'list:l',
    'b',
    new Set([...layoutFields(layout), 'ordinary', 'otherListField']),
  );
  expect(saved.leftWidgets?.map((item) => item.field)).toEqual(['secret']);
  expect(
    saved.tabs?.map((tab) => [tab.id, tab.title, tab.widgets.map((item) => item.field)]),
  ).toEqual([
    ['visible', 'Renamed', []],
    ['private-tab', undefined, ['privateField']],
    ['other-list', undefined, ['otherListField']],
  ]);
  expect(saved.startTab).toBe('visible');
});

describe('task groups with inaccessible fields', () => {
  const group = (...keys: string[]): LayoutWidget => ({
    id: 'group',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 2,
    children: keys.map((field, y) => ({
      id: field,
      kind: 'field',
      field,
      x: 0,
      y,
      width: 12,
      height: 1,
    })),
  });
  const base: LayoutDocument = {
    formatVersion: 4,
    entity: 'Task',
    kind: 'detail',
    startTab: 'a',
    main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
    tabs: [
      { id: 'a', widgets: [] },
      { id: 'b', widgets: [] },
    ],
  };

  it('moves a group with its hidden descendants without duplicating its identity', () => {
    const source = {
      ...base,
      tabs: [
        { id: 'a', widgets: [group('visible', 'secret')] },
        { id: 'b', widgets: [] },
      ],
    };
    const edited = {
      ...base,
      tabs: [
        { id: 'a', widgets: [] },
        { id: 'b', widgets: [group('visible')] },
      ],
    };
    expect(layoutSchema.safeParse(source).success).toBe(true);
    const saved = saveTaskTemplateLayout(source, edited, 'inbox', undefined, new Set(['visible']));
    expect(layoutSchema.safeParse(saved).success).toBe(true);
    expect(saved.tabs?.[0]?.widgets).toEqual([]);
    expect(saved.tabs?.[1]?.widgets[0]?.children?.map((widget) => widget.field)).toEqual([
      'visible',
      'secret',
    ]);
  });

  it.each(['left', 'tab'])(
    'moves a main field to a global %s without restoring its template copy',
    (region) => {
      const children = group('visible', 'secret').children!;
      const source = { ...base, main: { ...base.main!, children } };
      const edited = {
        ...base,
        ...(region === 'left'
          ? { leftWidgets: [children[0]!] }
          : {
              tabs: [
                { id: 'a', widgets: [children[0]!] },
                { id: 'b', widgets: [] },
              ],
            }),
      };
      expect(layoutSchema.safeParse(source).success).toBe(true);
      const saved = saveTaskTemplateLayout(
        source,
        edited,
        'inbox',
        undefined,
        new Set(['visible']),
      );
      expect(layoutSchema.safeParse(saved).success).toBe(true);
      expect(saved.main?.children?.map((item) => item.field)).toEqual(['secret']);
      expect(saved.taskListTemplates?.inbox?.map((item) => item.field)).toEqual(['secret']);
      const moved = region === 'left' ? saved.leftWidgets?.[0] : saved.tabs?.[0]?.widgets[0];
      expect(moved?.field).toBe('visible');
    },
  );
});
