// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import HumanTaskDialog from '@platform/automations/views/HumanTaskDialog.vue';
import HumanFieldInput from '@platform/automations/views/HumanFieldInput.vue';
import { humanTasksPort } from '@platform/automations/ports';
import { sessionKey } from '@core/auth/contracts';
import type { HumanTask } from '@platform/automations/application/human-tasks-api';

vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (s: string) => s }) }));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@platform/automations/views/HumanFieldInput.vue', () => ({
  default: { props: ['modelValue'], template: '<div />' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Textarea.vue', () => ({
  default: {
    props: ['modelValue'],
    template:
      '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open', 'title'],
    template:
      '<section v-if="open"><h2>{{ title }}</h2><button data-close @click="$emit(\'update:open\', false)">close</button><slot name="body" /><slot name="footer" /></section>',
  },
}));
const dispose: (() => void)[] = [];
afterEach(() => dispose.splice(0).forEach((fn) => fn()));
async function setup(kind: HumanTask['kind'] = 'approval') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/tasks', name: 'workflow-tasks', component: { template: '<div />' } },
      { path: '/', name: 'dashboard', component: { template: '<div />' } },
    ],
  });
  await router.push('/tasks');
  const cache = new QueryClient();
  cache.setQueryData(sessionKey, { authenticated: true, user: { id: 'actor' } });
  const resolve = vi.fn().mockResolvedValue({});
  const task: HumanTask = {
    id: 'task',
    runId: 'run',
    runRevision: 1,
    assigneeId: 'actor',
    kind,
    spec: {
      title: 'Task',
      description: '',
      fields: [
        {
          key: 'answer',
          label: 'Answer',
          kind: 'text',
          required: false,
          options: [],
          config: {},
          allowedObjects: [],
        },
      ],
    },
    status: 'pending',
    response: null,
    createdAt: '',
    completedAt: null,
  };
  const wrapper = mount(HumanTaskDialog, {
    props: { task, open: true },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: { [humanTasksPort as symbol]: { resolve } },
    },
  });
  dispose.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  const button = (label: string) => wrapper.findAll('button').find((b) => b.text() === label)!;
  return { wrapper, router, cache, resolve, button };
}
it('keeps comments on cancelled close and requires explicit discard', async () => {
  const { wrapper, button } = await setup();
  await wrapper.get('textarea').setValue('My answer');
  await wrapper.get('[data-close]').trigger('click');
  expect(wrapper.text()).toContain('Отбросить несохранённый ответ?');
  await button('Остаться').trigger('click');
  expect(wrapper.get('textarea').element.value).toBe('My answer');
  expect(wrapper.emitted('update:open')).toBeUndefined();
  await wrapper.get('[data-close]').trigger('click');
  await button('Отбросить ответ').trigger('click');
  await flushPromises();
  expect(wrapper.emitted('update:open')).toEqual([[false]]);
});
it('guards route departure and task replacement even for invalid field input', async () => {
  const { wrapper, router, button } = await setup('form');
  wrapper.getComponent(HumanFieldInput).vm.$emit('invalid', true);
  const navigation = router.push('/');
  await flushPromises();
  await button('Остаться').trigger('click');
  await navigation;
  expect(router.currentRoute.value.path).toBe('/tasks');
  const replacing = wrapper.vm.requestLeave();
  await flushPromises();
  await button('Отбросить ответ').trigger('click');
  expect(await replacing).toBe(true);
});
it('preserves failed submissions, blocks departure during submit, and releases successful answers', async () => {
  const { wrapper, button, resolve } = await setup();
  await wrapper.get('textarea').setValue('Keep me');
  resolve.mockRejectedValueOnce(new Error('offline'));
  await button('approve').trigger('click');
  await flushPromises();
  expect(wrapper.get('textarea').element.value).toBe('Keep me');
  expect(wrapper.emitted('completed')).toBeUndefined();
  let finish!: () => void;
  resolve.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  await button('reject').trigger('click');
  expect(await wrapper.vm.requestLeave()).toBe(false);
  finish();
  await flushPromises();
  expect(wrapper.emitted('completed')).toHaveLength(1);
  expect(resolve.mock.calls[1]).toEqual(['task', { approved: false, comment: 'Keep me' }, 1]);
  expect(await wrapper.vm.requestLeave()).toBe(true);
});
it('clears actor-owned data and ignores a late resolve after session replacement', async () => {
  const { wrapper, button, resolve, cache } = await setup();
  let finish!: () => void;
  resolve.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  );
  await wrapper.get('textarea').setValue('Private');
  await button('approve').trigger('click');
  cache.removeQueries({ queryKey: sessionKey });
  await flushPromises();
  expect(wrapper.get('textarea').element.value).toBe('');
  finish();
  await flushPromises();
  expect(wrapper.emitted('completed')).toBeUndefined();
  expect(wrapper.emitted('update:open')).toEqual([[false]]);
});
