// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref, type PropType } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { routeNames } from '@core/routing/routes';
import { metadataPort } from '@core/runtime/ports';
import { workflowsPort } from '@platform/automations/ports';
import WorkflowEditorPage from '@platform/automations/views/WorkflowEditorPage.vue';
import { emptyGraph, type WorkflowGraph } from '@platform/automations/application/graph';
import type {
  WorkflowDefinition,
  WorkflowRecord,
} from '@platform/automations/application/workflows-api';

const notices = vi.hoisted(() => ({ error: vi.fn(), success: vi.fn() }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    user: ref({ id: 'cf78ee6c-5fd4-4a80-a0a3-24ac72f5ceae' }),
    administrativeAccess: () => true,
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));

const settings = defineComponent({
  name: 'WorkflowNodeConfig',
  emits: ['invalid', 'openWorkflow'],
  setup: () => () => h('div'),
});
const canvas = defineComponent({
  name: 'WorkflowCanvas',
  props: { modelValue: { type: Object as PropType<WorkflowGraph>, required: true } },
  emits: ['update:modelValue'],
  setup(props, { slots }) {
    return () =>
      h(
        'div',
        slots['configuration']?.({
          node: props.modelValue.nodes.find((node) => node.kind === 'http'),
          sources: [],
          ownerPath: [],
          viewId: props.modelValue.nodes.find((node) => node.kind === 'http')!.id,
          configure: () => undefined,
        }),
      );
  },
});
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  vi.clearAllMocks();
});

async function editor(connected = false, published = false) {
  const id = crypto.randomUUID();
  const graph = emptyGraph();
  graph.nodes.push({
    id: 'request',
    kind: 'http',
    label: 'HTTP-запрос',
    position: { x: 300, y: 80 },
    config: { url: 'https://example.test', method: 'GET' },
  });
  if (connected) graph.edges.push({ source: graph.nodes[0]!.id, target: 'request', port: 'next' });
  const draft: WorkflowDefinition = {
    format_version: 1,
    name: 'Проверка',
    trigger: { kind: 'action', object_key: null, config: {} },
    graph,
  };
  const record = {
    id,
    name: draft.name,
    revision: 1,
    draft,
    publishedVersionId: published ? crypto.randomUUID() : null,
    active: published,
  };
  const save = vi.fn(
    async (_id: string, revision: number, value: WorkflowDefinition): Promise<WorkflowRecord> => ({
      ...record,
      revision: revision + 1,
      draft: structuredClone(value),
      name: value.name,
    }),
  );
  const setActive = vi.fn(
    async (_id: string, revision: number, active: boolean): Promise<WorkflowRecord> => ({
      ...record,
      revision: revision + 1,
      active,
    }),
  );
  const publish = vi.fn();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        name: routeNames.workflowEditor,
        path: '/:workflowId',
        component: WorkflowEditorPage,
        props: true,
      },
    ],
  });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await router.push(`/${id}`);
  await router.isReady();
  const view = mount(RouterView, {
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [workflowsPort as symbol]: {
          get: async (requestedId: string) =>
            structuredClone({
              ...record,
              id: requestedId,
              name: requestedId === id ? record.name : 'Другая автоматизация',
              draft: {
                ...record.draft,
                name: requestedId === id ? record.name : 'Другая автоматизация',
              },
            }),
          save,
          publish,
          setActive,
        },
        [metadataPort as symbol]: { catalogue: async () => ({ objects: [] }) },
      },
      stubs: {
        PageHeader: { template: '<header><slot name="actions" /></header>' },
        WorkflowCanvas: canvas,
        WorkflowNodeConfig: settings,
        WorkflowTriggerSettings: true,
        WorkflowHistory: true,
      },
    },
  });
  cleanups.push(() => {
    view.unmount();
    cache.clear();
    router.options.history.destroy();
  });
  await flushPromises();
  const button = (label: string) => {
    const result = view.findAll('button').find((item) => item.text() === label);
    expect(result).toBeDefined();
    return result!;
  };
  return { view, button, save, publish, setActive, graph, id, record, router };
}

it('does not report a disconnected node until publication is explicitly attempted', async () => {
  const { view, button, save, publish, graph } = await editor();
  expect(notices.error).not.toHaveBeenCalled();
  expect(view.find('[role="alert"]').exists()).toBe(false);
  expect(button('Опубликовать').attributes('disabled')).toBeUndefined();
  await button('Опубликовать').trigger('click');
  expect(save).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(notices.error).toHaveBeenCalledOnce();
  expect(view.get('[role="alert"]').text()).toContain('HTTP-запрос: шаг не подключён к триггеру.');
  graph.nodes.find((node) => node.id === 'request')!.label = 'Другой запрос';
  view.getComponent(canvas).vm.$emit('update:modelValue', structuredClone(graph));
  await flushPromises();
  expect(notices.error).toHaveBeenCalledOnce();
});

