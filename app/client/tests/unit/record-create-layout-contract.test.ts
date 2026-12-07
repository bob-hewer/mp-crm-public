// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount, type GlobalMountOptions } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { z } from 'zod';
import type { IHttpClient, RequestOptions } from '@core/http/i-http-client';
import type { LayoutDocument } from '@core/layouts/contracts';
import { MetadataApi } from '@core/metadata/metadata-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import { RecordsApi } from '@core/records/records-api';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import CalendarRecordDialog from '@core/records/views/CalendarRecordDialog.vue';
import TaskQuickEntry from '@core/records/views/TaskQuickEntry.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import { fieldsPort, metadataPort, presentationsPort, recordsPort } from '@core/runtime/ports';
import { field, inactivePreferencePorts, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="content"/><slot name="body"/></div>',
  },
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));

const textInput = defineComponent({
  props: ['input'],
  emits: ['change'],
  setup(props, { emit }) {
    return () =>
      h('input', {
        value: props.input,
        onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
      });
  },
});
const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

const listId = '20000000-0000-4000-8000-000000000002';
const parentId = '30000000-0000-4000-8000-000000000003';
const context = { objectKey: 'Project', recordId: '40000000-0000-4000-8000-000000000004' };
const placement = { boardId: 'board', stageId: 'stage', typeId: 'task-type' };

async function creation(
  surface: 'sidebar' | 'calendar' | 'quick-add',
  objectKey = 'Task',
  reserve?: (body: { modelRevision: string; recordId: string }) => Promise<unknown>,
) {
  const canonicalField = field('canonicalValue');
  canonicalField.presentation.create = false;
  const metadata = object([
    field('name'),
    field('recordId', 'short_text', {
      storage: 'envelope',
      editability: 'read_only',
      writable: false,
      uiEditable: false,
      api: { read: true, write: false },
    }),
    canonicalField,
    field('count', 'integer', { valueSchema: { type: 'integer', default: 7 } }),
    field('lists', 'relation_many'),
    field('contexts', 'relation_many'),
    field('parent', 'relation'),
    field('startAt', 'datetime'),
    ...(reserve ? [field('serial', 'auto_number', { writable: false, uiEditable: false })] : []),
  ]);
  metadata.key = objectKey;
  const layout: LayoutDocument = {
    formatVersion: 4,
    entity: objectKey,
    kind: 'detail',
    main: {
      id: 'authored-main',
      kind: 'group',
      x: 0,
      y: 0,
      width: 12,
      height: 4,
      children: ['name', 'recordId', 'canonicalValue', 'count'].map((key, y) => ({
        id: `authored-${key}`,
        kind: 'field',
        field: key,
        x: 0,
        y,
        width: 12,
        height: 1,
      })),
    },
    leftWidgets: [],
    startTab: 'details',
    tabs: [{ id: 'details', widgets: [] }],
    ...(objectKey === 'Task' ? { taskFieldScopes: { canonicalValue: 'all' } } : {}),
    revision: 'published-view-layout',
  };
  metadata.detailLayout = layout;
  const template =
    surface === 'calendar' ? `list:${listId}` : surface === 'quick-add' ? 'crm:Project' : 'inbox';
  const initialValues =
    surface === 'calendar'
      ? { name: 'Calendar draft', lists: [listId], startAt: '2026-11-28T10:00:00Z' }
      : { name: 'Sidebar draft' };
  const paths: string[] = [];
  const writes: { path: string; options: RequestOptions }[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      paths.push(path);
      if (path === `/api/metadata/objects/${objectKey}`) return decoder.parse(metadata);
      if (objectKey !== 'Task' && path === `/api/layouts/${objectKey}/detail`)
        return decoder.parse(layout);
      if (path === `/api/layouts/${objectKey}/detail?${new URLSearchParams({ template })}`)
        return decoder.parse(layout);
      if (path.endsWith('/creation-title-number')) return decoder.parse({ number: 1 });
      if (reserve && path === `/api/records/${objectKey}/generated-draft`)
        return decoder.parse(
          await reserve(
            z.object({ modelRevision: z.string(), recordId: z.string() }).parse(options?.body),
          ),
        );
      if (path.includes('/generated-draft/') && options?.method === 'DELETE')
        return decoder.parse(undefined);
      if (path === `/api/records/${objectKey}` && options?.method === 'POST') {
        writes.push({ path, options });
        const body = z
          .object({
            recordId: z.string().uuid().optional(),
            values: z.record(z.string(), z.unknown()),
          })
          .parse(options.body);
        return decoder.parse({
          objectKey,
          id: body.recordId ?? '50000000-0000-4000-8000-000000000005',
          recordId: body.recordId,
          version: 1,
          createdAt: '',
          updatedAt: '',
          createdBy: null,
          updatedBy: null,
          deletedAt: null,
          values: body.values,
        });
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  await router.isReady();
  const global: GlobalMountOptions = {
    plugins: [router, createPinia(), [VueQueryPlugin, { queryClient: cache }]],
    provide: {
      ...inactivePreferencePorts(cache),
      [metadataPort as symbol]: new MetadataApi(http),
      [recordsPort as symbol]: new RecordsApi(http),
      [presentationsPort as symbol]: new PresentationsApi(http),
      [fieldsPort as symbol]: {
        resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
          ...runtime.resolve(descriptor),
          edit: textInput,
        }),
      },
    },
    stubs: { TaskCardSchedule: true },
  };
  const host =
    surface === 'quick-add'
      ? mount(TaskQuickEntry, {
          attachTo: document.body,
          props: {
            metadata,
            startOpen: true,
            crmObject: 'Project',
            context,
            parentId,
            boardEntry: { ...placement, types: [{ id: placement.typeId, name: 'Task' }] },
          },
          global,
        })
      : surface === 'calendar'
        ? mount(CalendarRecordDialog, {
            attachTo: document.body,
            props: { objectKey, values: initialValues, taskPlacement: placement },
            global,
          })
        : mount(RecordCreate, {
            attachTo: document.body,
            props: { objectKey, card: true, initialValues },
            global,
          });
  cleanup.push(() => {
    host.unmount();
    cache.clear();
  });
  await flushPromises();
  if (surface === 'quick-add') {
    await host.get('input').setValue('Quick draft');
    await host.get('form').trigger('submit');
    await flushPromises();
  }
  await flushPromises();
  return { host, paths, writes, layout, template, cache, metadata };
}

