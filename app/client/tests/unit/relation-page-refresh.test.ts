// @vitest-environment happy-dom
import { defineComponent, h } from 'vue';
import { mount, flushPromises } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { expect, it, vi } from 'vitest';
import { useRelationPage } from '@core/relations/use-relation-page';
import { relationsPort } from '@core/runtime/ports';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import type { RelationAddress } from '@core/relations/contracts';

it('keeps relation data mounted during a commit refresh and accepts changed membership', async () => {
  const address: RelationAddress = {
    anchor: { objectKey: 'WorkItem', recordId: 'a' },
    descriptor: {
      sourceObject: 'WorkItem',
      key: 'related',
      field: 'related',
      kind: 'many_to_many',
      direction: 'forward',
      relatedObjects: ['Target'],
      cardinality: 'many',
    },
  };
  let release: (() => void) | undefined;
  let total = 2;
  const query = vi.fn(async () => {
    if (query.mock.calls.length > 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return { items: [], total };
  });
  const Probe = defineComponent({
    props: { version: { type: Number, default: 1 } },
    setup() {
      const page = useRelationPage(() => address);
      return () => h('output', page.isPending.value ? 'loading' : String(page.data.value?.total));
    },
  });
  const cache = new QueryClient();
  configureLiveQueries(cache);
  const wrapper = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [relationsPort as symbol]: { query } },
    },
  });
  await flushPromises();
  expect(wrapper.text()).toBe('2');
  await wrapper.setProps({ version: 2 });
  expect(query).toHaveBeenCalledTimes(1);
  const refresh = invalidateRecords(cache, { WorkItem: ['a'] });
  await flushPromises();
  expect(wrapper.text()).toBe('2');
  expect(query).toHaveBeenCalledTimes(2);
  total = 3;
  release!();
  await refresh;
  await flushPromises();
  expect(wrapper.text()).toBe('3');
  wrapper.unmount();
  cache.clear();
});
