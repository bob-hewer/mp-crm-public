// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { shallowMount, type VueWrapper } from '@vue/test-utils';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import WorkflowTaskFields from '../../src/platform/automations/views/WorkflowTaskFields.vue';
import WorkflowRecordValue from '../../src/platform/automations/views/WorkflowRecordValue.vue';
import WorkflowScheduleValue from '../../src/platform/automations/views/WorkflowScheduleValue.vue';
import WorkflowTaskMove from '../../src/platform/automations/views/WorkflowTaskMove.vue';
import CalendarScheduleFields from '../../src/core/presentation/calendar/CalendarScheduleFields.vue';
import { field, object } from './fixtures';
import {
  taskNodePresets,
  taskPresetConfig,
  scheduleFieldKeys,
  scheduleMapping,
  taskCoreFieldKeys,
} from '../../src/platform/automations/application/task-node-presets';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
    locale: ref('ru'),
    timeZone: ref('Europe/Moscow'),
  }),
}));
vi.mock('@core/records/use-task-boards', () => ({
  useTaskBoards: () => ({
    data: ref({
      boards: [
        {
          id: 'board',
          name: 'Delivery',
          entryStageIds: ['new'],
          allowedTypeIds: [],
          stages: [
            { id: 'new', label: 'Новая' },
            { id: 'review', label: 'Ревью' },
          ],
        },
      ],
      types: [],
    }),
    error: ref(),
  }),
}));
const views: VueWrapper[] = [];
afterEach(() => {
  for (const view of views.splice(0)) view.unmount();
});

it('task shortcuts persist ordinary record nodes without implicit null mutations', () => {
  expect(taskNodePresets.map(({ kind }) => kind)).toEqual(['create', 'read', 'update']);
  for (const { kind } of taskNodePresets) {
    const config = taskPresetConfig(kind);
    expect(config.objectKey).toBe('Task');
    expect(config).not.toHaveProperty('taskTransition');
    expect(config).not.toHaveProperty('crmObject');
    expect(config).not.toHaveProperty('values');
  }
});

it('groups a renamed generic schedule using its published metadata', () => {
  const metadata = object([
    field('when', 'datetime'),
    field('until', 'datetime'),
    field('effort', 'duration'),
    field('wholeDay', 'boolean'),
    field('cap', 'datetime'),
    field('scheduleStart'),
  ]);
  metadata.ui.schedule = {
    enabled: true,
    defaultView: 'week',
    startField: 'when',
    endField: 'until',
    durationField: 'effort',
    allDayField: 'wholeDay',
  };
  metadata.ui.taskDeadlineField = 'cap';
  expect(scheduleFieldKeys(metadata)).toEqual(['when', 'until', 'effort', 'wholeDay', 'cap']);
  expect(scheduleFieldKeys(metadata)).not.toContain('scheduleStart');
});

it('recognizes Task calendar fields without introducing a mandatory schedule block', () => {
  const metadata = object([
    field('startAt', 'datetime'),
    field('scheduledEndAt', 'datetime'),
    field('duration', 'duration'),
    field('allDay', 'boolean'),
    field('dueAt', 'datetime'),
    field('parent', 'relation'),
  ]);
  metadata.key = 'Task';
  metadata.ui.recordViews.calendar = {
    enabled: true,
    defaultView: 'week',
    startField: 'startAt',
    endField: 'scheduledEndAt',
    durationField: 'duration',
    allDayField: 'allDay',
  };
  expect(scheduleFieldKeys(metadata)).toEqual([
    'startAt',
    'scheduledEndAt',
    'duration',
    'allDay',
    'dueAt',
  ]);
  metadata.ui.recordViews.calendar = { enabled: false };
  expect(scheduleMapping(metadata)).toBeUndefined();
});

it('does not hide unrendered relocation or unwritable fields in the generic editor', () => {
  const metadata = object([
    field('name'),
    field('assignee', 'relation'),
    field('parent', 'relation'),
    field('lists', 'relation_many'),
    field('contexts', 'relation_many'),
    field('completed', 'boolean', { writable: false }),
  ]);
  metadata.key = 'Task';
  expect(taskCoreFieldKeys(metadata, 'update')).toEqual(['name', 'assignee', 'parent']);
  expect(taskCoreFieldKeys(metadata, 'create')).toContain('lists');
});

it('edits only the chosen task field and lets omission preserve existing values', async () => {
  const metadata = object([
    field('name'),
    field('assignee', 'relation'),
    field('parent', 'relation'),
    field('priority', 'enum'),
  ]);
  metadata.key = 'Task';
  const values = {
    name: 'Plan',
    parent: { $ref: 'steps.previous.id' },
    custom: { $expr: '100 + 2' },
  };
  const view = shallowMount(WorkflowTaskFields, {
    props: { nodeKind: 'update', object: metadata, values, sources: [] },
  });
  views.push(view);
  expect(view.emitted('values')).toBeUndefined();
  expect(view.emitted('config')).toBeUndefined();
  view
    .findAllComponents(WorkflowRecordValue)
    .find((entry) => entry.props('field').key === 'assignee')!
    .vm.$emit('update:modelValue', 'chosen-user');
  expect(view.emitted('values')?.at(-1)?.[0]).toEqual({ ...values, assignee: 'chosen-user' });
  view.get('[data-task-field="parent"]').getComponent(UButton).vm.$emit('click');
  expect(view.emitted('values')?.at(-1)?.[0]).toEqual({ name: values.name, custom: values.custom });
});