it.each(['sidebar', 'calendar'] as const)(
  'renders the canonical task view layout and preserves %s creation context at explicit save',
  async (surface) => {
    const { host, paths, writes, layout, template } = await creation(surface);
    const form = host.getComponent(RecordForm);
    expect(form.props('layout')).toEqual(layout);
    const draftId = z.string().uuid().parse(form.props('draftRecordId'));
    const uuid = form.get<HTMLInputElement>('[data-field-key="recordId"] input');
    expect(uuid.element.value).toBe(draftId);
    expect(uuid.element.readOnly).toBe(true);
    expect(paths).toContain(`/api/layouts/Task/detail?${new URLSearchParams({ template })}`);
    const card = host.getComponent(RecordCreate);
    expect(card.classes()).toContain('record-workspace--task');
    expect(form.find('.card-layout-v5').exists()).toBe(true);
    expect(form.get<HTMLInputElement>('[data-field-key="count"] input').element.value).toBe('7');
    await form.get('[data-field-key="canonicalValue"] input').setValue('Same view field');
    await form.get('form').trigger('submit');
    expect(writes).toEqual([]);
    await card.get('button[aria-label="save"]').trigger('click');
    await flushPromises();
    expect(writes).toHaveLength(1);
    const write = writes[0]!;
    expect(write.options.body).toEqual(
      expect.objectContaining({
        modelRevision: 'model-revision',
        timeZone: 'UTC',
        titleLocale: 'en',
        recordId: draftId,
        values: expect.objectContaining({ canonicalValue: 'Same view field', count: 7 }),
      }),
    );
    expect(write.options.headers?.['Idempotency-Key']).toMatch(/^v1\.[0-9]+\.[a-f0-9]{32}$/);
    const values = z
      .object({ values: z.record(z.string(), z.unknown()) })
      .parse(write.options.body).values;
    expect(values).not.toHaveProperty('recordId');
    if (surface === 'calendar')
      expect(values).toEqual(
        expect.objectContaining({
          name: 'Calendar draft',
          lists: [listId],
          startAt: '2026-11-28T10:00:00Z',
          ...placement,
        }),
      );
    else expect(values.name).toBe('Sidebar draft');
  },
);

