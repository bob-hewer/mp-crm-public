// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordForm from '@core/forms/RecordForm.vue';
import PipelineInputsDialog from '@core/pipelines/PipelineInputsDialog.vue';
import { pageMessages } from '@core/ui/page-messages';
import { translateUi } from '@core/i18n/ui-text';
import {
  PipelineInputs,
  pipelineInputsPort,
  rejectedPipelineValues,
} from '@core/pipelines/pipeline-inputs';
import RelationInput from '@core/relations/views/RelationInput.vue';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import type { Filter, RecordEnvelope } from '@core/records/contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import { fieldsPort, metadataPort, recordsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

beforeEach(() => setActivePinia(createPinia()));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: translateUi,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/relations/views/RelationInput.vue', () => ({
  default: {
    props: ['modelValue'],
    emits: ['update:modelValue', 'pending'],
    template: '<div data-relation-input />',
  },
}));

const input = defineComponent({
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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
function dialog(
  descriptor = object([field('name'), field('status'), field('amount', 'integer')]),
  required = ['amount'],
  conditions: Filter[] = [],
  fieldOrigins: Record<string, { direction: 'entry' | 'exit'; stage: string }[]> = {},
) {
  const row: RecordEnvelope = {
    objectKey: descriptor.key,
    id: crypto.randomUUID(),
    version: 1,
    values: { name: 'Deal', status: 'new', amount: 10, owner: null },
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
  };
  const loadMetadata = vi.fn(async (): Promise<ObjectDescriptor> => descriptor);
  const loadRecord = vi.fn(async (): Promise<RecordEnvelope> => row);
  const patches: unknown[] = [];
  const retryErrors: ApiError[] = [];
  const inputs = new PipelineInputs();
  const http: IHttpClient = {
    async request(path, decoder, options) {
      if (path === `/api/metadata/objects/${descriptor.key}`)
        return decoder.parse(await loadMetadata());
      if (path === `/api/records/${descriptor.key}/${row.id}` && options?.method === 'PATCH') {
        patches.push(options.body);
        if (patches.length === 1)
          throw new ApiError(
            422,
            'PIPELINE_REQUIREMENTS',
            'Complete stage requirements',
            undefined,
            { fields: required, conditions, fieldOrigins },
          );
        const rejection = retryErrors.shift();
        if (rejection) throw rejection;
        return decoder.parse({
          ...row,
          version: 2,
          values: { ...row.values, status: 'completed' },
        });
      }
      if (path === `/api/records/${descriptor.key}/${row.id}?observe=false`)
        return decoder.parse(await loadRecord());
      throw new Error(`Unexpected request: ${path}`);
    },
  };
  const records = new RecordsApi(http, inputs);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = mount(PipelineInputsDialog, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [pipelineInputsPort as symbol]: inputs,
        [recordsPort as symbol]: records,
        [metadataPort as symbol]: new MetadataApi(http),
        [fieldsPort as symbol]: {
          resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(descriptor),
            edit: input,
          }),
        },
      },
    },
  });
  cleanup.push(() => {
    view.unmount();
    cache.clear();
  });
  return {
    view,
    row,
    cache,
    records,
    inputs,
    patches,
    retryErrors,
    loadMetadata,
    loadRecord,
    descriptor,
  };
}

it('retries the real record command with the persisted amount when the user undoes its proposed value', async () => {
  const { view, row, records, patches, inputs } = dialog(undefined, ['amount'], [], {
    amount: [
      { direction: 'exit', stage: 'Демо' },
      { direction: 'entry', stage: 'Ревью' },
    ],
  });
  const pending = records.update(row.objectKey, row.id, row.version, 'model-revision', {
    status: 'completed',
    amount: 5,
  });
  await flushPromises();
  expect(view.text()).toContain('Для выхода из стадии «Демо»');
  expect(view.text()).toContain('Для входа в стадию «Ревью»');
  expect(view.get<HTMLInputElement>('input').element.value).toBe('5');
  await view.get('input').setValue('10');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Продолжить переход')!
    .trigger('click');
  expect((await pending).version).toBe(2);
  expect(patches).toEqual([
    {
      expectedVersion: 1,
      modelRevision: 'model-revision',
      values: { status: 'completed', amount: 5 },
    },
    {
      expectedVersion: 1,
      modelRevision: 'model-revision',
      values: { status: 'completed', amount: 10 },
    },
  ]);
  expect(inputs.current.value).toBeUndefined();
});

