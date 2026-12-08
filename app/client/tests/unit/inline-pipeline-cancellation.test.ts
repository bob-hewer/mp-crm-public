// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref, watch } from 'vue';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import TableRecordField from '@core/records/views/TableRecordField.vue';
import PipelineInputsDialog from '@core/pipelines/PipelineInputsDialog.vue';
import { PipelineInputs, pipelineInputsPort } from '@core/pipelines/pipeline-inputs';
import { PipelinesApi, pipelinesPort } from '@core/pipelines/pipelines-api';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import { FieldHighlights } from '@core/fields/field-highlight';
import { fieldsPort, metadataPort, recordsPort } from '@core/runtime/ports';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import type { RecordEnvelope } from '@core/records/contracts';
import { EnumHandler } from '@core/fields/handlers/enum-handler';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import EnumValue from '@core/fields/views/EnumValue.vue';
import TextEditor from '@core/fields/views/TextEditor.vue';
import { field, object, runtime } from './fixtures';

vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    enumLabel: (_object: string | undefined, _field: string, _key: string, label: string) => label,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));

const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) close();
  await flushPromises();
});

async function fixture(networkAbort = false) {
  const model = newPipeline(1);
  model.isDefault = true;
  const start = model.stages.find((stage) => stage.role === 'start')!;
  const work = model.stages.find((stage) => stage.role === 'normal')!;
  const status = field('status', 'enum', {
    required: true,
    config: {
      pipelineRole: 'status',
      options: model.stages.map((stage) => ({
        key: stage.key,
        label: stage.label,
        color: stage.color,
      })),
    },
  });
  const metadata = object([field('name'), status, field('amount', 'integer')]);
  const row: RecordEnvelope = {
    objectKey: metadata.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'QAinline', status: start.key, amount: null },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  const inputs = new PipelineInputs();
  let prompts = 0;
  const stop = watch(
    inputs.current,
    (current) => {
      if (current) prompts++;
    },
    { flush: 'sync' },
  );
  const patches: unknown[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      if (path === `/api/records/${metadata.key}/${row.id}` && options?.method === 'PATCH') {
        patches.push(options.body);
        if (networkAbort) throw new DOMException('Network request aborted', 'AbortError');
        throw new ApiError(422, 'PIPELINE_REQUIREMENTS', 'Fill amount', undefined, {
          fields: ['amount'],
        });
      }
      if (path === `/api/records/${metadata.key}/${row.id}`) return decoder.parse(row);
      if (path === `/api/metadata/objects/${metadata.key}`) return decoder.parse(metadata);
      if (path === `/api/pipelines/${metadata.key}`)
        return decoder.parse({
          revision: 1,
          pipelines: [model],
          statusField: 'status',
          pipelineField: 'pipeline',
          enteredAtField: 'stageEnteredAt',
          durationField: 'stageDuration',
        });
      if (path === `/api/pipelines/${metadata.key}/records/${row.id}`)
        return decoder.parse({
          pipelineId: model.id,
          currentStageId: start.id,
          enteredAt: '2026-10-15T00:00:00Z',
          durationSeconds: 0,
          reopenStageIds: [],
          transitions: model.transitions.filter((edge) => edge.fromStageId === start.id),
          history: [],
        });
      throw new Error(`Unexpected request ${path}`);
    },
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  cache.setQueryData(['records', metadata.key, 'one', row.id], row);
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  const editing = new FieldEditing(cache, new FieldHighlights());
  const begins: string[] = [];
  editing.attach((raw) => {
    const frame = JSON.parse(raw) as { type: string; requestId: string };
    if (frame.type === 'field.begin') begins.push(frame.requestId);
    else queueMicrotask(() => editing.receive({ type: 'field.ack', requestId: frame.requestId }));
    return true;
  });
  editing.connected();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  const dirty = ref(false);
  const view = mount(
    defineComponent({
      setup: () => () =>
        h('div', [
          h(
            RecordDraftScope,
            {
              metadata,
              record: row,
              onDirty: (value: boolean) => {
                dirty.value = value;
              },
            },
            {
              default: () => h(TableRecordField, { metadata, record: row, field: status }),
            },
          ),
          h(PipelineInputsDialog),
        ]),
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [recordsPort as symbol]: new RecordsApi(http, inputs),
          [metadataPort as symbol]: new MetadataApi(http),
          [pipelinesPort as symbol]: new PipelinesApi(http),
          [pipelineInputsPort as symbol]: inputs,
          [fieldEditingPort as symbol]: editing,
          [fieldsPort as symbol]: {
            resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
              ...runtime.resolve(descriptor),
              ...(descriptor.type === 'enum'
                ? { handler: new EnumHandler(), edit: EnumEditor, read: EnumValue }
                : { edit: TextEditor }),
            }),
          },
        },
      },
    },
  );
  cleanup.push(() => {
    stop();
    inputs.cancelAll();
    view.unmount();
    inputs.cancelAll();
    editing.clear();
    cache.clear();
    router.options.history.destroy();
  });
  await flushPromises();
  const outside = document.createElement('button');
  document.body.append(outside);
  cleanup.push(() => outside.remove());
  function acknowledge() {
    for (const requestId of begins.splice(0)) editing.receive({ type: 'field.ack', requestId });
  }
  async function chooseStage(label: string, ack = true) {
    const preview = view.find<HTMLButtonElement>('button[aria-label="status"]');
    if (preview.exists()) {
      preview.element.focus();
      await flushPromises();
    }
    const trigger = view.get<HTMLButtonElement>('button[role="combobox"][aria-label="status"]');
    trigger.element.focus();
    await trigger.trigger('click', { button: 0, ctrlKey: false });
    await flushPromises();
    const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (item) => item.textContent?.trim() === label,
    );
    expect(option).toBeDefined();
    await new DOMWrapper(option!).trigger('click');
    await flushPromises();
    // Reka restores trigger focus when the menu closes; a genuine subsequent
    // focusout can race the enum's immediate save while field.begin awaits ACK.
    await new Promise((resolve) => setTimeout(resolve, 25));
    outside.focus();
    await flushPromises();
    if (ack) acknowledge();
    await flushPromises();
  }
  return {
    view,
    row,
    inputs,
    patches,
    dirty,
    start,
    work,
    chooseWork: (ack = true) => chooseStage(work.label, ack),
    chooseStage,
    acknowledge,
    failure: model.stages.find((stage) => stage.role === 'failure')!,
    prompts: () => prompts,
  };
}

