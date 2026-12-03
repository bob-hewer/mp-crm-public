// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { computed } from 'vue';
import RelatedViewSettings from '@platform/configuration/views/RelatedViewSettings.vue';
import type { RelationView } from '@core/layouts/widget-contracts';
import { field, object } from './fixtures';

vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({ data: computed(() => object([field()])) }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ field: (_object: string, key: string) => key }),
}));

it('removes the sort setting and resets its selector without changing other settings', async () => {
  const modelValue: RelationView = {
    views: ['table'],
    columns: ['name'],
    sort: { field: 'name', direction: 'desc' },
  };
  const wrapper = mount(RelatedViewSettings, {
    props: { objectKey: 'WorkItem', modelValue },
    global: {
      stubs: {
        DisplayFieldsPicker: true,
        UCheckbox: true,
        USelect: true,
        FilterBuilder: true,
        ColorPicker: true,
        UButton: { template: '<button><slot /></button>' },
      },
    },
  });
  await wrapper.get('button').trigger('click');
  const next = wrapper.emitted('update:modelValue')?.[0]?.[0] as RelationView;
  expect(next).toEqual({ views: ['table'], columns: ['name'] });
  await wrapper.setProps({ modelValue: next });
  expect(wrapper.find('button').exists()).toBe(false);
  const selectors = wrapper.findAllComponents({ name: 'USelect' });
  expect(selectors).toHaveLength(1);
  expect(selectors[0]?.attributes('model-value')).toBeUndefined();
  expect(wrapper.findAllComponents({ name: 'DisplayFieldsPicker' })).toHaveLength(2);
  await wrapper.setProps({ mode: 'settings' });
  expect(wrapper.findAllComponents({ name: 'DisplayFieldsPicker' })).toHaveLength(0);
  for (const mode of ['tableFields', 'cardFields'] as const) {
    await wrapper.setProps({ mode });
    const picker = wrapper.getComponent({ name: 'DisplayFieldsPicker' });
    expect(picker.attributes(mode === 'tableFields' ? 'table' : 'cards')).toBeDefined();
    expect(wrapper.findComponent({ name: 'FilterBuilder' }).exists()).toBe(false);
    expect(wrapper.findComponent({ name: 'USelect' }).exists()).toBe(false);
  }
  wrapper.unmount();
});
