// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ConfigurationTransferMenu from '@platform/configuration/views/ConfigurationTransferMenu.vue';
import ConfigurationSaveStatus from '@platform/configuration/views/ConfigurationSaveStatus.vue';
import JsonEditor from '@core/ui/JsonEditor.vue';
import { ConfigurationApi } from '@platform/configuration/application/configuration-api';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import {
  bundleSchema,
  type ConfigurationBundle,
} from '@platform/configuration/application/contracts';
import { configurationPort } from '@platform/configuration/ports';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { useConfigurationDraft } from '@platform/configuration/application/use-configuration-draft';
import { RequestEpoch } from '@core/http/request-epoch';

const notice = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: notice }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('ru') }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    emits: ['update:open'],
    template: '<div v-if="open" role="dialog"><slot name="body" /><slot name="footer" /></div>',
  },
}));
const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) close();
  await flushPromises();
  notice.mockClear();
  vi.restoreAllMocks();
});
function portable(): ConfigurationBundle {
  const pipeline = newPipeline(1);
  pipeline.isDefault = true;
  pipeline.stages[1]!.effects = [{ kind: 'now', field: 'closedAt' }];
  return bundleSchema.parse({
    formatVersion: 3,
    entities: [],
    layouts: [],
    navigation: null,
    translations: {},
    catalogs: [
      {
        id: crypto.randomUUID(),
        key: 'project_states',
        label: 'Stages',
        active: true,
        owner: { kind: 'pipeline', objectKey: 'Project', statusField: 'status' },
        items: pipeline.stages.map((stage) => ({
          id: crypto.randomUUID(),
          key: stage.key,
          label: stage.label,
          order: stage.order,
          color: stage.color,
          active: true,
        })),
      },
    ],
    pipelines: [
      {
        objectKey: 'Project',
        configuration: {
          statusField: 'status',
          pipelineField: 'pipeline',
          enteredAtField: 'stageEnteredAt',
          durationField: 'stageDuration',
          pipelines: [pipeline],
        },
      },
    ],
  });
}
function deferred<T>() {
  let reject!: (error: unknown) => void;
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
async function setup(
  options: { source?: ConfigurationBundle; publish?: () => Promise<void> } = {},
) {
  let source = options.source ?? portable();
  let revision = 'r1';
  const baseline = structuredClone(source);
  const epoch = new RequestEpoch();
  const state = new ConfigurationDraftState(epoch);
  const requests: { path: string; body?: unknown }[] = [];
  const http: IHttpClient = {
    async request(path, decoder, request) {
      requests.push({ path, body: request?.body });
      if (path.endsWith('/export')) return decoder.parse({ revision, bundle: source });
      if (path.endsWith('/editor'))
        return decoder.parse({
          formatVersion: 1,
          types: [],
          derivedTypes: [],
          envelopeFields: {},
          fieldSettingsPolicy: {},
          relationKinds: [],
          editability: [],
          layouts: [],
          publication: {},
        });
      if (path.endsWith('/plan'))
        return decoder.parse({
          baseRevision: revision,
          sourceDigest: 'digest',
          plan: {},
          applied: false,
        });
      if (path.endsWith('/resources')) {
        const { expectedRevision, changes } = request!.body as {
          expectedRevision: string;
          changes: Record<string, unknown>;
        };
        if (expectedRevision !== revision) throw new ApiError(409, 'conflict', 'Changed elsewhere');
        await options.publish?.();
        source = bundleSchema.parse({
          ...source,
          catalogs: source.catalogs?.map(
            (catalog) => changes[`catalogs/${catalog.key}.json`] ?? catalog,
          ),
        });
        revision = `r${Number(revision.slice(1)) + 1}`;
        return decoder.parse({ revision, sourceDigest: 'digest', changed: true, applied: true });
      }
      if (path.endsWith('/publish')) {
        await options.publish?.();
        source = structuredClone((request!.body as { bundle: ConfigurationBundle }).bundle);
        revision = `r${Number(revision.slice(1)) + 1}`;
        return decoder.parse({ revision, sourceDigest: 'digest', changed: true, applied: true });
      }
      throw new Error(`Unexpected request ${path}`);
    },
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  let draft!: ReturnType<typeof useConfigurationDraft>;
  const Host = defineComponent({
    setup() {
      draft = useConfigurationDraft();
      return () => h('div', [h(ConfigurationTransferMenu), h(ConfigurationSaveStatus)]);
    },
  });
  const view = mount(Host, {
    attachTo: document.body,
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: { [configurationPort as symbol]: { api: new ConfigurationApi(http), draft: state } },
    },
  });
  cleanup.push(() => {
    state.reset();
    router.options.history.destroy();
    cache.clear();
  });
  cleanup.push(() => view.unmount());
  await vi.waitFor(() => expect(state.session.value?.bundle).toEqual(baseline));
  async function menu(label: 'import' | 'export') {
    const trigger = view.get<HTMLButtonElement>('button[aria-haspopup="menu"]').element;
    trigger.click();
    const item = () =>
      Array.from(
        document
          .getElementById(trigger.getAttribute('aria-controls') ?? '')
          ?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [],
      ).find((item) => item.textContent?.trim() === label);
    await expect.poll(item).toBeDefined();
    item()!.click();
    await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false');
    await flushPromises();
  }
  const button = (label: string) => view.findAll('button').find((item) => item.text() === label)!;
  const writes = () =>
    requests.filter(
      (request) =>
        request.path.endsWith('/resources') ||
        request.path.endsWith('/plan') ||
        request.path.endsWith('/publish'),
    );
  return {
    view,
    draft,
    state,
    epoch,
    cache,
    baseline,
    requests,
    menu,
    button,
    writes,
    setPublished: (next: ConfigurationBundle) => {
      source = next;
      revision = 'r2';
    },
  };
}

it('Retry rebases independent local edits onto the authoritative revision before publishing', async () => {
  const s = await setup();
  const local = structuredClone(s.baseline);
  local.catalogs![0]!.label = 'Local';
  const remote = structuredClone(s.baseline);
  remote.translations['en'] = { common: { remote: 'Published' }, entities: {} };
  s.setPublished(remote);
  expect(await s.draft.save(local)).toBe(false);
  expect(await s.draft.save()).toBe(true);
  expect(s.state.session.value!.bundle.catalogs![0]!.label).toBe('Local');
  expect(s.state.session.value!.bundle.translations).toEqual(remote.translations);
  expect(s.state.session.value!.revision).toBe('r3');
});

it.each(['local', 'remote'] as const)(
  'keeps overlapping edits blocked until explicit %s resolution',
  async (side) => {
    const s = await setup();
    const local = structuredClone(s.baseline);
    local.catalogs![0]!.label = 'Local';
    const remote = structuredClone(s.baseline);
    remote.catalogs![0]!.label = 'Remote';
    s.setPublished(remote);
    s.state.change(local);
    expect(await s.draft.reload()).toBe(false);
    expect(s.draft.conflicts.value).toHaveLength(1);
    expect(s.state.session.value!.bundle.catalogs![0]!.label).toBe('Local');
    expect(await s.draft.save()).toBe(false);
    expect(s.writes()).toHaveLength(0);
    await flushPromises();
    await s
      .button(side === 'local' ? 'keepLocalConfiguration' : 'usePublishedConfiguration')
      .trigger('click');
    await flushPromises();
    expect(s.draft.conflicts.value).toHaveLength(0);
    expect(s.state.session.value!.bundle.catalogs![0]!.label).toBe(
      side === 'local' ? 'Local' : 'Remote',
    );
    expect(s.state.session.value!.dirty).toBe(false);
  },
);

it('shares configuration observers between the page and transfer menu', async () => {
  const s = await setup();
  expect(
    s.cache
      .getQueryCache()
      .find({ queryKey: ['configuration', 'export'] })!
      .getObserversCount(),
  ).toBe(1);
  expect(
    s.cache
      .getQueryCache()
      .find({ queryKey: ['configuration', 'editor'] })!
      .getObserversCount(),
  ).toBe(1);
  const session = s.state.session.value;
  s.state.synchronize('r1', s.baseline);
  expect(s.state.session.value).toBe(session);
});

it('clears dirty configuration and scheduled autosave at an account boundary', async () => {
  const s = await setup();
  const edited = structuredClone(s.baseline);
  edited.catalogs![0]!.label = 'Private draft';
  s.draft.change(edited);
  s.epoch.advance();
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(s.state.session.value).toBeUndefined();
  expect(s.writes()).toHaveLength(0);
  expect(s.draft.saveStatus.value).toBe('idle');
});

it('fences a late publication from replacing the next account draft or cache', async () => {
  const pending = deferred<void>();
  const s = await setup({ publish: () => pending.promise });
  const edited = structuredClone(s.baseline);
  edited.catalogs![0]!.label = 'Old account';
  const save = s.draft.save(edited);
  await flushPromises();
  s.epoch.advance();
  const next = structuredClone(s.baseline);
  next.catalogs![0]!.label = 'New account';
  s.state.synchronize('new', next);
  pending.resolve();
  expect(await save).toBe(false);
  expect(s.state.session.value!.bundle).toEqual(next);
  expect(s.state.session.value!.revision).toBe('new');
  expect(s.draft.saveStatus.value).toBe('idle');
  expect(s.cache.getQueryData(['configuration', 'export'])).toEqual({
    revision: 'r1',
    bundle: s.baseline,
  });
});

it('keeps pasted JSON local until Apply and discards it on Cancel without autosave', async () => {
  const s = await setup();
  await s.menu('import');
  expect(s.view.getComponent(JsonEditor)).toBeDefined();
  await s.view.get('textarea').setValue('{"unfinished":');
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(s.writes()).toHaveLength(0);
  expect(s.state.session.value!.bundle).toEqual(s.baseline);
  await s.button('cancel').trigger('click');
  expect(s.view.find('[role="dialog"]').exists()).toBe(false);
  expect(s.state.session.value!.dirty).toBe(false);
  expect(s.writes()).toHaveLength(0);
});

it('does not close or publish invalid JSON and schema-invalid owner payloads', async () => {
  const s = await setup();
  await s.menu('import');
  await s.view.get('textarea').setValue('{bad');
  await s.button('apply').trigger('click');
  expect(notice).toHaveBeenCalled();
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
  expect(s.writes()).toHaveLength(0);
  const { pipelines: _owners, ...missing } = s.baseline;
  await s.view.get('textarea').setValue(JSON.stringify(missing));
  await s.button('apply').trigger('click');
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
  expect(s.writes()).toHaveLength(0);
});

it('publishes one version-fenced v3 bundle and preserves catalog/item/model/stage/transition identities and effects', async () => {
  const s = await setup();
  await s.menu('import');
  const imported = structuredClone(s.baseline);
  imported.catalogs![0]!.label = 'Renamed';
  await s.view.get('textarea').setValue(JSON.stringify(imported));
  await s.button('apply').trigger('click');
  await flushPromises();
  expect(s.writes()).toHaveLength(1);
  const publication = s.requests.find((request) => request.path.endsWith('/resources'))!.body;
  expect(publication).toEqual({
    changes: { 'catalogs/project_states.json': imported.catalogs![0] },
    expectedRevision: 'r1',
  });
  expect(s.state.session.value!.bundle.pipelines).toEqual(s.baseline.pipelines);
  expect(s.state.session.value!.revision).toBe('r2');
  expect(s.view.find('[role="dialog"]').exists()).toBe(false);
});

it('uses the baseline captured when opening rather than a newer shared revision', async () => {
  const s = await setup();
  await s.menu('import');
  const concurrent = structuredClone(s.baseline);
  concurrent.catalogs![0]!.label = 'Concurrent';
  s.state.replace('r2', concurrent);
  await s.button('apply').trigger('click');
  await flushPromises();
  expect(s.writes()).toHaveLength(0);
  expect(s.state.session.value!.bundle).toEqual(concurrent);
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
  expect(notice).toHaveBeenLastCalledWith('planStale');
});

it('retains a failed import in the modal and restores the clean shared draft before Cancel', async () => {
  const s = await setup({
    publish: async () => {
      throw new ApiError(422, 'invalid', 'Pipeline owner configuration is missing');
    },
  });
  await s.menu('import');
  const imported = structuredClone(s.baseline);
  imported.catalogs![0]!.label = 'Rejected';
  await s.view.get('textarea').setValue(JSON.stringify(imported));
  await s.button('apply').trigger('click');
  await flushPromises();
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
  expect((s.view.get('textarea').element as HTMLTextAreaElement).value).toBe(
    JSON.stringify(imported),
  );
  expect(notice).toHaveBeenLastCalledWith(
    expect.objectContaining({
      status: 422,
      code: 'invalid',
      message: 'Pipeline owner configuration is missing',
    }),
  );
  expect(s.state.session.value!.bundle).toEqual(s.baseline);
  expect(s.state.session.value!.revision).toBe('r1');
  expect(s.state.session.value!.dirty).toBe(false);
  await s.button('cancel').trigger('click');
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(s.writes()).toHaveLength(1);
  expect(s.state.session.value!.bundle).toEqual(s.baseline);
});

it('does not overwrite a concurrent draft edit when an explicit import publication fails', async () => {
  const pending = deferred<void>();
  const s = await setup({ publish: async () => pending.promise });
  await s.menu('import');
  const imported = structuredClone(s.baseline);
  imported.catalogs![0]!.label = 'Imported';
  await s.view.get('textarea').setValue(JSON.stringify(imported));
  await s.button('apply').trigger('click');
  await flushPromises();
  const concurrent = structuredClone(s.baseline);
  concurrent.catalogs![0]!.label = 'Concurrent';
  s.state.change(concurrent);
  pending.reject(new ApiError(409, 'conflict', 'Changed elsewhere'));
  await flushPromises();
  expect(s.state.session.value!.bundle).toEqual(concurrent);
  expect(s.state.session.value!.dirty).toBe(true);
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
});

it('does not restore an older revision over a concurrent publication of the same candidate', async () => {
  const pending = deferred<void>();
  const s = await setup({ publish: async () => pending.promise });
  await s.menu('import');
  const imported = structuredClone(s.baseline);
  imported.catalogs![0]!.label = 'Imported';
  await s.view.get('textarea').setValue(JSON.stringify(imported));
  await s.button('apply').trigger('click');
  await flushPromises();
  s.state.replace('r2', imported);
  pending.reject(new ApiError(409, 'conflict', 'Changed elsewhere'));
  await flushPromises();
  expect(s.state.session.value!.revision).toBe('r2');
  expect(s.state.session.value!.bundle).toEqual(imported);
  expect(s.state.session.value!.dirty).toBe(false);
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
});

it('rejects an import before mutation when the shared draft acquired unsaved edits after opening', async () => {
  const s = await setup();
  await s.menu('import');
  const concurrent = structuredClone(s.baseline);
  concurrent.catalogs![0]!.label = 'Concurrent';
  s.state.change(concurrent);
  s.button('apply').element.click();
  await vi.waitFor(() => expect(notice).toHaveBeenLastCalledWith('planStale'));
  expect(s.writes()).toHaveLength(0);
  expect(s.state.session.value!.bundle).toEqual(concurrent);
  expect(s.state.session.value!.dirty).toBe(true);
  expect(s.view.find('[role="dialog"]').exists()).toBe(true);
});

it('preserves the existing dirty-on-failure behavior when rollback was not requested', async () => {
  const s = await setup({
    publish: async () => {
      throw new ApiError(422, 'invalid', 'Rejected');
    },
  });
  const edited = structuredClone(s.baseline);
  edited.catalogs![0]!.label = 'Keep editing';
  expect(await s.draft.save(edited, 'r1')).toBe(false);
  expect(s.state.session.value!.bundle).toEqual(edited);
  expect(s.state.session.value!.dirty).toBe(true);
  expect(s.draft.saveError.value).toBeInstanceOf(ApiError);
  expect(s.draft.saveError.value).toMatchObject({
    status: 422,
    code: 'invalid',
    message: 'Rejected',
  });
});

it.each([1, 2] as const)('retains the existing v%s import contract', async (formatVersion) => {
  const source = bundleSchema.parse({
    formatVersion,
    entities: [],
    layouts: [],
    navigation: null,
    translations: {},
    ...(formatVersion === 2 ? { catalogs: [] } : {}),
  });
  const s = await setup({ source });
  await s.menu('import');
  await s.button('apply').trigger('click');
  await flushPromises();
  // An unchanged import is a successful no-op, without another publication.
  expect(s.writes()).toHaveLength(0);
  expect(s.view.find('[role="dialog"]').exists()).toBe(false);
  expect(s.state.session.value!.bundle).toEqual(source);
});

it('exports the latest bundle after flushing the existing draft and reloading its published source', async () => {
  const s = await setup();
  const blobs: Blob[] = [];
  vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
    blobs.push(blob as Blob);
    return 'blob:configuration';
  });
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const edited = structuredClone(s.baseline);
  edited.catalogs![0]!.label = 'Unsaved';
  s.state.change(edited);
  await s.menu('export');
  expect(s.writes()).toHaveLength(1);
  expect(s.requests.filter((request) => request.path.endsWith('/export')).length).toBeGreaterThan(
    1,
  );
  expect(blobs).toHaveLength(1);
  expect(JSON.parse(await blobs[0]!.text())).toEqual(edited);
  expect(click).toHaveBeenCalledOnce();
  expect(revoke).toHaveBeenCalledWith('blob:configuration');
});
