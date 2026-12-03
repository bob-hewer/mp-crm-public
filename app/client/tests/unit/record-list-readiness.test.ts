// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, shallowMount } from '@vue/test-utils';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia } from 'pinia';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordListPage from '@core/records/views/RecordListPage.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import RecordPanelStack from '@core/records/views/RecordPanelStack.vue';
import { metadataPort, preferencesPort, recordsPort, relationsPort } from '@core/runtime/ports';
import { initialAppearance } from '@core/preferences/contracts';
import { routeNames } from '@core/routing/routes';
import { object } from './fixtures';

vi.mock('@core/records/use-dungeon-master', () => ({
  useDungeonMaster: () => ({ firstResultPainted: ref(true) }),
}));
vi.mock('@core/routing/navigation-feedback', () => ({
  navigationFeedback: () => undefined,
  navigationPaint: () => Promise.resolve(),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ authenticated: ref(true), user: ref({ id: 'actor' }) }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('ru'),
    timeZone: ref('UTC'),
    entity: (key: string) => key,
    field: (_key: string, field: string) => field,
    t: (key: string) => key,
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

it.each([true, false])(
  'opens the pane before an asynchronous navigation guard settles and reconciles guard acceptance=%s',
  async (accepted) => {
    const metadata = object();
    const record = {
      objectKey: metadata.key,
      id: crypto.randomUUID(),
      version: 1,
      values: { name: 'Record' },
      createdBy: null,
      updatedBy: null,
      createdAt: '',
      updatedAt: '',
      deletedAt: null,
    };
    const cache = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    cache.setQueryData(['metadata', 'object', metadata.key], metadata);
    cache.setQueryData(['metadata', 'layout', metadata.key, 'detail'], {
      formatVersion: 3,
      entity: metadata.key,
      kind: 'detail',
      fields: ['name'],
    });
    cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/records/:objectKey', name: routeNames.records, component: RecordListPage },
      ],
    });
    await router.push('/records/WorkItem');
    let finish!: (accepted: boolean) => void;
    router.beforeEach((to) =>
      to.query['record']
        ? new Promise<boolean>((resolve) => {
            finish = resolve;
          })
        : true,
    );
    const wrapper = shallowMount(RecordListPage, {
      global: {
        plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [metadataPort as symbol]: {},
          [preferencesPort as symbol]: {},
          [relationsPort as symbol]: {},
          [recordsPort as symbol]: {
            page: vi.fn().mockResolvedValue({
              items: [record],
              total: 1,
              policyRevision: 1,
              layout: { formatVersion: 3, entity: metadata.key, kind: 'list', fields: ['name'] },
            }),
            get: vi.fn().mockResolvedValue(record),
          },
        },
      },
    });
    cleanup.push(() => {
      wrapper.unmount();
      cache.clear();
    });
    await flushPromises();
    wrapper.getComponent(RecordTable).vm.$emit('open', record.id);
    await flushPromises();
    expect(router.currentRoute.value.query['record']).toBeUndefined();
    expect(wrapper.getComponent(RecordPanelStack).props('recordId')).toBe(record.id);
    finish(accepted);
    await flushPromises();
    expect(router.currentRoute.value.query['record']).toBe(accepted ? record.id : undefined);
    expect(wrapper.findComponent(RecordPanelStack).exists()).toBe(accepted);
  },
);