it('still saves an unfinished graph as a draft and reports publication issues only after Save', async () => {
  const { view, button, save, publish } = await editor();
  expect(notices.error).not.toHaveBeenCalled();
  await button('Сохранить черновик').trigger('click');
  await flushPromises();
  expect(save).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
  expect(view.text()).toContain('Сохранено · редакция 2');
  expect(view.get('[role="alert"]').text()).toContain('шаг не подключён к триггеру');
  expect(notices.error).not.toHaveBeenCalled();
});

it('keeps invalid local input editable, then prevents silently saving an older value on Save', async () => {
  const { view, button, save } = await editor(true);
  view.getComponent(settings).vm.$emit('invalid', true);
  await flushPromises();
  expect(notices.error).not.toHaveBeenCalled();
  expect(button('Сохранить черновик').attributes('disabled')).toBeUndefined();
  await button('Сохранить черновик').trigger('click');
  expect(notices.error).toHaveBeenCalledOnce();
  expect(save).not.toHaveBeenCalled();
  view.getComponent(settings).vm.$emit('invalid', false);
  await button('Сохранить черновик').trigger('click');
  await flushPromises();
  expect(save).toHaveBeenCalledOnce();
});

it('switches the published workflow without overwriting a dirty editor and uses the new revision on Save', async () => {
  const { view, button, save, setActive, id } = await editor(true, true);
  await view.get('[aria-label="Изменить название"]').trigger('click');
  const title = view.get('input[aria-label="Название автоматизации"]');
  await title.setValue('Несохранённое название');
  await view.get('[role="switch"]').trigger('click');
  await flushPromises();
  expect(setActive).toHaveBeenCalledExactlyOnceWith(id, 1, false);
  expect(save).not.toHaveBeenCalled();
  expect((title.element as HTMLInputElement).value).toBe('Несохранённое название');
  expect(view.text()).toContain('Есть изменения');
  expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('false');
  await button('Сохранить черновик').trigger('click');
  await flushPromises();
  expect(save).toHaveBeenCalledWith(
    id,
    2,
    expect.objectContaining({ name: 'Несохранённое название' }),
  );
});

it('does not apply a delayed activation response to another workflow after navigation', async () => {
  const { view, setActive, record, router } = await editor(true, true);
  let complete: ((value: WorkflowRecord) => void) | undefined;
  setActive.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  await view.get('[role="switch"]').trigger('click');
  expect(setActive).toHaveBeenCalledOnce();
  await router.push(`/${crypto.randomUUID()}`);
  await flushPromises();
  expect(view.text()).toContain('Другая автоматизация');
  expect(view.get('[role="switch"]').attributes('disabled')).toBeUndefined();
  expect(complete).toBeDefined();
  complete!({ ...record, revision: 2, active: false });
  await flushPromises();
  expect(view.text()).toContain('Сохранено · редакция 1');
  expect(view.get('[role="switch"]').attributes('aria-checked')).toBe('true');
});

it('keeps a delayed Save/Publish operation on its original workflow after navigation', async () => {
  const { view, button, save, publish, record, router, id } = await editor(true, true);
  let complete: ((value: WorkflowRecord) => void) | undefined;
  save.mockImplementation(
    () =>
      new Promise((resolve) => {
        complete = resolve;
      }),
  );
  publish.mockResolvedValue({ ...record, revision: 3 });
  await button('Опубликовать').trigger('click');
  expect(save).toHaveBeenCalledOnce();
  await router.push(`/${crypto.randomUUID()}`);
  await flushPromises();
  expect(complete).toBeDefined();
  complete!({ ...record, revision: 2 });
  await flushPromises();
  expect(publish).toHaveBeenCalledExactlyOnceWith(id, 2);
  expect(view.text()).toContain('Другая автоматизация');
  expect(view.text()).toContain('Сохранено · редакция 1');
});

it('saves the parent before entering a child and restores the calling editor', async () => {
  const { view, router, id, save } = await editor(true);
  await view.get('[aria-label="Изменить название"]').trigger('click');
  await view.get('input[aria-label="Название автоматизации"]').setValue('Calling workflow');
  const child = crypto.randomUUID();
  view.getComponent(settings).vm.$emit('openWorkflow', child);
  await flushPromises();
  expect(save).toHaveBeenCalledWith(id, 1, expect.objectContaining({ name: 'Calling workflow' }));
  expect(router.currentRoute.value.params['workflowId']).toBe(child);
  expect(router.currentRoute.value.query['parents']).toBe(id);
  const back = view.findAll('button').find((button) => button.text() === 'workflowCallBack');
  expect(back).toBeDefined();
  await back!.trigger('click');
  await flushPromises();
  expect(router.currentRoute.value.params['workflowId']).toBe(id);
  expect(router.currentRoute.value.query['parents']).toBeUndefined();
});
