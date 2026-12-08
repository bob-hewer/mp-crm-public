// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, defineComponent, h, reactive, ref } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RelationInput from '@core/relations/views/RelationInput.vue';
import { recordOpeningView } from '@core/records/record-card-view';
import RecordForm from '@core/forms/RecordForm.vue';
import RelationSection from '@core/relations/views/RelationSection.vue';
import {
  filterBuilderViewPort,
  fieldsPort,
  metadataPort,
  recordCreationViewPort,
  recordsPort,
  relationsPort,
} from '@core/runtime/ports';
import type { RecordEnvelope } from '@core/records/contracts';
import type {
  FieldDescriptor,
  ObjectDescriptor,
  RelationDescriptor,
} from '@core/metadata/contracts';
import { fieldEditingPort } from '@core/fields/field-editing';
import { fieldAddressKey } from '@core/fields/field-highlight';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import { field, object, runtime } from './fixtures';
import {
  collectionPreviewContext,
  createCollectionPreview,
} from '@core/ui/collection-preview-context';

function integratedSection(
  count = 51,
  writable = true,
  controlOnly = false,
  rules?: FieldDescriptor['rules'],
) {
  const metadata = object([field('name'), field('related', 'relation_many', { rules })]);
  metadata.modelRevision = 'a'.repeat(64);
  metadata.actions.update = writable;
  const relation: RelationDescriptor = {
    sourceObject: metadata.key,
    key: 'related',
    field: 'related',
    kind: 'many_to_many',
    direction: 'forward',
    relatedObjects: ['Target'],
    cardinality: 'many',
  };
  metadata.relations = [relation];
  const linked = Array.from({ length: count }, (_, index) => target(`Saved ${index}`));
  const source = ref(target('Source', metadata.key));
  const address = { objectKey: metadata.key, recordId: source.value.id, fieldKey: relation.field };
  const states = reactive(
    new Map([
      [
        fieldAddressKey(address),
        {
          ...address,
          generation: 1,
          exclusive: null,
          editors: [],
          revoked: [],
          record: source.value,
          value: linked.slice(0, 50).map((row) => row.id),
        },
      ],
    ]),
  );
  const presence = states.get(fieldAddressKey(address))!;
  states.clear();
  let complete!: (value: object) => void;
  const fieldValue = vi.fn(
    () =>
      new Promise<object>((resolve) => {
        complete = resolve;
      }),
  );
  const snapshot = (ids = linked.map((row) => row.id), version = source.value.version) => ({
    ...address,
    atVersion: version,
    modelRevision: metadata.modelRevision,
    policyRevision: 1,
    value: ids,
  });
  const query = vi.fn(
    async (input: {
      selectedIds?: string[];
      recordIds?: string[];
      query: { search?: string; offset: number; limit: number };
    }) => {
      const ids = input.selectedIds ?? input.recordIds;
      const matches = linked.filter(
        (row) =>
          (!ids || ids.includes(row.id)) &&
          (!input.query.search || String(row.values.name).includes(input.query.search)),
      );
      return {
        items: matches.slice(input.query.offset, input.query.offset + input.query.limit),
        total: matches.length,
        policyRevision: 1,
      };
    },
  );
  const update = vi.fn(
    async (
      _key: string,
      _id: string,
      _version: number,
      _model: string,
      _values: Record<string, unknown>,
    ) => ({ ...source.value, version: source.value.version + 1 }),
  );
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  cache.setQueryData(['metadata', 'object', metadata.key], metadata);
  view = mount(
    defineComponent({
      setup: () => () => h(RelationSection, { record: source.value, metadata, relation }),
    }),
    {
      attachTo: document.body,
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [metadataPort as symbol]: { object: async () => ({ ...object(), key: 'Target' }) },
          ...(controlOnly
            ? {
                [inlineDraftContext as symbol]: {
                  get: () => ({
                    value: linked.slice(0, 50).map((row) => row.id),
                    original: linked.slice(0, 50).map((row) => row.id),
                    valid: false,
                    entry: {
                      state: 'value',
                      input: '',
                      controls: { input: '', search: 'Typed target', invalid: true },
                    },
                  }),
                  clear: vi.fn(),
                  change: vi.fn(),
                },
              }
            : {}),
          [recordsPort as symbol]: { fieldValue, update, labels: async () => ({ items: [] }) },
          [relationsPort as symbol]: {
            query,
            candidates: async () => ({ items: [], total: 0, policyRevision: 1 }),
          },
          [filterBuilderViewPort as symbol]: { template: '<div />' },
          [recordCreationViewPort as symbol]: { resolve: () => undefined },
          [fieldEditingPort as symbol]: {
            states,
            watch: () => () => {},
            end: vi.fn(),
            begin: () => ({
              address,
              token: crypto.randomUUID(),
              registered: true,
              revoked: false,
              saving: false,
              ready: Promise.resolve(),
            }),
            prepare: async () => false,
            saving: vi.fn(),
            committed: vi.fn(),
            failed: vi.fn(),
          },
        },
        stubs: {
          ImageValue: true,
          RouterLink: { template: '<a><slot /></a>' },
          FieldEditingNotice: true,
          CopyValueButton: true,
          ClearValueButton: {
            emits: ['clear'],
            template: '<button :aria-label="$attrs.label" @click="$emit(\'clear\')">Clear</button>',
          },
        },
      },
    },
  );
  return {
    linked,
    source,
    states,
    presence,
    address,
    fieldValue,
    query,
    update,
    snapshot,
    complete: (value = snapshot()) => complete(value),
  };
}

