// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { defineComponent } from 'vue';
import { expect, it, vi } from 'vitest';
import TaskDependencyRules from '@core/records/views/TaskDependencyRules.vue';
import { recordsPort } from '@core/runtime/ports';

const initial = {
  blockCompletion: true,
  stageRules: [],
  canEdit: true,
  modelRevision: 'rev',
  expectedVersion: 3,
  expectedPredecessorVersion: 8,
  predecessorBoards: [{ id: 'a', name: 'Подготовка', stages: [{ id: 'p', name: 'Демо' }] }],
  successorBoards: [{ id: 'b', name: 'Запись', stages: [{ id: 's', name: 'Ревью' }] }],
};
function open(canEdit: boolean) {
  const api = vi.fn().mockResolvedValue({ ...initial, canEdit });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = mount(TaskDependencyRules, {
    props: { successor: 'next', predecessor: 'first', label: 'Демо' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordsPort as symbol]: { dependencyRules: api } },
      stubs: {
        UModal: defineComponent({
          template: '<section><slot name="body"/><slot name="footer"/></section>',
        }),
        UButton: defineComponent({ template: '<button><slot/></button>' }),
        UCheckbox: defineComponent({
          props: ['modelValue', 'disabled'],
          emits: ['update:modelValue'],
          template:
            '<input type="checkbox" :checked="modelValue" :disabled="disabled" @change="$emit(\'update:modelValue\',$event.target.checked)"/>',
        }),
        USelect: true,
        LoadingState: true,
      },
    },
  });
  return { api, cache, wrapper };
}
it('saves both endpoint versions and the explicit completion override', async () => {
  const { api, cache, wrapper } = open(true);
  try {
    await flushPromises();
    await wrapper.get('input').setValue(false);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Сохранить')!
      .trigger('click');
    await flushPromises();
    expect(api).toHaveBeenCalledWith('next', 'first', {
      blockCompletion: false,
      stageRules: [],
      modelRevision: 'rev',
      expectedVersion: 3,
      expectedPredecessorVersion: 8,
    });
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});
it('exposes permissions returned by the server in the rule editor', async () => {
  const { cache, wrapper } = open(false);
  try {
    await flushPromises();
    expect(wrapper.get('input').element.disabled).toBe(true);
    expect(wrapper.text()).not.toContain('Сохранить');
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});
