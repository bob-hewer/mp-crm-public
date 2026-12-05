// @vitest-environment happy-dom
import { flushPromises, mount } from '@vue/test-utils';
import { ref, nextTick, defineComponent } from 'vue';
import { recordLayoutAuthoringPort, layoutEditorPort, relationsPort } from '@core/runtime/ports';
import { beforeEach, expect, it, vi } from 'vitest';
import { Temporal } from 'temporal-polyfill';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RelationsApi } from '@core/relations/relations-api';
import TaskQuickEntry from '@core/records/views/TaskQuickEntry.vue';
import { field, object } from './fixtures';

vi.mock('@core/records/use-record-queries', () => ({
  useLayout: () => ({ data: ref(), error: ref() }),
}));
const create = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 'child' }));
const notices = vi.hoisted(() => ({ error: vi.fn(), createdOutsideFilter: vi.fn() }));
vi.mock('@core/runtime/injection', () => ({ requireInjection: () => ({ create }) }));
vi.mock('@tanstack/vue-query', () => ({ useQueryClient: () => ({}) }));
vi.mock('@core/query/invalidation', () => ({ invalidateRecords: vi.fn() }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => notices }));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    timeZone: { value: 'UTC' },
    locale: { value: 'ru' },
    t: (key: string) => key,
  }),
}));
const metadata = {
  actions: { create: true },
  fields: [],
  relations: [],
  ui: { recordViews: { calendar: { enabled: false } } },
  titleField: 'name',
  modelRevision: 'rev',
  valuesSchemas: { create: { properties: { name: {}, parent: {} } } },
} as unknown as ObjectDescriptor;
beforeEach(() => {
  create.mockReset().mockResolvedValue({ id: 'child' });
  notices.error.mockClear();
  notices.createdOutsideFilter.mockClear();
});
it('creates the child with its parent in the same command', async () => {
  const wrapper = mount(TaskQuickEntry, {
    props: { metadata, parentId: 'parent' },
    global: {
      stubs: {
        UButton: { template: '<button><slot /></button>' },
        UInput: {
          props: ['modelValue'],
          template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
      },
    },
  });
  expect(wrapper.find('input').exists()).toBe(false);
  await wrapper.get('button').trigger('click');
  await wrapper.get('input').setValue('Демо');
  await wrapper.get('form').trigger('submit');
  expect(create.mock.calls[0]?.[2]).toEqual({ name: 'Демо', parent: 'parent' });
});

it('submits an explicit board entry, its single type and filtered assignee in one creation', async () => {
  const wrapper = mount(TaskQuickEntry, {
    props: {
      metadata: {
        ...metadata,
        valuesSchemas: {
          ...metadata.valuesSchemas,
          create: { ...metadata.valuesSchemas.create, properties: { name: {}, lists: {} } },
        },
      },
      listId: 'project',
      boardEntry: {
        boardId: 'recordings',
        stageId: 'queue',
        types: [{ id: 'session', name: 'Запись' }],
      },
      assigneeId: 'anna',
    },
    global: { stubs: { UButton: { template: '<button><slot/></button>' } } },
  });
  await wrapper.get('button').trigger('click');
  await wrapper.get('input').setValue('Вокал');
  await wrapper.get('form').trigger('submit');
  expect(create.mock.lastCall?.[2]).toEqual({
    name: 'Вокал',
    lists: ['project'],
    boardId: 'recordings',
    stageId: 'queue',
    typeId: 'session',
    assignee: 'anna',
  });
  wrapper.unmount();
});

it.each([
  ['Сегодня', 0],
  ['Завтра', 1],
  ['Следующая неделя', 7],
] as const)('creates an all-day CRM task using %s', async (label, days) => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-11-23T12:00:00Z'));
    vi.spyOn(Temporal.Now, 'plainDateISO').mockImplementation((zone) =>
      Temporal.Instant.fromEpochMilliseconds(Date.now())
        .toZonedDateTimeISO(zone ?? 'UTC')
        .toPlainDate(),
    );
    const spec = {
      enabled: true,
      startField: 'startAt',
      endField: 'scheduledEndAt',
      allDayField: 'allDay',
      durationField: 'duration',
    };
    const wrapper = mount(TaskQuickEntry, {
      props: {
        metadata: {
          ...metadata,
          ui: { recordViews: { calendar: spec } },
          fields: [{ key: 'startAt', resultType: 'datetime' }],
          valuesSchemas: {
            create: {
              properties: { name: {}, startAt: {}, scheduledEndAt: {}, duration: {}, allDay: {} },
            },
          },
        } as unknown as ObjectDescriptor,
        crmObject: 'Deal',
      },
      global: {
        stubs: {
          UButton: { template: '<button><slot /></button>' },
          TaskSchedulePopover: true,
          UTooltip: { template: '<span><slot /></span>' },
          UInput: {
            props: ['modelValue'],
            template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
          },
        },
      },
    });
    await wrapper.get('button').trigger('click');
    await wrapper.get('input').setValue('Test');
    await wrapper.get(`button[aria-label="${label}"]`).trigger('click');
    await wrapper.get('form').trigger('submit');
    const date = Temporal.PlainDate.from('2026-11-23').add({ days });
    expect(create.mock.lastCall?.[2]).toEqual({
      name: 'Test',
      startAt: date.toZonedDateTime('UTC').toInstant().toString(),
      scheduledEndAt: date.add({ days: 1 }).toZonedDateTime('UTC').toInstant().toString(),
      allDay: true,
      duration: 86400,
    });
    expect(create.mock.lastCall?.[6]).toBe('Deal');
    wrapper.unmount();
  } finally {
    vi.restoreAllMocks();
    vi.useRealTimers();
  }
});
it('creates inline with filter defaults while preserving the title, CRM parent and column', async () => {
  const descriptor = object([
    field('name'),
    field('parent', 'relation'),
    field('contexts', 'relation_many'),
    field('count', 'integer'),
  ]);
  descriptor.key = 'Task';
  const context = { objectKey: 'Project', recordId: 'project-record' };
  const wrapper = mount(TaskQuickEntry, {
    props: {
      metadata: descriptor,
      crmObject: 'Project',
      parentId: 'parent',
      context,
      boardEntry: { boardId: 'board', stageId: 'queue', types: [{ id: 'task', name: 'Task' }] },
      filters: [
        { field: 'count', op: 'eq', value: 7 },
        { field: 'name', op: 'eq', value: 'Filter default' },
      ],
    },
    global: {
      stubs: {
        UButton: { template: '<button><slot /></button>' },
        UInput: {
          props: ['modelValue'],
          template: '<input @input="$emit(\'update:modelValue\', $event.target.value)" />',
        },
        RecordCardDialog: { template: '<div role="dialog"><slot /></div>' },
        RecordCreate: {
          name: 'RecordCreate',
          props: { card: Boolean, initialValues: Object, filters: Array, crmObject: String },
          template: '<div />',
        },
      },
    },
  });
  await wrapper.get('button').trigger('click');
  await wrapper.get('input').setValue('Filtered task');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(create).toHaveBeenCalledTimes(1);
  expect(create.mock.lastCall?.[2]).toEqual({
    name: 'Filtered task',
    count: 7,
    parent: 'parent',
    contexts: [context],
    boardId: 'board',
    stageId: 'queue',
    typeId: 'task',
  });
  expect(create.mock.lastCall?.[6]).toBe('Project');
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  expect(wrapper.find('form').exists()).toBe(false);
  expect(notices.createdOutsideFilter).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it('keeps a rejected quick draft inline and reuses its command key only for unchanged retries', async () => {
  const error = new Error('A required task field is missing');
  create.mockRejectedValue(error);
  const wrapper = mount(TaskQuickEntry, {
    props: {
      metadata,
      parentId: 'parent',
      filters: [{ field: 'name', op: 'contains', value: 'Draft' }],
    },
    global: {
      stubs: {
        UButton: { template: '<button><slot /></button>' },
        RecordCardDialog: { template: '<div role="dialog"><slot /></div>' },
        RecordCreate: true,
      },
    },
  });
  await wrapper.get('button').trigger('click');
  await wrapper.get('input').setValue('Draft');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(create).toHaveBeenCalledTimes(1);
  expect(wrapper.get<HTMLInputElement>('input').element.value).toBe('Draft');
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  expect(notices.error).toHaveBeenLastCalledWith(error);
  const key = create.mock.lastCall?.[3];
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(create).toHaveBeenCalledTimes(2);
  expect(create.mock.lastCall?.[3]).toBe(key);
  await wrapper.get('input').setValue('Edited draft');
  create.mockResolvedValue({ id: 'child' });
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(create).toHaveBeenCalledTimes(3);
  expect(create.mock.lastCall?.[3]).not.toBe(key);
  expect(wrapper.find('form').exists()).toBe(false);
  expect(wrapper.emitted('created')).toHaveLength(1);
  wrapper.unmount();
});

it.each([undefined, 'explicit-assignee'])(
  'keeps one submission and its original context while filter defaults load (assignee %s)',
  async (assigneeId) => {
    const descriptor = object([field('name'), field('assignee', 'relation')]);
    descriptor.key = 'Task';
    descriptor.relations = [
      {
        sourceObject: 'Task',
        key: 'assignee',
        field: 'assignee',
        kind: 'many_to_one',
        direction: 'forward',
        cardinality: 'one',
        relatedObjects: ['User'],
      },
    ];
    type Candidates = Awaited<ReturnType<RelationsApi['draftCandidates']>>;
    let resolveCandidates: (value: Candidates) => void = () => {};
    const candidates = new Promise<Candidates>((resolve) => {
      resolveCandidates = resolve;
    });
    const draftCandidates = vi.fn<RelationsApi['draftCandidates']>().mockReturnValue(candidates);
    const wrapper = mount(TaskQuickEntry, {
      props: {
        metadata: descriptor,
        assigneeId,
        crmObject: 'Project',
        filters: [{ field: 'assignee', op: 'eq', value: 'filtered-assignee' }],
      },
      global: {
        provide: { [relationsPort as symbol]: { draftCandidates } },
        stubs: { UButton: { template: '<button><slot /></button>' } },
      },
    });
    await wrapper.get('button').trigger('click');
    await wrapper.get('input').setValue('Assign once');
    await wrapper.get('form').trigger('submit');
    await wrapper.get('form').trigger('submit');
    await wrapper.setProps({
      crmObject: 'OtherProject',
      filters: [{ field: 'name', op: 'eq', value: 'A different view' }],
    });
    expect(create).not.toHaveBeenCalled();
    expect(wrapper.get<HTMLFieldSetElement>('fieldset').element.disabled).toBe(true);
    resolveCandidates({
      items: [
        {
          objectKey: 'User',
          id: 'filtered-assignee',
          version: 1,
          modelRevision: 'rev',
          createdAt: '',
          updatedAt: '',
          createdBy: null,
          updatedBy: null,
          deletedAt: null,
          values: {},
          referenceLabel: 'Filtered assignee',
          referenceReadable: true,
        },
      ],
      total: 1,
      policyRevision: 1,
    });
    await flushPromises();
    expect(draftCandidates).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.lastCall?.[2]).toEqual({
      name: 'Assign once',
      assignee: assigneeId ?? 'filtered-assignee',
    });
    expect(create.mock.lastCall?.[6]).toBe('Project');
    expect(notices.createdOutsideFilter).toHaveBeenCalledTimes(assigneeId ? 1 : 0);
    expect(wrapper.emitted('created')).toHaveLength(1);
    wrapper.unmount();
  },
);

it('collapses on leaving the composer and keeps the unfinished title for the next focus', async () => {
  const wrapper = mount(TaskQuickEntry, {
    attachTo: document.body,

    props: { metadata },

    global: { stubs: { UButton: { template: '<button><slot /></button>' }, UModal: true } },
  });

  try {
    await wrapper.get('button').trigger('click');

    await wrapper.get('input').setValue('Черновик');

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));

    await wrapper.vm.$nextTick();

    expect(wrapper.find('form').exists()).toBe(false);

    await wrapper.get('button').trigger('click');

    expect(wrapper.get('input').element.value).toBe('Черновик');
  } finally {
    wrapper.unmount();
  }
});

