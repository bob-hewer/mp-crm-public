// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref, type Plugin } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { useRecordPreferences } from '@core/preferences/use-record-preferences';
import { initialAppearance, type Preferences } from '@core/preferences/contracts';
import { preferencesPort } from '@core/runtime/ports';
import PreferencesPage from '@platform/identity/views/PreferencesPage.vue';
import PreferencesSaveStatus from '@core/preferences/PreferencesSaveStatus.vue';
import { preferencesWriter } from '@core/preferences/preferences-writer';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { ApiError } from '@core/http/errors';
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('ru') }),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ authenticated: ref(true), user: ref({ id: 'actor' }) }),
}));
afterEach(() => vi.useRealTimers());

it('saves appearance after its page is disposed before the debounce expires', async () => {
  vi.useFakeTimers();
  const cache = new QueryClient();
  cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
  const snapshot = { version: 1, values: initialAppearance };
  cache.setQueryData(['preferences'], snapshot);
  const api = {
    get: vi.fn(async () => snapshot),
    save: vi.fn(async (_version: number, values: Preferences) => ({ version: 2, values })),
  };
  const page = mount(PreferencesPage, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [preferencesPort as symbol]: api },
      stubs: {
        NotificationPreferences: true,
        PageHeader: true,
        USelect: true,
        ColorPicker: true,
        ErrorState: true,
      },
    },
  });
  await page.get('[role="radio"][id$=":dark"]').trigger('click');
  page.unmount();
  expect(api.save).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(180);
  expect(api.save).toHaveBeenCalledWith(1, { ...initialAppearance, theme: 'dark' });
  cache.clear();
});

it('offers an explicit saved-value choice for a concurrent edit and preserves it', async () => {
  const cache = new QueryClient();
  cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
  cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
  const api = new PreferencesApi({
    async request(_path, decoder, options) {
      if (options?.method === 'PUT') throw new ApiError(409, 'CONFLICT', 'Conflict');
      return decoder.parse({ version: 2, values: { ...initialAppearance, theme: 'light' } });
    },
  });
  const status = mount(PreferencesSaveStatus, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: { [preferencesPort as symbol]: api },
      stubs: {
        UModal: { props: ['open'], template: '<div v-if="open"><slot name="body" /></div>' },
        UButton: { template: '<button><slot /></button>' },
      },
    },
  });
  const writer = preferencesWriter(cache, api);
  writer.patch({ theme: 'dark' });
  await writer.flush();
  await flushPromises();
  expect(status.text()).toContain('preferencesKeepMine');
  await status
    .findAll('button')
    .find((button) => button.text() === 'preferencesUseSaved')!
    .trigger('click');
  await flushPromises();
  expect(writer.pending.value).toEqual([]);
  expect(
    writer.values(cache.getQueryData<{ values: Preferences }>(['preferences'])!.values).theme,
  ).toBe('light');
  status.unmount();
  cache.clear();
});

it('reuses loaded preferences across newly mounted consumers until explicit invalidation', async () => {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const api = {
    get: vi.fn(async () => ({ version: 1, values: initialAppearance })),
    save: vi.fn(),
  };
  const probe = defineComponent({
    setup() {
      useRecordPreferences('WorkItem');
      return () => h('div');
    },
  });
  const options = {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }] satisfies [Plugin, object]],
      provide: { [preferencesPort as symbol]: api },
    },
  };
  const first = mount(probe, options);
  await flushPromises();
  const second = mount(probe, options);
  await flushPromises();
  expect(api.get).toHaveBeenCalledOnce();
  await cache.invalidateQueries({ queryKey: ['preferences'] });
  expect(api.get).toHaveBeenCalledTimes(2);
  first.unmount();
  second.unmount();
  cache.clear();
});

it('keeps edits visible during saving, coalesces changes and hydrates another workspace from the server', async () => {
  vi.useFakeTimers();
  let resolve!: (snapshot: { version: number; values: Preferences }) => void;
  let stored = {
    version: 4,
    values: {
      ...initialAppearance,
      records: { WorkItem: { widths: { name: 280 } } },
    } as Preferences,
  };
  const save = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    )
    .mockImplementation(
      async (_version: number, values: Preferences) =>
        (stored = { version: stored.version + 1, values }),
    );
  const api = { get: vi.fn(async () => stored), save };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
  let prefs!: ReturnType<typeof useRecordPreferences>;
  const wrapper = mount(
    defineComponent({
      setup() {
        prefs = useRecordPreferences('WorkItem');
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [preferencesPort as symbol]: api },
      },
    },
  );
  await flushPromises();
  prefs.patch({ columnOrder: ['name', 'status'] });
  prefs.patch({ sort: { field: 'status', direction: 'desc' } });
  await vi.advanceTimersByTimeAsync(180);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0]?.[0]).toBe(4);
  expect(prefs.values.value.columnOrder).toEqual(['name', 'status']);
  prefs.patch({ rowHeight: 'large' });
  stored = { version: 5, values: save.mock.calls[0]?.[1] as Preferences };
  resolve(stored);
  await flushPromises();
  await vi.advanceTimersByTimeAsync(180);
  expect(save).toHaveBeenCalledTimes(2);
  expect(stored.values.records?.['WorkItem']).toMatchObject({
    rowHeight: 'large',
    widths: { name: 280 },
    sort: { direction: 'desc' },
  });
  wrapper.unmount();
  cache.clear();
  const otherCache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const second = mount(
    defineComponent({
      setup() {
        prefs = useRecordPreferences('WorkItem');
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: otherCache }]],
        provide: { [preferencesPort as symbol]: api },
      },
    },
  );
  await flushPromises();
  expect(prefs.values.value.rowHeight).toBe('large');
  expect(prefs.values.value.columnOrder).toEqual(['name', 'status']);
  second.unmount();
  otherCache.clear();
});
