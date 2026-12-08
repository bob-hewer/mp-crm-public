// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter, routeLocationKey, START_LOCATION } from 'vue-router';
import { DOMWrapper, flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import RecordField from '@core/records/views/RecordField.vue';
import { ApiError } from '@core/http/errors';
import { sameValue } from '@core/records/value-equality';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import FieldEditingNotice from '@core/fields/FieldEditingNotice.vue';
import { RichTextHandler } from '@core/fields/handlers/rich-text-handler';
import RichTextValue from '@core/fields/views/RichTextValue.vue';
import RichTextEditor from '@core/fields/views/RichTextEditor.vue';
import { richTextBlocksPort } from '@core/fields/rich-text-blocks';
import { createRichTextBlocks } from '../../src/bootstrap/rich-text';
import { fieldsPort, recordsPort } from '@core/runtime/ports';
import { useRecordActions } from '@core/records/use-record-actions';
import { FieldHighlights } from '@core/fields/field-highlight';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { field, object } from './fixtures';
import serverDocument from '../fixtures/rich-text-document-jsonb.json';

vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
const notify = vi.fn();
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: notify }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/forms/RemoteFieldChange.vue', () => ({
  default: { template: '<span data-remote-change />' },
}));
const input = defineComponent({
  props: ['input', 'disabled', 'field'],
  emits: ['change'],
  setup(props, { emit }) {
    return () =>
      h('textarea', {
        value: props.input,
        disabled: props.disabled,
        'data-field': props.field.key,
        onInput: (event: Event) => emit('change', (event.target as HTMLTextAreaElement).value),
      });
  },
});
let wrapper: VueWrapper | undefined;
let cache: QueryClient | undefined;
afterEach(() => {
  wrapper?.unmount();
  cache?.clear();
  vi.useRealTimers();
  notify.mockClear();
});
const body = (text: string) => ({
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
});
async function retryButton(view: VueWrapper) {
  view.get<HTMLTextAreaElement>('textarea[data-field="body"]').element.focus();
  await flushPromises();
  const button = document.querySelector<HTMLButtonElement>('[data-retry-field]');
  expect(button).not.toBeNull();
  return new DOMWrapper(button!);
}
async function blurField(view: VueWrapper, key = 'body') {
  const control = view.get<HTMLTextAreaElement>(`textarea[data-field="${key}"]`).element;
  control.focus();
  control.blur();
  await flushPromises();
}

