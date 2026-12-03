// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed, ref } from 'vue';
import MiniTableSettings from '@platform/configuration/views/MiniTableSettings.vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { bundle, field, object } from './fixtures';

const target = object([field(), field('amount', 'decimal')]);
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({ data: computed(() => target), error: ref(null), refetch: vi.fn() }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
  }),
}));

function setup(fieldsOnly = false) {
  const widget: LayoutWidget = {
    id: 'related',
    kind: 'relation',
    field: 'items',
    x: 0,
    y: 0,
    width: 12,
    height: 4,
    view: { views: ['table'], columns: ['amount'] },
  };
  const source: ConfigurationBundle = {
    ...structuredClone(bundle),
    layouts: [
      {
        formatVersion: 4,
        entity: 'WorkItem',
        kind: 'detail',
        left: [],
        tabs: [{ id: 'details', widgets: [] }],
        startTab: 'details',
        miniTableDefaults: {
          full: { columns: ['name', 'amount'], widths: { name: 480, amount: 280 } },
        },
      },
    ],
  };
  const wrapper = mount(MiniTableSettings, {
    props: { widget, fieldsOnly, targets: ['WorkItem'], bundle: source, variant: 'full' },
    global: {
      stubs: {
        USelect: true,
        UInputMenu: true,
        UCheckbox: true,
        DisplayFieldsPicker: true,
        FilterBuilder: true,
        ErrorState: true,
      },
    },
  });
  return { wrapper, widget, source };
}

it('creates and reselects a shared preset in one combobox while preserving table widths and popup fields', async () => {
  const { wrapper, widget } = setup(true);
  expect(wrapper.findComponent(FilterBuilder).exists()).toBe(false);
  expect(wrapper.text()).toContain('relationMiniTableFull');
  expect(wrapper.findAllComponents({ name: 'UInputMenu' })).toHaveLength(1);
  expect(wrapper.find('input[type="number"]').exists()).toBe(false);
  wrapper.getComponent({ name: 'UInputMenu' }).vm.$emit('create', '  Shared services  ');
  const [next, placement] = wrapper.emitted('change')![0]! as [ConfigurationBundle, LayoutWidget];
  const id = placement.miniTable!.presets!.WorkItem!;
  expect(next.layouts[0]!.miniTablePresets?.[id]).toEqual({
    name: 'Shared services',
    columns: ['name', 'amount'],
    widths: { name: 480, amount: 280 },
  });
  expect(placement.view).toEqual(widget.view);
  await wrapper.setProps({ bundle: next, widget: placement });
  expect(wrapper.getComponent({ name: 'UInputMenu' }).props('modelValue')).toBe(id);
  expect(wrapper.getComponent(DisplayFieldsPicker).props('modelValue')).toEqual(['name', 'amount']);
  expect(wrapper.findComponent({ name: 'ErrorState' }).exists()).toBe(false);
  wrapper.getComponent({ name: 'UInputMenu' }).vm.$emit('update:modelValue', '__object');
  const cleared = wrapper.emitted('change')!.at(-1)![1] as LayoutWidget;
  expect(cleared.miniTable?.presets?.WorkItem).toBeUndefined();
  await wrapper.setProps({ widget: cleared });
  wrapper.getComponent({ name: 'UInputMenu' }).vm.$emit('update:modelValue', id);
  expect((wrapper.emitted('change')!.at(-1)![1] as LayoutWidget).miniTable?.presets?.WorkItem).toBe(
    id,
  );
  wrapper.unmount();
});

it('keeps filters in widget settings and rectangular styling only under Tags', async () => {
  const { wrapper, widget } = setup();
  expect(
    wrapper.element.compareDocumentPosition(wrapper.getComponent(FilterBuilder).element),
  ).toBeTruthy();
  expect(wrapper.findComponent(DisplayFieldsPicker).exists()).toBe(false);
  expect(wrapper.findComponent({ name: 'UCheckbox' }).exists()).toBe(false);
  wrapper.getComponent({ name: 'USelect' }).vm.$emit('update:modelValue', 'tags');
  const tags = wrapper.emitted('change')!.at(-1)![1] as LayoutWidget;
  expect(tags.miniTable?.display).toBe('tags');
  await wrapper.setProps({ widget: tags });
  expect(wrapper.findComponent(DisplayFieldsPicker).exists()).toBe(false);
  expect(wrapper.getComponent({ name: 'UCheckbox' }).attributes('label')).toBe(
    'relationRectangularTags',
  );
  wrapper.getComponent({ name: 'UCheckbox' }).vm.$emit('update:modelValue', true);
  const rectangular = wrapper.emitted('change')!.at(-1)![1] as LayoutWidget;
  expect(rectangular.collectionStyle).toBe('chips');
  await wrapper.setProps({ widget: rectangular });
  wrapper.getComponent({ name: 'USelect' }).vm.$emit('update:modelValue', 'list');
  const list = wrapper.emitted('change')!.at(-1)![1] as LayoutWidget;
  expect(list.collectionStyle).toBeUndefined();
  expect(list.view).toEqual(widget.view);
  wrapper.unmount();
});

it('shows an unavailable preset explicitly and keeps its reference until the user selects another', () => {
  const { wrapper, widget } = setup(true);
  void wrapper.setProps({ widget: { ...widget, miniTable: { presets: { WorkItem: 'missing' } } } });
  return wrapper.vm.$nextTick().then(() => {
    expect(wrapper.findComponent(DisplayFieldsPicker).exists()).toBe(false);
    expect(wrapper.getComponent({ name: 'ErrorState' }).attributes('error')).toBe(
      'relationMiniTableMissing',
    );
    expect(wrapper.emitted('change')).toBeUndefined();
    wrapper.unmount();
  });
});
