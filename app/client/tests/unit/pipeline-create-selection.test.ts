// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { z } from 'zod';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import PipelineSelector from '@core/pipelines/PipelineSelector.vue';
import PipelineStageStrip from '@core/pipelines/PipelineStageStrip.vue';
import { PipelinesApi, pipelinesPort } from '@core/pipelines/pipelines-api';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { RecordsApi } from '@core/records/records-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import type { IHttpClient } from '@core/http/i-http-client';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type * as RecordQueries from '@core/records/use-record-queries';
import { fieldsPort, recordsPort, presentationsPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

const state = vi.hoisted(() => ({ metadata: undefined as ObjectDescriptor | undefined }));
vi.mock('@core/records/use-record-queries', async (original) => ({
  ...(await original<typeof RecordQueries>()),
  useObject: () => ({ data: ref(state.metadata), error: ref() }),
  useLayout: () => ({
    data: ref({
      formatVersion: 3,
      entity: 'WorkItem',
      kind: 'create',
      blocks: [
        { key: 'main', rows: [{ key: 'row', columns: [{ key: 'name', fields: ['name'] }] }] },
      ],
    }),
    error: ref(),
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
// Keep the actual Nuxt/Reka model menu; icon painting is unrelated to selection.
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open"><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@core/forms/RemoteFieldChange.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/relations/views/RelationInput.vue', () => ({ default: { template: '<div />' } }));
vi.mock('@core/relations/views/RelationField.vue', () => ({ default: { template: '<div />' } }));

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

async function creation(
  mode: 'ordinary' | 'managed-start' | 'unrelated-enum' | 'managed-nonstart' = 'ordinary',
) {
  const first = newPipeline(1);
  first.isDefault = true;
  const second = newPipeline(2);
  const firstStart = first.stages.find((stage) => stage.role === 'start')!;
  const secondStart = second.stages.find((stage) => stage.role === 'start')!;
  secondStart.label = 'Повторный приём';
  const fields = [
    field('name'),
    field('status', 'enum', {
      config: { pipelineRole: 'status' },
      valueSchema: { type: 'string', default: firstStart.key },
    }),
    field('pipeline', 'short_text', {
      config: { pipelineRole: 'model' },
      valueSchema: { type: 'string', default: first.id },
    }),
  ];
  if (mode === 'unrelated-enum')
    fields.push(
      field('priority', 'enum', { config: { options: [{ key: 'urgent', label: 'Срочно' }] } }),
    );
  const metadata = object(fields);
  const workStage = first.stages.find((stage) => stage.role === 'normal')!;
  const optionKey =
    mode === 'ordinary'
      ? undefined
      : mode === 'unrelated-enum'
        ? 'urgent'
        : mode === 'managed-start'
          ? secondStart.key
          : workStage.key;
  metadata.ui.recordViews.kanban = {
    enabled: true,
    statusField: mode === 'unrelated-enum' ? 'priority' : 'status',
    createInOptions:
      mode === 'unrelated-enum' ? ['urgent'] : [firstStart.key, secondStart.key, workStage.key],
  };
  state.metadata = metadata;
  let resolvePipelines!: (value: unknown) => void;
  const pipelineRead = new Promise<unknown>((resolve) => {
    resolvePipelines = resolve;
  });
  const writes: { path: string; body: unknown }[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      if (path === `/api/pipelines/${metadata.key}`) return decoder.parse(await pipelineRead);
      if (path.endsWith('/creation-title-number')) return decoder.parse({ number: 1 });
      if (
        (path === `/api/records/${metadata.key}` ||
          path === `/api/views/${metadata.key}/kanban/create`) &&
        options?.method === 'POST'
      ) {
        writes.push({ path, body: options.body });
        const body = z.object({ values: z.record(z.string(), z.unknown()) }).parse(options.body);
        return decoder.parse({
          objectKey: metadata.key,
          id: crypto.randomUUID(),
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
  const view = mount(RecordCreate, {
    attachTo: document.body,
    props: { objectKey: metadata.key, optionKey },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [recordsPort as symbol]: new RecordsApi(http),
        [pipelinesPort as symbol]: new PipelinesApi(http),
        [presentationsPort as symbol]: new PresentationsApi(http),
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
  await flushPromises();
  const ready = () =>
    resolvePipelines({
      revision: 1,
      pipelines: [first, second],
      statusField: 'status',
      pipelineField: 'pipeline',
      enteredAtField: 'stageEnteredAt',
      durationField: 'stageDuration',
    });
  return {
    view,
    writes,
    metadata,
    first,
    second,
    firstStart,
    secondStart,
    workStage,
    optionKey,
    ready,
  };
}

it('uses an asynchronously selected pipeline and its start stage without remounting the record draft', async () => {
  const { view, writes, metadata, first, second, firstStart, secondStart, ready } =
    await creation();
  const form = view.getComponent(RecordForm);
  const originalForm = form.get('form').element;
  await form.get('[data-field-key="name"] input').setValue('User draft');
  expect(form.getComponent(PipelineSelector).find('[aria-label="Пайплайн записи"]').exists()).toBe(
    false,
  );
  expect(form.findComponent(PipelineStageStrip).exists()).toBe(false);
  expect(form.props('saveDisabled')).toBe(true);
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(writes).toEqual([]);
  ready();
  await flushPromises();
  const selector = form.getComponent(PipelineSelector);
  const strip = selector.getComponent(PipelineStageStrip);
  expect(selector.element.closest('form')).toBe(originalForm);
  expect(selector.get('[aria-label="Пайплайн записи"]').text()).toBe(first.name);
  expect(strip.props('pipeline').id).toBe(first.id);
  expect(strip.get('[aria-current="step"]').text()).toBe(firstStart.label);
  expect(strip.props('currentStageId')).toBe(firstStart.id);
  expect(strip.get('[aria-current="step"]').attributes('disabled')).toBeDefined();
  expect(form.props('saveDisabled')).toBe(false);
  expect(form.get<HTMLInputElement>('[data-field-key="name"] input').element.value).toBe(
    'User draft',
  );
  await selector
    .get('[aria-label="Пайплайн записи"]')
    .trigger('click', { button: 0, ctrlKey: false });
  await flushPromises();
  const choices = await vi.waitFor(() => {
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
    expect(items.map((item) => item.textContent?.trim())).toEqual([first.name, second.name]);
    return items;
  });
  expect(choices[0]?.getAttribute('aria-checked')).toBe('true');
  expect(choices[1]?.getAttribute('aria-checked')).toBe('false');
  choices[1]!.click();
  await vi.waitFor(() =>
    expect(selector.get('[aria-label="Пайплайн записи"]').text()).toBe(second.name),
  );
  expect(strip.props('pipeline').id).toBe(second.id);
  expect(strip.props('currentStageId')).toBe(secondStart.id);
  expect(strip.get('[aria-current="step"]').text()).toBe(secondStart.label);
  expect(view.getComponent(RecordForm).get('form').element).toBe(originalForm);
  expect(form.get<HTMLInputElement>('[data-field-key="name"] input').element.value).toBe(
    'User draft',
  );
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(writes).toEqual([
    {
      path: `/api/records/${metadata.key}`,
      body: expect.objectContaining({
        modelRevision: metadata.modelRevision,
        values: { name: 'User draft', status: secondStart.key, pipeline: second.id },
      }),
    },
  ]);
  expect(view.emitted('created')).toHaveLength(1);
});

it('selects the alternative model matching a managed Kanban start column and preserves the create option', async () => {
  const { view, writes, metadata, first, second, secondStart, optionKey, ready } =
    await creation('managed-start');
  const form = view.getComponent(RecordForm);
  const original = form.get('form').element;
  await form.get('[data-field-key="name"] input').setValue('Alternative start draft');
  expect(form.props('saveDisabled')).toBe(true);
  await form.get('form').trigger('submit');
  expect(writes).toEqual([]);
  ready();
  await flushPromises();
  const selector = form.getComponent(PipelineSelector);
  expect(selector.props('initialStageKey')).toBe(secondStart.key);
  expect(selector.get('[aria-label="Пайплайн записи"]').text()).toBe(second.name);
  expect(selector.get('[aria-current="step"]').text()).toBe(secondStart.label);
  await selector
    .get('[aria-label="Пайплайн записи"]')
    .trigger('click', { button: 0, ctrlKey: false });
  await flushPromises();
  const choices = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
  expect(choices.map((choice) => choice.textContent?.trim())).toEqual([second.name]);
  expect(choices.some((choice) => choice.textContent?.trim() === first.name)).toBe(false);
  await new DOMWrapper(choices[0]!).trigger('click');
  await flushPromises();
  expect(form.get('form').element).toBe(original);
  expect(form.get<HTMLInputElement>('[data-field-key="name"] input').element.value).toBe(
    'Alternative start draft',
  );
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(writes).toEqual([
    {
      path: `/api/views/${metadata.key}/kanban/create`,
      body: expect.objectContaining({
        modelRevision: metadata.modelRevision,
        optionKey,
        values: { name: 'Alternative start draft', status: secondStart.key, pipeline: second.id },
      }),
    },
  ]);
  expect(view.emitted('created')).toHaveLength(1);
});

it('keeps all models for a Kanban using an unrelated enum and submits its original column', async () => {
  const { view, writes, metadata, first, second, secondStart, ready } =
    await creation('unrelated-enum');
  ready();
  await flushPromises();
  const form = view.getComponent(RecordForm);
  const selector = form.getComponent(PipelineSelector);
  expect(selector.props('initialStageKey')).toBeUndefined();
  expect(selector.get('[aria-label="Пайплайн записи"]').text()).toBe(first.name);
  await form.get('[data-field-key="name"] input').setValue('Unrelated lane draft');
  await selector
    .get('[aria-label="Пайплайн записи"]')
    .trigger('click', { button: 0, ctrlKey: false });
  await flushPromises();
  const choices = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')];
  expect(choices.map((choice) => choice.textContent?.trim())).toEqual([first.name, second.name]);
  await new DOMWrapper(choices[1]!).trigger('click');
  await flushPromises();
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(writes).toEqual([
    {
      path: `/api/views/${metadata.key}/kanban/create`,
      body: expect.objectContaining({
        optionKey: 'urgent',
        values: {
          name: 'Unrelated lane draft',
          priority: 'urgent',
          status: secondStart.key,
          pipeline: second.id,
        },
      }),
    },
  ]);
  expect(view.emitted('created')).toHaveLength(1);
});

it('does not silently retarget a non-start managed column to the default New stage', async () => {
  const { view, writes, ready } = await creation('managed-nonstart');
  ready();
  await flushPromises();
  const form = view.getComponent(RecordForm);
  await form.get('[data-field-key="name"] input').setValue('Keep original column');
  expect(form.getComponent(PipelineSelector).find('[aria-label="Пайплайн записи"]').exists()).toBe(
    false,
  );
  expect(form.props('saveDisabled')).toBe(true);
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(writes).toEqual([]);
  expect(view.emitted('created')).toBeUndefined();
});

it('rejects a stale requested column when its option no longer matches the ready pipeline stage', async () => {
  const { view, writes, ready, workStage } = await creation('managed-start');
  ready();
  await flushPromises();
  const form = view.getComponent(RecordForm);
  await form.get('[data-field-key="name"] input').setValue('Changed destination');
  await view.setProps({ optionKey: workStage.key });
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(writes).toEqual([]);
  expect(view.emitted('created')).toBeUndefined();
});
