// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { computed, ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RelatedViewWidget from '@core/relations/views/RelatedViewWidget.vue';
import RelatedCardSection from '@core/relations/views/RelatedCardSection.vue';
import RelationSection from '@core/relations/views/RelationSection.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import KanbanBoard from '@core/presentation/kanban/KanbanBoard.vue';
import RecordCalendar from '@core/presentation/calendar/RecordCalendar.vue';
import RecordViewMenu from '@core/records/views/RecordViewMenu.vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import { recordCreationPanel } from '@core/records/record-creation-panel';
import { invalidateRecords } from '@core/query/invalidation';
import {
  relationsPort,
  recordsPort,
  metadataPort,
  recordCreationViewPort,
  layoutEditorPort,
  preferencesPort,
  sessionPort,
} from '@core/runtime/ports';
import { initialAppearance, type Preferences } from '@core/preferences/contracts';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { preferencesWriter } from '@core/preferences/preferences-writer';
import { RelationsApi } from '@core/relations/relations-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import type { IHttpClient } from '@core/http/i-http-client';
import type { RelationDescriptor } from '@core/metadata/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { calendarEventSchema } from '@core/presentation/contracts';
import { toCalendarEvent } from '@core/presentation/calendar/event-projection';
import { ApiError } from '@core/http/errors';
import { field, object } from './fixtures';

