// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import KanbanBoard from '@core/presentation/kanban/KanbanBoard.vue';
import { PresentationsApi } from '@core/presentation/presentations-api';
import {
  OptionsApi,
  optionsPort,
  type AvailableOptions,
  type OptionResolveRequest,
} from '@core/fields/options-api';
import { PipelineInputs } from '@core/pipelines/pipeline-inputs';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import { metadataPort, presentationsPort } from '@core/runtime/ports';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import { commitRecord } from '@core/records/record-cache';
import { fieldRuleContext } from '@core/forms/field-rule-context';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
const cleanup: (() => void)[] = [];
const NativeIntersectionObserver = globalThis.IntersectionObserver;
beforeEach(() => {
  vi.stubGlobal(
    'IntersectionObserver',
    class extends NativeIntersectionObserver {
      constructor(
        private readonly callback: IntersectionObserverCallback,
        options?: IntersectionObserverInit,
      ) {
        super(callback, options);
      }
      override observe(target: Element) {
        this.callback([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
      }
    },
  );
});
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  await flushPromises();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const firstId = '00000000-0000-4000-8000-000000000001';
const secondId = '00000000-0000-4000-8000-000000000002';
const modelId = '00000000-0000-4000-8000-000000000003';
const optionKeys = ['todo', 'work', 'done', 'locked'];
const row = (id: string): RecordEnvelope => ({
  objectKey: 'WorkItem',
  id,
  version: 1,
  values: { name: id, status: 'todo', pipeline: modelId },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
});
function result(keys = ['todo', 'work']): AvailableOptions {
  return {
    sourceRevision: 'source-1',
    contextRevision: 'context-1',
    items: keys.map((key, order) => ({
      key,
      label: key,
      active: true,
      selectable: true,
      order,
      color: null,
      icon: null,
      description: null,
      itemId: null,
      catalogId: null,
    })),
    selected: [],
    dependencies: { current: ['status', 'pipeline'], persisted: ['status'], related: ['Client'] },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
async function board(
  options: {
    resolve?: (request: OptionResolveRequest, signal?: AbortSignal) => Promise<AvailableOptions>;
    move?: (request: Record<string, unknown>) => Promise<void>;
    managed?: boolean;
    conditional?: boolean;
  } = {},
) {
  const records = [row(firstId), row(secondId)];
  let boardRevision = 1;
  const inputs = new PipelineInputs();
  const reads: { body: OptionResolveRequest; signal?: AbortSignal }[] = [];
  const writes: Record<string, unknown>[] = [];
  const metadata = object([
    field('status', 'enum', {
      optionResolver: options.managed !== false || options.conditional === true,
      config: {
        options: optionKeys.map((key) => ({ key, label: key })),
        ...(options.managed !== false ? { pipelineRole: 'status' } : {}),
        ...(options.conditional
          ? { optionRules: [{ conditions: [], optionKeys: ['work'], input: 'current' }] }
          : {}),
      },
    }),
    field('pipeline', 'enum', { config: { pipelineRole: 'model' } }),
  ]);
  metadata.ui.recordViews.kanban = { enabled: true, statusField: 'status', createInOptions: [] };
  const http: IHttpClient = {
    async request(path, decoder, request) {
      if (path.endsWith('/resolve')) {
        const body = request?.body as OptionResolveRequest;
        reads.push({ body, signal: request?.signal });
        return decoder.parse(
          await (options.resolve?.(body, request?.signal) ?? Promise.resolve(result())),
        );
      }
      if (path.endsWith('/kanban/move')) {
        const body = request?.body as Record<string, unknown>;
        writes.push(body);
        await options.move?.(body);
        const record = records.find((record) => record.id === body['recordId'])!;
        record.version++;
        record.values = {
          ...record.values,
          status: body['optionKey'],
          ...((body['transitionInputs'] as object) ?? {}),
        };
        boardRevision++;
        return decoder.parse({
          id: record.id,
          version: record.version,
          boardRevision,
          changed: true,
        });
      }
      if (path.endsWith('/kanban/board'))
        return decoder.parse({
          objectKey: metadata.key,
          statusField: 'status',
          boardRevision,
          policyRevision: metadata.policyRevision,
          modelRevision: metadata.modelRevision,
          columns: optionKeys.map((key) => ({
            kind: 'option',
            optionKey: key,
            label: key,
            color: null,
            canCreate: false,
            canDrop: key !== 'locked',
            count: records.filter((record) => record.values['status'] === key).length,
          })),
          pages: optionKeys.map((key) => ({
            optionKey: key,
            items: structuredClone(records.filter((record) => record.values['status'] === key)),
            offset: 0,
            hasMore: false,
            boardRevision,
            policyRevision: metadata.policyRevision,
          })),
        });
      throw new Error(`Unexpected request ${path}`);
    },
  };
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  configureLiveQueries(cache);
  const media = window.matchMedia('(prefers-reduced-motion: reduce)');
  Object.defineProperty(media, 'matches', { value: true, configurable: true });
  vi.spyOn(window, 'matchMedia').mockReturnValue(media);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(80);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(500);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 300, 80),
  );
  const view = mount(KanbanBoard, {
    attachTo: document.body,
    props: {
      metadata,
      filters: [],
      active: true,
      layoutOverride: { formatVersion: 3, entity: metadata.key, kind: 'kanban', fields: [] },
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: {},
        [presentationsPort as symbol]: new PresentationsApi(http, inputs),
        [optionsPort as symbol]: new OptionsApi(http),
        // Embedded boards can inherit an unrelated parent form. Resolve choices
        // against the dragged row, never the parent record's unfinished values.
        [fieldRuleContext as symbol]: {
          values: computed(() => ({ status: 'unrelated', pipeline: 'other-model' })),
          fields: computed(() => []),
          persisted: computed(() => ({})),
          metadata: computed(() => object()),
        },
      },
      stubs: { RecordActionMenu: true },
    },
  });
  cleanup.push(() => {
    cache.clear();
  });
  cleanup.push(() => {
    inputs.cancelAll();
    view.unmount();
  });
  await flushPromises();
  await new Promise((resolve) => setTimeout(resolve, 10));
  await flushPromises();
  let hit: Element | null = null;
  let pointerY = 0;
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => hit);
  async function pointer(option: string, y = 40) {
    pointerY = y;
    hit = view.get(`[data-kanban-option="${option}"]`).element;
    document.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 1, clientX: 20, clientY: y, cancelable: true }),
    );
    await flushPromises();
  }
  async function lift(id: string, option = 'work') {
    await view.get(`[data-kanban-record="${id}"]`).trigger('pointerdown', {
      button: 0,
      isPrimary: true,
      pointerId: 1,
      clientX: 20,
      clientY: 20,
    });
    await pointer(option);
  }
  async function release() {
    document.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 1, clientX: 20, clientY: pointerY }),
    );
    await flushPromises();
  }
  async function cancel() {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await flushPromises();
  }
  const cardColumn = (id: string) =>
    view
      .find(`[data-kanban-record="${id}"]`)
      .element?.closest('[data-kanban-option]')
      ?.getAttribute('data-kanban-option');
  return {
    view,
    cache,
    metadata,
    inputs,
    records,
    reads,
    writes,
    lift,
    pointer,
    release,
    cancel,
    cardColumn,
  };
}

