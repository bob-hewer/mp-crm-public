// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import { useConfigurationDraft } from '@platform/configuration/application/use-configuration-draft';
import { configurationPort } from '@platform/configuration/ports';
import { RequestEpoch } from '@core/http/request-epoch';
import { initialAppearance } from '@core/preferences/contracts';
import { ApiError } from '@core/http/errors';
import { bundle } from './fixtures';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('en') }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  vi.useRealTimers();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function setup() {
  vi.useFakeTimers();
  const epoch = new RequestEpoch();
  const state = new ConfigurationDraftState(epoch);
  const response = deferred<{ revision: string; bundle: ConfigurationBundle }>();
  let source = structuredClone(bundle);
  let revision = 'r1';
  const api = {
    export: vi.fn(async () => ({ revision, bundle: structuredClone(source) })),
    editor: vi.fn(async () => ({})),
    plan: vi.fn(async () => ({ baseRevision: revision, sourceDigest: 'digest' })),
    saveResources: vi.fn(
      async (
        next: ConfigurationBundle,
        _revision?: string,
        _before?: ConfigurationBundle,
        _fields?: unknown,
      ) => {
        source = structuredClone(next);
        revision = `r${Number(revision.slice(1)) + 1}`;
        return { revision };
      },
    ),
    lifecycle: vi.fn(async () => {
      const result = await response.promise;
      source = structuredClone(result.bundle);
      revision = result.revision;
      return result;
    }),
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  let draft!: ReturnType<typeof useConfigurationDraft>;
  const view = mount(
    defineComponent({
      setup() {
        draft = useConfigurationDraft();
        return () => h('div');
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [configurationPort as symbol]: { api, draft: state } },
      },
    },
  );
  cleanups.push(() => {
    view.unmount();
    state.reset();
    cache.clear();
  });
  await flushPromises();
  const change = () => {
    const next = state.session.value!.bundle;
    next.entities[0]!.fields['other'] = { type: 'short_text', label: 'new input' };
    draft.change(next);
  };
  return { draft, state, epoch, api, response, change, cache };
}
const target = { objectKey: 'WorkItem', kind: 'field' as const, key: 'name' };

it('refreshes only navigation after a menu-only layout session', async () => {
  const { draft, state, cache, api } = await setup();
  await draft.beginLayoutEditing();
  const invalidate = vi.spyOn(cache, 'invalidateQueries');
  const next = state.session.value!.bundle;
  next.navigation = [];
  draft.change(next);
  expect(await draft.saveLayoutEditing()).toBe(true);
  expect(invalidate.mock.calls).toEqual([[{ queryKey: ['navigation'] }]]);
  expect(api.export).toHaveBeenCalledTimes(1);
});

it('keeps a rejected field candidate out of the shared layout draft and save error', async () => {
  const { draft, state, api, change } = await setup();
  expect(await draft.beginLayoutEditing()).toBe(true);
  change();
  const rejected = new ApiError(422, 'CONFIGURATION_INVALID', 'Invalid formula');
  api.saveResources.mockRejectedValueOnce(rejected);
  const save = () => draft.saveField('WorkItem', 'total', { type: 'decimal' }, 'Total', 'en');

  await expect(save()).rejects.toBe(rejected);
  expect(api.saveResources).toHaveBeenCalledTimes(1);
  expect(state.session.value!.bundle.entities[0]!.fields.total).toBeUndefined();
  expect(state.session.value!.bundle.entities[0]!.fields.other).toBeDefined();
  expect(draft.saveError.value).toBe('');

  await expect(save()).resolves.toBeUndefined();
  const published = api.saveResources.mock.calls.at(-1)![0];
  expect(published.entities[0]!.fields).toHaveProperty('total');
  expect(published.entities[0]!.fields).not.toHaveProperty('other');
  expect(state.session.value!.bundle.entities[0]!.fields.other).toBeDefined();
  expect(draft.cancelLayoutEditing()).toBe(true);
  expect(state.session.value!.bundle.entities[0]!.fields).toHaveProperty('total');
  expect(state.session.value!.bundle.entities[0]!.fields).not.toHaveProperty('other');
});

it('keeps a rejected unique set out of the draft until a retry is confirmed', async () => {
  const { draft, state, api, change } = await setup();
  const entity = state.session.value!.bundle.entities[0]!;
  const candidate = {
    ...entity,
    indexes: [{ key: 'nameStatus', fields: ['name', 'status'], unique: true }],
  };
  change();
  const rejected = new ApiError(422, 'CONFIGURATION_INVALID', 'Duplicate values');
  api.saveResources.mockRejectedValueOnce(rejected);

  await expect(draft.saveIndexes(entity, candidate)).rejects.toBe(rejected);
  expect(state.session.value!.bundle.entities[0]!.indexes).toEqual(entity.indexes);
  expect(draft.saveError.value).toBe('');
  await draft.saveIndexes(entity, candidate);
  expect(state.session.value!.bundle.entities[0]!.indexes).toEqual(candidate.indexes);
  expect(state.session.value!.bundle.entities[0]!.fields.other).toBeDefined();
  expect(api.saveResources.mock.calls.at(-1)![0].entities[0]!.fields.other).toBeUndefined();
});

it.each(['archive', 'restore'] as const)(
  'preserves input during %s and serializes autosave',
  async (operation) => {
    const test = await setup();
    const pending = test.draft.lifecycle(target, operation);
    await flushPromises();
    test.change();
    await vi.advanceTimersByTimeAsync(250);
    expect(test.api.saveResources).not.toHaveBeenCalled();
    expect(test.api.plan).not.toHaveBeenCalled();
    const remote = structuredClone(bundle);
    remote.entities[0]!.fields.name!.archived = operation === 'archive';
    test.response.resolve({ revision: 'r2', bundle: remote });
    expect(await pending).toBe(true);
    expect(test.state.session.value!.bundle.entities[0]!.fields).toMatchObject({
      name: { archived: operation === 'archive' },
      other: { label: 'new input' },
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(test.api.saveResources).toHaveBeenCalledTimes(1);
    expect(test.api.saveResources.mock.calls[0]![0].entities[0]!.fields.name!.archived).toBe(
      operation === 'archive',
    );
    expect(test.state.session.value!.dirty).toBe(false);
  },
);

it('does not silently restore a deleted branch edited during lifecycle', async () => {
  const test = await setup();
  const pending = test.draft.lifecycle(target, 'soft');
  await flushPromises();
  const edited = test.state.session.value!.bundle;
  edited.entities[0]!.fields.name!.required = true;
  test.draft.change(edited);
  const remote = structuredClone(bundle);
  delete remote.entities[0]!.fields.name;
  test.response.resolve({ revision: 'r2', bundle: remote });
  expect(await pending).toBe(true);
  expect(test.state.conflicts.value).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(300);
  expect(test.api.saveResources).not.toHaveBeenCalled();
  await test.draft.resolveConflict(test.state.conflicts.value[0]!, 'remote');
  expect(test.state.session.value!.bundle.entities[0]!.fields.name).toBeUndefined();
});

it.each([0, 409, 500])(
  'keeps later input after failure (%s) and rebases before the next save',
  async (status) => {
    const test = await setup();
    const pending = test.draft.lifecycle(target, 'archive');
    await flushPromises();
    test.change();
    test.response.reject(new ApiError(status, 'FAILURE', 'Failed'));
    expect(await pending).toBe(false);
    expect(test.state.session.value!.bundle.entities[0]!.fields.other).toBeDefined();
    await vi.advanceTimersByTimeAsync(300);
    expect(test.api.saveResources).not.toHaveBeenCalled();
    const calls = test.api.export.mock.calls.length;
    expect(await test.draft.save()).toBe(true);
    expect(test.api.export.mock.calls.length).toBeGreaterThan(calls);
  },
);

it('fences simultaneous lifecycle requests and late results after actor change', async () => {
  const test = await setup();
  const first = test.draft.lifecycle(target, 'archive');
  const second = test.draft.lifecycle(target, 'restore');
  await flushPromises();
  expect(await second).toBe(false);
  expect(test.api.lifecycle).toHaveBeenCalledTimes(1);
  test.epoch.advance();
  test.response.resolve({ revision: 'r2', bundle: structuredClone(bundle) });
  expect(await first).toBe(false);
  expect(test.state.session.value).toBeUndefined();
  await vi.advanceTimersByTimeAsync(300);
  expect(test.api.saveResources).not.toHaveBeenCalled();
});

it('keeps edits made during preflush and does not let its trailing save overtake lifecycle', async () => {
  const test = await setup();
  test.change();
  const publishing = deferred<void>();
  const publish = test.api.saveResources.getMockImplementation()!;
  test.api.saveResources.mockImplementationOnce(async (next) => {
    await publishing.promise;
    return publish(next);
  });
  const pending = test.draft.lifecycle(target, 'archive');
  await flushPromises();
  const newer = test.state.session.value!.bundle;
  newer.entities[0]!.fields.other!.label = 'later input';
  test.draft.change(newer);
  publishing.resolve();
  await flushPromises();
  await vi.advanceTimersByTimeAsync(300);
  expect(test.api.saveResources).toHaveBeenCalledTimes(1);
  const remote = structuredClone(bundle);
  remote.entities[0]!.fields.other = { type: 'short_text', label: 'new input' };
  remote.entities[0]!.fields.name!.archived = true;
  test.response.resolve({ revision: 'r3', bundle: remote });
  expect(await pending).toBe(true);
  expect(test.state.session.value!.bundle.entities[0]!.fields.other!.label).toBe('later input');
  expect(test.state.session.value!.bundle.entities[0]!.fields.name!.archived).toBe(true);
});

it('retains a committed archive when its response was lost before the next save', async () => {
  const test = await setup();
  const pending = test.draft.lifecycle(target, 'archive');
  await flushPromises();
  test.change();
  test.response.reject(new ApiError(0, 'NETWORK_ERROR', 'Unknown outcome'));
  expect(await pending).toBe(false);
  const remote = structuredClone(bundle);
  remote.entities[0]!.fields.name!.archived = true;
  test.api.export.mockResolvedValue({ revision: 'r2', bundle: remote });
  test.api.plan.mockResolvedValue({ baseRevision: 'r2', sourceDigest: 'digest' });
  expect(await test.draft.save()).toBe(true);
  expect(test.api.saveResources.mock.calls[0]![0].entities[0]!.fields).toMatchObject({
    name: { archived: true },
    other: { label: 'new input' },
  });
});

it('publishes staged layouts, menu and multiple field additions in one operation', async () => {
  const { draft, state, api } = await setup();
  expect(await draft.beginLayoutEditing()).toBe(true);
  for (const key of ['one', 'two']) {
    const candidate = state.session.value!.bundle;
    candidate.entities[0]!.fields[key] = { type: 'short_text' };
    expect(
      await draft.save(candidate, 'r1', { restoreOnFailure: true, layoutField: ['WorkItem', key] }),
    ).toBe(true);
  }
  const next = state.session.value!.bundle;
  next.navigation = [];
  next.layouts.push({
    entity: 'WorkItem',
    kind: 'kanban',
    formatVersion: 3,
    fields: ['one', 'two'],
  });
  draft.change(next);
  await vi.advanceTimersByTimeAsync(400);
  expect(api.plan).not.toHaveBeenCalled();
  expect(api.saveResources).not.toHaveBeenCalled();
  expect(await draft.saveLayoutEditing()).toBe(true);
  expect(api.plan).not.toHaveBeenCalled();
  expect(api.saveResources).toHaveBeenCalledTimes(1);
  expect(api.saveResources).toHaveBeenCalledWith(next, 'r1', expect.any(Object), [
    ['WorkItem', 'one'],
    ['WorkItem', 'two'],
  ]);
  expect(state.layoutEditing.value).toBe(false);
});

it('keeps a failed layout session open and restores the published source on cancel', async () => {
  const { draft, state, api, change } = await setup();
  await draft.beginLayoutEditing();
  change();
  api.saveResources.mockRejectedValueOnce(new Error('Invalid layout'));
  expect(await draft.saveLayoutEditing()).toBe(false);
  expect(state.layoutEditing.value).toBe(true);
  expect(state.session.value?.dirty).toBe(true);
  expect(draft.cancelLayoutEditing()).toBe(true);
  expect(state.session.value?.bundle).toEqual(bundle);
  expect(api.saveResources).toHaveBeenCalledTimes(1);
});

it('retains the personal layout on partial failure and retries only the unfinished publication', async () => {
  const { draft, state, api } = await setup();
  await draft.beginLayoutEditing();
  const next = state.session.value!.bundle;
  next.entities[0]!.fields.name!.hidden = true;
  await draft.save(next, 'r1', { layoutField: ['WorkItem', 'name'] });
  const first = deferred<void>();
  const saveDashboard = vi
    .fn()
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValue(undefined);
  state.dashboard.begin(initialAppearance, { saveDashboard });
  state.dashboard.document.value!.tabs[0]!.title = 'Моя главная';
  const saving = draft.saveLayoutEditing();
  await flushPromises();
  expect(api.saveResources).toHaveBeenCalledWith(next, 'r1', expect.any(Object), [
    ['WorkItem', 'name'],
  ]);
  expect(draft.cancelLayoutEditing()).toBe(false);
  expect(await draft.saveLayoutEditing()).toBe(false);
  first.reject(new Error('offline'));
  expect(await saving).toBe(false);
  expect(state.configurationPublished.value).toBe(true);
  expect(state.dashboard.dirty.value).toBe(true);
  expect(state.layoutEditing.value).toBe(true);
  expect(await draft.saveLayoutEditing()).toBe(true);
  expect(saveDashboard).toHaveBeenCalledTimes(2);
  expect(api.saveResources).toHaveBeenCalledTimes(1);
  expect(state.dashboard.document.value).toBeUndefined();
});

it('keeps the personal layout local after a schema failure and discards both edits on cancel', async () => {
  const { draft, state, api, change } = await setup();
  await draft.beginLayoutEditing();
  change();
  const saveDashboard = vi.fn();
  state.dashboard.begin(initialAppearance, { saveDashboard });
  state.dashboard.document.value!.tabs[0]!.title = 'Личный черновик';
  api.saveResources.mockRejectedValueOnce(new Error('invalid'));
  expect(await draft.saveLayoutEditing()).toBe(false);
  expect(saveDashboard).not.toHaveBeenCalled();
  expect(draft.cancelLayoutEditing()).toBe(true);
  expect(state.dashboard.document.value).toBeUndefined();
  expect(state.session.value?.dirty).toBe(false);
});
