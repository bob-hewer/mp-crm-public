import { expect, it } from 'vitest';
import { LayoutDraftPreview } from '@platform/configuration/application/layout-draft-preview';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import type { KanbanColumn } from '@core/presentation/contracts';
import { bundle, field, object } from './fixtures';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import { selectCardVariant } from '@core/layouts/card-layout';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { miniTableColumns } from '@core/layouts/mini-table';
import { tableColumnWidths, type LayoutDocument } from '@core/layouts/contracts';

it('previews a staged kanban order and holds new columns until publication without record mutations', () => {
  const source = structuredClone(bundle);
  const entity = source.entities[0]!;
  entity.fields.status = { type: 'enum', config: { options: ['a', 'b'] } };
  const original = {
    enabled: true as const,
    statusField: 'status',
    createInOptions: [],
    columnOptions: ['a', 'b'],
  };
  entity.ui = { recordViews: { kanban: original } };
  const metadata = object([field('status', 'enum', { config: { options: ['a', 'b'] } })]);
  metadata.ui.recordViews.kanban = original;
  const columns: KanbanColumn[] = ['a', 'b'].map((key) => ({
    kind: 'option',
    optionKey: key,
    label: key,
    count: 2,
    canDrop: true,
    canCreate: true,
  }));
  const state = new ConfigurationDraftState();
  state.replace('r1', source);
  state.beginLayoutEditing();
  const draft = state.session.value!.bundle;
  draft.entities[0]!.ui!.recordViews!.kanban = { ...original, columnOptions: ['b', 'new', 'a'] };
  draft.entities[0]!.fields.status!.config!.options = ['a', 'b', 'new'];
  state.change(draft);
  const editor = new LayoutDraftPreview(state);
  const cards = editor.kanban(columns, editor.metadata(metadata));
  expect(cards.map((c) => c.optionKey)).toEqual(['b', 'new', 'a']);
  expect(cards[1]).toMatchObject({ draftOnly: true, canCreate: false, canDrop: false, count: 0 });
  state.finishLayoutEditing(true);
  expect(editor.kanban(columns, editor.metadata(metadata))).toBe(columns);
});

it('projects each card variant with its own task template and removes inaccessible row references', () => {
  const placement = (key: string): LayoutWidget => ({
    id: key,
    kind: 'field',
    field: key,
    x: 0,
    y: key === 'secret' ? 1 : 0,
    width: 12,
    height: 1,
  });
  const metadata = object(
    ['standardBase', 'standardList', 'fullBase', 'fullList', 'visible'].map((key) => field(key)),
  );
  metadata.key = 'Task';
  const layout = migrateRecordLayout(
    {
      formatVersion: 4,
      entity: metadata.key,
      kind: 'detail',
      main: {
        id: 'main',
        kind: 'group',
        x: 0,
        y: 0,
        width: 12,
        height: 1,
        children: [placement('standardBase')],
      },
      taskListTemplates: { inbox: [placement('standardList')] },
      tabs: [{ id: 'details', widgets: [placement('visible'), placement('secret')] }],
      startTab: 'details',
    },
    [],
    [],
  );
  layout.fullLayout!.main.children = [placement('fullBase')];
  layout.fullLayout!.taskListTemplates = { inbox: [placement('fullList')] };
  const source = { ...structuredClone(bundle), layouts: [layout] };
  const state = new ConfigurationDraftState();
  state.replace('r1', source);
  state.beginLayoutEditing();
  const projected = new LayoutDraftPreview(state).layout(layout, metadata, 'inbox');
  expect(projected.main?.children?.map((item) => item.field)).toEqual(['standardList']);
  expect(projected.fullLayout!.main.children?.map((item) => item.field)).toEqual(['fullList']);
  for (const variant of ['standard', 'full'] as const) {
    const selected = selectCardVariant(projected, variant);
    expect(selected.taskListTemplates).toBeUndefined();
    expect(selected.tabs![0]!.widgets.map((item) => item.field)).toEqual(['visible']);
    expect(selected.tabs![0]!.rows!.flatMap((row) => row.widgetIds)).toEqual(['visible']);
  }
  expect(layout.fullLayout!.main.children![0]!.field).toBe('fullBase');
});