it('cancels one inline pipeline intent once, resets its draft and lets a later user intent prompt again', async () => {
  const test = await fixture();
  await test.chooseWork();
  expect(test.patches).toHaveLength(1);
  expect(test.prompts()).toBe(1);
  const cancel = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(
    (button) => button.textContent?.trim() === 'Отмена',
  );
  expect(cancel).toBeDefined();
  await new DOMWrapper(cancel!).trigger('click');
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 25));
  expect(test.prompts()).toBe(1);
  expect(test.patches).toHaveLength(1);
  expect(test.inputs.current.value).toBeUndefined();
  expect(document.querySelector('[role="dialog"][data-state="open"]')).toBeNull();
  expect(test.view.get('.table-value-preview__text').text()).toBe(test.start.label);
  expect(test.view.find('button[role="combobox"][aria-label="status"]').exists()).toBe(false);
  expect(test.dirty.value).toBe(false);
  expect(test.view.getComponent(RecordDraftScope).vm.snapshot().entries).toEqual({});
  expect(test.row.values).toMatchObject({ name: 'QAinline', status: test.start.key });
  await test.chooseWork();
  expect(test.prompts()).toBe(2);
  expect(test.patches).toHaveLength(2);
});

it('retains a draft after an ordinary network AbortError with no explicit command cancellation', async () => {
  const test = await fixture(true);
  await test.chooseWork();
  expect(test.patches).toHaveLength(1);
  expect(test.prompts()).toBe(0);
  expect(test.view.get('button[role="combobox"][aria-label="status"]').text()).toBe(
    test.work.label,
  );
  expect(test.dirty.value).toBe(true);
  expect(test.view.getComponent(RecordDraftScope).vm.snapshot().entries.status?.input).toBe(
    test.work.key,
  );
  expect(test.row.values.status).toBe(test.start.key);
  await test.view.get('form.inline-field-editor').trigger('submit');
  await flushPromises();
  expect(test.patches).toHaveLength(2);
  expect(test.dirty.value).toBe(true);
});

it('retains a distinct later enum intent selected while the first one awaits its field ACK', async () => {
  const test = await fixture();
  await test.chooseWork(false);
  await test.chooseStage(test.failure.label, false);
  expect(test.patches).toHaveLength(0);
  test.acknowledge();
  await flushPromises();
  expect(test.patches).toHaveLength(1);
  expect(test.inputs.current.value?.values.status).toBe(test.work.key);
  test.inputs.current.value!.complete(undefined);
  await flushPromises();
  expect(test.patches).toHaveLength(2);
  expect(test.prompts()).toBe(2);
  expect(test.inputs.current.value?.values.status).toBe(test.failure.key);
});
