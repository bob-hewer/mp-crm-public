// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { defineComponent, h, type PropType } from 'vue';
import { mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import WorkflowCanvas from '@platform/automations/views/WorkflowCanvas.vue';
import {
  emptyGraph,
  type WorkflowGraph,
  type WorkflowNode,
} from '@platform/automations/application/graph';
import { projectWorkflow, workflowViewId } from '@platform/automations/application/canvas-graph';

vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
interface TestNode {
  id: string;
  data: unknown;
}
interface TestEdge {
  id: string;
  source: string;
  data: unknown;
}
const flow = defineComponent({
  name: 'VueFlow',
  props: {
    nodes: { type: Array as PropType<TestNode[]>, default: () => [] },
    edges: { type: Array as PropType<TestEdge[]>, default: () => [] },
  },
  emits: ['node-click', 'connect', 'node-drag-stop'],
  setup:
    (props, { slots, emit }) =>
    () =>
      h('div', [
        ...props.nodes.map((node) =>
          h(
            'button',
            { 'data-node': node.id, onClick: () => emit('node-click', { node }) },
            slots['node-workflow']?.({ id: node.id, data: node.data }),
          ),
        ),
        ...props.edges.map((edge) =>
          h(
            'div',
            { 'data-edge': edge.id },
            slots['edge-workflow']?.({ ...edge, sourceX: 0, sourceY: 0, targetX: 0, targetY: 100 }),
          ),
        ),
      ]),
});
const edgeView = defineComponent({
  name: 'WorkflowConnection',
  props: { canInsert: Boolean, canRemove: Boolean },
  emits: ['insert', 'remove'],
  setup:
    (props, { emit }) =>
    () =>
      h('div', [
        props.canInsert
          ? h('button', { 'aria-label': 'Вставить шаг', onClick: () => emit('insert') }, '+')
          : null,
        props.canRemove
          ? h('button', { 'aria-label': 'Удалить связь', onClick: () => emit('remove') }, '×')
          : null,
      ]),
});
function fixture() {
  const graph = emptyGraph();
  const loop: WorkflowNode = {
    id: 'loop',
    kind: 'foreach',
    label: 'Заказы',
    config: { items: { $expr: 'input.records' } },
    position: { x: 280, y: 220 },
    body: emptyGraph(),
  };
  graph.nodes.push(loop, {
    id: 'after',
    kind: 'http',
    label: 'После обработки',
    config: { url: 'https://example.test' },
    position: { x: 280, y: 540 },
  });
  graph.edges.push(
    { source: 'trigger', target: 'loop', port: 'next' },
    { source: 'loop', target: 'after', port: 'next' },
  );
  return graph;
}
async function mounted(graph: WorkflowGraph) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const view = mount(WorkflowCanvas, {
    props: { modelValue: graph },
    slots: {
      configuration: ({ node, ownerPath }: { node: WorkflowNode; ownerPath: string[] }) =>
        h('output', { 'data-selected': node.id }, JSON.stringify(ownerPath)),
    },
    global: {
      plugins: [router],
      stubs: {
        VueFlow: flow,
        Background: true,
        Controls: true,
        WorkflowConnection: edgeView,
        WorkflowNodeView: { props: ['data'], template: '<span>{{ data.label }}</span>' },
      },
    },
  });
  return {
    view,
    cleanup: () => {
      view.unmount();
      router.options.history.destroy();
    },
  };
}

it('shows the requested grouped palette with compact delete/restore labels', async () => {
  const { view, cleanup } = await mounted(emptyGraph());
  try {
    expect(view.findAll('.workflow-palette h4').map((item) => item.text())).toEqual([
      'Записи',
      'Задачи',
      'Связи',
      'Удаление',
      'Участие человека',
      'Управление потоком',
      'Вспомогательное',
    ]);
    expect(view.findAll('.workflow-palette button').map((item) => item.text())).toEqual(
      expect.arrayContaining(['Удалить', 'Восстановить', 'Создать задачу']),
    );
    expect(view.text()).not.toContain('Открыть шаги цикла');
  } finally {
    cleanup();
  }
});

