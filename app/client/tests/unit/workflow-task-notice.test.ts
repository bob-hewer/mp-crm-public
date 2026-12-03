// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { humanTasksPort } from '@platform/automations/ports';
import TaskWorkflowNotice from '@platform/automations/views/TaskWorkflowNotice.vue';

vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ user: { value: { id: 'actor' } }, administrativeAccess: () => false }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@platform/automations/views/HumanTaskDialog.vue', () => ({
  default: { props: ['task'], template: '<p data-request>{{ task.runRevision }}</p>' },
}));

it('opens the latest request revision while the same task card remains mounted', async () => {
  let revision = 3;
  const details = vi.fn(async () => ({
    task: { status: 'pending', runRevision: revision, spec: {} },
    workflow: { name: 'Transition' },
    sources: [],
  }));
  const cache = new QueryClient();
  const wrapper = mount(TaskWorkflowNotice, {
    props: {
      record: {
        id: crypto.randomUUID(),
        objectKey: 'Task',
        version: 1,
        createdBy: null,
        updatedBy: null,
        createdAt: '',
        updatedAt: '',
        deletedAt: null,
        values: { workflowStatus: 'form' },
      },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [humanTasksPort as symbol]: { details } },
      stubs: { AppIcon: true, RouterLink: true },
    },
  });
  try {
    await flushPromises();
    revision = 5;
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-request]').text()).toBe('5');
  } finally {
    wrapper.unmount();
    cache.clear();
  }
});
