// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordActionCatalogue } from '@core/records/use-record-action-catalogue';
import { recordActionsPort } from '@core/records/action-port';

it('shares one catalogue across every presentation of a scope and keeps scopes separate', async () => {
  const list = vi.fn().mockResolvedValue({ items: [] });
  const object = ref('WorkItem');
  const enabled = ref(false);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const host = defineComponent({
    setup() {
      useRecordActionCatalogue('AdministrativeItem', 'selection', enabled);
      for (const surface of [
        'list',
        'kanban',
        'calendar',
        'object',
        'record',
        'compact',
        'modal',
        'bulk',
        'selection',
      ])
        useRecordActionCatalogue(object, surface);
      return () => h('div');
    },
  });
  const wrapper = mount(host, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordActionsPort as symbol]: { list } },
    },
  });
  await flushPromises();
  expect(list.mock.calls.map((call) => call.slice(0, 2))).toEqual([
    ['WorkItem', 'object'],
    ['WorkItem', 'record'],
    ['WorkItem', 'selection'],
  ]);
  expect(cache.getQueryCache().getAll()).toHaveLength(4);
  object.value = 'Contact';
  await flushPromises();
  expect(list.mock.calls.slice(3).map((call) => call.slice(0, 2))).toEqual([
    ['Contact', 'object'],
    ['Contact', 'record'],
    ['Contact', 'selection'],
  ]);
  enabled.value = true;
  await flushPromises();
  expect(list.mock.calls.at(-1)?.slice(0, 2)).toEqual(['AdministrativeItem', 'selection']);
  wrapper.unmount();
  cache.clear();
});