it('adds on an empty iteration edge, edits a body node and reopens on the same canvas', async () => {
  const original = fixture();
  const { view, cleanup } = await mounted(original);
  try {
    const empty = projectWorkflow(original).edges.find((edge) => edge.role === 'empty')!;
    await view.get(`[data-edge="${empty.id}"] button[aria-label="Вставить шаг"]`).trigger('click');
    await view
      .findAll('.workflow-palette button')
      .find((item) => item.text() === 'Обновить запись')!
      .trigger('click');
    const edited = view.emitted('update:modelValue')!.at(-1)![0] as WorkflowGraph;
    const body = edited.nodes.find((node) => node.id === 'loop')!.body!;
    expect(body.nodes).toHaveLength(2);
    expect(body.edges[0]).toMatchObject({ source: 'trigger', target: body.nodes[1]!.id });
    expect(edited.edges).toEqual(original.edges);
    await view.setProps({ modelValue: JSON.parse(JSON.stringify(edited)) as WorkflowGraph });
    expect(view.find(`[data-node="${workflowViewId(['loop'], body.nodes[1]!.id)}"]`).exists()).toBe(
      true,
    );
    expect(view.find(`[data-node="${workflowViewId(['loop'], 'trigger')}"]`).exists()).toBe(false);
    await view.get(`[data-node="${workflowViewId(['loop'], body.nodes[1]!.id)}"]`).trigger('click');
    expect(view.get('output').text()).toBe('["loop"]');
    expect(view.emitted('selection')?.at(-1)).toEqual([['loop']]);
    const name = view.get('.workflow-inspector input');
    await name.setValue('Изменить текущую запись');
    await name.trigger('change');
    const renamed = view.emitted('update:modelValue')!.at(-1)![0] as WorkflowGraph;
    expect(renamed.nodes[1]!.body!.nodes[1]!.label).toBe('Изменить текущую запись');
    expect(renamed.nodes[2]).toEqual(original.nodes[2]);
  } finally {
    cleanup();
  }
});

it('inserts on an empty branch beside the existing branch without overlapping its node', async () => {
  const graph = fixture();
  const body = graph.nodes[1]!.body!;
  body.nodes.push(
    {
      id: 'choice',
      kind: 'condition',
      label: 'Проверка',
      config: { operator: 'exists', left: { $expr: 'item' } },
      position: { x: 280, y: 220 },
    },
    {
      id: 'existing',
      kind: 'foreach',
      label: 'Первый цикл',
      config: { items: [] },
      position: { x: 280, y: 380 },
      body: emptyGraph(),
    },
  );
  body.edges.push(
    { source: 'trigger', target: 'choice', port: 'next' },
    { source: 'choice', target: 'existing', port: 'true' },
  );
  const { view, cleanup } = await mounted(graph);
  try {
    const branch = projectWorkflow(graph).edges.find(
      (edge) => edge.source === workflowViewId(['loop'], 'choice') && edge.sourceHandle === 'false',
    )!;
    await view.get(`[data-edge="${branch.id}"] button[aria-label="Вставить шаг"]`).trigger('click');
    await view
      .findAll('.workflow-palette button')
      .find((item) => item.text() === 'Для каждого')!
      .trigger('click');
    const edited = view.emitted('update:modelValue')!.at(-1)![0] as WorkflowGraph;
    const updated = edited.nodes[1]!.body!;
    const inserted = updated.nodes.find((node) => node.label === 'Для каждого')!;
    const existing = updated.nodes.find((node) => node.id === 'existing')!;
    expect(inserted.position.y).toBe(existing.position.y);
    expect(Math.abs(inserted.position.x - existing.position.x)).toBeGreaterThanOrEqual(280);
    expect(existing).toEqual(body.nodes[2]);
    expect(updated.edges).toContainEqual({ source: 'choice', target: inserted.id, port: 'false' });
  } finally {
    cleanup();
  }
});