it('resolves a newly created shared mini preset from the same draft as its widget reference', () => {
  const detail: LayoutDocument = {
    formatVersion: 4,
    entity: 'WorkItem',
    kind: 'detail',
    left: [],
    tabs: [{ id: 'details', widgets: [] }],
    startTab: 'details',
  };
  const metadata = {
    ...object([field(), field('secret', 'short_text', { api: { read: false, write: false } })]),
    detailLayout: detail,
  };
  const state = new ConfigurationDraftState();
  state.replace('source-r1', { ...structuredClone(bundle), layouts: [detail] });
  state.beginLayoutEditing();
  const draft = state.session.value!.bundle;
  draft.layouts[0]!.miniTablePresets = {
    new: { name: 'New preset', columns: ['name', 'secret'], widths: { name: 480, secret: 800 } },
  };
  state.change(draft);
  const widget: LayoutWidget = {
    id: 'items',
    kind: 'relation',
    field: 'items',
    x: 0,
    y: 0,
    width: 12,
    height: 4,
    miniTable: { presets: { WorkItem: 'new' } },
  };
  const preview = new LayoutDraftPreview(state);
  const projected = preview.metadata(metadata);
  expect(projected.detailLayout?.miniTablePresets?.new).toEqual({
    name: 'New preset',
    columns: ['name'],
    widths: { name: 480 },
  });
  expect(miniTableColumns(projected, widget, 'standard')).toEqual({
    columns: ['name'],
    widths: { name: 480 },
  });
  expect(metadata.detailLayout.miniTablePresets).toBeUndefined();
  state.finishLayoutEditing(true);
  expect(preview.metadata(metadata)).toBe(metadata);
});

it('stages mini table geometry in the one target layout and keeps other variants and presets intact', () => {
  const detail: LayoutDocument = {
    formatVersion: 4,
    entity: 'WorkItem',
    kind: 'detail',
    left: [],
    tabs: [{ id: 'details', widgets: [] }],
    startTab: 'details',
    miniTableDefaults: {
      standard: { columns: ['name'], widths: { name: 160 } },
      full: { columns: ['name'], widths: { name: 320 } },
    },
    miniTablePresets: {
      shared: { name: 'Shared', columns: ['name'], widths: { name: 400 } },
      other: { name: 'Other', columns: ['name'] },
    },
  };
  const metadata = { ...object(), detailLayout: detail };
  const widget: LayoutWidget = {
    id: 'items',
    kind: 'relation',
    field: 'items',
    x: 0,
    y: 0,
    width: 12,
    height: 4,
    miniTable: { presets: { WorkItem: 'shared' } },
  };
  const state = new ConfigurationDraftState();
  state.replace('source-r1', { ...structuredClone(bundle), layouts: [detail] });
  state.beginLayoutEditing();
  const preview = new LayoutDraftPreview(state);
  preview.miniTable(metadata, widget, 'standard', { columns: ['name'], widths: { name: 640 } });
  const saved = state.session.value!.snapshot.layouts;
  expect(saved).toHaveLength(1);
  expect(saved[0]!.miniTablePresets).toEqual({
    ...detail.miniTablePresets,
    shared: { name: 'Shared', columns: ['name'], widths: { name: 640 } },
  });
  expect(saved[0]!.miniTableDefaults).toEqual(detail.miniTableDefaults);
  expect(state.session.value!.revision).toBe('source-r1');
  state.finishLayoutEditing(true);
  expect(state.session.value!.snapshot.layouts).toEqual([detail]);
});

it('keeps the dragged ordinary table width in its shared source through later field selection', () => {
  const source: LayoutDocument = {
    formatVersion: 3,
    entity: 'WorkItem',
    kind: 'list',
    fields: ['name'],
  };
  const state = new ConfigurationDraftState();
  state.replace('source-r1', { ...structuredClone(bundle), layouts: [source] });
  state.beginLayoutEditing();
  const preview = new LayoutDraftPreview(state);
  preview.table(source, ['name'], { key: 'name', width: 1480 });
  preview.table(source, ['name']);
  expect(tableColumnWidths(state.session.value!.snapshot.layouts[0]!)).toEqual({ name: 1480 });
  expect(source.fields).toEqual(['name']);
});