const relation: RelationDescriptor = {
  sourceObject: 'Parent',
  key: 'items',
  field: 'items',
  kind: 'many_to_many',
  direction: 'forward',
  cardinality: 'many',
  relatedObjects: ['WorkItem'],
};
const target = object([field(), field('status', 'enum')]);
target.relations = [
  { ...relation, direction: 'reverse', field: 'parents', relatedObjects: ['Parent'] },
];
target.ui.recordViews.kanban = { enabled: true, statusField: 'status', createInOptions: [] };
target.ui.recordViews.calendar = {
  enabled: true,
  startField: 'start',
  endField: 'end',
  defaultView: 'week',
};
const parent = {
  ...object([field('items', 'relation_many')]),
  key: 'Parent',
  relations: [relation],
};
const record: RecordEnvelope = {
  id: '00000000-0000-4000-8000-000000000001',
  objectKey: 'Parent',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: {},
};
const related = {
  ...record,
  objectKey: 'WorkItem',
  values: { name: 'Related', status: 'done' },
  presentationColor: '#ff0000',
};
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({ data: computed(() => target), error: ref(null), refetch: vi.fn() }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it('keeps relation linking available while customizing and respects a read-only record', async () => {
  const wrapper = mount(RelatedCardSection, {
    shallow: true,
    props: { metadata: parent, record, fieldKey: 'items', customize: true },
  });
  cleanups.push(() => wrapper.unmount());
  expect(wrapper.getComponent(RelationSection).props('disabled')).toBe(false);
  await wrapper.setProps({ record: { ...record, deletedAt: '2026-11-26T12:00:00Z' } });
  expect(wrapper.getComponent(RelationSection).props('disabled')).toBe(true);
});

function setup(saved?: { version: number; values: Preferences }) {
  const requests: unknown[] = [];
  const create = vi.fn(async () => related);
  const http: IHttpClient = {
    async request(path, decoder, options) {
      requests.push(options?.body);
      if (path.endsWith('/link'))
        return decoder.parse({
          objectKey: 'Parent',
          recordId: record.id,
          version: 2,
          modelRevision: 'a'.repeat(64),
          changed: true,
        });
      if (options?.body && typeof options.body === 'object' && 'recordIds' in options.body)
        return decoder.parse({ items: [], total: 0, policyRevision: 1 });
      return decoder.parse({ items: [related], total: 1, policyRevision: 1 });
    },
  };
  const widget: LayoutWidget = {
    id: 'related',
    kind: 'relation',
    field: 'items',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    view: {
      views: ['table', 'kanban', 'calendar'],
      columns: ['status'],
      cardFields: ['name'],
      colors: { done: '#00aabb' },
      filters: [{ field: 'status', op: 'eq', value: 'done' }],
      sort: { field: 'name', direction: 'desc' },
      allowAdd: false,
    },
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const preferenceApi = new PreferencesApi({
    async request(_path, decoder, options) {
      if (!saved) throw new Error('Missing fixture preferences');
      if (options?.method === 'PUT') {
        const body = options.body as { expectedVersion: number; values: Preferences };
        expect(body.expectedVersion).toBe(saved.version);
        saved.version++;
        saved.values = body.values;
      }
      return decoder.parse(saved);
    },
  });
  if (saved) {
    cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
    cache.setQueryData(['preferences'], { ...saved });
  }
  const relations = new RelationsApi(http);
  const miniTable = vi.fn();
  const wrapper = mount(RelatedViewWidget, {
    props: { widget, metadata: parent, record },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [relationsPort as symbol]: relations,
        [recordsPort as symbol]: { get: async () => record },
        [metadataPort as symbol]: { object: async () => parent },
        [recordCreationPanel as symbol]: { open: create },
        [recordCreationViewPort as symbol]: {
          resolve: () => ({ template: '<div />' }),
        },
        [layoutEditorPort as symbol]: { miniTable },
        ...(saved
          ? {
              [preferencesPort as symbol]: preferenceApi,
              [sessionPort as symbol]: { api: {} },
            }
          : {}),
      },
      stubs: {
        RecordTable: { name: 'TableProbe', props: RecordTable.props, template: '<div />' },
        KanbanBoard: { name: 'BoardProbe', props: KanbanBoard.props, template: '<div />' },
        RecordCalendar: { name: 'CalendarProbe', props: RecordCalendar.props, template: '<div />' },
        RecordViewToolbar: {
          name: 'RecordViewToolbar',
          props: RecordViewToolbar.props,
          template: '<div><slot name="settings" /></div>',
        },
        UModal: {
          props: ['open'],
          template: '<div v-if="open"><slot name="body" /><slot name="footer" /></div>',
        },
        DisplayFieldsPicker: true,
        RecordViewMenu: true,
        PaginationBar: true,
        ErrorState: true,
        RelationInput: true,
        UButton: { template: '<button><slot /></button>' },
        UFieldGroup: { template: '<div><slot /></div>' },
        USelect: true,
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  return { wrapper, requests, widget, create, cache, relations, miniTable, preferenceApi };
}

it('preserves a chosen table density when the related table enters mini presentation', async () => {
  const { wrapper } = setup();
  await flushPromises();
  expect(wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' }).props('rowHeight')).toBe(
    'small',
  );
  for (const rowHeight of ['medium', 'large'] as const) {
    wrapper.getComponent(RecordViewMenu).vm.$emit('patch', { rowHeight });
    await flushPromises();
    expect(
      wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' }).props('rowHeight'),
    ).toBe(rowHeight);
    await wrapper.setProps({ mini: true });
    expect(
      wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' }).props('rowHeight'),
    ).toBe(rowHeight);
    await wrapper.setProps({ mini: false });
  }
});

it('refreshes its relation page when a related record changes', async () => {
  const { requests, cache } = setup();
  await flushPromises();
  const before = requests.length;
  await invalidateRecords(cache, { WorkItem: [related.id] });
  await flushPromises();
  expect(requests).toHaveLength(before + 1);
});

it('offers retry/open for a created child and never creates it again on retry', async () => {
  const { wrapper, widget, create, relations } = setup();
  vi.spyOn(relations, 'change').mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'Changed'));
  await wrapper.setProps({ widget: { ...widget, view: { ...widget.view!, allowAdd: true } } });
  wrapper.getComponent(RecordViewToolbar).vm.$emit('create');
  await flushPromises();
  expect(wrapper.text()).toContain('Связь с родителем ещё не сохранена');
  expect(wrapper.getComponent(RecordViewToolbar).props('canCreate')).toBe(false);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Открыть созданную запись')!
    .trigger('click');
  expect(wrapper.emitted('open')?.at(-1)).toEqual([related.objectKey, related.id]);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Повторить связь')!
    .trigger('click');
  await flushPromises();
  expect(create).toHaveBeenCalledOnce();
  expect(relations.change).toHaveBeenCalledTimes(2);
  expect(wrapper.text()).not.toContain('Связь с родителем ещё не сохранена');
});

it('clears created recovery actions when the session query is replaced', async () => {
  const { wrapper, widget, cache, relations } = setup();
  vi.spyOn(relations, 'change').mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'Changed'));
  await wrapper.setProps({ widget: { ...widget, view: { ...widget.view!, allowAdd: true } } });
  wrapper.getComponent(RecordViewToolbar).vm.$emit('create');
  await flushPromises();
  expect(wrapper.text()).toContain('Открыть созданную запись');
  cache.setQueryData(['session'], { authenticated: false });
  await flushPromises();
  expect(wrapper.text()).not.toContain('Открыть созданную запись');
});