it('changes task destination with one atomic config patch and preserves unrelated bindings', () => {
  const metadata = object([
    field('name'),
    field('lists', 'relation_many'),
    field('contexts', 'relation_many'),
    field('boardId'),
  ]);
  metadata.key = 'Task';
  metadata.relations = [
    {
      sourceObject: 'Task',
      key: 'contexts',
      field: 'contexts',
      kind: 'polymorphic_to_many',
      direction: 'forward',
      cardinality: 'many',
      relatedObjects: ['Deal'],
    },
  ];
  const crm = object();
  crm.key = 'Deal';
  crm.objectId = 'crm-owner';
  crm.ui.tasksEnabled = true;
  const view = shallowMount(WorkflowTaskFields, {
    global: { stubs: { UFormField: { template: '<div><slot /></div>' } } },
    props: {
      nodeKind: 'create',
      object: metadata,
      objects: [crm],
      values: {
        name: { $template: 'For {{ trigger.name }}' },
        lists: ['old-list'],
        boardId: 'old-board',
      },
      sources: [],
    },
  });
  views.push(view);
  view.getComponent(USelect).vm.$emit('update:modelValue', 'crm');
  expect(view.emitted('config')).toEqual([
    [{ values: { name: { $template: 'For {{ trigger.name }}' } }, crmObject: 'Deal' }],
  ]);
  expect(view.emitted('values')).toBeUndefined();
  expect(view.emitted('crmObject')).toBeUndefined();
});

it('the composite schedule emits the ordinary mapped patch and timezone together', () => {
  const metadata = object([field('when', 'datetime'), field('until', 'datetime')]);
  metadata.ui.schedule = {
    enabled: true,
    defaultView: 'week',
    startField: 'when',
    endField: 'until',
  };
  const view = shallowMount(WorkflowScheduleValue, {
    props: {
      object: metadata,
      values: { when: '2027-01-01T09:00:00Z' },
      sources: [],
      mode: 'patch',
    },
  });
  views.push(view);
  expect(view.emitted('change')).toBeUndefined();
  const patch = { when: '2027-01-02T09:00:00Z', until: '2027-01-02T10:00:00Z' };
  view.getComponent(CalendarScheduleFields).vm.$emit('change', patch);
  expect(view.emitted('change')).toEqual([[patch, 'Europe/Moscow']]);
});

it('existing schedule expressions never enter a date parser or gain implicit values', () => {
  const metadata = object([field('when', 'datetime'), field('until', 'datetime')]);
  metadata.ui.schedule = {
    enabled: true,
    defaultView: 'week',
    startField: 'when',
    endField: 'until',
  };
  const view = shallowMount(WorkflowScheduleValue, {
    props: {
      object: metadata,
      values: { when: { $expr: 'trigger.start' } },
      sources: [],
      mode: 'create',
    },
  });
  views.push(view);
  expect(view.findComponent(CalendarScheduleFields).exists()).toBe(false);
  expect(view.findAllComponents(WorkflowRecordValue)).toHaveLength(2);
  expect(view.emitted('change')).toBeUndefined();
});

it.each([
  {
    name: 'an update from the actual current board',
    creation: false,
    move: { anySource: true },
    stages: ['new', 'review'],
  },
  {
    name: 'an update with the same explicit source board',
    creation: false,
    move: { sourceBoardId: 'board' },
    stages: ['new', 'review'],
  },
  {
    name: 'a guarded update from another board',
    creation: false,
    move: { sourceBoardId: 'other' },
    stages: ['new'],
  },
  { name: 'task creation', creation: true, move: {}, stages: ['new'] },
])('offers the valid stage choices for $name', ({ creation, move, stages }) => {
  const view = shallowMount(WorkflowTaskMove, {
    props: { creation, modelValue: { listId: 'list', boardId: 'board', ...move } },
    global: {
      stubs: {
        WorkflowValue: {
          props: ['modelValue'],
          template: '<div><slot name="literal" :value="modelValue" :update="() => {}" /></div>',
        },
      },
    },
  });
  views.push(view);
  const stage = view
    .findAllComponents(USelect)
    .find((select) => select.attributes('aria-label') === 'Стадия задачи')!;
  expect(stage.props()).toMatchObject({
    items: [
      { value: '__default__', label: 'По умолчанию' },
      ...stages.map((value) => ({ value, label: value === 'new' ? 'Новая' : 'Ревью' })),
    ],
  });
});