function setup(
  options: {
    readonly?: boolean;
    write?: () => Promise<void>;
    card?: boolean;
    editing?: FieldEditing;
    prepare?: () => Promise<boolean>;
  } = {},
) {
  vi.useFakeTimers();
  const readOnlyCard = options.card && options.readonly;
  const router = readOnlyCard
    ? createRouter({
        history: createMemoryHistory(),
        routes: [{ path: '/', component: { template: '<span />' } }],
      })
    : undefined;
  if (router) void router.push('/');
  const metadata = object([
    field('body', 'rich_text', { uiEditable: !options.readonly }),
    field('second', 'rich_text'),
  ]);
  const row = ref<RecordEnvelope>({
    objectKey: 'WorkItem',
    id: '12345678-1234-4234-8234-123456789abc',
    version: 1,
    values: { body: structuredClone(serverDocument), second: body('Second'), name: 'Name' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  });
  const update = vi.fn(
    async (_key: string, _id: string, version: number, _revision: string, values: RecordValues) => {
      await options.write?.();
      if (version !== row.value.version) throw new Error('Version conflict');
      const saved: RecordEnvelope = {
        ...row.value,
        version: version + 1,
        values: { ...row.value.values, ...values },
      };
      row.value = saved;
      return saved;
    },
  );
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  cache.setQueryData(['records', 'WorkItem', 'one', row.value.id], row.value);
  let actions!: ReturnType<typeof useRecordActions>;
  wrapper = mount(
    defineComponent({
      setup() {
        actions = useRecordActions();
        return () =>
          h(
            RecordDraftScope,
            { metadata, record: row.value },
            {
              default: () =>
                metadata.fields.map((item) =>
                  options.card
                    ? h(RecordField, { field: item, metadata, record: row.value })
                    : h(InlineFieldEditor, {
                        field: item,
                        metadata,
                        record: row.value,
                        value: row.value.values[item.key],
                        objectKey: metadata.key,
                        modelRevision: metadata.modelRevision,
                        automatic: true,
                        readOnly: !item.uiEditable,
                        autosave: (values: RecordValues, baseline: unknown) =>
                          actions.updateQueued(
                            () => row.value,
                            values,
                            metadata.modelRevision,
                            (record) =>
                              item.uiEditable && sameValue(record.values[item.key], baseline),
                            undefined,
                            { errorMode: 'throw' },
                          ),
                      }),
                ),
            },
          );
      },
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }], ...(router ? [router] : [])],
        provide: {
          [routeLocationKey as symbol]: START_LOCATION,
          ...(options.prepare
            ? {
                [fieldEditingPort as symbol]: {
                  states: new Map(),
                  participants: new Map(),
                  watch: () => () => {},
                  begin: () => undefined,
                  end: vi.fn(),
                  prepare: options.prepare,
                  saving: vi.fn(),
                  committed: vi.fn(),
                  failed: vi.fn(),
                },
              }
            : {}),
          ...(options.editing ? { [fieldEditingPort as symbol]: options.editing } : {}),
          [richTextBlocksPort as symbol]: readOnlyCard
            ? createRichTextBlocks()
            : { extensions: [], suggestions: [] },
          [fieldsPort as symbol]: {
            resolve: (field: { key: string }) => ({
              handler: new RichTextHandler(),
              edit: readOnlyCard && field.key === 'body' ? RichTextEditor : input,
              read: RichTextValue,
            }),
          },
          [recordsPort as symbol]: {
            get: async () => row.value,
            update,
            changes: vi.fn(async () => ({ record: row.value, fields: [] })),
          },
        },
        stubs: { UIcon: true, UTooltip: { template: '<span><slot /></span>' } },
      },
    },
  );
  return { row, update, actions, wrapper, cache };
}

it.each([
  ['lease', 'new'],
  ['queue', 'new'],
  ['lease', 'original'],
  ['queue', 'original'],
])('retains a %s rich-text draft with %s input', async (wait, next) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const test = setup({
    card: true,
    ...(wait === 'lease'
      ? {
          prepare: async () => {
            await gate;
            return false;
          },
        }
      : {}),
    ...(wait === 'queue' ? { write: () => gate } : {}),
  });
  const blocker =
    wait === 'queue'
      ? test.actions.update(test.row.value, { second: body('Other field') }, 'model-revision')
      : undefined;
  const field = test.wrapper.get('[data-field-key="body"]');
  await field.trigger('click');
  const control = field.get('textarea');
  const later = next === 'original' ? structuredClone(serverDocument) : body('B');
  await control.setValue(JSON.stringify(body('A')));
  await control.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  await control.setValue(JSON.stringify(later));
  release();
  await blocker;
  await flushPromises();
  expect(control.element.value).toBe(JSON.stringify(later));
  const scope = test.wrapper.findComponent(RecordDraftScope);
  expect(scope.vm.snapshot().original.body).toEqual(body('A'));
  expect(scope.vm.snapshot().entries.body?.input).toBe(JSON.stringify(later));
  await control.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(test.row.value.values.body).toEqual(later);
  expect(test.update.mock.calls.map((call) => call[2])).toEqual(
    wait === 'queue' ? [1, 2, 3] : [1, 2],
  );
  expect(scope.vm.snapshot().entries).toEqual({});
});

