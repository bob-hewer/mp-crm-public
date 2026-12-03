// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import KanbanBoard from '@core/presentation/kanban/KanbanBoard.vue';
import { metadataPort, presentationsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({ default: { template: '<button />' } }));
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

it('shows creation in allowed columns by default, forwards the chosen status, and respects explicit restrictions', async () => {
  const metadata = object([field('status', 'enum')]);
  metadata.ui.recordViews.kanban = {
    enabled: true,
    statusField: 'status',
    createInOptions: ['todo'],
  };
  const cache = new QueryClient();
  const wrapper = mount(KanbanBoard, {
    props: {
      metadata,
      filters: [],
      active: true,
      layoutOverride: { formatVersion: 3, entity: metadata.key, kind: 'kanban', fields: [] },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: {},
        [presentationsPort as symbol]: {
          board: async () => ({
            pages: ['todo', 'done'].map((optionKey) => ({
              optionKey,
              items: [],
              offset: 0,
              hasMore: false,
            })),
            statusField: 'status',
            boardRevision: 1,
            columns: [
              {
                kind: 'option',
                optionKey: 'todo',
                label: 'To do',
                count: 0,
                canCreate: true,
                canDrop: true,
              },
              {
                kind: 'option',
                optionKey: 'done',
                label: 'Done',
                count: 0,
                canCreate: false,
                canDrop: true,
              },
            ],
          }),
          cards: async () => ({ items: [], offset: 0, hasMore: false }),
        },
      },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  await vi.waitFor(() => expect(wrapper.findAll('button[aria-label="create"]')).toHaveLength(1));
  expect(wrapper.find('[data-kanban-option="done"] button[aria-label="create"]').exists()).toBe(
    false,
  );
  await wrapper.get('[data-kanban-option="todo"] button[aria-label="create"]').trigger('click');
  expect(wrapper.emitted('create')).toEqual([['todo']]);
  await wrapper.setProps({ allowCreate: false });
  expect(wrapper.find('button[aria-label="create"]').exists()).toBe(false);
});