it('explains failed literal, OR and dynamic conditions from the real command error before requesting edits', async () => {
  const descriptor = object([field('name'), field('status'), field('deadline', 'date')]);
  const conditions: Filter[] = [
    {
      logic: 'or',
      filters: [
        { field: 'name', op: 'eq', value: 'Confirmed' },
        { field: 'name', op: 'eq', value: 'Approved' },
      ],
    },
    { field: 'deadline', op: 'gte', value: { $context: 'current_date' } },
  ];
  const { view, row, records, patches, inputs } = dialog(
    descriptor,
    ['name', 'deadline'],
    conditions,
  );
  const outcome = records
    .update(row.objectKey, row.id, row.version, 'model-revision', { status: 'completed' })
    .catch((error: unknown) => error);
  await flushPromises();
  expect(inputs.current.value?.conditions).toEqual(conditions);
  expect(view.text()).toContain('Необходимые условия');
  expect(view.findAll('li').map((item) => item.text())).toEqual([
    '(name: Равно Confirmed ИЛИ name: Равно Approved)',
    'deadline: Позже или равно Текущая дата',
  ]);
  expect(view.findAll('input')).toHaveLength(2);
  expect(patches).toHaveLength(1);
  await view
    .findAll('button')
    .find((button) => button.text() === 'Отмена')!
    .trigger('click');
  expect(await outcome).toMatchObject({ name: 'AbortError' });
  expect(patches).toHaveLength(1);
});

it('initializes after asynchronous reads and preserves the user draft through background refetches', async () => {
  const { view, row, records, cache, patches, descriptor, loadMetadata, loadRecord } = dialog();
  const metadataRead = deferred<ObjectDescriptor>();
  const recordRead = deferred<RecordEnvelope>();
  loadMetadata.mockImplementationOnce(() => metadataRead.promise);
  loadRecord.mockImplementationOnce(() => recordRead.promise);
  const outcome = records
    .update(row.objectKey, row.id, row.version, 'model-revision', {
      status: 'completed',
      amount: 5,
    })
    .catch((error: unknown) => error);
  await flushPromises();
  expect(view.find('input').exists()).toBe(false);
  metadataRead.resolve(descriptor);
  await flushPromises();
  expect(view.find('input').exists()).toBe(false);
  recordRead.resolve(row);
  await flushPromises();
  await view.get('input').setValue('17');
  loadMetadata.mockResolvedValue({ ...descriptor, schemaRevision: 'updated-schema' });
  loadRecord.mockResolvedValue({ ...row, version: 2, values: { ...row.values, amount: 23 } });
  await Promise.all([
    cache.invalidateQueries({ queryKey: ['metadata', 'object', descriptor.key] }),
    cache.invalidateQueries({
      queryKey: ['records', row.objectKey, 'pipeline-input-snapshot', row.id],
    }),
  ]);
  await flushPromises();
  expect(loadMetadata).toHaveBeenCalledTimes(2);
  expect(loadRecord).toHaveBeenCalledTimes(2);
  expect(view.get<HTMLInputElement>('input').element.value).toBe('17');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Отмена')!
    .trigger('click');
  expect(await outcome).toMatchObject({ name: 'AbortError' });
  expect(patches).toHaveLength(1);
});

it('includes a selected relation reference in the atomic retry', async () => {
  const descriptor = object([field('status'), field('owner', 'relation')]);
  descriptor.relations = [
    {
      sourceObject: descriptor.key,
      key: 'owner',
      field: 'owner',
      kind: 'many_to_one',
      direction: 'forward',
      relatedObjects: ['Client'],
      cardinality: 'one',
    },
  ];
  const { view, row, records, patches } = dialog(descriptor, ['owner']);
  const pending = records.update(row.objectKey, row.id, row.version, 'model-revision', {
    status: 'completed',
  });
  await flushPromises();
  const reference = { objectKey: 'Client', recordId: crypto.randomUUID() };
  view.getComponent(RelationInput).vm.$emit('update:modelValue', reference);
  view
    .getComponent(RelationInput)
    .vm.$emit('pending', { input: JSON.stringify(reference), invalid: true });
  await flushPromises();
  await view
    .findAll('button')
    .find((button) => button.text() === 'Продолжить переход')!
    .trigger('click');
  expect(patches).toHaveLength(1);
  view
    .getComponent(RelationInput)
    .vm.$emit('pending', { input: JSON.stringify(reference), invalid: false });
  await flushPromises();
  await view
    .findAll('button')
    .find((button) => button.text() === 'Продолжить переход')!
    .trigger('click');
  await pending;
  expect(patches[1]).toMatchObject({ values: { status: 'completed', owner: reference } });
});