it('resolves only the dragged record, denies while pending, and applies generic policy plus outgoing targets', async () => {
  const pending = deferred<AvailableOptions>();
  const state = await board({ resolve: async () => pending.promise });
  expect(state.reads).toHaveLength(0);
  await state.lift(firstId);
  expect(state.reads).toHaveLength(1);
  expect(state.reads[0]!.body).toMatchObject({
    recordId: firstId,
    expectedVersion: 1,
    modelRevision: 'model-revision',
    values: {},
    purpose: 'select',
  });
  expect(state.view.get('[data-kanban-option="work"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  pending.resolve(result(['todo', 'work', 'locked']));
  await flushPromises();
  expect(state.view.get('[data-kanban-option="work"]').attributes('data-kanban-can-drop')).toBe(
    'true',
  );
  expect(state.view.get('[data-kanban-option="done"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  expect(state.view.get('[data-kanban-option="locked"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  await state.pointer('done');
  await state.release();
  expect(state.writes).toHaveLength(0);
  expect(state.cardColumn(firstId)).toBe('todo');
});

it('moves an allowed target through the shared command and keeps a missing-input transition available', async () => {
  const state = await board({
    move: async (request) => {
      if (!(request['transitionInputs'] as { reason?: string } | undefined)?.reason)
        throw new ApiError(422, 'PIPELINE_REQUIREMENTS', 'Reason required', undefined, {
          fields: ['reason'],
          conditions: [],
        });
    },
  });
  await state.lift(firstId);
  await state.release();
  expect(state.inputs.current.value?.fields).toEqual(['reason']);
  expect(state.writes).toHaveLength(1);
  expect(state.cardColumn(firstId)).toBe('work');
  state.inputs.current.value!.complete({ reason: 'Accepted' });
  await flushPromises();
  expect(state.writes).toHaveLength(2);
  expect(state.writes[1]).toMatchObject({
    recordId: firstId,
    expectedVersion: 1,
    optionKey: 'work',
    transitionInputs: { reason: 'Accepted' },
  });
  expect(state.records[0]!.values).toMatchObject({ status: 'work', reason: 'Accepted' });
  expect(state.cardColumn(firstId)).toBe('work');
});

it('cancels one common input prompt, restores the optimistic position, and permits a fresh user intent', async () => {
  const state = await board({
    move: async () => {
      throw new ApiError(422, 'PIPELINE_REQUIREMENTS', 'Required', undefined, {
        fields: ['reason'],
        conditions: [],
      });
    },
  });
  await state.lift(firstId);
  await state.release();
  expect(state.inputs.current.value).toBeDefined();
  state.inputs.current.value!.complete(undefined);
  await flushPromises();
  expect(state.inputs.current.value).toBeUndefined();
  expect(state.writes).toHaveLength(1);
  expect(state.cardColumn(firstId)).toBe('todo');
  expect(state.records[0]!.version).toBe(1);
  await state.lift(firstId);
  await state.release();
  expect(state.inputs.current.value).toBeDefined();
  expect(state.writes).toHaveLength(2);
  state.inputs.current.value!.complete(undefined);
  await flushPromises();
  expect(state.cardColumn(firstId)).toBe('todo');
});

it('rolls a refused command back without affecting an unrelated card', async () => {
  const state = await board({
    move: async () => {
      throw new ApiError(409, 'PIPELINE_TRANSITION', 'Transition changed');
    },
  });
  await state.lift(firstId);
  await state.release();
  expect(state.writes).toHaveLength(1);
  expect(state.cardColumn(firstId)).toBe('todo');
  expect(state.cardColumn(secondId)).toBe('todo');
  expect(state.records[0]!.version).toBe(1);
});

it('does not let a cancelled record response authorize another record', async () => {
  const late = deferred<AvailableOptions>();
  const state = await board({
    resolve: async (request) =>
      request.recordId === firstId ? late.promise : result(['todo', 'done']),
  });
  await state.lift(firstId);
  const signal = state.reads[0]!.signal;
  await state.cancel();
  expect(signal?.aborted).toBe(true);
  await state.lift(secondId, 'done');
  late.resolve(result(['todo', 'work']));
  await flushPromises();
  expect(state.view.get('[data-kanban-option="work"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  expect(state.view.get('[data-kanban-option="done"]').attributes('data-kanban-can-drop')).toBe(
    'true',
  );
  await state.release();
  expect(state.writes[0]).toMatchObject({ recordId: secondId, optionKey: 'done' });
  expect(state.records[0]!.values['status']).toBe('todo');
  expect(state.records[1]!.values['status']).toBe('done');
});

it('fails closed for an unavailable resolver without sending a stage command', async () => {
  const state = await board({
    resolve: async () => {
      throw new ApiError(403, 'forbidden', 'Dependency unreadable');
    },
  });
  await state.lift(firstId);
  expect(state.view.get('[data-kanban-option="work"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  expect(state.view.get('[data-kanban-option="todo"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  await state.release();
  expect(state.writes).toHaveLength(0);
  expect(state.cardColumn(firstId)).toBe('todo');
});

it('reorders the unchanged status while a resolver is pending and keeps generic enum drag free of HTTP option reads', async () => {
  const pending = deferred<AvailableOptions>();
  const managed = await board({ resolve: async () => pending.promise });
  await managed.lift(firstId, 'todo');
  await managed.pointer('todo', 300);
  await managed.release();
  expect(managed.writes).toHaveLength(1);
  expect(managed.writes[0]).toMatchObject({ optionKey: 'todo' });
  pending.resolve(result());
  const generic = await board({ managed: false });
  await generic.lift(firstId, 'done');
  await generic.release();
  expect(generic.reads).toHaveLength(0);
  expect(generic.writes[0]).toMatchObject({ optionKey: 'done' });
});

it('uses the same lazy record policy for keyboard movement', async () => {
  const pending = deferred<AvailableOptions>();
  const state = await board({ resolve: async () => pending.promise });
  await state.view
    .get(`[data-kanban-record="${firstId}"]`)
    .trigger('keydown', { key: 'ArrowRight', altKey: true });
  await flushPromises();
  expect(state.reads).toHaveLength(1);
  expect(state.writes).toHaveLength(0);
  pending.resolve(result());
  await flushPromises();
  expect(state.writes[0]).toMatchObject({ optionKey: 'work', recordId: firstId });
});

it('cancels a pending keyboard intent when hidden and never resumes it from a late response', async () => {
  const pending = deferred<AvailableOptions>();
  const state = await board({ resolve: async () => pending.promise });
  await state.view
    .get(`[data-kanban-record="${firstId}"]`)
    .trigger('keydown', { key: 'ArrowRight', altKey: true });
  await flushPromises();
  expect(state.reads).toHaveLength(1);
  await state.view.setProps({ active: false });
  await flushPromises();
  expect(state.reads[0]!.signal?.aborted).toBe(true);
  pending.resolve(result());
  await flushPromises();
  expect(state.writes).toHaveLength(0);
  await state.view.setProps({ active: true });
  await flushPromises();
  expect(state.writes).toHaveLength(0);
});

it('does not resolve or move a readonly status field', async () => {
  const state = await board();
  await state.view.setProps({
    metadata: {
      ...state.metadata,
      fields: state.metadata.fields.map((field) =>
        field.key === 'status' ? { ...field, uiEditable: false } : field,
      ),
    },
  });
  await state.view
    .get(`[data-kanban-record="${firstId}"]`)
    .trigger('keydown', { key: 'ArrowRight', altKey: true });
  await state.lift(firstId);
  await state.release();
  expect(state.reads).toHaveLength(0);
  expect(state.writes).toHaveLength(0);
});

it('keeps a non-pipeline conditional enum under the same common resolver restrictions', async () => {
  const state = await board({ managed: false, conditional: true });
  await state.lift(firstId, 'done');
  expect(state.reads).toHaveLength(1);
  expect(state.view.get('[data-kanban-option="done"]').attributes('data-kanban-can-drop')).toBe(
    'false',
  );
  await state.release();
  expect(state.writes).toHaveLength(0);
  await state.lift(firstId, 'work');
  await state.release();
  expect(state.writes[0]).toMatchObject({ optionKey: 'work' });
});

it('queues a follow-up stage before ACK and uses the confirmed version when sending it', async () => {
  const ack = deferred<void>();
  const state = await board({
    resolve: async (request) =>
      result(request.expectedVersion === 1 ? ['todo', 'work'] : ['work', 'done']),
    move: async (request) => {
      if (request['recordId'] === firstId && request['optionKey'] === 'work') await ack.promise;
    },
  });
  await state.lift(firstId);
  await state.release();
  expect(state.writes).toHaveLength(1);
  expect(state.cardColumn(firstId)).toBe('work');
  await state.lift(firstId, 'done');
  expect(state.view.get('[data-kanban-option="done"]').attributes('data-kanban-can-drop')).toBe(
    'true',
  );
  await state.release();
  expect(state.writes).toHaveLength(1);
  await state.lift(secondId, 'work');
  await state.release();
  expect(state.cardColumn(secondId)).toBe('work');
  expect(state.writes).toHaveLength(1);
  ack.resolve();
  await flushPromises();
  expect(state.writes).toHaveLength(3);
  expect(state.cardColumn(firstId)).toBe('done');
  expect(state.writes[1]).toMatchObject({
    recordId: firstId,
    optionKey: 'done',
    expectedVersion: 2,
  });
});

it('cancels a pending intent after metadata refresh and resolves a new model revision on the next gesture', async () => {
  const late = deferred<AvailableOptions>();
  const state = await board({
    resolve: async (request) =>
      request.modelRevision === 'model-revision' ? late.promise : result(),
  });
  await state.lift(firstId);
  const metadata = { ...state.metadata, modelRevision: 'next-model' };
  await state.view.setProps({ metadata });
  await flushPromises();
  late.resolve(result());
  await state.release();
  expect(state.writes).toHaveLength(0);
  await state.lift(firstId);
  await state.release();
  expect(state.reads.at(-1)!.body.modelRevision).toBe('next-model');
  expect(state.writes[0]).toMatchObject({ modelRevision: 'next-model' });
});

it('rejects a stale dragged record version and resolves the refreshed version on a new intent', async () => {
  const state = await board();
  await state.lift(firstId);
  state.records[0]!.version = 2;
  commitRecord(state.cache, structuredClone(state.records[0]!));
  await flushPromises();
  await state.release();
  expect(state.writes).toHaveLength(0);
  await state.lift(firstId);
  await state.release();
  expect(state.reads.at(-1)!.body.expectedVersion).toBe(2);
  expect(state.writes[0]).toMatchObject({ expectedVersion: 2 });
});

it('refreshes active policy on related changes without resolving any other visible records', async () => {
  const state = await board();
  await state.lift(firstId);
  expect(state.reads).toHaveLength(1);
  await invalidateRecords(state.cache, { Unrelated: ['x'] });
  expect(state.reads).toHaveLength(1);
  await invalidateRecords(state.cache, { Client: ['c'] });
  await flushPromises();
  expect(state.reads).toHaveLength(2);
  expect(state.reads.every((request) => request.body.recordId === firstId)).toBe(true);
  await state.cancel();
});