it('loads only the membership and selected labels consumed by a writable section', async () => {
  const test = integratedSection();
  await flushPromises();
  expect(test.fieldValue).toHaveBeenCalledOnce();
  expect(test.query).not.toHaveBeenCalled();
  const input = view.get('input[aria-label="related"]');
  expect(input.attributes('readonly')).toBeDefined();
  expect(input.attributes('disabled')).toBeUndefined();
  (input.element as HTMLInputElement).focus();
  test.complete();
  await flushPromises();
  expect(document.activeElement).toBe(input.element);
  expect(test.query).toHaveBeenCalledOnce();
  expect(test.query.mock.calls[0]![0].recordIds).toHaveLength(50);
});

it('keeps the selected-membership search while focusing its matched row', async () => {
  const test = integratedSection(1000);
  await expect.poll(() => test.fieldValue.mock.calls.length).toBe(1);
  test.complete();
  const first = () => view.find<HTMLInputElement>('input[aria-label="related 1"]');
  await expect.poll(() => first().exists() && first().element.value).toBe('Saved 0');
  const label = '[aria-label="Поиск связанных записей"]';
  view.get<HTMLButtonElement>(`button${label}`).element.click();
  await expect.poll(() => view.find(`input${label}`).exists()).toBe(true);
  const search = view.get(`input${label}`);
  await search.trigger('focusin');
  await search.setValue('Saved 999');
  await expect.poll(() => first().exists() && first().element.value).toBe('Saved 999');
  const match = first();
  await search.trigger('focusout', { relatedTarget: match.element });
  await flushPromises();
  expect((search.element as HTMLInputElement).value).toBe('Saved 999');
  expect((view.get('input[aria-label="related 1"]').element as HTMLInputElement).value).toBe(
    'Saved 999',
  );
});

const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock('@nuxt/ui/composables', () => ({ useToast: () => ({ add: vi.fn() }) }));
vi.mock('@core/layouts/use-mobile-layout', () => ({
  useMobileLayout: () => computed(() => viewport.mobile),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
    timeZone: ref('UTC'),
    locale: ref('en'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: vi.fn(), success: vi.fn() }),
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: defineComponent({
    inheritAttrs: false,
    props: ['modelValue', 'ui'],
    emits: ['update:modelValue'],
    setup(props, { attrs, emit, slots }) {
      return () =>
        h('div', [
          h('input', {
            ...attrs,
            value: props.modelValue,
            onInput: (event: Event) =>
              emit('update:modelValue', (event.target as HTMLInputElement).value),
          }),
          slots.default?.(),
          slots['trailing']?.(),
        ]);
    },
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({ default: { template: '<select />' } }));
vi.mock('@nuxt/ui/components/Popover.vue', () => ({
  default: {
    props: ['open', 'reference'],
    template: '<div><slot /><div v-if="open" data-popover><slot name="content" /></div></div>',
  },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template:
      '<div v-if="open" data-surface="modal"><slot name="content"><slot name="body" /></slot></div>',
  },
}));
vi.mock('@nuxt/ui/components/Drawer.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" data-surface="drawer"><slot name="body" /></div>',
  },
}));

let view: VueWrapper;
let cache: QueryClient;
beforeEach(() => {
  viewport.mobile = false;
});
afterEach(() => {
  view?.unmount();
  cache?.clear();
});