it('retains the disabled rich editor outside cards without writing', async () => {
  const test = setup({ readonly: true });
  await flushPromises();
  expect(test.wrapper.findAll('textarea')).toHaveLength(2);
  expect(test.wrapper.get('textarea[data-field="body"]').attributes('disabled')).toBeDefined();
  expect(test.wrapper.find('[aria-label="edit"]').exists()).toBe(false);
  await vi.advanceTimersByTimeAsync(1600);
  expect(test.update).not.toHaveBeenCalled();
});

it('renders a native readonly rich-text control without editing actions or writes', async () => {
  const test = setup({ readonly: true, card: true });
  await flushPromises();
  const field = test.wrapper.get('[data-field-key="body"]');
  const document = field.get('.rich-text-document--read');
  expect(document.get('[role="textbox"]').attributes('contenteditable')).toBe('false');
  expect(document.find('[role="toolbar"]').exists()).toBe(false);
  expect(document.get('h1').text()).toBe('Heading');
  expect(document.get('strong').text()).toBe('Bold');
  expect(field.find('textarea, [contenteditable="true"], [aria-label="edit"]').exists()).toBe(
    false,
  );
  expect(test.wrapper.get('textarea[data-field="second"]').attributes('disabled')).toBeUndefined();
  await document.trigger('click');
  await vi.advanceTimersByTimeAsync(1600);
  expect(test.update).not.toHaveBeenCalled();
  expect(test.row.value.values.body).toEqual(serverDocument);
});

it('card rich text cancels on Escape and commits on Enter without automatic writes', async () => {
  const test = setup({ card: true });
  const field = test.wrapper.get('[data-field-key="body"]');
  await field.trigger('click');
  const input = field.get('textarea');
  await input.setValue(JSON.stringify(body('Cancelled')));
  await vi.advanceTimersByTimeAsync(1600);
  expect(test.update).not.toHaveBeenCalled();
  await input.trigger('keydown', { key: 'Escape' });
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries).toEqual({});
  await field.trigger('click');
  expect(input.element.value).toBe(JSON.stringify(serverDocument));
  await input.setValue(JSON.stringify(body('Committed')));
  await input.trigger('keydown', { key: 'Enter', shiftKey: true });
  expect(test.update).not.toHaveBeenCalled();
  await input.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(test.update.mock.calls.map((call) => call[2])).toEqual([1]);
  expect(test.row.value.values.body).toEqual(body('Committed'));
  expect(field.getComponent(InlineFieldEditor).attributes('data-focused') === 'true').toBe(false);
});

it('serializes two rich fields after a normal record write using committed versions', async () => {
  let complete!: () => void;
  let first = true;
  const test = setup({
    write: () =>
      first
        ? ((first = false), new Promise<void>((resolve) => (complete = resolve)))
        : Promise.resolve(),
  });
  await flushPromises();
  const normal = test.actions.update(test.row.value, { name: 'Normal update' }, 'model-revision');
  await test.wrapper.get('textarea[data-field="body"]').setValue(JSON.stringify(body('One')));
  await test.wrapper.get('textarea[data-field="second"]').setValue(JSON.stringify(body('Two')));
  await blurField(test.wrapper);
  await blurField(test.wrapper, 'second');
  await flushPromises();
  expect(test.update).toHaveBeenCalledTimes(1);
  expect(test.wrapper.findComponent(RecordDraftScope).vm.busy).toBe(true);
  complete();
  await normal;
  await flushPromises();
  expect(test.update.mock.calls.map((call) => call[2])).toEqual([1, 2, 3]);
  expect(test.row.value.values).toMatchObject({
    body: body('One'),
    second: body('Two'),
    name: 'Normal update',
  });
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries).toEqual({});
  expect(notify).not.toHaveBeenCalled();
});

