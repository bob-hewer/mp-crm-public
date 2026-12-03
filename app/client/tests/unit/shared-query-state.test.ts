// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, onScopeDispose } from 'vue';
import { QueryClient, VueQueryPlugin, useQuery } from '@tanstack/vue-query';
import { sharedQueryState } from '@core/query/shared-query-state';

it('owns one observer per runtime until its last consumer leaves, including the first owner', async () => {
  const disposed = vi.fn();
  const useShared = sharedQueryState(() => {
    onScopeDispose(disposed);
    return useQuery({ queryKey: ['shared'], queryFn: () => 'initial', enabled: false });
  });
  const Probe = defineComponent({
    setup() {
      const query = useShared();
      return () => h('div', query.data.value);
    },
  });
  const cache = new QueryClient();
  const otherCache = new QueryClient();
  cache.setQueryData(['shared'], 'first');
  otherCache.setQueryData(['shared'], 'other');
  const create = (queryClient: QueryClient) =>
    mount(Probe, { global: { plugins: [[VueQueryPlugin, { queryClient }]] } });
  const first = create(cache);
  const second = create(cache);
  const other = create(otherCache);
  expect(
    cache
      .getQueryCache()
      .find({ queryKey: ['shared'] })
      ?.getObserversCount(),
  ).toBe(1);
  expect(other.text()).toBe('other');
  first.unmount();
  expect(disposed).not.toHaveBeenCalled();
  cache.setQueryData(['shared'], 'changed');
  await flushPromises();
  expect(second.text()).toBe('changed');
  expect(other.text()).toBe('other');
  second.unmount();
  expect(disposed).toHaveBeenCalledOnce();
  expect(
    cache
      .getQueryCache()
      .find({ queryKey: ['shared'] })
      ?.getObserversCount(),
  ).toBe(0);
  const remounted = create(cache);
  expect(remounted.text()).toBe('changed');
  expect(
    cache
      .getQueryCache()
      .find({ queryKey: ['shared'] })
      ?.getObserversCount(),
  ).toBe(1);
  remounted.unmount();
  other.unmount();
  cache.clear();
  otherCache.clear();
  expect(disposed).toHaveBeenCalledTimes(3);
});