function target(name: string, objectKey = 'Target'): RecordEnvelope {
  return {
    id: crypto.randomUUID(),
    objectKey,
    version: 1,
    values: { name },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
}
function editor(
  cardinality: 'one' | 'many' = 'one',
  objectKey = 'Target',
  count = 0,
  hydrated = false,
) {
  const relationField = field('related', cardinality === 'many' ? 'relation_many' : 'relation');
  const metadata = object([relationField]);
  const descriptor = { ...object(), key: objectKey };
  const relation: RelationDescriptor = {
    sourceObject: metadata.key,
    key: 'related',
    field: 'related',
    kind: cardinality === 'many' ? 'many_to_many' : 'many_to_one',
    direction: 'forward',
    relatedObjects: [objectKey],
    cardinality,
  };
  metadata.relations = [relation];
  metadata.modelRevision = 'a'.repeat(64);
  const linked = Array.from({ length: count }, (_, index) => target(`Saved ${index}`, objectKey));
  const source = target('Source', metadata.key);
  const fieldValue = vi.fn(async () => ({
    objectKey: metadata.key,
    recordId: source.id,
    fieldKey: relation.field,
    atVersion: source.version,
    modelRevision: metadata.modelRevision,
    policyRevision: metadata.policyRevision,
    value: linked.map((item) => item.id),
  }));
  const titleLabels = vi.fn(async () => ({ items: [] }));
  const targets = [target('First target', objectKey), target('Second target', objectKey)];
  const query = vi.fn(
    async (input: {
      recordIds?: string[];
      selectedIds?: string[];
      query?: { search?: string; offset?: number; limit?: number };
    }) => {
      const identities = input.selectedIds ?? input.recordIds;
      const rows = (identities === undefined ? linked : [...linked, ...targets])
        .filter((item) => identities === undefined || identities.includes(item.id))
        .filter(
          (item) =>
            !input.query?.search || String(item.values['name']).includes(input.query.search),
        );
      const offset = input.query?.offset ?? 0;
      return {
        items: rows.slice(offset, offset + (input.query?.limit ?? 50)),
        total: rows.length,
        policyRevision: 1,
      };
    },
  );
  const draftQuery = vi.fn(query.getMockImplementation()!);
  const candidates = vi.fn(async (_input?: unknown) => ({
    items: targets,
    total: 2,
    policyRevision: 1,
  }));
  const createView = {
    name: 'TargetCreateFixture',
    emits: ['created', 'cancel'],
    template: '<div data-create-form />',
  };
  const openingView = defineComponent({
    props: ['objectKey', 'values', 'related', 'context'],
    emits: ['created', 'close'],
    setup(props, { emit }) {
      return () =>
        h(createView, {
          objectKey: props.objectKey,
          initialValues: props.values,
          card: true,
          related: props.related,
          notifyOnLeave: true,
          onCreated: (record: RecordEnvelope) => {
            emit('created', record);
            emit('close');
          },
          onCancel: () => emit('close'),
        });
    },
  });
  const resolve = vi.fn((metadata: ObjectDescriptor, context?: 'relation') =>
    metadata.key === 'User' && context === 'relation' ? undefined : createView,
  );
  const collection = { ...createCollectionPreview(), expanded: ref(false) };
  cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  view = mount(RelationInput, {
    attachTo: document.body,
    props: {
      metadata,
      relation,
      field: relationField,
      modelValue: count ? undefined : cardinality === 'many' ? [] : null,
      record: count ? source : undefined,
      currentPreview: hydrated
        ? {
            hydrated: true,
            pending: false,
            error: undefined,
            retry: vi.fn(),
            page: { items: linked.slice(0, 50), total: count, complete: false },
          }
        : undefined,
    },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [collectionPreviewContext as symbol]: collection,
        [metadataPort as symbol]: { object: async () => descriptor },
        [relationsPort as symbol]: { draftCandidates: candidates, candidates, query, draftQuery },
        [recordsPort as symbol]: { labels: titleLabels, fieldValue },
        [filterBuilderViewPort as symbol]: { template: '<div />' },
        [recordCreationViewPort as symbol]: { resolve },
        [recordOpeningView as symbol]: openingView,
      },
      stubs: {
        ImageValue: true,
        RouterLink: true,
        CopyValueButton: true,
        ClearValueButton: {
          props: ['label'],
          emits: ['clear'],
          template: '<button :aria-label="label" @click="$emit(\'clear\')">Clear</button>',
        },
      },
    },
  });
  return {
    targets,
    candidates,
    resolve,
    linked,
    fieldValue,
    query,
    draftQuery,
    titleLabels,
    collection,
  };
}

async function openPicker() {
  await flushPromises();
  await view.get('button[aria-label="choose"]').trigger('click');
  await flushPromises();
}
async function choose(name: string) {
  const choice = view
    .get('[data-popover]')
    .findAll('[role="option"]')
    .find((option) => option.text() === name);
  expect(choice).toBeDefined();
  await choice!.trigger('click');
  await flushPromises();
}