it('keeps a new task title when the global layout session closes on an empty board', async () => {
  create.mockClear();
  const editing = ref(true);
  const detailLayout = {
    entity: 'Task',
    kind: 'detail' as const,
    formatVersion: 4 as const,
    main: { kind: 'group' as const, id: 'main', x: 0, y: 0, width: 12, height: 1, children: [] },
    startTab: 'mainTab',
    tabs: [{ id: 'mainTab', widgets: [] }],
  };
  const panel = defineComponent({
    props: ['taskTemplate', 'taskBoardId', 'layout'],
    template: '<div data-test="field-settings">{{taskTemplate}}/{{taskBoardId}}</div>',
  });
  const wrapper = mount(TaskQuickEntry, {
    props: {
      metadata: {
        ...metadata,
        key: 'Task',
        detailLayout,
        valuesSchemas: {
          ...metadata.valuesSchemas,
          create: { ...metadata.valuesSchemas.create, properties: { name: {}, lists: {} } },
        },
      },
      listId: 'project',
      boardEntry: { boardId: 'music', stageId: 'queue', types: [] },
    },
    global: {
      provide: {
        [layoutEditorPort as symbol]: {
          editing: () => editing.value,
          layout: (source: unknown) => source,
        },
        [recordLayoutAuthoringPort as symbol]: panel,
      },
      stubs: { UButton: { template: '<button><slot/></button>' }, UModal: true },
    },
  });
  await wrapper.get('button').trigger('click');
  await wrapper.get('input').setValue('Draft title');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Настроить поля задачи')!
    .trigger('click');
  expect(wrapper.get('[data-test="field-settings"]').text()).toBe('list:project/music');
  expect(wrapper.getComponent(panel).props('layout').main.id).toBe('main');
  editing.value = false;
  await nextTick();
  expect(wrapper.find('[data-test="field-settings"]').exists()).toBe(false);
  expect(wrapper.get('input').element.value).toBe('Draft title');
  expect(create).not.toHaveBeenCalled();
  wrapper.unmount();
});
