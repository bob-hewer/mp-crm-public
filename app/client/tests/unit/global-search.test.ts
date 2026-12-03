// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import GlobalSearch from '@core/shell/GlobalSearch.vue';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { metadataPort, recordsPort, menuPort } from '@core/runtime/ports';
import type { IHttpClient } from '@core/http/i-http-client';
import { object, field } from './fixtures';

vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrativeAccess: () => false }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, entity: (key: string) => key, locale: ref('ru') }),
}));

afterEach(() => vi.useRealTimers());

async function mountSearch(
  respond?: (signal?: AbortSignal, path?: string) => Promise<unknown>,
  count = 1,
) {
  const descriptor = object([field()]);
  const searches: unknown[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      if (path === '/api/metadata/objects')
        return decoder.parse({
          objects: [
            ...Array.from({ length: count }, (_, index) => ({
              ...descriptor,
              key: index === 0 ? 'WorkItem' : `Object${index}`,
            })),
            { ...descriptor, key: 'Hidden', actions: { read: false } },
            { ...descriptor, key: 'User', persistence: 'system' },
          ],
          administrator: false,
          policyRevision: 1,
        });
      expect(path).toMatch(/^\/api\/records\/(WorkItem|Object\d+)\/query$/);
      searches.push(options?.body);
      if (respond) return decoder.parse(await respond(options?.signal, path));
      return decoder.parse({
        items: [
          {
            objectKey: 'WorkItem',
            id: '00000000-0000-4000-8000-000000000001',
            version: 1,
            createdBy: null,
            updatedBy: null,
            createdAt: '',
            updatedAt: '',
            deletedAt: null,
            values: { name: 'Result by field value' },
          },
        ],
        total: 1,
        policyRevision: 1,
      });
    },
  };
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { name: 'records', path: '/records/:objectKey', component: { render: () => null } },
      { path: '/', component: { render: () => null } },
      {
        path: '/records/:objectKey/:recordId',
        name: 'record-detail',
        component: { render: () => null },
      },
    ],
  });
  await router.push('/');
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = mount(GlobalSearch, {
    attachTo: document.body,
    props: {
      modelValue: true,
      'onUpdate:modelValue': (value: boolean) => {
        void wrapper.setProps({ modelValue: value });
      },
    },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: new MetadataApi(http),
        [recordsPort as symbol]: new RecordsApi(http),
        [menuPort as symbol]: [],
      },
      stubs: {
        UPopover: {
          props: ['open'],
          template:
            '<div><slot name="anchor" /><div v-if="open"><slot name="content" /></div></div>',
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
  await flushPromises();
  return {
    wrapper,
    router,
    searches,
    cleanup: () => {
      wrapper.unmount();
      cache.clear();
    },
  };
}

it.each(['click', 'keyboard'])('opens field matches by %s in a compact card', async (method) => {
  const { wrapper, router, searches, cleanup } = await mountSearch();
  await wrapper.get('input').setValue('needle');
  await vi.waitFor(() => expect(wrapper.text()).toContain('Result by field value'));
  expect(searches).toEqual([{ search: 'needle', limit: 5, offset: 0 }]);
  expect(wrapper.get('a').attributes('href')).toBe(
    '/records/WorkItem?record=00000000-0000-4000-8000-000000000001&openContext=search',
  );
  if (method === 'click') await wrapper.get('a').trigger('click');
  else {
    await wrapper.get('input').trigger('keydown', { key: 'ArrowUp' });
    expect(wrapper.get('a').attributes('aria-selected')).toBe('true');
    await wrapper.get('input').trigger('keydown', { key: 'ArrowDown' });
    expect(wrapper.get('a').attributes('aria-selected')).toBe('true');
    await wrapper.get('input').trigger('keydown', { key: 'Enter' });
  }
  await flushPromises();
  expect(router.currentRoute.value.fullPath).toBe(
    '/records/WorkItem?record=00000000-0000-4000-8000-000000000001&openContext=search',
  );
  expect(wrapper.find('input').exists()).toBe(false);
  expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
  cleanup();
});

it.each(['', 'needle'])(
  'closes the input and popup together after focus leaves (%s)',
  async (term) => {
    const { wrapper, cleanup } = await mountSearch();
    const input = wrapper.get('input');
    input.element.focus();
    await input.trigger('focus');
    if (term) {
      await input.setValue(term);
      await vi.waitFor(() => expect(wrapper.text()).toContain('Result by field value'));
    } else
      expect(wrapper.text()).toContain(
        '\u0412\u0432\u0435\u0434\u0438\u0442\u0435 \u043c\u0438\u043d\u0438\u043c\u0443\u043c \u0434\u0432\u0430 \u0441\u0438\u043c\u0432\u043e\u043b\u0430',
      );
    input.element.blur();
    await flushPromises();
    expect(wrapper.find('input').exists()).toBe(false);
    expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
    await wrapper.get('button').trigger('click');
    await flushPromises();
    expect(wrapper.find('input').exists()).toBe(true);
    expect(wrapper.text()).toContain(
      '\u0412\u0432\u0435\u0434\u0438\u0442\u0435 \u043c\u0438\u043d\u0438\u043c\u0443\u043c \u0434\u0432\u0430 \u0441\u0438\u043c\u0432\u043e\u043b\u0430',
    );
    expect(wrapper.text()).not.toContain('Result by field value');
    cleanup();
  },
);

it('does not open stale results while a new search is being debounced', async () => {
  const { wrapper, router, cleanup } = await mountSearch();
  await wrapper.get('input').setValue('needle');
  await vi.waitFor(() => expect(wrapper.text()).toContain('Result by field value'));
  await wrapper.get('input').setValue('different');
  await wrapper.get('input').trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(router.currentRoute.value.fullPath).toBe('/');
  expect(wrapper.find('a').exists()).toBe(false);
  cleanup();
});

it('debounces rapid input, cancels superseded work and ignores a late response', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending: { signal?: AbortSignal; finish(value: unknown): void }[] = [];
  const { wrapper, searches, cleanup } = await mountSearch(
    (signal) => new Promise((finish) => pending.push({ signal, finish })),
  );
  for (const value of ['ne', 'nee', 'needle']) await wrapper.get('input').setValue(value);
  await vi.advanceTimersByTimeAsync(249);
  expect(searches).toHaveLength(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(searches).toHaveLength(1);
  await wrapper.get('input').setValue('different');
  await vi.advanceTimersByTimeAsync(250);
  expect(pending[0]!.signal?.aborted).toBe(true);
  pending[1]!.finish({ items: [], total: 0, policyRevision: 1 });
  await flushPromises();
  pending[0]!.finish({ items: [], total: 0, policyRevision: 1 });
  await flushPromises();
  expect(searches).toEqual([
    { search: 'needle', limit: 5, offset: 0 },
    { search: 'different', limit: 5, offset: 0 },
  ]);
  await wrapper.get('input').setValue('unfinished');
  cleanup();
  await vi.advanceTimersByTimeAsync(250);
  expect(searches).toHaveLength(2);
});

it('bounds object requests, exposes early results and drops the unstarted queue on close', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const pending: { signal?: AbortSignal; finish(value: unknown): void }[] = [];
  const { wrapper, searches, cleanup } = await mountSearch(
    (signal) => new Promise((finish) => pending.push({ signal, finish })),
    12,
  );
  await wrapper.get('input').setValue('needle');
  await vi.advanceTimersByTimeAsync(250);
  expect(searches).toHaveLength(4);
  pending[1]!.finish({
    items: [
      {
        objectKey: 'Object1',
        id: '00000000-0000-4000-8000-000000000001',
        version: 1,
        createdBy: null,
        updatedBy: null,
        createdAt: '',
        updatedAt: '',
        deletedAt: null,
        values: { name: 'Early match' },
      },
    ],
    total: 1,
    policyRevision: 1,
  });
  await flushPromises();
  expect(wrapper.text()).toContain('Early match');
  expect(wrapper.get('[role="status"]').text()).toBe('Поиск…');
  expect(searches).toHaveLength(5);
  pending[2]!.finish({ items: [], total: 0, policyRevision: 1 });
  await flushPromises();
  expect(searches).toHaveLength(6);
  await wrapper.get('input').trigger('keydown', { key: 'Escape' });
  await flushPromises();
  expect(pending[0]!.signal?.aborted).toBe(true);
  for (const item of pending) item.finish({ items: [], total: 0, policyRevision: 1 });
  await flushPromises();
  expect(searches).toHaveLength(6);
  expect(wrapper.find('[role="listbox"]').exists()).toBe(false);
  cleanup();
});