describe('relation picker selection lifecycle', () => {
  it.each([false, true])(
    'does not offer a second value for a preview-backed single relation in compact=%s',
    async (compact) => {
      const test = editor('one', 'User', 1, true);
      await view.setProps({ compact, quiet: true });
      await flushPromises();
      expect(view.get('input').element.value).toBe(test.linked[0]!.id);
      expect(test.fieldValue).not.toHaveBeenCalled();
      expect(view.find('[data-collection-addition]').exists()).toBe(false);
      expect(view.find('[data-popover]').exists()).toBe(false);
      expect(view.emitted('update:modelValue')).toBeUndefined();
      expect(view.emitted('pending')).toBeUndefined();
    },
  );
  it('updates visibility, editability and requiredness of the mounted relation on the record card', async () => {
    const test = integratedSection(1, true, false, {
      visible: [{ field: 'name', op: 'eq', value: 'Hidden' }],
      editable: [{ field: 'name', op: 'eq', value: 'Locked' }],
      required: [{ field: 'name', op: 'eq', value: 'Required' }],
    });
    const setName = async (name: string) => {
      test.source.value = { ...test.source.value, values: { name } };
      await flushPromises();
    };
    await setName('Hidden');
    expect(view.find('[data-field-key="related"]').exists()).toBe(false);
    await setName('Locked');
    expect(view.get('[data-field-key="related"]').isVisible()).toBe(true);
    expect(view.findComponent(RelationInput).exists()).toBe(false);
    await setName('Required');
    expect(view.getComponent(RelationInput).props('field').required).toBe(true);
    await setName('Optional');
    expect(view.getComponent(RelationInput).props('field').required).toBe(false);
  });
  it('hydrates a restored search-only control draft without discarding its typed search', async () => {
    const test = integratedSection(51, true, true);
    await flushPromises();
    test.complete();
    await flushPromises();
    const input = view.getComponent(RelationInput);
    expect(input.props('modelValue')).toEqual(test.linked.map((row) => row.id));
    expect(input.props('controlDraft')?.search).toBe('Typed target');
    expect(test.update).not.toHaveBeenCalled();
  });
  it('hides the single addition control while its saved selected reference is still a hydration preview', async () => {
    const test = editor('one', 'Target', 1, true);
    await flushPromises();
    expect(view.findAll('[data-collection-row]')).toHaveLength(1);
    expect(view.find('[data-collection-addition]').exists()).toBe(false);
    expect(view.get('input').attributes('aria-expanded')).toBe('false');
    expect(test.fieldValue).not.toHaveBeenCalled();
  });
  it('keeps complete cached membership after cancelling back to an older presence preview', async () => {
    const test = integratedSection();
    await flushPromises();
    test.states.set(fieldAddressKey(test.address), test.presence);
    await flushPromises();
    test.complete();
    await flushPromises();
    await view.get('.record-field--interactive').trigger('focusin');
    await view.get('.record-field--interactive').trigger('keydown', { key: 'Escape' });
    await flushPromises();
    expect(view.getComponent(RelationInput).props('modelValue')).toEqual(
      test.linked.map((row) => row.id),
    );
    expect(test.fieldValue).toHaveBeenCalledOnce();
    expect(view.find('button[aria-label="next"]').exists()).toBe(true);
  });
  it('preserves an edited selection and its first full baseline through a reconnect snapshot', async () => {
    const test = integratedSection();
    await flushPromises();
    test.complete();
    await flushPromises();
    await view.get('.record-field--interactive').trigger('focusin');
    await view.get('input[aria-label="related 1"]').trigger('focus');
    await view.get('button[aria-label^="unlink:"]').trigger('click');
    await flushPromises();
    const next = test.linked.slice(1).map((row) => row.id);
    const query = cache
      .getQueryCache()
      .findAll({ queryKey: ['records', 'relation'] })
      .find((item) => item.queryKey[3] === 'value')!;
    cache.setQueryData(
      query.queryKey,
      test.snapshot([...test.linked.map((row) => row.id), crypto.randomUUID()]),
    );
    await flushPromises();
    expect(view.getComponent(RelationInput).props('modelValue')).toEqual(next);
    expect(view.getComponent(RelationInput).props('originalValue')).toEqual(
      test.linked.map((row) => row.id),
    );
    expect(next).toContain(test.linked[50]!.id);
    await view.get('.record-field--interactive').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(test.update.mock.calls[0]?.[4]).toEqual({
      related: { add: [], remove: [test.linked[0]!.id] },
    });
  });
  it('does not replace newer coordination membership with an old-version cached snapshot', async () => {
    const test = integratedSection();
    await flushPromises();
    const current = [...test.linked.map((row) => row.id), crypto.randomUUID()];
    test.states.set(fieldAddressKey(test.address), {
      ...test.presence,
      record: { ...test.source.value, version: 2 },
      value: current,
    });
    await flushPromises();
    test.complete();
    await flushPromises();
    expect(view.getComponent(RelationInput).props('modelValue')).toEqual(current);
    expect(view.getComponent(RelationInput).props('minimumVersion')).toBe(2);
    expect(view.get('input[aria-label="related"]').attributes('readonly')).toBeDefined();
    expect(view.get('input[aria-label="related"]').attributes('aria-busy')).toBe('true');
    test.source.value = { ...test.source.value, version: 2 };
    await flushPromises();
    test.complete(test.snapshot(current, 2));
    await flushPromises();
    expect(view.getComponent(RelationInput).props('modelValue')).toEqual(current);
    expect(view.get('input[aria-label="related"]').attributes('disabled')).toBeUndefined();
  });
  it('pages and searches all 51 readonly members through the real Section rendering', async () => {
    const test = integratedSection(51, false);
    await flushPromises();
    expect(view.findComponent(RelationInput).exists()).toBe(false);
    expect(view.findAll('[data-relation-link]')).toHaveLength(50);
    await view.get('button[aria-label="next"]').trigger('click');
    await flushPromises();
    expect(view.findAll('[data-relation-link]')).toHaveLength(1);
    expect(
      view
        .findAll<HTMLInputElement>('[data-relation-link] input')
        .map(({ element }) => element.value),
    ).toContain('Saved 50');
    await view.get('button[aria-label="Поиск связанных записей"]').trigger('click');
    await view.get('input[aria-label="Поиск связанных записей"]').setValue('Saved 49');
    await flushPromises();
    expect(test.query.mock.calls.at(-1)?.[0].query.offset).toBe(0);
    expect(
      view
        .findAll<HTMLInputElement>('[data-relation-link] input')
        .map(({ element }) => element.value),
    ).toContain('Saved 49');
    expect(
      view
        .findAll<HTMLInputElement>('[data-relation-link] input')
        .map(({ element }) => element.value),
    ).not.toContain('Saved 50');
    expect(test.fieldValue).not.toHaveBeenCalled();
  });
  it('hydrates a real Section/Input from 51 complete IDs despite a focused 50-member coordination preview', async () => {
    const test = integratedSection();
    await flushPromises();
    test.states.set(fieldAddressKey(test.address), test.presence);
    await flushPromises();
    await view.get('.record-field--interactive').trigger('focusin');
    test.complete();
    await flushPromises();
    const input = view.getComponent(RelationInput);
    expect(input.props('modelValue')).toEqual(test.linked.map((row) => row.id));
    expect(view.find('button[aria-label="Поиск связанных записей"]').exists()).toBe(true);
    await view.get('button[aria-label="next"]').trigger('click');
    await flushPromises();
    expect(view.findAll('[data-collection-row]')).toHaveLength(1);
    expect(view.get<HTMLInputElement>('input[aria-label="related 1"]').element.value).toBe(
      'Saved 50',
    );
    await view.get('input[aria-label="related 1"]').trigger('focus');
    await view.get('button[aria-label^="unlink:"]').trigger('click');
    await view.get('.record-field--interactive').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(test.update.mock.calls[0]?.[4]).toEqual({
      related: { add: [], remove: [test.linked[50]!.id] },
    });
  });
  it('selects only a successfully created target and keeps its independent create context', async () => {
    editor();
    await flushPromises();
    await view.get('button[aria-label="create"]').trigger('click');
    await flushPromises();
    expect(view.find('[data-create-form]').exists()).toBe(true);
    expect(view.emitted('update:modelValue')).toBeUndefined();
    const create = view.findComponent({ name: 'TargetCreateFixture' });
    expect(create.attributes('related')).toBeDefined();
    const saved = target('Created independently');
    create.vm.$emit('created', saved);
    await flushPromises();
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([saved.id]);
    await view.setProps({ modelValue: null, resetKey: 1 });
    expect(view.find('[data-create-form]').exists()).toBe(false);
  });
  it('loads complete relation membership when its collection surface opens the full dialog', async () => {
    const test = editor('many', 'Target', 100, true);
    await flushPromises();
    expect(test.fieldValue).not.toHaveBeenCalled();
    test.collection.expanded.value = true;
    await flushPromises();
    expect(test.fieldValue).toHaveBeenCalledOnce();
    expect(view.emitted('loaded')?.at(-1)?.[0]).toHaveLength(100);
    expect(view.emitted('update:modelValue')).toBeUndefined();
  });
  it('activates a preview-backed editor before loading its complete baseline', async () => {
    const test = editor('many', 'Target', 1000, true);
    await flushPromises();
    expect(test.fieldValue).not.toHaveBeenCalled();
    const addition = view.get<HTMLInputElement>('input[aria-label="related"]');
    expect(addition.attributes('disabled')).toBeUndefined();
    addition.element.focus();
    await flushPromises();
    expect(test.fieldValue).toHaveBeenCalledOnce();
    expect(view.emitted('loaded')?.at(-1)?.[0]).toHaveLength(1000);
  });
  it('searches saved members without replacing its complete edit selection', async () => {
    const test = editor('many', 'Target', 1000);
    await flushPromises();
    await view.get('button[aria-label="Поиск связанных записей"]').trigger('click');
    await view.get('input[aria-label="Поиск связанных записей"]').setValue('Saved 999');
    await flushPromises();
    expect(test.query.mock.calls.some(([input]) => input.query?.search === 'Saved 999')).toBe(true);
    expect(view.findAll('[data-collection-row]')).toHaveLength(1);
    await openPicker();
    await choose('First target');
    expect(view.emitted('update:modelValue')?.at(-1)?.[0]).toHaveLength(1001);
  });
  it('removes a searched reference by identity while retaining all unseen selections', async () => {
    const test = editor('many', 'Target', 1000);
    await flushPromises();
    await view.get('button[aria-label="Поиск связанных записей"]').trigger('click');
    await view.get('input[aria-label="Поиск связанных записей"]').setValue('Saved 999');
    await flushPromises();
    await view.get('input[aria-label="related 1"]').trigger('focus');
    await view.get('button[aria-label^="unlink:"]').trigger('click');
    const submitted = view.emitted('update:modelValue')?.at(-1)?.[0];
    expect(submitted).toEqual(test.linked.slice(0, 999).map((item) => item.id));
    await flushPromises();
    expect(test.query.mock.calls.at(-1)?.[0].selectedIds).toHaveLength(999);
    expect(view.findAll('[data-collection-row]')).toHaveLength(0);
  });
  it('searches a draft-added target and updates the exact match set after removing it', async () => {
    const test = editor('many', 'Target', 1000);
    await openPicker();
    await choose('First target');
    await view.get('button[aria-label="Поиск связанных записей"]').trigger('click');
    await view.get('input[aria-label="Поиск связанных записей"]').setValue('First target');
    await flushPromises();
    expect(test.query.mock.calls.at(-1)?.[0].selectedIds).toContain(test.targets[0]!.id);
    expect(view.findAll('[data-collection-row]')).toHaveLength(1);
    await view.get('input[aria-label="related 1"]').trigger('focus');
    await view.get('button[aria-label^="unlink:"]').trigger('click');
    await flushPromises();
    expect(view.findAll('[data-collection-row]')).toHaveLength(0);
    expect(test.query.mock.calls.at(-1)?.[0].selectedIds).not.toContain(test.targets[0]!.id);
    expect(view.emitted('update:modelValue')?.at(-1)?.[0]).toHaveLength(1000);
  });
  it('searches the full selection of an unsaved source through the draft read contract', async () => {
    const test = editor('many', 'Target', 1000);
    await flushPromises();
    await view.setProps({ record: undefined, modelValue: test.linked.map((item) => item.id) });
    await view.get('button[aria-label="Поиск связанных записей"]').trigger('click');
    await view.get('input[aria-label="Поиск связанных записей"]').setValue('Saved 999');
    await flushPromises();
    expect(test.draftQuery).toHaveBeenCalledOnce();
    expect(test.draftQuery.mock.calls[0]?.[0]).toEqual(
      expect.objectContaining({
        selectedIds: test.linked.map((item) => item.id),
        modelRevision: 'a'.repeat(64),
        policyRevision: 1,
      }),
    );
    expect(test.draftQuery.mock.calls[0]?.[0]).not.toHaveProperty('expectedVersion');
    expect(view.findAll('[data-collection-row]')).toHaveLength(1);
  });
  it.each([49, 50, 51, 1000])(
    'edits %s members through bounded labels without losing off-page IDs',
    async (count) => {
      const test = editor('many', 'Target', count);
      await flushPromises();
      expect(test.fieldValue).toHaveBeenCalledOnce();
      expect(view.findAll('[data-collection-row]')).toHaveLength(Math.min(count, 50));
      expect(test.titleLabels).not.toHaveBeenCalled();
      expect(
        test.query.mock.calls
          .filter(([input]) => input.recordIds)
          .every(([input]) => input.recordIds!.length <= 50),
      ).toBe(true);
      expect(view.emitted('loaded')?.at(-1)).toEqual([test.linked.map((item) => item.id)]);
      await openPicker();
      expect(test.candidates.mock.calls.at(-1)?.[0]).toEqual(
        expect.objectContaining({
          selectedIds: test.linked.map((item) => item.id),
        }),
      );
      await choose('First target');
      expect(view.emitted('update:modelValue')?.at(-1)).toEqual([
        [...test.linked.map((item) => item.id), test.targets[0]!.id],
      ]);
      if (count > 50) {
        await view.get('button[aria-label="next"]').trigger('click');
        await flushPromises();
        expect(view.findAll('[data-collection-row]').length).toBeLessThanOrEqual(50);
        await expect
          .poll(() => view.findAll('input').some((input) => input.element.value === 'Saved 50'))
          .toBe(true);
      }
    },
  );
  it('keeps a single selection editable and restores the addition row after clearing', async () => {
    const test = editor();
    await openPicker();
    await choose('First target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([test.targets[0]!.id]);
    expect(view.find('[data-popover]').exists()).toBe(false);
    expect(view.find('[data-collection-addition]').exists()).toBe(false);
    expect(view.get('input').element.value).toBe('First target');
    await view.get('input').trigger('focusout');
    const selected = view.get('input');
    expect(selected.attributes('readonly')).toBeUndefined();
    expect(selected.attributes('role')).toBe('combobox');
    await selected.trigger('focus');
    expect(view.find('[data-popover]').exists()).toBe(false);
    await view.get('button[aria-label^="unlink:"]').trigger('click');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([null]);
    expect(view.find('[data-collection-addition] button[aria-label="choose"]').exists()).toBe(true);
  });

  it('keeps the multi selector available for another choice', async () => {
    const test = editor('many');
    await openPicker();
    await choose('First target');
    expect(view.find('[data-popover]').exists()).toBe(true);
    await choose('Second target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([
      test.targets.map((item) => item.id),
    ]);
    expect(view.find('button[aria-label="choose"]').exists()).toBe(true);
  });

  it.each([false, true])('uses the same candidate contract on mobile=%s', async (mobile) => {
    viewport.mobile = mobile;
    const test = editor();
    await openPicker();
    expect(view.get('[data-popover]').find('input[type="search"]').exists()).toBe(true);
    expect(test.candidates).toHaveBeenCalledOnce();
    await choose('Second target');
    expect(view.emitted('update:modelValue')?.at(-1)).toEqual([test.targets[1]!.id]);
  });

  it('never offers User invitation from a relation field', async () => {
    const test = editor('one', 'User');
    await flushPromises();
    expect(test.resolve).toHaveBeenCalledWith(expect.objectContaining({ key: 'User' }), 'relation');
    expect(view.find('button[aria-label="create"]').exists()).toBe(false);
    await openPicker();
    expect(view.findAll('button').some((button) => button.text() === 'create')).toBe(false);
    expect(view.find('[data-create-form]').exists()).toBe(false);
  });
});

