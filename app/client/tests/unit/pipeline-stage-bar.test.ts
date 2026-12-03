// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { z } from 'zod';
import PipelineStageBar from '@core/pipelines/PipelineStageBar.vue';
import { PipelinesApi, pipelinesPort } from '@core/pipelines/pipelines-api';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { useRecordActions } from '@core/records/use-record-actions';
import { RecordsApi } from '@core/records/records-api';
import type { RecordEnvelope } from '@core/records/contracts';
import type { IHttpClient } from '@core/http/i-http-client';
import { recordsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const notices = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, locale: ref('ru'), timeZone: ref('UTC') }),
}));
vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn(), remove: vi.fn() }) }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: {
    props: ['items'],
    template: `<div><slot /><button v-for="item in items" :key="item.label" :aria-label="'Переоткрыть: ' + item.label" @click="item.onSelect()">{{ item.label }}</button></div>`,
  },
}));

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
  vi.clearAllMocks();
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

function stageBar(
  denied?: 'object' | 'api' | 'ui',
  response?: Promise<RecordEnvelope>,
  role: 'normal' | 'success' | 'failure' = 'normal',
) {
  const model = newPipeline(1);
  model.isDefault = true;
  const work = model.stages.find((stage) => stage.role === 'normal')!;
  const success = model.stages.find((stage) => stage.role === 'success')!;
  const start = model.stages.find((stage) => stage.role === 'start')!;
  const current = model.stages.find((stage) => stage.role === role)!;
  const metadata = object([
    field('name'),
    field('status', 'enum', {
      config: {
        pipelineRole: 'status',
        options: model.stages.map((stage) => ({
          key: stage.key,
          label: stage.label,
          color: stage.color,
        })),
      },
    }),
  ]);
  if (denied === 'object') metadata.actions['update'] = false;
  const status = metadata.fields.find((field) => field.key === 'status')!;
  if (denied === 'api') status.api.write = false;
  if (denied === 'ui') status.uiEditable = false;
  const row: RecordEnvelope = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Deal', status: current.key },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
    modelRevision: metadata.modelRevision,
  };
  const patches: unknown[] = [];
  const configuration = {
    revision: 1,
    pipelines: [model],
    statusField: 'status',
    pipelineField: 'pipeline',
    enteredAtField: 'stageEnteredAt',
    durationField: 'stageDuration',
  };
  const state = {
    pipelineId: model.id,
    currentStageId: current.id,
    enteredAt: '2026-10-15T09:00:00Z',
    durationSeconds: 60,
    reopenStageIds: role === 'normal' ? [] : [start.id, work.id],
    transitions: model.transitions.filter((edge) => edge.fromStageId === current.id),
    history: [
      {
        id: crypto.randomUUID(),
        fromStageId: null,
        toStageId: work.id,
        enteredAt: '2026-10-15T09:00:00Z',
        actorId: null,
        actorName: 'Owner',
        durationSeconds: null,
        source: 'create',
      },
    ],
  };
  const http: IHttpClient = {
    async request(path, decoder, options) {
      if (path === `/api/pipelines/${metadata.key}`) return decoder.parse(configuration);
      if (path === `/api/pipelines/${metadata.key}/records/${row.id}`) return decoder.parse(state);
      if (path === `/api/records/${metadata.key}/${row.id}` && options?.method === 'PATCH') {
        patches.push(options.body);
        const body = z.object({ values: z.record(z.string(), z.unknown()) }).parse(options.body);
        return decoder.parse(
          response
            ? await response
            : { ...row, version: row.version + 1, values: { ...row.values, ...body.values } },
        );
      }
      throw new Error(`Unexpected request: ${path}`);
    },
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  cache.setQueryData(['records', row.objectKey, 'one', row.id], row);
  let inline: ReturnType<typeof useRecordActions> | undefined;
  const Host = defineComponent({
    setup() {
      inline = useRecordActions();
      return () => h(PipelineStageBar, { metadata, record: row });
    },
  });
  const view = mount(Host, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: new RecordsApi(http),
        [pipelinesPort as symbol]: new PipelinesApi(http),
      },
    },
  });
  cleanup.push(() => {
    view.unmount();
    cache.clear();
  });
  return {
    view,
    cache,
    row,
    metadata,
    success,
    model,
    patches,
    saveInline: () => {
      if (!inline) throw new Error('Inline action host is not mounted');
      return inline.update(row, { name: 'Inline edit' }, metadata.modelRevision);
    },
  };
}

