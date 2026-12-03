// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { cloneVNode, defineComponent, h, ref } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordField from '@core/records/views/RecordField.vue';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import { applyRelationDelta } from '@core/relations/relation-delta';
import TextEditor from '@core/fields/views/TextEditor.vue';
import { FieldEditing, fieldEditingPort, type FieldSnapshot } from '@core/fields/field-editing';
import { FieldHighlights, fieldAddressKey } from '@core/fields/field-highlight';
import { fieldsPort, recordsPort, metadataPort, relationsPort } from '@core/runtime/ports';
import RelationSection from '@core/relations/views/RelationSection.vue';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { IntegerHandler } from '@core/fields/handlers/integer-handler';
import { field, object, runtime } from './fixtures';

vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
beforeEach(() => setActivePinia(createPinia()));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({
  default: {
    props: ['open'],
    setup(
      props: { open: boolean },
      { slots }: { slots: Record<string, (() => ReturnType<typeof h>[]) | undefined> },
    ) {
      return () =>
        h('div', [
          ...(slots.default?.() ?? []).map((node) =>
            cloneVNode(node, { 'aria-expanded': String(props.open) }),
          ),
          ...(props.open ? (slots.content?.() ?? []) : []),
        ]);
    },
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot/></button>' },
}));
const control = defineComponent({
  props: ['input', 'variant', 'disabled', 'field'],
  emits: ['change'],
  setup:
    (props, { emit }) =>
    () =>
      h('input', {
        value: props.input,
        'data-field': props.field.key,
        'data-variant': props.variant,
        disabled: props.disabled,
        onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
      }),
});
let view: VueWrapper;
let cache: QueryClient;
let editing: FieldEditing;
const extraCleanup: (() => void)[] = [];
afterEach(() => {
  view?.unmount();
  editing?.clear();
  cache?.clear();
  extraCleanup.splice(0).forEach((dispose) => dispose());
});
function setup(calendar = false, relation = false, actualNotice = false, heading = false) {
  const metadata = object(
    calendar
      ? [
          field('start', 'datetime'),
          field('end', 'datetime'),
          field('duration', 'duration'),
          field('allDay', 'boolean'),
        ]
      : relation
        ? [field('links', 'relation_many')]
        : [field('name'), field('other')],
  );
  if (relation)
    metadata.relations = [
      {
        sourceObject: metadata.key,
        key: 'links',
        field: 'links',
        kind: 'many_to_many',
        direction: 'forward',
        relatedObjects: ['Target'],
        cardinality: 'many',
      },
    ];
  if (calendar)
    metadata.ui.recordViews.calendar = {
      enabled: true,
      startField: 'start',
      endField: 'end',
      durationField: 'duration',
      allDayField: 'allDay',
      startHour: 6,
      defaultView: 'week',
    };
  const row = ref<RecordEnvelope>({
    objectKey: metadata.key,
    id: '10000000-0000-4000-8000-000000000001',
    version: 1,
    values: calendar
      ? {
          start: '2026-10-04T07:00:00Z',
          end: '2026-10-04T08:00:00Z',
          duration: 3600,
          allDay: false,
        }
      : relation
        ? { links: [] }
        : { name: 'Before', other: 'Unchanged' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  });
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const key = ['records', metadata.key, 'one', row.value.id];
  cache.setQueryData(key, row.value);
  editing = new FieldEditing(cache, new FieldHighlights());
  const sent: { type: string; requestId: string; token?: string }[] = [];
  editing.attach((frame) => {
    sent.push(JSON.parse(frame));
    return true;
  });
  editing.connected();
  const update = vi.fn(
    async (_: string, _id: string, version: number, _rev: string, values: RecordValues) => {
      row.value = {
        ...row.value,
        version: version + 1,
        values: { ...row.value.values, ...values },
      };
      return row.value;
    },
  );
  view = mount(
    defineComponent({
      setup: () => () =>
        h(
          RecordDraftScope,
          { metadata, record: row.value },
          {
            default: () =>
              metadata.fields.map((descriptor) =>
                relation
                  ? h(RelationSection, {
                      relation: metadata.relations[0]!,
                      metadata,
                      record: row.value,
                    })
                  : h(RecordField, {
                      field: descriptor,
                      metadata,
                      record: row.value,
                      heading: heading && descriptor.key === 'name',
                    }),
              ),
          },
        ),
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [fieldEditingPort as symbol]: editing,
          [fieldsPort as symbol]: {
            resolve: (descriptor: (typeof metadata.fields)[number]) => ({
              ...runtime.resolve(descriptor),
              ...(descriptor.type === 'duration' ? { handler: new IntegerHandler() } : {}),
              edit: heading && descriptor.key === 'name' ? TextEditor : control,
            }),
          },
          [recordsPort as symbol]: { update },
          [metadataPort as symbol]: { object: vi.fn(async () => object()) },
          [relationsPort as symbol]: { query: vi.fn(async () => ({ items: [], total: 0 })) },
        },
        stubs: {
          CopyValueButton: true,
          FieldEditingNotice: actualNotice
            ? false
            : {
                emits: ['accept'],
                template:
                  '<button type="button" data-accept @click="$emit(\'accept\')">Принять</button>',
              },
          PreviewFieldValue: { props: ['value'], template: '<span>{{ value }}</span>' },
          RelationInput: {
            name: 'RelationInput',
            props: ['modelValue', 'disabled', 'controlDraft', 'editingActive'],
            emits: ['update:modelValue', 'loaded', 'pending'],
            mounted() {
              this.$emit('loaded', []);
            },
            template:
              '<input data-relation :disabled="disabled" :value="JSON.stringify(modelValue)" @input="$emit(\'update:modelValue\', JSON.parse($event.target.value))" />',
          },
        },
      },
    },
  );
  function snapshot(
    fieldKey: string,
    values = row.value.values,
    version = row.value.version,
    generation = 1,
  ): FieldSnapshot {
    return {
      objectKey: metadata.key,
      recordId: row.value.id,
      fieldKey,
      generation,
      exclusive: null,
      revoked: [],
      editors: [],
      value: values[fieldKey],
      record: { ...row.value, version, values },
    };
  }
  function receive(frame: FieldSnapshot) {
    editing.receive({ type: 'fields.changed', fields: [frame] });
    row.value = cache.getQueryData<RecordEnvelope>(key)!;
  }
  function acknowledge() {
    const begin = [...sent].reverse().find((frame) => frame.type === 'field.begin')!;
    editing.receive({ type: 'field.ack', requestId: begin.requestId });
  }
  return { row, update, sent, snapshot, receive, acknowledge };
}
it('keeps a relation card out of editing until the user focuses its control', async () => {
  const test = setup(false, true);
  await flushPromises();
  expect(editing.participants.size).toBe(0);
  expect(test.sent.some((frame) => frame.type === 'field.begin')).toBe(false);
  expect(view.getComponent({ name: 'RelationInput' }).props('editingActive')).toBe(false);
  await view.get('[data-relation]').trigger('focusin');
  expect(editing.participants.size).toBe(1);
  expect(test.sent.filter((frame) => frame.type === 'field.begin')).toHaveLength(1);
});
it('saves on actual blur with an open parallel-edit notice and publishes the committed value to the peer editor', async () => {
  const test = setup(false, false, true);
  const baseline = test.snapshot('name');
  test.receive(baseline);
  const peerCache = new QueryClient();
  peerCache.setQueryData(['records', baseline.objectKey, 'one', baseline.recordId], test.row.value);
  const peer = new FieldEditing(peerCache, new FieldHighlights());
  const sent: { type: string; requestId: string }[] = [];
  peer.attach((value) => {
    sent.push(JSON.parse(value));
    return true;
  });
  peer.connected();
  const second = peer.begin(baseline);
  peer.receive({
    type: 'field.ack',
    requestId: sent.find((row) => row.type === 'field.begin')!.requestId,
  });
  extraCleanup.push(() => {
    peer.clear();
    peerCache.clear();
  });
  const input = view.get<HTMLInputElement>('input[data-field="name"]');
  input.element.focus();
  await input.setValue('First committed value');
  test.acknowledge();
  await flushPromises();
  const first = [...editing.participants.values()][0]!;
  const parallel = {
    ...baseline,
    generation: 2,
    editors: [
      { token: first.token, actorId: crypto.randomUUID(), label: 'First editor', ordinal: 1 },
      { token: second.token, actorId: crypto.randomUUID(), label: 'Second editor', ordinal: 2 },
    ],
  };
  test.receive(parallel);
  peer.receive({ type: 'fields.changed', fields: [parallel] });
  await flushPromises();
  expect(
    view.get('[data-field-key="name"] .field-editing-anchor').attributes('aria-expanded'),
  ).toBe('true');
  expect(view.get('[data-field-key="name"] form').attributes('data-dirty')).toBe('true');
  const outside = document.createElement('input');
  document.body.append(outside);
  extraCleanup.push(() => outside.remove());
  outside.focus();
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
  expect(test.row.value.values.name).toBe('First committed value');
  const committed = { ...test.snapshot('name'), generation: 3, editors: [parallel.editors[1]!] };
  peer.receive({ type: 'records.changed', fields: [committed], relations: {} });
  expect(second.remote?.value).toBe('First committed value');
  expect(second.remote?.label).toBe('First editor');
  expect(editing.participants.size).toBe(0);
});
it('still defers blur saving while a real combobox menu is expanded, then saves when it closes', async () => {
  const test = setup();
  const input = view.get<HTMLInputElement>('input[data-field="name"]');
  input.element.focus();
  await input.setValue('Combobox choice');
  test.acknowledge();
  input.element.setAttribute('role', 'combobox');
  input.element.setAttribute('aria-expanded', 'true');
  const outside = document.createElement('input');
  document.body.append(outside);
  extraCleanup.push(() => outside.remove());
  outside.focus();
  await flushPromises();
  expect(test.update).not.toHaveBeenCalled();
  input.element.setAttribute('aria-expanded', 'false');
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
});
it('activates the ordinary field immediately, then waits for the background ACK only when saving', async () => {
  const test = setup();
  const input = view.get('input[data-field="name"]');
  await input.trigger('focusin');
  expect(input.attributes('data-variant')).toBe('outline');
  await input.setValue('Local');
  await input.trigger('focusout');
  await flushPromises();
  expect(test.update).not.toHaveBeenCalled();
  test.acknowledge();
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
  expect(test.row.value.values).toEqual({ name: 'Local', other: 'Unchanged' });
  expect(editing.participants.size).toBe(0);
});
it('keeps local typing during a committed remote update, then accepts it without a PATCH', async () => {
  const test = setup();
  test.receive(test.snapshot('name'));
  const input = view.get('input[data-field="name"]');
  await input.trigger('focusin');
  test.acknowledge();
  await input.setValue('Local');
  test.receive(test.snapshot('name', { name: 'Remote', other: 'Also changed' }, 2, 2));
  await flushPromises();
  expect((input.element as HTMLInputElement).value).toBe('Local');
  expect(test.row.value.values.other).toBe('Also changed');
  await view.get('[data-field-key="name"] [data-accept]').trigger('click');
  await flushPromises();
  expect((view.get('input[data-field="name"]').element as HTMLInputElement).value).toBe('Remote');
  expect(test.update).not.toHaveBeenCalled();
  expect(editing.participants.size).toBe(0);
});
it('keeps local typing after dismissing the remote notice and saves the local value', async () => {
  const test = setup();
  test.receive(test.snapshot('name'));
  const input = view.get('input[data-field="name"]');
  await input.trigger('focusin');
  test.acknowledge();
  await input.setValue('Keep mine');
  test.receive(test.snapshot('name', { name: 'Remote', other: 'Unchanged' }, 2, 2));
  await flushPromises();
  editing.dismissRemote([...editing.participants.values()][0]!);
  await input.trigger('focusout');
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
  expect(test.update.mock.calls[0]![2]).toBe(2);
  expect(test.update.mock.calls[0]![4]).toEqual({ name: 'Keep mine' });
  expect(test.row.value.values.name).toBe('Keep mine');
});

