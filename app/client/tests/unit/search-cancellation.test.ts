// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordList } from '@core/records/use-record-list';
import RecordPicker from '@core/ui/RecordPicker.vue';
import { metadataPort, recordsPort } from '@core/runtime/ports';
import { object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('en') }),
}));

afterEach(() => vi.useRealTimers());

it('debounces list input, aborts the old selection and cancels a timer on context restore/unmount', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending: { search?: string; signal: AbortSignal; finish(value: unknown): void }[] = [];
  const page = vi.fn(
    (_key, request, signal: AbortSignal) =>
      new Promise((finish) => pending.push({ search: request.search, signal, finish })),
  );
  let list!: ReturnType<typeof useRecordList>;
  const Probe = defineComponent({
    setup() {
      list = useRecordList('WorkItem');
      return () => h('output', String(list.page.data.value?.total ?? 'pending'));
    },
  });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [recordsPort as symbol]: { page } },
    },
  });
  await flushPromises();
  list.searchInput.value = 'n';
  list.searchInput.value = 'new';
  await vi.advanceTimersByTimeAsync(249);
  expect(page).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(pending[0]!.signal.aborted).toBe(true);
  expect(pending[1]!.search).toBe('new');
  pending[1]!.finish({ items: [], total: 2, policyRevision: 1, layout: { entity: 'WorkItem' } });
  await flushPromises();
  pending[0]!.finish({ items: [], total: 99, policyRevision: 1, layout: { entity: 'WorkItem' } });
  await flushPromises();
  expect(wrapper.text()).toBe('2');
  list.searchInput.value = 'discarded';
  list.restore({ searchInput: 'restored', search: 'restored', filters: [], offset: 0 });
  await flushPromises();
  expect(pending.at(-1)!.search).toBe('restored');
  await vi.advanceTimersByTimeAsync(250);
  expect(pending).toHaveLength(3);
  list.searchInput.value = 'unmounted';
  wrapper.unmount();
  cache.clear();
  await vi.advanceTimersByTimeAsync(250);
  expect(pending.at(-1)!.signal.aborted).toBe(true);
  expect(pending).toHaveLength(3);
});

it('debounces picker search and fences pending results when its object changes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending: { key: string; signal: AbortSignal; finish(value: unknown): void }[] = [];
  const query = vi.fn(
    (key: string, _request, signal: AbortSignal) =>
      new Promise((finish) => pending.push({ key, signal, finish })),
  );
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  cache.setQueryData(['metadata', 'object', 'WorkItem'], object());
  cache.setQueryData(['metadata', 'object', 'Other'], { ...object(), key: 'Other' });
  const wrapper = mount(RecordPicker, {
    props: { objectKey: 'WorkItem' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: { query },
        [metadataPort as symbol]: { object: async (key: string) => ({ ...object(), key }) },
      },
      stubs: {
        AppIcon: true,
        UPopover: {
          props: ['open'],
          template: '<div v-if="open" data-expanded-picker><slot name="content" /></div>',
        },
        UInput: {
          props: ['modelValue'],
          emits: ['update:modelValue'],
          template: `<input :value="modelValue" @input="$emit('update:modelValue', $event.target.value)" />`,
        },
        UButton: { template: '<button><slot /></button>' },
      },
    },
  });
  await wrapper.get('button[aria-haspopup="dialog"]').trigger('click');
  await flushPromises();
  const search = () => wrapper.get('[data-expanded-picker] input[type="search"]');
  for (const value of ['a', 'ab', 'abc']) await search().setValue(value);
  await vi.advanceTimersByTimeAsync(179);
  expect(query).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(pending[0]!.signal.aborted).toBe(true);
  await wrapper.setProps({ objectKey: 'Other' });
  await flushPromises();
  expect(pending[1]!.signal.aborted).toBe(true);
  expect(pending[2]?.key).toBe('Other');
  pending[2]!.finish({ items: [], total: 0 });
  pending[1]!.finish({
    items: [{ id: 'old', objectKey: 'WorkItem', values: { name: 'Stale result' } }],
    total: 1,
  });
  await flushPromises();
  expect(wrapper.text()).not.toContain('Stale result');
  await search().setValue('unmounted');
  wrapper.unmount();
  cache.clear();
  await vi.advanceTimersByTimeAsync(180);
  expect(pending).toHaveLength(3);
});