describe('full form relation write intent', () => {
  function form(before: string[] | undefined, after: string[], saved = true) {
    const metadata = object([field('name'), field('related', 'relation_many')]);
    metadata.relations = [
      {
        sourceObject: metadata.key,
        key: 'related',
        field: 'related',
        kind: 'many_to_many',
        direction: 'forward',
        relatedObjects: ['Target'],
        cardinality: 'many',
      },
    ];
    const original = before ? { name: 'Before', related: before } : { name: 'Before' };
    view = mount(RecordForm, {
      props: {
        descriptor: metadata,
        original: saved ? original : undefined,
        initialEntries: {
          name: { state: 'value', input: 'After' },
          related: { state: 'value', input: JSON.stringify(after) },
        },
      },
      global: {
        provide: { [fieldsPort as symbol]: runtime, [recordsPort as symbol]: {} },
        stubs: {
          FieldEditor: true,
          ImageValue: true,
          PreviewFieldValue: true,
          RelationInput: {
            name: 'RelationInput',
            props: ['modelValue'],
            emits: ['loaded'],
            template: '<div data-relation />',
          },
        },
      },
    });
    return view as VueWrapper & { vm: { collect(): Record<string, unknown> | undefined } };
  }
  it('collects scalar plus a delta from 1000 complete IDs and preserves a later unseen target', async () => {
    const before = Array.from({ length: 1000 }, () => crypto.randomUUID());
    const added = crypto.randomUUID();
    const wrapper = form(before, [...before.slice(1), added]);
    expect(wrapper.vm.collect()).toEqual({
      name: 'After',
      related: { add: [added], remove: [before[0]] },
    });
  });
  it('uses the first complete field snapshot without discarding another form draft', async () => {
    const before = Array.from({ length: 51 }, () => crypto.randomUUID());
    const wrapper = form(undefined, before.slice(1));
    const input = wrapper.findComponent({ name: 'RelationInput' });
    input.vm.$emit('loaded', before);
    await flushPromises();
    input.vm.$emit('loaded', [...before, crypto.randomUUID()]);
    await flushPromises();
    expect(wrapper.vm.collect()).toEqual({
      name: 'After',
      related: { add: [], remove: [before[0]] },
    });
  });
  it('clears a complete collection with explicit removals', () => {
    const before = Array.from({ length: 1000 }, () => crypto.randomUUID());
    expect(form(before, []).vm.collect()).toEqual({
      name: 'After',
      related: { add: [], remove: before },
    });
  });
  it('keeps complete arrays for creation', () => {
    const after = Array.from({ length: 51 }, () => crypto.randomUUID());
    expect(form(undefined, after, false).vm.collect()).toEqual({ name: 'After', related: after });
  });
});