it('preserves typing during an in-flight save and saves the newer draft next', async () => {
  let complete!: () => void;
  let first = true;
  const test = setup({
    write: () =>
      first
        ? ((first = false), new Promise<void>((resolve) => (complete = resolve)))
        : Promise.resolve(),
  });
  await flushPromises();
  await test.wrapper.get('textarea[data-field="body"]').setValue(JSON.stringify(body('First')));
  await blurField(test.wrapper);
  await flushPromises();
  expect(test.wrapper.get('textarea[data-field="body"]').attributes('disabled')).toBeUndefined();
  await test.wrapper.get('textarea[data-field="body"]').setValue(JSON.stringify(body('Newer')));
  complete();
  await flushPromises();
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries.body).toBeDefined();
  expect(test.wrapper.findComponent(FieldEditingNotice).props('participant')).toBeUndefined();
  expect(test.wrapper.get<HTMLTextAreaElement>('textarea[data-field="body"]').element.value).toBe(
    JSON.stringify(body('Newer')),
  );
  await blurField(test.wrapper);
  await flushPromises();
  await flushPromises();
  expect(test.update.mock.calls.map((call) => call[2])).toEqual([1, 2]);
  expect(test.row.value.values.body).toEqual(body('Newer'));
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries).toEqual({});
});

it('pauses on a same-field remote change, preserving the local draft', async () => {
  const test = setup();
  await flushPromises();
  await test.wrapper.get('textarea[data-field="body"]').setValue(JSON.stringify(body('Mine')));
  test.row.value = {
    ...test.row.value,
    version: 2,
    values: { ...test.row.value.values, body: body('Theirs') },
  };
  await blurField(test.wrapper);
  await flushPromises();
  await flushPromises();
  expect(test.update).not.toHaveBeenCalled();
  expect(test.wrapper.get<HTMLTextAreaElement>('textarea[data-field="body"]').element.value).toBe(
    JSON.stringify(body('Mine')),
  );
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries.body).toBeDefined();
  expect(test.wrapper.get('[data-field-error]').text()).toBe('inlineSaveFailed');
  expect((await retryButton(test.wrapper)).isVisible()).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1600);
  expect(test.update).not.toHaveBeenCalled();
});

it('checks the field baseline again after waiting for another writer', async () => {
  let complete!: () => void;
  const test = setup({ write: () => new Promise<void>((resolve) => (complete = resolve)) });
  await flushPromises();
  const normal = test.actions.update(test.row.value, { body: body('Theirs') }, 'model-revision');
  await test.wrapper.get('textarea[data-field="body"]').setValue(JSON.stringify(body('Mine')));
  await blurField(test.wrapper);
  await flushPromises();
  expect(test.update).toHaveBeenCalledTimes(1);
  complete();
  await normal;
  await flushPromises();
  expect(test.update).toHaveBeenCalledTimes(1);
  expect(test.row.value.values.body).toEqual(body('Theirs'));
  expect(test.wrapper.get<HTMLTextAreaElement>('textarea[data-field="body"]').element.value).toBe(
    JSON.stringify(body('Mine')),
  );
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries.body).toBeDefined();
  expect(test.wrapper.get('[data-field-error]').text()).toBe('inlineSaveFailed');
  expect((await retryButton(test.wrapper)).isVisible()).toBe(true);
  expect(notify).not.toHaveBeenCalled();
});

it('keeps a failed draft and retries only after the retry button', async () => {
  let failed = true;
  const test = setup({
    write: async () => {
      if (failed) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    },
  });
  await flushPromises();
  await test.wrapper.get('textarea[data-field="body"]').setValue(JSON.stringify(body('Draft')));
  await blurField(test.wrapper);
  await flushPromises();
  await flushPromises();
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries.body).toBeDefined();
  expect(test.wrapper.get('[data-field-error]').text()).toBe(
    'Повторите попытку, когда сервис станет доступен.',
  );
  expect(notify).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1600);
  expect(test.update).toHaveBeenCalledTimes(1);
  failed = false;
  await (await retryButton(test.wrapper)).trigger('click');
  await flushPromises();
  expect(test.update).toHaveBeenCalledTimes(2);
  expect(test.row.value.values.body).toEqual(body('Draft'));
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries).toEqual({});
});

