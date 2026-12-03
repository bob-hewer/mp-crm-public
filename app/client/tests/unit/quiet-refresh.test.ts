// @vitest-environment happy-dom
import { defineComponent, h } from 'vue';
import { useRecordActionCatalogue } from '@core/records/use-record-action-catalogue';
import { expect, it, vi } from 'vitest';
import { QueryClient, QueryObserver, VueQueryPlugin } from '@tanstack/vue-query';
import { mount, flushPromises } from '@vue/test-utils';
import RecordActionBar from '@core/records/views/RecordActionBar.vue';
import { recordActionsPort } from '@core/records/action-port';
import { configureLiveQueries } from '@core/query/invalidation';
import {
  optimisticKanbanCount,
  type OptimisticKanbanMove,
} from '@core/presentation/kanban/optimistic-move';
import type { KanbanColumn } from '@core/presentation/contracts';

vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<i />' } }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

it('retains equal snapshots and only reads again after explicit invalidation', async () => {
  const cache = new QueryClient();
  configureLiveQueries(cache);
  const read = vi.fn(async () => ({ values: { total: '12' } }));
  const options = { queryKey: ['records', 'WorkItem', 'one', 'a'], queryFn: read };
  await cache.fetchQuery(options);
  const original = cache.getQueryData(options.queryKey);
  const observer = new QueryObserver(cache, options);
  const stop = observer.subscribe(() => undefined);
  await flushPromises();
  expect(read).toHaveBeenCalledTimes(1);
  await cache.invalidateQueries({ queryKey: ['records'] });
  expect(read).toHaveBeenCalledTimes(2);
  expect(cache.getQueryData(options.queryKey)).toBe(original);
  stop();
  cache.clear();
});

it('shares the object catalogue across views and keeps buttons mounted during refresh', async () => {
  const cache = new QueryClient();
  const list = vi.fn(async () => ({
    items: [
      {
        workflowId: 'run',
        versionId: 'v1',
        key: 'run',
        label: 'Запустить',
        icon: '',
        color: '',
        target: 'entity',
        scope: 'object',
        position: 1,
      },
    ],
  }));
  const wrapper = mount(RecordActionBar, {
    props: { objectKey: 'WorkItem', surface: 'list' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordActionsPort as symbol]: { list, invoke: vi.fn() } },
      stubs: {
        UButton: { template: '<button><slot /></button>' },
        UFieldGroup: { template: '<div><slot /></div>' },
        AppIcon: true,
      },
    },
  });
  await flushPromises();
  expect(list).toHaveBeenCalledTimes(1);
  expect(list.mock.calls[0]?.slice(0, 2)).toEqual(['WorkItem', 'object']);
  await wrapper.setProps({ surface: 'kanban' });
  await flushPromises();
  expect(list).toHaveBeenCalledTimes(1);
  await wrapper.setProps({ surface: 'list' });
  await flushPromises();
  expect(list).toHaveBeenCalledTimes(1);
  const button = wrapper.get('button[aria-label="Запустить"]').element;
  await cache.invalidateQueries({ queryKey: ['record-actions'] });
  await flushPromises();
  expect(wrapper.get('button[aria-label="Запустить"]').element).toBe(button);
  expect(list).toHaveBeenCalledTimes(2);
  wrapper.unmount();
  cache.clear();
});

it('does not apply optimistic kanban counts twice when a live snapshot arrives before the move response', () => {
  const column: KanbanColumn = {
    kind: 'option',
    optionKey: 'done',
    label: 'Done',
    count: 3,
    canCreate: true,
    canDrop: true,
  };
  const move: OptimisticKanbanMove = {
    record: {
      objectKey: 'WorkItem',
      id: 'a',
      version: 1,
      values: {},
      createdAt: '',
      updatedAt: '',
      createdBy: null,
      updatedBy: null,
      deletedAt: null,
    },
    placement: { kind: 'end' },
    sequence: 1,
    sourceOption: 'todo',
    targetOption: 'done',
    counts: { todo: 2, done: 2 },
  };
  expect(optimisticKanbanCount(column, 12, move)).toBe(3);
  move.confirmedBoardRevision = 12;
  expect(optimisticKanbanCount(column, 12, move)).toBe(3);
  expect(optimisticKanbanCount({ ...column, count: 2 }, 11, move)).toBe(3);
});

it('preloads the action catalogue without blocking the page toolbar on a cold reload', async () => {
  const cache = new QueryClient();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const list = vi.fn(async () => {
    await gate;
    return { items: [] };
  });
  const page = defineComponent({
    setup() {
      useRecordActionCatalogue('WorkItem', 'object');
      return () =>
        h(
          RecordActionBar,
          { objectKey: 'WorkItem', surface: 'object' },
          { default: () => h('button', 'Создать') },
        );
    },
  });
  const wrapper = mount(page, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordActionsPort as symbol]: { list, invoke: vi.fn() } },
    },
  });
  await flushPromises();
  expect(list).toHaveBeenCalledTimes(1);
  expect(wrapper.findComponent(RecordActionBar).exists()).toBe(true);
  expect(wrapper.text()).toBe('Создать');
  release();
  await flushPromises();
  expect(wrapper.findComponent(RecordActionBar).exists()).toBe(true);
  expect(list).toHaveBeenCalledTimes(1);
  wrapper.unmount();
  cache.clear();
});
