// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { createMemoryHistory, createRouter, RouterView } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { metadataPort } from '@core/runtime/ports';
import { workflowsPort } from '@platform/automations/ports';
import WorkflowEditorPage from '@platform/automations/views/WorkflowEditorPage.vue';
import { emptyGraph } from '@platform/automations/application/graph';
import type { WorkflowDefinition } from '@platform/automations/application/workflows-api';
import { object } from './fixtures';

const publisher = 'cf78ee6c-5fd4-4a80-a0a3-24ac72f5ceae';
const previous = '7a37c875-fbd6-42c6-9fdb-e61c9f9063c0';
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    user: ref({ id: 'cf78ee6c-5fd4-4a80-a0a3-24ac72f5ceae' }),
    administrativeAccess: () => true,
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));

it.each(['schedule', 'field_date', 'webhook'] as const)(
  'saves %s with the current publisher in the actual editor without leaving a false dirty draft',
  async (kind) => {
    const id = crypto.randomUUID();
    const key = kind === 'webhook' ? 'webhook' : 'timer';
    const draft: WorkflowDefinition = {
      format_version: 1,
      name: 'Existing',
      graph: emptyGraph(),
      trigger: { kind, object_key: 'WorkItem', config: { [key]: { actorId: previous } } },
    };
    const saved = vi.fn(async (_id: string, _revision: number, value: WorkflowDefinition) => ({
      id,
      name: value.name,
      revision: 4,
      draft: structuredClone(value),
      publishedVersionId: null,
      active: false,
    }));
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/:workflowId', component: WorkflowEditorPage, props: true }],
    });
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await router.push(`/${id}`);
    await router.isReady();
    const view = mount(RouterView, {
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [workflowsPort as symbol]: {
            get: async () => ({
              id,
              name: draft.name,
              revision: 3,
              draft: structuredClone(draft),
              publishedVersionId: null,
              active: false,
            }),
            save: saved,
          },
          [metadataPort as symbol]: { catalogue: async () => ({ objects: [object()] }) },
        },
        stubs: {
          PageHeader: { template: '<header><slot name="actions" /></header>' },
          WorkflowCanvas: true,
          WorkflowNodeConfig: true,
          WorkflowTriggerSettings: true,
          WorkflowHistory: true,
        },
      },
    });
    try {
      await expect.poll(() => view.text()).toContain('Сохранено · редакция 3');
      const button = view.findAll('button').find((item) => item.text() === 'Сохранить черновик');
      expect(button).toBeDefined();
      await button!.trigger('click');
      await flushPromises();
      expect(saved).toHaveBeenCalledExactlyOnceWith(id, 3, {
        ...draft,
        trigger: { ...draft.trigger, config: { [key]: { actorId: publisher } } },
      });
      expect(draft.trigger.config[key]).toEqual({ actorId: previous });
      // A successful save must leave its normalized principal in the local draft.
      const editor = view.getComponent(WorkflowEditorPage);
      expect(editor.text()).toContain('Сохранено · редакция 4');
      expect(editor.text()).not.toContain('Есть изменения');
    } finally {
      view.unmount();
      cache.clear();
      router.options.history.destroy();
    }
  },
);
