// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import { metadataPort } from '@core/runtime/ports';
import { object } from './fixtures';

const views: VueWrapper[] = [];
const caches: QueryClient[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.unmount());
  caches.splice(0).forEach((cache) => cache.clear());
});
const Probe = defineComponent({
  props: { keys: { type: Array<string>, required: true }, enabled: Boolean },
  setup(props) {
    const values = useObjectDefinitions(
      () => props.keys,
      () => props.enabled,
    );
    return () =>
      h(
        'div',
        props.keys.map((key) => `${key}:${values.value[key]?.modelRevision ?? '-'}`).join(','),
      );
  },
});
function setup() {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  caches.push(cache);
  const api = { object: vi.fn(async (key: string) => ({ ...object(), key })) };
  const create = (keys = ['User'], enabled = false) => {
    const view = mount(Probe, {
      props: { keys, enabled },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [metadataPort as symbol]: api },
      },
    });
    views.push(view);
    return view;
  };
  const observers = (key = 'User') =>
    cache
      .getQueryCache()
      .find({ queryKey: ['metadata', 'object', key] })
      ?.getObserversCount() ?? 0;
  return { cache, api, create, observers };
}
it('shares one observer across 100 cells and releases it after the last reader', async () => {
  const { cache, create, observers } = setup();
  cache.setQueryData(['metadata', 'object', 'User'], { ...object(), key: 'User' });
  const cells = Array.from({ length: 100 }, () => create());
  await flushPromises();
  expect(observers()).toBe(1);
  cells[0]!.unmount();
  views.splice(views.indexOf(cells[0]!), 1);
  cache.setQueryData(['metadata', 'object', 'User'], {
    ...object(),
    key: 'User',
    modelRevision: 'changed',
  });
  await flushPromises();
  expect(cells[99]!.text()).toBe('User:changed');
  for (const cell of cells.slice(1)) {
    cell.unmount();
    views.splice(views.indexOf(cell), 1);
  }
  expect(observers()).toBe(0);
});
it('aggregates demand, refreshes invalidated metadata and keeps passive readers current', async () => {
  const { cache, api, create, observers } = setup();
  const passive = create();
  await flushPromises();
  expect(api.object).not.toHaveBeenCalled();
  const active = create(['User'], true);
  await flushPromises();
  expect(api.object).toHaveBeenCalledTimes(1);
  expect(observers()).toBe(1);
  api.object.mockImplementation(async (key) => ({ ...object(), key, modelRevision: 'new-policy' }));
  await cache.invalidateQueries({ queryKey: ['metadata', 'object', 'User'] });
  await flushPromises();
  expect(passive.text()).toBe('User:new-policy');
  await active.setProps({ enabled: false });
  await flushPromises();
  await cache.invalidateQueries({ queryKey: ['metadata', 'object', 'User'] });
  expect(api.object).toHaveBeenCalledTimes(2);
});
it('does not mix changing object identities or separate Query runtimes and rebinds after clear', async () => {
  const first = setup();
  const second = setup();
  first.cache.setQueryData(['metadata', 'object', 'User'], {
    ...object(),
    key: 'User',
    modelRevision: 'first',
  });
  second.cache.setQueryData(['metadata', 'object', 'User'], {
    ...object(),
    key: 'User',
    modelRevision: 'second',
  });
  const view = first.create();
  const other = second.create();
  await flushPromises();
  expect(other.text()).toBe('User:second');
  await view.setProps({ keys: ['Contact'], enabled: true });
  await flushPromises();
  expect(view.text()).toBe('Contact:model-revision');
  expect(first.observers('User')).toBe(0);
  expect(first.observers('Contact')).toBe(1);
  first.cache.clear();
  await flushPromises();
  expect(first.observers('Contact')).toBe(1);
  expect(view.text()).toBe('Contact:model-revision');
  expect(other.text()).toBe('User:second');
});
