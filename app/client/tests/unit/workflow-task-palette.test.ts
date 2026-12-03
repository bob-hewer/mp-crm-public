// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import WorkflowCanvas from '@platform/automations/views/WorkflowCanvas.vue';
import { emptyGraph, type WorkflowGraph } from '@platform/automations/application/graph';
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));

it.each([
  ['Создать задачу', 'create'],
  ['Получить задачи', 'read'],
  ['Изменить задачу', 'update'],
])('creates the %s preset using an ordinary Task record node', async (label, kind) => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const view = mount(WorkflowCanvas, {
    props: { modelValue: emptyGraph() },
    global: {
      plugins: [router],
      stubs: { VueFlow: true, Background: true, Controls: true },
    },
  });
  try {
    const button = view.findAll('button').find((item) => item.text() === label);
    expect(button).toBeDefined();
    await button!.trigger('click');
    const graph = view.emitted('update:modelValue')?.at(-1)?.[0] as WorkflowGraph;
    expect(graph.nodes.at(-1)).toMatchObject({ label, kind, config: { objectKey: 'Task' } });
    expect(graph.nodes.at(-1)?.config).not.toHaveProperty('values');
  } finally {
    view.unmount();
    router.options.history.destroy();
  }
});
