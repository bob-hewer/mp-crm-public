// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import PaginationBar from '@core/ui/PaginationBar.vue';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: {
    props: ['modelValue', 'items'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', Number($event.target.value))"><option v-for="item in items" :key="item" :value="item">{{ item }}</option></select>',
  },
}));

it('keeps one-page pagination visible and offers the supported page sizes', async () => {
  const wrapper = mount(PaginationBar, {
    props: {
      offset: 0,
      limit: 50,
      total: 0,
      pageSizes: [10, 20, 50, 100],
    },
  });
  expect(wrapper.get('[aria-current="page"]').text()).toBe('1');
  expect(wrapper.get('[aria-label="previous"]').attributes('disabled')).toBeDefined();
  expect(wrapper.get('[aria-label="next"]').attributes('disabled')).toBeDefined();
  expect(wrapper.findAll('option').map((option) => option.text())).toEqual([
    '10',
    '20',
    '50',
    '100',
  ]);
  await wrapper.get('select').setValue('20');
  expect(wrapper.emitted('update:limit')).toEqual([[20]]);
  wrapper.unmount();
});

it('uses bounded page numbers and correct offsets for page and arrow navigation', async () => {
  const wrapper = mount(PaginationBar, {
    props: { offset: 450, limit: 50, total: 1000 },
  });
  expect(wrapper.get('[aria-current="page"]').text()).toBe('10');
  expect(wrapper.findAll('button').length).toBe(7);
  expect(wrapper.findAll('.pagination-bar__ellipsis')).toHaveLength(2);
  await wrapper.get('[aria-label="page 11"]').trigger('click');
  await wrapper.get('[aria-label="previous"]').trigger('click');
  await wrapper.get('[aria-label="next"]').trigger('click');
  expect(wrapper.emitted('change')).toEqual([[500], [400], [500]]);
  await wrapper.setProps({ busy: true });
  expect(
    wrapper.findAll('button').every((button) => button.attributes('disabled') !== undefined),
  ).toBe(true);
  wrapper.unmount();
});

it('supports unknown totals without inventing pages beyond the known next page', async () => {
  const wrapper = mount(PaginationBar, {
    props: { offset: 50, limit: 50, hasMore: true },
  });
  expect(wrapper.findAll('[aria-label^="page "]').map((button) => button.text())).toEqual([
    '1',
    '2',
    '3',
  ]);
  await wrapper.setProps({ hasMore: false });
  expect(wrapper.get('[aria-label="next"]').attributes('disabled')).toBeDefined();
  wrapper.unmount();
});