it('lets title IME consume Enter and Escape before the explicit save key', async () => {
  const test = setup(false, false, true, true);
  test.receive(test.snapshot('name'));
  const title = view.get<HTMLTextAreaElement>('textarea.record-heading-input');
  title.element.focus();
  await title.setValue('日本語');
  test.acknowledge();
  await flushPromises();
  for (const key of ['Enter', 'Escape']) {
    const event = new KeyboardEvent('keydown', {
      key,
      isComposing: true,
      bubbles: true,
      cancelable: true,
    });
    title.element.dispatchEvent(event);
    await flushPromises();
    expect(event.defaultPrevented).toBe(false);
    expect(title.element.value).toBe('日本語');
    expect(test.update).not.toHaveBeenCalled();
  }
  await title.trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
  expect(test.update.mock.calls[0]![4]).toEqual({ name: '日本語' });
});

it.each(['Enter', 'blur'] as const)(
  'retains the native title draft through a peer commit, keep-mine and %s',
  async (save) => {
    const test = setup(false, false, true, true);
    test.receive(test.snapshot('name'));
    const title = view.get<HTMLTextAreaElement>('textarea.record-heading-input');
    title.element.focus();
    await title.setValue('Мой несохранённый заголовок');
    test.acknowledge();
    await flushPromises();
    const participant = [...editing.participants.values()][0]!;
    test.receive({
      ...test.snapshot('name', { name: 'Чужой сохранённый заголовок', other: 'Unchanged' }, 2, 2),
      editors: [
        {
          token: participant.token,
          actorId: crypto.randomUUID(),
          label: 'Second editor',
          ordinal: 2,
        },
      ],
    });
    await flushPromises();
    expect(view.get('textarea.record-heading-input').element).toBe(title.element);
    expect(title.element.value).toBe('Мой несохранённый заголовок');
    const keep = view.findAll('button').find((button) => button.text() === 'Оставить своё');
    expect(keep).toBeDefined();
    await keep!.trigger('click');
    expect(title.element.value).toBe('Мой несохранённый заголовок');
    if (save === 'Enter') await title.trigger('keydown', { key: 'Enter' });
    else title.element.blur();
    await flushPromises();
    expect(test.update).toHaveBeenCalledOnce();
    expect(test.update.mock.calls[0]![2]).toBe(2);
    expect(test.update.mock.calls[0]![4]).toEqual({ name: 'Мой несохранённый заголовок' });
  },
);