it('keeps related table filters and columns local while retaining the target record colors', async () => {
  const { wrapper, requests } = setup();
  await flushPromises();
  expect(requests).toContainEqual(
    expect.objectContaining({
      anchor: { objectKey: 'Parent', recordId: record.id },
      query: {
        limit: 50,
        offset: 0,
        filters: [{ field: 'status', op: 'eq', value: 'done' }],
        sortField: 'name',
        sortDirection: 'desc',
      },
    }),
  );
  const table = wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' });
  expect(table.props('columnKeys')).toEqual(['status']);
  expect(table.props('records')[0]?.presentationColor).toBe('#ff0000');
  expect(related.presentationColor).toBe('#ff0000');
  expect(wrapper.getComponent(RecordViewToolbar).props('canCreate')).toBe(false);
});

it('passes the inverse relation scope and local settings into kanban and calendar', async () => {
  const { wrapper } = setup();
  wrapper.getComponent(RecordViewToolbar).vm.$emit('update:view', 'kanban');
  await flushPromises();
  const board = wrapper.getComponent<typeof KanbanBoard>({ name: 'BoardProbe' });
  expect(board.props('filters')).toEqual([
    { field: 'parents', op: 'has', value: { objectKey: 'Parent', recordId: record.id } },
    { field: 'status', op: 'eq', value: 'done' },
  ]);
  expect(board.props('sort')).toEqual({ field: 'name', direction: 'desc' });
  expect(board.props('layoutOverride')).toMatchObject({ fields: ['name'] });
  expect(board.props('allowCreate')).toBe(false);
  wrapper.getComponent(RecordViewToolbar).vm.$emit('update:view', 'calendar');
  await flushPromises();
  const calendar = wrapper.getComponent<typeof RecordCalendar>({ name: 'CalendarProbe' });
  expect(calendar.props('spec')).toEqual(target.ui.recordViews.calendar);
  expect(calendar.props('colors')).toBeUndefined();
  expect(calendar.props('cardFields')).toEqual(['name']);
  expect(calendar.props('allowCreate')).toBe(false);
  calendar.vm.$emit('state', { view: 'week', todayVisible: true, title: 'October 2026' });
  await flushPromises();
  expect(wrapper.getComponent(RecordViewToolbar).props('calendarState')).toMatchObject({
    view: 'week',
    todayVisible: true,
  });
  expect(wrapper.getComponent(RecordViewToolbar).props('calendarState')?.title).toBe(
    'October 2026',
  );
});

it('routes mini table resizing to its shared target layout while popup widths stay in the widget template', async () => {
  const { wrapper, widget, miniTable } = setup();
  await wrapper.setProps({ mini: true, customize: true, variant: 'full' });
  await flushPromises();
  const table = wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' });
  expect(table.props('resizeEnabled')).toBe(true);
  table.vm.$emit('resize', 'name', 680);
  expect(miniTable).toHaveBeenCalledWith(target, widget, 'full', {
    columns: ['name', 'status'],
    widths: { name: 680 },
  });
  expect(wrapper.emitted('update:view')).toBeUndefined();
  await wrapper.setProps({ mini: false });
  table.vm.$emit('resize', 'status', 520);
  expect(wrapper.emitted('update:view')?.at(-1)).toEqual([
    { ...widget.view, widths: { status: 520 } },
  ]);
});

it('keeps the live mini table when its enclosing card enters layout editing', () => {
  const widget: LayoutWidget = {
    id: 'related',
    kind: 'relation',
    field: 'items',
    x: 0,
    y: 0,
    width: 12,
    height: 4,
    miniTable: { display: 'table' },
  };
  const wrapper = mount(RelatedCardSection, {
    shallow: true,
    props: { metadata: parent, record, widget, customize: true },
  });
  cleanups.push(() => wrapper.unmount());
  expect(wrapper.getComponent(RelatedViewWidget).props('mini')).toBe(true);
  expect(wrapper.getComponent(RelatedViewWidget).props('customize')).toBe(true);
});

it('renders tag display through the collection control without a mini table', () => {
  const widget: LayoutWidget = {
    id: 'related',
    kind: 'relation',
    field: 'items',
    x: 0,
    y: 0,
    width: 12,
    height: 4,
    miniTable: { display: 'tags' },
  };
  const wrapper = mount(RelatedCardSection, {
    shallow: true,
    props: { metadata: parent, record, widget },
    global: { stubs: { WidgetSurface: { template: '<div><slot /></div>' } } },
  });
  cleanups.push(() => wrapper.unmount());
  expect(wrapper.findComponent(RelatedViewWidget).exists()).toBe(false);
  expect(wrapper.getComponent(RelationSection).props('chips')).toBe(true);
});