it.each([
  ['success', 'start'],
  ['success', 'normal'],
  ['failure', 'start'],
  ['failure', 'normal'],
] as const)(
  'reopens %s to the concrete %s stage through the common writer while preserving history',
  async (role, targetRole) => {
    const { view, model, patches, row, metadata } = stageBar(undefined, undefined, role);
    await flushPromises();
    const target = model.stages.find((stage) => stage.role === targetRole)!;
    expect(
      model.transitions.filter(
        (edge) => edge.fromStageId === model.stages.find((stage) => stage.role === role)!.id,
      ),
    ).toEqual([]);
    expect(view.get('[role="status"]').text()).toBe(
      model.stages.find((stage) => stage.role === role)!.label,
    );
    expect(view.findAll('button.pipeline-stage')).toHaveLength(0);
    const reopen = view.findAll('button').find((button) => button.text() === 'Переоткрыть')!;
    expect(reopen.attributes('disabled')).toBeUndefined();
    expect(
      view.findAll('button').some((button) => ['Отменить', 'Завершить'].includes(button.text())),
    ).toBe(false);
    await view.get('button[aria-label="История стадий"]').trigger('click');
    expect(view.get('table[aria-label="История стадий записи"]').text()).toContain('Owner');
    await reopen.trigger('click');
    await flushPromises();
    expect(patches).toEqual([]);
    expect(view.findAll('[aria-label^="Переоткрыть: "]').map((item) => item.text())).toEqual([
      'Новый',
      'В работе',
    ]);
    await view.get(`[aria-label="Переоткрыть: ${target.label}"]`).trigger('click');
    await flushPromises();
    expect(patches).toEqual([
      {
        expectedVersion: row.version,
        modelRevision: metadata.modelRevision,
        values: { status: target.key },
        timeZone: 'UTC',
        titleLocale: 'ru',
      },
    ]);
  },
);

it.each(['object', 'api', 'ui'] as const)(
  'disables transitions for denied %s writes while retaining stage history',
  async (denied) => {
    const { view, patches } = stageBar(denied);
    await flushPromises();
    const stages = view.findAll('button.pipeline-stage');
    expect(stages.length).toBeGreaterThan(1);
    expect(stages.every((button) => button.attributes('disabled') !== undefined)).toBe(true);
    const finalButtons = view
      .findAll('button')
      .filter((button) => ['Отменить', 'Завершить'].includes(button.text()));
    expect(finalButtons).toHaveLength(2);
    expect(finalButtons.every((button) => button.attributes('disabled') !== undefined)).toBe(true);
    const history = view.get('button[aria-label="История стадий"]');
    expect(history.attributes('disabled')).toBeUndefined();
    await history.trigger('click');
    expect(view.get('[role="dialog"]').text()).toContain('Owner');
    await finalButtons[1]!.trigger('click');
    expect(patches).toHaveLength(0);
  },
);

it('saves a writable transition through the common record action and commits its result to the record cache', async () => {
  const { view, cache, row, metadata, success, patches } = stageBar();
  await flushPromises();
  const finish = view.findAll('button').find((button) => button.text() === 'Завершить')!;
  expect(finish.attributes('disabled')).toBeUndefined();
  await finish.trigger('click');
  await flushPromises();
  expect(patches).toEqual([
    {
      expectedVersion: row.version,
      modelRevision: metadata.modelRevision,
      values: { status: success.key },
      timeZone: 'UTC',
      titleLocale: 'ru',
    },
  ]);
  expect(
    cache.getQueryData<RecordEnvelope>(['records', row.objectKey, 'one', row.id]),
  ).toMatchObject({ version: 2, values: { status: success.key } });
  expect(notices.error).not.toHaveBeenCalled();
});

it('does not submit a second write while another inline action owns the shared record save', async () => {
  const response = deferred<RecordEnvelope>();
  const { view, row, patches, saveInline } = stageBar(undefined, response.promise);
  await flushPromises();
  const pending = saveInline();
  await flushPromises();
  expect(patches).toHaveLength(1);
  await view
    .findAll('button')
    .find((button) => button.text() === 'Завершить')!
    .trigger('click');
  await flushPromises();
  expect(patches).toHaveLength(1);
  expect(notices.error).toHaveBeenCalledWith('Эта запись уже сохраняется. Дождитесь завершения.');
  response.resolve({ ...row, version: 2, values: { ...row.values, name: 'Inline edit' } });
  expect((await pending)?.version).toBe(2);
});