it('starts the next creation with a new UUID after cancellation without a write', async () => {
  const { host, writes } = await creation('sidebar');
  const card = host.getComponent(RecordCreate);
  const before = card.getComponent(RecordForm).props('draftRecordId');
  await card.get('button[aria-label="cancel"]').trigger('click');
  const after = card.getComponent(RecordForm).props('draftRecordId');
  expect(after).toMatch(/^[a-f0-9-]+$/);
  expect(after).not.toBe(before);
  expect(card.emitted('cancel')).toHaveLength(1);
  expect(writes).toEqual([]);
});

it('retains the open form and its generated draft across metadata publication', async () => {
  const reservations: { modelRevision: string; recordId: string }[] = [];
  const issued = { values: { serial: '000001' }, expressionNumbers: {} };
  let finishRefresh!: (value: typeof issued) => void;
  const refresh = new Promise<typeof issued>((resolve) => {
    finishRefresh = resolve;
  });
  const { host, writes, cache, metadata } = await creation('sidebar', 'WorkItem', async (body) => {
    reservations.push(body);
    return reservations.length === 1 ? issued : refresh;
  });
  const card = host.getComponent(RecordCreate);
  const form = card.getComponent(RecordForm);
  const draftId = form.props('draftRecordId');
  const inputSelector = '[data-field-key="canonicalValue"] input';
  await form.get(inputSelector).setValue('Unsaved text');
  cache.setQueryData(['metadata', 'object', 'WorkItem'], {
    ...metadata,
    modelRevision: 'next-model',
  });
  await flushPromises();
  expect(reservations.map(({ recordId }) => recordId)).toEqual([draftId, draftId]);
  expect(card.findComponent(RecordForm).exists()).toBe(true);
  await card.get('button[aria-label="save"]').trigger('click');
  expect(writes).toEqual([]);
  finishRefresh(issued);
  await flushPromises();

  const active = card.getComponent(RecordForm);
  expect(active.props('draftRecordId')).toBe(draftId);
  expect(active.props('generatedDraft')).toEqual(issued);
  expect(active.get<HTMLInputElement>(inputSelector).element.value).toBe('Unsaved text');
  await card.get('button[aria-label="save"]').trigger('click');
  await flushPromises();
  expect(writes[0]?.options.body).toMatchObject({
    modelRevision: 'next-model',
    recordId: draftId,
    values: { canonicalValue: 'Unsaved text' },
  });
});

it('creates a quick task immediately even when its detail layout has scoped fields', async () => {
  const { host, paths, writes } = await creation('quick-add');
  expect(writes).toHaveLength(1);
  expect(writes[0]?.options.body).toEqual({
    modelRevision: 'model-revision',
    timeZone: 'UTC',
    titleLocale: 'en',
    crmObject: 'Project',
    values: {
      name: 'Quick draft',
      contexts: [context],
      parent: parentId,
      ...placement,
    },
  });
  expect(writes[0]?.options.headers?.['Idempotency-Key']).toMatch(/^v1\.[0-9]+\.[a-f0-9]{32}$/);
  expect(host.findComponent(RecordForm).exists()).toBe(false);
  expect(host.find('[role="dialog"]').exists()).toBe(false);
  expect(paths.filter((path) => path.startsWith('/api/layouts/'))).toEqual([]);
  expect(host.emitted('created')).toHaveLength(1);
});

it.each(['sidebar', 'calendar'] as const)(
  'uses the same published view body for ordinary record creation in the %s',
  async (surface) => {
    const { host, paths, layout } = await creation(surface, 'WorkItem');
    const card = host.getComponent(RecordCreate);
    const form = card.getComponent(RecordForm);
    expect(form.props('layout')).toEqual(layout);
    expect(card.classes()).toContain('record-workspace--crm');
    expect(form.find('.card-layout-v5').exists()).toBe(true);
    expect(form.find('[data-field-key="canonicalValue"] input').exists()).toBe(true);
    expect(paths.filter((path) => path.startsWith('/api/layouts/'))).toEqual([
      '/api/layouts/WorkItem/detail',
    ]);
  },
);