it.each(['unchanged value', 'cleared search'])(
  'clears the relation draft and controls after Enter with %s, without a PATCH',
  async (scenario) => {
    const test = setup(false, true);
    await flushPromises();
    const input = view.get('[data-relation]');
    await input.trigger('focusin');
    test.acknowledge();
    const editor = view.findComponent({ name: 'RelationInput' });
    if (scenario === 'unchanged value') await input.setValue('[]');
    editor.vm.$emit('pending', { input: '[]', search: 'unfinished', invalid: true });
    await flushPromises();
    const notifications = useNotificationHistory().entries.length;
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    const error = view.get('[data-field-error]');
    expect(error.text()).toBe('Выберите запись или очистите строку поиска');
    expect(error.classes()).toContain('sr-only');
    expect(useNotificationHistory().entries).toHaveLength(notifications);
    expect(editor.props('editingActive')).toBe(true);
    expect(test.update).not.toHaveBeenCalled();
    editor.vm.$emit('pending', { input: '[]', search: '', invalid: false });
    await flushPromises();
    await input.trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(test.update).not.toHaveBeenCalled();
    expect(editor.props('editingActive')).toBe(false);
    expect(editor.props('controlDraft')).toBeUndefined();
    expect(view.findComponent(RecordDraftScope).vm.snapshot()).toEqual({
      entries: {},
      original: {},
    });
  },
);
it('ejects typed input without saving and installs the committed value', async () => {
  const test = setup();
  test.receive(test.snapshot('name'));
  await view.get('input[data-field="name"]').trigger('focusin');
  test.acknowledge();
  await view.get('input[data-field="name"]').setValue('Discard me');
  const participant = [...editing.participants.values()][0]!;
  test.receive({
    ...test.snapshot('name', { name: 'Remote', other: 'Unchanged' }, 2, 2),
    revoked: [participant.token],
  });
  await flushPromises();
  await view.get('input[data-field="name"]').trigger('focusout');
  await flushPromises();
  expect(test.update).not.toHaveBeenCalled();
  expect((view.get('input[data-field="name"]').element as HTMLInputElement).value).toBe('Remote');
  expect(editing.participants.size).toBe(0);
});
it('sends only the edited calendar intention so the server can derive companions from the latest interval', async () => {
  const test = setup(true);
  const input = view.get('input[data-field="start"]');
  await input.trigger('focusin');
  test.acknowledge();
  await input.setValue('2026-10-05T07:00:00Z');
  await input.trigger('focusout');
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
  expect(test.update.mock.calls[0]![4]).toEqual({ start: '2026-10-05T07:00:00Z' });
  expect(editing.participants.has(fieldAddressKey(test.snapshot('start')))).toBe(false);
});
it('submits one relation intent when blur bubbles while field registration is pending', async () => {
  const test = setup(false, true);
  await flushPromises();
  const input = view.get('[data-relation]');
  await input.trigger('focusin');
  await input.setValue(JSON.stringify(['20000000-0000-4000-8000-000000000001']));
  await input.trigger('focusout');
  await flushPromises();
  expect(test.update).not.toHaveBeenCalled();
  test.acknowledge();
  await flushPromises();
  expect(test.update).toHaveBeenCalledOnce();
});
it('refreshes an untouched relation, preserves changed input, and uses the accepted value on the next edit', async () => {
  const test = setup(false, true);
  await flushPromises();
  test.receive(test.snapshot('links'));
  const first = '20000000-0000-4000-8000-000000000001';
  const second = '20000000-0000-4000-8000-000000000002';
  test.receive(test.snapshot('links', { links: [first] }, 2, 2));
  await flushPromises();
  expect((view.get('[data-relation]').element as HTMLInputElement).value).toBe(
    JSON.stringify([first]),
  );
  await view.get('[data-relation]').trigger('focusin');
  test.acknowledge();
  await view.get('[data-relation]').setValue(JSON.stringify([first, second]));
  test.receive(test.snapshot('links', { links: [] }, 3, 3));
  await flushPromises();
  expect((view.get('[data-relation]').element as HTMLInputElement).value).toBe(
    JSON.stringify([first, second]),
  );
  await view.get('[data-accept]').trigger('click');
  await flushPromises();
  expect((view.get('[data-relation]').element as HTMLInputElement).value).toBe('[]');
  expect(test.update).not.toHaveBeenCalled();
  await view.get('[data-relation]').trigger('focusin');
  test.acknowledge();
  await view.get('[data-relation]').setValue(JSON.stringify([second]));
  let release!: () => void;
  test.update.mockImplementationOnce(async (_key, _id, version, _revision, values) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    expect(values).toEqual({ links: { add: [second], remove: [] } });
    test.row.value = {
      ...test.row.value,
      version: version + 1,
      values: {
        ...values,
        links: applyRelationDelta(test.row.value.values.links, values.links) ?? values.links,
      },
    };
    return test.row.value;
  });
  await view.get('[data-relation]').trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(view.get('[data-relation]').attributes('disabled')).toBeDefined();
  expect(test.update.mock.calls[0]![4]).toEqual({ links: { add: [second], remove: [] } });
  release();
  await flushPromises();
  expect(test.row.value.values.links).toEqual([second]);
  expect(editing.participants.size).toBe(0);
});