it('rearms a failed autosave only after a real correction and saves it on blur', async () => {
  let failed = true;
  const test = setup({
    write: async () => {
      if (failed) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    },
  });
  await flushPromises();
  const control = test.wrapper.get<HTMLTextAreaElement>('textarea[data-field="body"]');
  const initial = structuredClone(serverDocument);
  await control.setValue(JSON.stringify(body('First draft')));
  await blurField(test.wrapper);
  await flushPromises();
  expect(test.update).toHaveBeenCalledTimes(1);
  expect(test.wrapper.get('[data-field-error]').text()).toBe(
    'Повторите попытку, когда сервис станет доступен.',
  );
  expect(test.row.value.values.body).toEqual(initial);
  // A duplicate input event and another blur must not retry the failed value.
  await control.trigger('input');
  await blurField(test.wrapper);
  await vi.advanceTimersByTimeAsync(1600);
  expect(test.update).toHaveBeenCalledTimes(1);
  expect(test.wrapper.get('[data-field-error]').text()).toBe(
    'Повторите попытку, когда сервис станет доступен.',
  );
  failed = false;
  await control.setValue(JSON.stringify(body('Corrected draft')));
  await blurField(test.wrapper);
  await flushPromises();
  expect(test.update).toHaveBeenCalledTimes(2);
  expect(test.row.value.values.body).toEqual(body('Corrected draft'));
  expect(test.wrapper.find('[data-field-error]').exists()).toBe(false);
  expect(test.wrapper.findComponent(RecordDraftScope).vm.snapshot().entries).toEqual({});
  expect(notify).not.toHaveBeenCalled();
});

it.each([false, true])(
  'rebases a stale description only if its baseline is current (remote edit %s)',
  async (remoteEdit) => {
    const { actions, update, row } = setup();
    const initial = {
      ...row.value,
      objectKey: 'Task',
      values: { descriptionMarkdown: 'original' },
    };
    row.value = {
      ...initial,
      version: 2,
      values: { descriptionMarkdown: remoteEdit ? 'remote' : 'original' },
    };
    update.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'Stale version'));
    const saving = actions.updateQueued(
      () => initial,
      { descriptionMarkdown: 'mine' },
      'revision',
      (latest) => latest.values['descriptionMarkdown'] === 'original',
    );
    if (remoteEdit) await expect(saving).rejects.toMatchObject({ status: 409 });
    else await expect(saving).resolves.toMatchObject({ version: 3 });
    expect(update).toHaveBeenCalledTimes(remoteEdit ? 1 : 2);
    expect(row.value.values['descriptionMarkdown']).toBe(remoteEdit ? 'remote' : 'mine');
  },
);

it('registers a fresh editing token for each autosave without leaving the field', async () => {
  const service = new FieldEditing(new QueryClient(), new FieldHighlights());
  const consumed = new Set<string>();
  service.attach((message) => {
    const { requestId } = JSON.parse(message);
    void Promise.resolve().then(() => service.receive({ type: 'field.ack', requestId }));
    return true;
  });
  service.connected();
  try {
    const test = setup({
      editing: service,
      write: async () => {
        const tokens = Object.values(JSON.parse(service.headers()['X-Field-Editing'] ?? '{}'));
        const token = tokens[0];
        if (typeof token !== 'string' || consumed.has(token))
          throw new Error('Consumed editing token');
        consumed.add(token);
      },
    });
    await flushPromises();
    const editor = test.wrapper.get('textarea[data-field="body"]');
    for (const text of ['First', 'Second']) {
      await editor.setValue(JSON.stringify(body(text)));
      await vi.advanceTimersByTimeAsync(900);
      await flushPromises();
      expect(test.row.value.values.body).toEqual(body(text));
    }
    expect(consumed.size).toBe(2);
  } finally {
    service.clear();
  }
});