it('cancels the visible and queued requests when its shell host unmounts', async () => {
  const { view, row, inputs } = dialog();
  const operation = vi
    .fn()
    .mockRejectedValue(
      new ApiError(422, 'PIPELINE_REQUIREMENTS', 'Amount', undefined, { fields: ['amount'] }),
    );
  const outcomes = Promise.allSettled([
    inputs.execute(row.objectKey, row.id, {}, operation),
    inputs.execute(row.objectKey, crypto.randomUUID(), {}, operation),
  ]);
  await flushPromises();
  expect(inputs.current.value?.recordId).toBe(row.id);
  view.unmount();
  expect(
    (await outcomes).every(
      (result) =>
        result.status === 'rejected' &&
        result.reason instanceof DOMException &&
        result.reason.name === 'AbortError',
    ),
  ).toBe(true);
  expect(operation).toHaveBeenCalledTimes(2);
  expect(inputs.current.value).toBeUndefined();
});

function ruleFailure(field: string) {
  return new ApiError(422, 'VALIDATION_FAILED', 'Заполните сумму больше нуля', undefined, {
    validationMessage: {
      key: 'recordFieldValidation',
      values: ['Заполните сумму больше нуля'],
      field,
      row: null,
    },
  });
}
it.each(['correct', 'cancel'])(
  'keeps the supplemental draft open after a validation refusal and lets the user %s',
  async (action) => {
    const { view, row, records, inputs, patches, retryErrors } = dialog();
    retryErrors.push(ruleFailure('amount'));
    const outcome = records
      .update(row.objectKey, row.id, row.version, 'model-revision', { status: 'completed' })
      .catch((error: unknown) => error);
    await flushPromises();
    const first = inputs.current.value;
    const amount = view.get<HTMLInputElement>('input');
    await amount.setValue('-4');
    const button = (label: string) =>
      view.findAll('button').find((button) => button.text() === label)!;
    await button('Продолжить переход').trigger('click');
    await flushPromises();
    expect(inputs.current.value).toBe(first);
    expect(amount.element.value).toBe('-4');
    expect(amount.attributes('aria-invalid')).toBe('true');
    expect([...pageMessages.values()]).toContainEqual(
      expect.objectContaining({
        color: 'error',
        description: expect.stringContaining('Заполните сумму больше нуля'),
      }),
    );
    if (action === 'cancel') {
      await button('Отмена').trigger('click');
      expect(await outcome).toMatchObject({ name: 'AbortError' });
      expect(patches).toHaveLength(2);
    } else {
      await amount.setValue('10'); // The persisted amount undoes the rejected input.
      await button('Продолжить переход').trigger('click');
      expect(await outcome).toMatchObject({ version: 2 });
      expect(patches[2]).toMatchObject({ values: { status: 'completed' } });
      expect((patches[2] as { values: Record<string, unknown> }).values).not.toHaveProperty(
        'amount',
      );
    }
    expect(inputs.current.value).toBeUndefined();
  },
);

it('returns a source-form rejection with the supplementary values for that same record', async () => {
  const { view, row, records, inputs, retryErrors, descriptor } = dialog();
  const form = mount(RecordForm, {
    props: { descriptor, original: row.values, record: row },
    global: {
      provide: {
        [recordsPort as symbol]: records,
        [fieldsPort as symbol]: {
          resolve: (field: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(field),
            edit: input,
          }),
        },
      },
    },
  });
  cleanup.push(() => form.unmount());
  const status = form.get('[data-field-key="status"] input');
  await status.setValue('completed');
  const rejection = ruleFailure('status');
  retryErrors.push(rejection);
  const outcome = records
    .update(row.objectKey, row.id, row.version, 'model-revision', { status: 'completed' })
    .catch((error: unknown) => error);
  await flushPromises();
  await view.get('input').setValue('45');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Продолжить переход')!
    .trigger('click');
  expect(await outcome).toBe(rejection);
  expect(inputs.current.value).toBeUndefined();
  expect(form.vm.reportError(rejection)).toBe(true);
  await flushPromises();
  expect(status.attributes('aria-invalid')).toBe('true');
  expect(form.get<HTMLInputElement>('[data-field-key="amount"] input').element.value).toBe('45');
  await status.setValue('approved');
  expect(form.vm.collect()).toEqual({ status: 'approved', amount: 45 });
  expect(rejectedPipelineValues(rejection, row.objectKey, row.id)).toEqual({ amount: 45 });
  expect(rejectedPipelineValues(rejection, row.objectKey, crypto.randomUUID())).toBeUndefined();
});
