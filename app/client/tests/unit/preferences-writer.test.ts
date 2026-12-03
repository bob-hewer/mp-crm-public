import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/vue-query';
import { latestPreferencesSnapshot, PreferencesWriter } from '@core/preferences/preferences-writer';
import { initialAppearance, type Preferences } from '@core/preferences/contracts';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { ApiError } from '@core/http/errors';
import { initialDashboard } from '@core/analytics/dashboard-contracts';
afterEach(() => vi.useRealTimers());
function setup() {
  const cache = new QueryClient();
  cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
  let stored = { version: 1, values: { ...initialAppearance } };
  cache.setQueryData(['preferences'], stored);
  const request = vi.fn(async (_path, decoder, options) => {
    if (options?.method === 'PUT') {
      const body = options.body as { expectedVersion: number; values: Preferences };
      if (body.expectedVersion !== stored.version) throw new ApiError(409, 'CONFLICT', 'Conflict');
      stored = { version: stored.version + 1, values: body.values };
    }
    return decoder.parse(stored);
  });
  const api = new PreferencesApi({ request });
  const writer = new PreferencesWriter(cache, api);
  return {
    cache,
    writer,
    request,
    external: (values: Partial<Preferences>) => {
      stored = { version: stored.version + 1, values: { ...stored.values, ...values } };
    },
    stored: () => stored,
  };
}
it('coalesces three writers and keeps the debounce outside a route lifecycle', async () => {
  vi.useFakeTimers();
  const s = setup();
  s.writer.patch({ theme: 'dark' });
  s.writer.patch({ language: 'en' });
  s.writer.patch({ records: { Task: { rowHeight: 'large' } } });
  await vi.advanceTimersByTimeAsync(180);
  expect(s.request).toHaveBeenCalledOnce();
  expect(s.stored().values).toMatchObject({
    theme: 'dark',
    language: 'en',
    records: { Task: { rowHeight: 'large' } },
  });
  s.writer.patch({ theme: 'light' });
  await s.writer.flush();
  expect(s.stored().values.theme).toBe('light');
  s.cache.clear();
});

it('publishes a personal dashboard against current preferences and keeps failed drafts outside autosave', async () => {
  const s = setup();
  const dashboard = initialDashboard();
  s.external({ theme: 'dark' });
  await s.writer.saveDashboard(dashboard, undefined);
  expect(s.stored().values).toMatchObject({ theme: 'dark', dashboard });
  const changed = initialDashboard();
  changed.tabs[0]!.title = 'Remote';
  s.external({ dashboard: changed });
  await expect(s.writer.saveDashboard(dashboard, undefined)).rejects.toThrow('Главная');
  expect(s.writer.dirty.value).toBe(false);
  await s.writer.flush();
  expect(s.stored().values.dashboard).toEqual(changed);
  s.cache.clear();
});
it('rebases unrelated remote edits and requires a choice for the same field', async () => {
  const s = setup();
  s.writer.patch({ language: 'en' });
  s.external({ theme: 'dark' });
  expect(await s.writer.flush()).toBe(true);
  expect(s.stored().values).toMatchObject({ theme: 'dark', language: 'en' });
  s.writer.patch({ theme: 'system' });
  s.external({ theme: 'light' });
  expect(await s.writer.flush()).toBe(false);
  expect(s.writer.conflicts.value).toEqual([{ path: 'theme', local: 'system', remote: 'light' }]);
  s.writer.resolve('theme', 'local');
  await s.writer.flush();
  expect(s.stored().values.theme).toBe('system');
  s.cache.clear();
});
it('does not replay pending changes after a session boundary', async () => {
  vi.useFakeTimers();
  const s = setup();
  s.writer.patch({ theme: 'dark' });
  s.cache.clear();
  s.cache.setQueryData(['session'], { authenticated: true, user: { id: 'other' } });
  await vi.advanceTimersByTimeAsync(500);
  expect(s.request).not.toHaveBeenCalled();
  expect(s.writer.pending.value).toEqual([]);
  s.cache.clear();
});

it('discards a late save result after logout and permits another actor to save', async () => {
  const s = setup();
  let finish!: (value: unknown) => void;
  s.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  s.writer.patch({ theme: 'dark' });
  const saving = s.writer.flush();
  s.cache.clear();
  s.cache.setQueryData(['session'], { authenticated: true, user: { id: 'other' } });
  s.cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
  finish({ version: 2, values: { ...initialAppearance, theme: 'dark' } });
  expect(await saving).toBe(false);
  expect(s.cache.getQueryData(['preferences'])).toMatchObject({ values: { theme: 'system' } });
  s.writer.patch({ language: 'en' });
  expect(await s.writer.flush()).toBe(true);
  expect(s.stored().values.language).toBe('en');
  s.cache.clear();
});

