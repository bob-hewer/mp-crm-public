// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import { expect, it, vi } from 'vitest';
import {
  type LayoutDocument,
  layoutFields,
  layoutSchema,
  tableColumnWidths,
} from '@core/layouts/contracts';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import DisplayLayoutFields from '@platform/configuration/views/DisplayLayoutFields.vue';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import { bundle, field, object } from './fixtures';
const metadata = object([field('name'), field('removed'), field('status'), field('newField')]);
const useLayout = vi.hoisted(() => vi.fn());
vi.mock('@core/records/use-record-queries', () => ({ useLayout }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ field: (_object: string, key: string) => key }),
}));
function setup(source: ConfigurationBundle, kind: 'list' | 'kanban', fallback?: LayoutDocument) {
  useLayout.mockReturnValue({ data: ref(fallback), error: ref(null) });
  return mount(DisplayLayoutFields, {
    props: { metadata, bundle: source, kind },
    global: { stubs: { DisplayFieldsPicker: true } },
  });
}
it('uses only the picker and preserves other layouts, metadata and table column widths', () => {
  const list: LayoutDocument = {
    entity: metadata.key,
    formatVersion: 2,
    kind: 'list',
    blocks: [
      {
        key: 'old',
        title: 'Table',
        rows: [
          {
            key: 'row',
            columns: [
              { key: 'a', width: 170, fields: ['name', 'removed'] },
              { key: 'b', width: 240, fields: ['status'] },
            ],
          },
        ],
      },
    ],
  };
  const other: LayoutDocument = {
    entity: metadata.key,
    formatVersion: 3,
    kind: 'kanban',
    fields: ['name'],
  };
  const source = { ...bundle, layouts: [list, other] };
  const wrapper = setup(source, 'list');
  const picker = wrapper.getComponent(DisplayFieldsPicker);
  expect(picker.props('modelValue')).toEqual(['name', 'removed', 'status']);
  expect(wrapper.findAll('button')).toHaveLength(0);
  expect(wrapper.find('fieldset').exists()).toBe(false);
  picker.vm.$emit('update:modelValue', ['name', 'status', 'newField']);
  const [next] = wrapper.emitted<[ConfigurationBundle]>('change')![0]!;
  expect(next.entities).toEqual(source.entities);
  expect(next.layouts[1]).toEqual(other);
  expect(layoutFields(next.layouts[0]!)).toEqual(['name', 'status', 'newField']);
  expect(tableColumnWidths(next.layouts[0]!)).toEqual({ name: 170, status: 240 });
  expect(next.layouts[0]!.blocks?.[0]).toMatchObject({
    key: 'old',
    title: 'Table',
    rows: [
      {
        key: 'row',
        columns: [
          { key: 'a', width: 170, fields: ['name'] },
          { key: 'b', width: 240, fields: ['status'] },
          { fields: ['newField'] },
        ],
      },
    ],
  });
});
it.each(['kanban', 'list'] as const)(
  'initializes %s from the effective layout and strips projection stamps before saving',
  (kind) => {
    const fallback: LayoutDocument = {
      entity: metadata.key,
      formatVersion: 3,
      kind,
      fields: ['status', 'name'],
      revision: 'read-stamp',
      policyRevision: 19,
    };
    const source = { ...bundle, layouts: [] };
    const wrapper = setup(source, kind, fallback);
    const picker = wrapper.getComponent(DisplayFieldsPicker);
    expect(picker.props('modelValue')).toEqual(['status', 'name']);
    expect(picker.props('minimum')).toBe(kind === 'kanban' ? 1 : 0);
    picker.vm.$emit('update:modelValue', ['name', 'status']);
    const [next] = wrapper.emitted<[ConfigurationBundle]>('change')![0]!;
    expect(next.layouts).toHaveLength(1);
    const layout = next.layouts[0]!;
    expect(layoutFields(layout)).toEqual(['name', 'status']);
    expect(layout).not.toHaveProperty('revision');
    expect(layout).not.toHaveProperty('policyRevision');
    if (kind === 'list') expect(layout).not.toHaveProperty('fields');
    expect(source.layouts).toEqual([]);
  },
);

it('keeps a saved width with its field when the table template selection is reordered', () => {
  const list: LayoutDocument = {
    entity: metadata.key,
    formatVersion: 3,
    kind: 'list',
    blocks: [
      {
        key: 'main',
        rows: [
          {
            key: 'row',
            columns: [
              { key: 'name', fields: ['name'], width: 520 },
              { key: 'status', fields: ['status'], width: 180 },
            ],
          },
        ],
      },
    ],
  };
  const wrapper = setup({ ...bundle, layouts: [list] }, 'list');
  wrapper.getComponent(DisplayFieldsPicker).vm.$emit('update:modelValue', ['status', 'name']);
  const next = wrapper.emitted<[ConfigurationBundle]>('change')![0]![0].layouts[0]!;
  expect(layoutFields(next)).toEqual(['status', 'name']);
  expect(tableColumnWidths(next)).toEqual({ status: 180, name: 520 });
  wrapper.unmount();
});

it('loads default columns for a coloring-only source and keeps the rule when columns are saved', () => {
  const color = { mode: 'field', field: 'status' };
  const list = layoutSchema.parse({
    formatVersion: 3,
    entity: metadata.key,
    kind: 'list',
    tableColoring: color,
  });
  const fallback: LayoutDocument = {
    formatVersion: 3,
    entity: metadata.key,
    kind: 'list',
    fields: ['name', 'status'],
  };
  const wrapper = setup({ ...bundle, layouts: [list] }, 'list', fallback);
  const picker = wrapper.getComponent(DisplayFieldsPicker);
  expect(picker.props('modelValue')).toEqual(['name', 'status']);
  picker.vm.$emit('update:modelValue', ['status', 'name', 'newField']);
  const [next] = wrapper.emitted<[ConfigurationBundle]>('change')![0]!;
  expect(next.layouts[0]?.tableColoring).toEqual(color);
  expect(layoutFields(next.layouts[0]!)).toEqual(['status', 'name', 'newField']);
  expect(layoutSchema.safeParse({ ...list, kind: 'create' }).success).toBe(false);
  wrapper.unmount();
});