it('creates through the shared panel and links the saved record to the original anchor', async () => {
  const { wrapper, widget, create, requests } = setup();
  await wrapper.setProps({ widget: { ...widget, view: { ...widget.view!, allowAdd: true } } });
  const toolbar = wrapper.getComponent(RecordViewToolbar);
  expect(toolbar.props('canCreate')).toBe(true);
  toolbar.vm.$emit('create');
  await flushPromises();
  expect(create).toHaveBeenCalledWith('WorkItem', {}, undefined, 'relation', [
    { field: 'status', op: 'eq', value: 'done' },
  ]);
  expect(requests).toContainEqual(
    expect.objectContaining({
      anchor: { objectKey: 'Parent', recordId: record.id },
      target: { objectKey: 'WorkItem', recordId: related.id },
      expectedVersion: 1,
    }),
  );
});

it('sends sort parameters through the existing kanban API', async () => {
  let sent: unknown;
  const http: IHttpClient = {
    async request(_path, decoder, options) {
      sent = options?.body;
      return decoder.parse({
        items: [],
        hasMore: false,
        offset: 0,
        policyRevision: 1,
        boardRevision: 1,
      });
    },
  };
  await new PresentationsApi(http).cards('WorkItem', 'done', 0, [], undefined, undefined, {
    field: 'name',
    direction: 'desc',
  });
  expect(sent).toMatchObject({ sortField: 'name', sortDirection: 'desc' });
});

it('preserves calendar field values while accepting older feeds without them', () => {
  const base = {
    recordId: record.id,
    recordVersion: 1,
    title: 'Event',
    start: '2026-10-03',
    allDay: true,
  };
  expect(calendarEventSchema.parse(base).values).toBeUndefined();
  const event = calendarEventSchema.parse({
    ...base,
    values: { name: 'Event', amount: '12.00', status: 'done' },
  });
  expect(toCalendarEvent(event).extendedProps.values).toEqual(event.values);
});

it.each(['table', 'kanban', 'calendar'] as const)(
  'updates only the selected related %s presentation',
  async (view) => {
    const { wrapper, widget } = setup();
    await wrapper.setProps({ customize: true });
    wrapper.getComponent(RecordViewToolbar).vm.$emit('update:view', view);
    await flushPromises();
    wrapper.getComponent(RecordViewMenu).vm.$emit('displayFields');
    await flushPromises();
    wrapper.getComponent(DisplayFieldsPicker).vm.$emit('update:modelValue', ['status', 'name']);
    await wrapper
      .findAll('button')
      .find((item) => item.text() === 'Применить')!
      .trigger('click');
    const result = wrapper.emitted('update:view')?.[0]?.[0];
    expect(result).toEqual({
      ...widget.view,
      ...(view === 'table'
        ? { columns: ['status', 'name'] }
        : view === 'kanban'
          ? { cardFields: ['status', 'name'], calendarFields: ['name'] }
          : { calendarFields: ['status', 'name'] }),
    });
  },
);

it('toggles a relation widget title without removing the table or its expand control', async () => {
  const { wrapper, widget } = setup();
  await wrapper.setProps({ mini: true });
  await flushPromises();
  expect(wrapper.find('[data-related-field-title]').exists()).toBe(true);
  await wrapper.setProps({ widget: { ...widget, hideTitle: true } });
  expect(wrapper.find('[data-related-field-title]').exists()).toBe(false);
  expect(wrapper.findComponent({ name: 'TableProbe' }).exists()).toBe(true);
  expect(wrapper.find('button[aria-label="Развернуть: items"]').exists()).toBe(true);
  await wrapper.setProps({ widget: { ...widget, hideTitle: false } });
  expect(wrapper.find('[data-related-field-title]').exists()).toBe(true);
});

it('keeps only published columns available and restores private settings when the popup reopens', async () => {
  const saved = {
    version: 1,
    values: {
      ...initialAppearance,
      records: { WorkItem: { columns: ['name'] } },
    } as Preferences,
  };
  const first = setup(saved);
  await flushPromises();
  const menu = first.wrapper.getComponent(RecordViewMenu);
  const table = first.wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' });

  expect(menu.props('fields')).toEqual([{ key: 'status' }]);
  menu.vm.$emit('column', 'unknown');
  await flushPromises();
  expect(table.props('columnKeys')).toEqual(['status']);

  table.vm.$emit('reorder', ['status', 'name']);
  table.vm.$emit('resize', 'status', 240);
  menu.vm.$emit('column', 'status');
  expect(await preferencesWriter(first.cache, first.preferenceApi).flush()).toBe(true);

  const reopened = setup(saved);
  await flushPromises();
  const restored = reopened.wrapper.getComponent<typeof RecordTable>({ name: 'TableProbe' });
  expect(restored.props('columnKeys')).toEqual([]);
  expect(restored.props('columnOrder')).toEqual(['status', 'name']);
  expect(restored.props('widths')).toMatchObject({ status: 240 });
  expect(saved.values.records?.WorkItem?.columns).toEqual(['name']);
});