it('acknowledges a late PUT without replacing a newer live snapshot', async () => {
  const s = setup();
  let finish!: (value: unknown) => void;
  s.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  s.writer.patch({ theme: 'dark' });
  const saving = s.writer.flush();
  const newer = { version: 3, values: { ...initialAppearance, theme: 'light', language: 'en' } };
  s.cache.setQueryData(['preferences'], newer);
  finish({ version: 2, values: { ...initialAppearance, theme: 'dark' } });
  expect(await saving).toBe(true);
  expect(s.cache.getQueryData(['preferences'])).toEqual(newer);
  expect(s.writer.pending.value).toEqual([]);
  s.cache.clear();
});

it('keeps newer edits pending and checks conflicts against the newest snapshot', async () => {
  const s = setup();
  let finish!: (value: unknown) => void;
  s.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  s.writer.patch({ theme: 'dark' });
  const saving = s.writer.flush();
  s.writer.patch({ theme: 'system' });
  const newer = { version: 3, values: { ...initialAppearance, theme: 'light' } };
  s.cache.setQueryData(['preferences'], newer);
  finish({ version: 2, values: { ...initialAppearance, theme: 'dark' } });
  expect(await saving).toBe(false);
  expect(s.cache.getQueryData(['preferences'])).toEqual(newer);
  expect(s.writer.pending.value).toMatchObject([{ value: 'system', base: 'dark' }]);
  expect(s.writer.conflicts.value).toEqual([{ path: 'theme', local: 'system', remote: 'light' }]);
  expect(s.request).toHaveBeenCalledOnce();
  s.cache.clear();
});

it('rejects an older GET completing after a newer PUT', async () => {
  const s = setup();
  let finish!: (value: { version: number; values: Preferences }) => void;
  const fetching = s.cache.fetchQuery({
    queryKey: ['preferences'],
    queryFn: () =>
      new Promise<{ version: number; values: Preferences }>((resolve) => {
        finish = resolve;
      }),
    structuralSharing: latestPreferencesSnapshot,
  });
  s.writer.patch({ theme: 'dark' });
  expect(await s.writer.flush()).toBe(true);
  finish({ version: 1, values: initialAppearance });
  await fetching;
  expect(s.cache.getQueryData(['preferences'])).toEqual(s.stored());
  expect(s.stored().version).toBe(2);
  s.writer.patch({ language: 'en' });
  expect(await s.writer.flush()).toBe(true);
  expect(s.stored().version).toBe(3);
  expect(s.stored().values).toMatchObject({ theme: 'dark', language: 'en' });
  s.cache.clear();
});

it('retries a failed save against the newest snapshot when recovery GET is delayed', async () => {
  const s = setup();
  s.request.mockRejectedValueOnce(new ApiError(503, 'UNAVAILABLE', 'Unavailable'));
  s.writer.patch({ theme: 'dark' });
  expect(await s.writer.flush()).toBe(false);
  let finish!: (value: unknown) => void;
  s.request.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const retrying = s.writer.retry();
  await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
  s.external({ language: 'en' });
  const older = s.stored();
  s.external({ density: 'compact' });
  s.cache.setQueryData(['preferences'], s.stored());
  finish(older);
  expect(await retrying).toBe(true);
  expect(s.stored().version).toBe(4);
  expect(s.stored().values).toMatchObject({
    theme: 'dark',
    language: 'en',
    density: 'compact',
  });
  expect(s.writer.pending.value).toEqual([]);
  s.cache.clear();
});

it('persists independent related-table settings without replacing other view preferences', async () => {
  const s = setup();
  s.writer.patch({
    records: { WorkItem: { columns: ['name'], widths: { name: 280 } } },
  });
  s.writer.patch({
    records: {
      Parent: {
        relatedTables: {
          'view-items:WorkItem': { columns: ['status'] },
        },
      },
    },
  });
  s.writer.patch({
    records: {
      Parent: {
        relatedTables: {
          'view-items:WorkItem': { columnOrder: ['status', 'name'] },
          'view-other:WorkItem': { columns: ['name'] },
        },
      },
    },
  });
  s.writer.patch({
    records: {
      Parent: {
        relatedTables: {
          'view-items:WorkItem': { widths: { status: 240 } },
        },
      },
    },
  });
  expect(await s.writer.flush()).toBe(true);
  expect(s.stored().values.records).toEqual({
    WorkItem: { columns: ['name'], widths: { name: 280 } },
    Parent: {
      relatedTables: {
        'view-items:WorkItem': {
          columns: ['status'],
          columnOrder: ['status', 'name'],
          widths: { status: 240 },
        },
        'view-other:WorkItem': { columns: ['name'] },
      },
    },
  });
  s.cache.clear();
});