describe('relation section read and inline command lifecycle', () => {
  function section(
    editable: boolean,
    cardinality: 'one' | 'many' = 'many',
    prepare?: () => Promise<boolean>,
  ) {
    const metadata = object([
      field('related', cardinality === 'many' ? 'relation_many' : 'relation'),
    ]);
    metadata.actions['update'] = editable;
    metadata.relations = [
      {
        sourceObject: metadata.key,
        key: 'related',
        field: 'related',
        kind: cardinality === 'many' ? 'many_to_many' : 'many_to_one',
        direction: 'forward',
        relatedObjects: ['Target'],
        cardinality,
      },
    ];
    const linked = Array.from({ length: 1000 }, (_, index) => target(`Saved ${index}`));
    const source = target('Source', metadata.key);
    const query = vi.fn(async (input: { query: { search?: string; offset: number } }) => {
      const matches = linked.filter(
        (row) => !input.query.search || String(row.values['name']).includes(input.query.search),
      );
      return {
        items: matches.slice(input.query.offset, input.query.offset + 50),
        total: matches.length,
        policyRevision: 1,
      };
    });
    const update = vi.fn(async () => ({ ...source, version: 2 }));
    const drafts = new Map<string, unknown>();
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    cache.setQueryData(['metadata', 'object', metadata.key], metadata);
    view = mount(RelationSection, {
      props: { record: source, metadata, relation: metadata.relations[0]! },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [metadataPort as symbol]: { object: async () => ({ ...object(), key: 'Target' }) },
          [recordsPort as symbol]: { update },
          [relationsPort as symbol]: { query },
          [inlineDraftContext as symbol]: {
            change: (key: string, value: unknown) => drafts.set(key, value),
            clear: (key: string) => drafts.delete(key),
          },
          ...(prepare
            ? {
                [fieldEditingPort as symbol]: {
                  states: new Map(),
                  participants: new Map(),
                  watch: () => () => {},
                  begin: () => undefined,
                  end: vi.fn(),
                  prepare,
                  saving: vi.fn(),
                  committed: vi.fn(),
                  failed: vi.fn(),
                },
              }
            : {}),
        },
        stubs: {
          ImageValue: true,
          RouterLink: { template: '<a><slot /></a>' },
          FieldEditingNotice: true,
          RelationInput: {
            name: 'RelationInput',
            props: ['modelValue'],
            emits: ['loaded', 'update:modelValue', 'pending'],
            template: '<input data-inline-relation />',
          },
        },
      },
    });
    return { linked, update, query, drafts };
  }
  it('keeps a thousand-member collection readable and searchable without edit permission', async () => {
    const test = section(false);
    await flushPromises();
    expect(view.find('[data-inline-relation]').exists()).toBe(false);
    expect(view.findAll('[data-relation-link]')).toHaveLength(50);
    await view.get('button[aria-label="Поиск связанных записей"]').trigger('click');
    await view.get('input[aria-label="Поиск связанных записей"]').setValue('Saved 999');
    await flushPromises();
    expect(test.query.mock.calls.at(-1)?.[0].query.search).toBe('Saved 999');
    expect(
      view
        .findAll<HTMLInputElement>('[data-relation-link] input')
        .map(({ element }) => element.value),
    ).toContain('Saved 999');
    expect(test.update).not.toHaveBeenCalled();
  });
  it('sends the inline many edit as one ordinary versioned delta command', async () => {
    const test = section(true);
    await flushPromises();
    const input = view.findComponent({ name: 'RelationInput' });
    input.vm.$emit(
      'loaded',
      test.linked.map((row) => row.id),
    );
    await flushPromises();
    await view.get('[data-inline-relation]').trigger('focusin');
    input.vm.$emit(
      'update:modelValue',
      test.linked.slice(1).map((row) => row.id),
    );
    await flushPromises();
    await view.get('[data-inline-relation]').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(test.update).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      1,
      expect.any(String),
      { related: { add: [], remove: [test.linked[0]!.id] } },
      expect.any(String),
      expect.any(String),
    );
  });
  it('shows an incomplete relation selection inline and preserves its draft', async () => {
    const test = section(true);
    await flushPromises();
    const input = view.findComponent({ name: 'RelationInput' });
    await view.get('[data-inline-relation]').trigger('focusin');
    input.vm.$emit('pending', { invalid: true, query: 'Unselected name' });
    await view.get('[data-inline-relation]').trigger('keydown', { key: 'Enter' });
    await flushPromises();
    expect(view.get('[role="alert"]').text()).toBe('Выберите запись или очистите строку поиска');
    expect(view.find('[data-inline-relation]').exists()).toBe(true);
    expect(test.drafts.has('related')).toBe(true);
    expect(test.update).not.toHaveBeenCalled();
  });
  it.each(['one', 'many'] as const)(
    'does not resurrect a cancelled %s draft after a delayed save',
    async (cardinality) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const test = section(true, cardinality, async () => {
        await gate;
        return false;
      });
      await flushPromises();
      const input = view.findComponent({ name: 'RelationInput' });
      const initial = cardinality === 'many' ? [] : null;
      const a = cardinality === 'many' ? [test.linked[0]!.id] : test.linked[0]!.id;
      const b = cardinality === 'many' ? [test.linked[1]!.id] : test.linked[1]!.id;
      input.vm.$emit('loaded', initial);
      await view.get('[data-inline-relation]').trigger('focusin');
      input.vm.$emit('update:modelValue', a);
      await view.get('[data-inline-relation]').trigger('keydown', { key: 'Enter' });
      await flushPromises();
      input.vm.$emit('update:modelValue', b);
      await flushPromises();
      await view.get('[data-inline-relation]').trigger('keydown', { key: 'Escape' });
      expect(test.drafts.size).toBe(0);
      release();
      await flushPromises();
      expect(test.update).toHaveBeenCalledTimes(1);
      expect(test.drafts.size).toBe(0);
      expect(input.props('modelValue')).toEqual(a);
    },
  );
  it.each(['one', 'many'] as const)(
    'retains newer %s selection after a delayed lease',
    async (cardinality) => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const test = section(true, cardinality, async () => {
        await gate;
        return false;
      });
      await flushPromises();
      const input = view.findComponent({ name: 'RelationInput' });
      const initial = cardinality === 'many' ? [] : null;
      const a = cardinality === 'many' ? [test.linked[0]!.id] : test.linked[0]!.id;
      const b = cardinality === 'many' ? [test.linked[1]!.id] : test.linked[1]!.id;
      input.vm.$emit('loaded', initial);
      await view.get('[data-inline-relation]').trigger('focusin');
      input.vm.$emit('update:modelValue', a);
      await view.get('[data-inline-relation]').trigger('keydown', { key: 'Enter' });
      await flushPromises();
      input.vm.$emit('update:modelValue', b);
      await flushPromises();
      release();
      await flushPromises();
      expect(test.update).toHaveBeenCalledTimes(1);
      expect(input.props('modelValue')).toEqual(b);
      await view.get('[data-inline-relation]').trigger('keydown', { key: 'Enter' });
      await flushPromises();
      expect(test.update).toHaveBeenCalledTimes(2);
      expect(test.update.mock.calls[1]).toEqual([
        expect.any(String),
        expect.any(String),
        2,
        expect.any(String),
        { related: cardinality === 'many' ? { add: b, remove: a } : b },
        expect.any(String),
        expect.any(String),
      ]);
    },
  );
});
