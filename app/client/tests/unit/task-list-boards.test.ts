import { ApiError } from '@core/http/errors';
// @vitest-environment happy-dom
import { DOMWrapper, flushPromises, mount, type MountingOptions } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { expect, it, vi } from 'vitest';
import { defineComponent, nextTick, ref, type PropType } from 'vue';
import KanbanColumn from '@core/presentation/kanban/KanbanColumn.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import TaskBoardSettings from '@platform/tasks/TaskBoardSettings.vue';
import TaskListBoards from '@platform/tasks/TaskListBoards.vue';
import TaskCardBoard from '@core/records/views/TaskCardBoard.vue';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import BoardBooking from '@core/resources/BoardBooking.vue';
import { recordsPort, metadataPort, presentationsPort } from '@core/runtime/ports';
import { useTaskDrag } from '@core/shell/ui-state';
import { setColumnRule, type ColumnRuleSource } from '@core/pipelines/column-rules';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { taskBoardCatalogSchema, type TaskBoard } from '@core/records/task-boards';
import type { TaskKanbanScope } from '@core/presentation/presentations-api';
import { field, object } from './fixtures';
import type { RecordEnvelope, Filter } from '@core/records/contracts';
import type { RecordsApi } from '@core/records/records-api';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (k: string) => k,
    field: (_: string, k: string) => k,
    timeZone: ref('UTC'),
    locale: ref('ru'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

const graph = newPipeline(0);
const first = graph.stages[0]!;
const next = graph.stages[1]!;
const board: TaskBoard = {
  id: graph.id,
  key: graph.key,
  name: 'Монтаж',
  stages: graph.stages,
  transitions: graph.transitions,
  allowedTypeIds: ['meeting', 'task'],
  entryStageIds: [first.id],
  defaultStageId: first.id,
};
const catalog = taskBoardCatalogSchema.parse({
  revision: 0,
  typesRevision: 0,
  canConfigure: true,
  boards: [board],
  types: ['meeting', 'task'].map((id) => ({
    id,
    name: id,
    isMilestone: false,
    resourceModes: { person: 'none', place: 'none', equipment: 'none' },
  })),
});
const record: RecordEnvelope = {
  objectKey: 'Task',
  id: crypto.randomUUID(),
  version: 3,
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
  values: { name: 'Сведение', typeId: 'call' },
  relationPreviews: {
    assignee: {
      items: [],
      total: 0,
      complete: true,
      atVersion: 3,
      modelRevision: 'r',
      policyRevision: 1,
      dependencies: [],
    },
  },
};
const listId = crypto.randomUUID();
const picker = {
  name: 'USelectMenu',
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template:
    "<button class=\"executor\" @click=\"$emit('update:modelValue', {id:'anna',label:'Анна'})\">Анна</button>",
};
const stubs = {
  'transition-group': false,
  RecordActionMenu: true,
  FieldValue: true,
  SmartFilterBar: true,
  UDropdownMenu: { template: '<div><slot/></div>' },
  UButton: { template: '<button><slot/></button>' },
  USelectMenu: picker,
  UModal: { props: ['open'], template: '<section v-if="open"><slot name="body"/></section>' },
  UPopover: { template: '<div><slot/><slot name="content"/></div>' },
  USelect: {
    props: ['modelValue', 'disabled', 'items'],
    template:
      '<select :disabled="disabled" :value="modelValue" @change="$emit(\'update:modelValue\',$event.target.value)"><option v-for="o in items" :value="o.value">{{o.label}}</option></select>',
  },
  LoadingState: true,
  TaskBoardSettings: true,
};
function setup(boards = [board], stageRows: RecordEnvelope[] = []) {
  const pinia = createPinia();
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = vi.fn(
    async (
      _: string,
      _filters: Filter[],
      _signal: unknown,
      _search: unknown,
      _sort: unknown,
      _reuse: unknown,
      taskWorkspace: TaskKanbanScope,
    ) => {
      const stages = taskWorkspace.backlog
        ? ['backlog']
        : (boards.find((board) => board.id === taskWorkspace.boardId)?.stages ?? []).map(
            (stage) => stage.id,
          );
      const common = { policyRevision: 1, boardRevision: 1 };
      return {
        ...common,
        statusField: 'stageId',
        objectKey: 'Task',
        columns: stages.map((optionKey) => ({
          label: optionKey,
          optionKey,
          count: optionKey === 'backlog' ? 1 : optionKey === first.id ? stageRows.length : 0,
          aggregate:
            optionKey === first.id && stageRows.length
              ? { operation: 'count', field: 'name', value: stageRows.length }
              : undefined,
          kind: 'option',
          canCreate: false,
          canDrop: true,
        })),
        pages: stages.map((optionKey) => ({
          ...common,
          optionKey,
          items:
            optionKey === 'backlog'
              ? [record]
              : optionKey === first.id
                ? stageRows.slice(0, 50)
                : [],
          offset: 0,
          hasMore: optionKey === first.id && stageRows.length > 50,
        })),
      };
    },
  );
  const cards = vi.fn();
  const distributeTask = vi.fn(
    async (): Promise<{
      record: RecordEnvelope | null;
      typeChoices: string[];
      bookingRequired?: boolean;
    }> => ({
      record: { ...record, version: 4 },
      typeChoices: [],
    }),
  );
  const api = {
    create: vi.fn<RecordsApi['create']>().mockResolvedValue({ ...record, version: 1 }),
    taskBoards: async () => ({ ...catalog, boards }),
    searchLabels: async () => ({ items: [], total: 0 }),
    page,
    cards,
    distributeTask,
    saveTaskBoards: vi.fn(async (_id: string, revision: number, updated: TaskBoard[]) => ({
      ...catalog,
      revision: revision + 1,
      boards: updated,
    })),
    saveTaskType: vi.fn(async () => ({ revision: 1, types: catalog.types })),
  };
  const global: MountingOptions<unknown>['global'] = {
    plugins: [pinia, [VueQueryPlugin, { queryClient: cache }]],
    provide: {
      [resourcePlanningPort as symbol]: {
        catalog: vi.fn(async () => ({ targets: [], sections: [] })),
      },
      [recordsPort as symbol]: api,
      [metadataPort as symbol]: {
        layout: async () => ({ formatVersion: 2, kind: 'kanban', entity: 'Task', fields: [] }),
      },
      [presentationsPort as symbol]: { board: page, cards },
    },
    stubs,
  };
  return { pinia, global, api };
}
it('focuses the selected board entry and submits inline from its toolbar', async () => {
  const { global, api } = setup([{ ...board, allowedTypeIds: ['task'] }]);
  const metadata = object([field('name'), field('lists', 'relation_many')]);
  const wrapper = mount(TaskListBoards, {
    attachTo: document.body,
    props: { metadata: { ...metadata, key: 'Task' }, listId },
    global,
  });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === board.name)!
    .trigger('click');
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Создать')!
    .trigger('click');
  await flushPromises();
  const input = wrapper.get<HTMLInputElement>('input[aria-label="Название новой задачи"]');
  expect(document.activeElement).toBe(input.element);
  expect(api.create).not.toHaveBeenCalled();
  await input.setValue('Toolbar task');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(api.create.mock.lastCall?.[2]).toEqual({
    name: 'Toolbar task',
    lists: [listId],
    boardId: board.id,
    stageId: first.id,
    typeId: 'task',
  });
  expect(wrapper.emitted('create')).toBeUndefined();
  expect(api.distributeTask).not.toHaveBeenCalled();
  wrapper.unmount();
});
it('keeps the chosen toolbar type, CRM destination and executor in its inline column entry', async () => {
  const { global, api } = setup();
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  await router.isReady();
  const metadata = object([field('name'), field('assignee', 'relation')]);
  metadata.key = 'Task';
  metadata.relations = [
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
  const wrapper = mount(TaskListBoards, {
    attachTo: document.body,
    props: { metadata, listId, crmObject: 'Project' },
    global: {
      ...global,
      plugins: [...(global?.plugins ?? []), router],
      stubs: {
        ...stubs,
        UDropdownMenu: false,
      },
    },
  });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === board.name)!
    .trigger('click');
  await flushPromises();
  await wrapper.get('.executor').trigger('click');
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Создать')!
    .trigger('click');
  const meeting = () =>
    new DOMWrapper(document.body)
      .findAll('[role="menuitem"]')
      .find((el) => el.text() === 'meeting');
  await expect.poll(() => meeting()?.exists()).toBe(true);
  await meeting()!.trigger('click');
  await vi.waitFor(() => expect(document.querySelector('[role="menuitem"]')).toBeNull());
  await flushPromises();
  const input = wrapper.get<HTMLInputElement>('input[aria-label="Название новой задачи"]');
  expect(document.activeElement).toBe(input.element);
  expect(wrapper.get<HTMLSelectElement>('[aria-label="Тип задачи"]').element.value).toBe('meeting');
  await input.setValue('CRM toolbar task');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(api.create).toHaveBeenCalledTimes(1);
  expect(api.create.mock.lastCall?.[2]).toEqual({
    name: 'CRM toolbar task',
    assignee: 'anna',
    boardId: board.id,
    stageId: first.id,
    typeId: 'meeting',
  });
  expect(api.create.mock.lastCall?.[6]).toBe('Project');
  expect(wrapper.emitted('create')).toBeUndefined();
  wrapper.unmount();
});
it('keeps an unassigned card in the list backlog and commits stage, chosen type and displayed executor together', async () => {
  const { global, pinia, api } = setup();
  const metadata = object([field(), field('assignee', 'relation')]);
  metadata.key = 'Task';
  metadata.modelRevision = 'r';
  metadata.relations = [
    {
      field: 'assignee',
      relatedObjects: ['User'],
      key: 'assignee',
      kind: 'belongs_to',
      cardinality: 'one',
    } as (typeof metadata.relations)[number],
  ];
  const wrapper = mount(TaskListBoards, { props: { metadata, listId }, global });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Монтаж')!
    .trigger('click');
  await flushPromises();
  await wrapper.get('.executor').trigger('click');
  await flushPromises();
  const queries = api.page.mock.calls.map(([, filters, , , , , taskWorkspace]) => ({
    filters,
    taskWorkspace,
  }));
  expect(
    queries.some(
      (q) => q.taskWorkspace?.kind === 'list' && q.taskWorkspace.backlog && q.filters?.length === 0,
    ),
  ).toBe(true);
  expect(
    queries.some(
      (q) =>
        q.taskWorkspace?.kind === 'list' &&
        q.taskWorkspace.boardId === board.id &&
        q.filters?.some((f) => 'field' in f && f.field === 'assignee'),
    ),
  ).toBe(true);
  const drag = useTaskDrag(pinia);
  const source = { record, modelRevision: 'r', sourceListId: listId };
  drag.sourceTask = source;
  await nextTick();
  expect(wrapper.text()).toContain(first.label + ' · назначить исполнителя «Анна»');
  expect(
    wrapper.find(`[data-task-stage="${next.id}"]`).attributes('data-task-drop'),
  ).toBeUndefined();
  drag.sourceTask = undefined;
  drag.dropped = { source, target: { kind: 'board', id: board.id, stageId: first.id } };
  await nextTick();
  expect(api.distributeTask).not.toHaveBeenCalled();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'meeting')!
    .trigger('click');
  await flushPromises();
  expect(api.distributeTask).toHaveBeenCalledWith(record.id, {
    listId,
    boardId: board.id,
    stageId: first.id,
    typeId: 'meeting',
    assigneeId: 'anna',
    expectedVersion: 3,
    modelRevision: 'r',
    timeZone: 'UTC',
  });
  wrapper.unmount();
});
it('lets a user cancel the requested booking before moving a scheduled task', async () => {
  const { global, api } = setup([{ ...board, allowedTypeIds: ['meeting'] }]);
  api.distributeTask.mockResolvedValueOnce({
    record: null,
    typeChoices: [],
    bookingRequired: true,
  });
  const wrapper = mount(TaskCardBoard, {
    props: { record, listId, modelRevision: 'r', disabled: false },
    global: { ...global, stubs: { ...global.stubs, BoardBooking: true } },
  });
  await flushPromises();
  await wrapper.findAll('select')[0]!.setValue(board.id);
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Применить')!
    .trigger('click');
  await flushPromises();
  wrapper.getComponent(BoardBooking).vm.$emit('close');
  await nextTick();
  expect(wrapper.findComponent(BoardBooking).exists()).toBe(false);
  expect(api.distributeTask).toHaveBeenCalledTimes(1);
  wrapper.unmount();
});

it('offers another interval or clears planning when a board resource is occupied', async () => {
  const { global, api } = setup([{ ...board, allowedTypeIds: ['task'] }]);
  api.distributeTask.mockRejectedValueOnce(
    new ApiError(409, 'BOARD_BOOKING_CONFLICT', 'Busy', undefined, { reason: 'capacity' }),
  );
  const wrapper = mount(TaskCardBoard, {
    props: { record, listId, modelRevision: 'r', disabled: false },
    global: {
      ...global,
      stubs: {
        ...global.stubs,
        UModal: { template: '<section><slot name="body"/><slot name="footer"/></section>' },
      },
    },
  });
  await flushPromises();
  await wrapper.findAll('select')[0]!.setValue(board.id);
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Применить')!
    .trigger('click');
  await flushPromises();
  expect(wrapper.text()).toContain('Выбрать другой срок');
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Очистить планирование')!
    .trigger('click');
  await flushPromises();
  expect(api.distributeTask).toHaveBeenLastCalledWith(
    record.id,
    expect.objectContaining({
      boardId: board.id,
      inputs: { startAt: null, scheduledEndAt: null, allDay: false },
    }),
  );
  wrapper.unmount();
});
it('locks the only allowed task type and uses the configured entry stage in the card', async () => {
  const { global, api } = setup([{ ...board, allowedTypeIds: ['task'] }]);
  const wrapper = mount(TaskCardBoard, {
    props: { record, listId, modelRevision: 'r', disabled: false },
    global,
  });
  await flushPromises();
  await wrapper.findAll('select')[0]!.setValue(board.id);
  await nextTick();
  const type = wrapper.findAll('select')[2]!;
  expect(type.element.disabled).toBe(true);
  expect(type.element.value).toBe('task');
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Применить')!
    .trigger('click');
  await flushPromises();
  expect(api.distributeTask).toHaveBeenCalledWith(
    record.id,
    expect.objectContaining({
      boardId: board.id,
      stageId: first.id,
      typeId: 'task',
      assigneeId: undefined,
    }),
  );
  wrapper.unmount();
});

it('preserves the assignee on a stage transition and unassigns only through the backlog command', async () => {
  const { global, api, pinia } = setup();
  const wrapper = mount(TaskListBoards, {
    props: { metadata: { ...object(), key: 'Task' }, listId },
    global,
  });
  await flushPromises();
  const drag = useTaskDrag(pinia);
  const source = {
    sourceListId: listId,
    modelRevision: 'r',
    record: { ...record, values: { boardId: board.id, stageId: first.id, typeId: 'meeting' } },
  };
  drag.dropped = { source, target: { kind: 'board', id: board.id, stageId: next.id } };
  await flushPromises();
  expect(api.distributeTask).toHaveBeenCalledWith(
    record.id,
    expect.objectContaining({ boardId: board.id, stageId: next.id, assigneeId: undefined }),
  );
  drag.dropped = { source, target: { kind: 'backlog', id: listId } };
  await flushPromises();
  expect(api.distributeTask).toHaveBeenLastCalledWith(
    record.id,
    expect.objectContaining({ listId, boardId: null, stageId: undefined, typeId: undefined }),
  );
  wrapper.unmount();
});
it('copies the selected type to a new identity and preserves the original settings', async () => {
  const { global, api } = setup();
  const wrapper = mount(TaskBoardSettings, {
    props: { listId, catalog, boardId: board.id, types: true },
    global: {
      ...global,
      stubs: {
        ...stubs,
        TaskBoardSettings: false,
        UInput: {
          props: ['modelValue'],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\',$event.target.value)"/>',
        },
        UCheckbox: {
          props: ['label', 'modelValue'],
          template:
            '<label><input type="checkbox" :checked="modelValue" @change="$emit(\'update:modelValue\',$event.target.checked)"/>{{label}}</label>',
        },
      },
    },
  });
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Изменить типы в общем каталоге')!
    .trigger('click');
  await wrapper.get('input[type="checkbox"]').setValue(true);
  await wrapper.get('input:not([type])').setValue('Прослушивание демо');
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Создать копию')!
    .trigger('click');
  await flushPromises();
  expect(api.saveTaskType).toHaveBeenCalledWith(
    expect.stringMatching(/^type_/),
    0,
    'Прослушивание демо',
    { copyFrom: 'meeting' },
  );
  expect(catalog.types[0]!.name).toBe('meeting');
  wrapper.unmount();
});

it('offers only types allowed by the list when creating a board', async () => {
  const { global, api } = setup([]);
  const wrapper = mount(TaskBoardSettings, {
    props: {
      listId,
      boardId: '',
      catalog: { ...catalog, boards: [], listAllowedTypeIds: ['meeting'] },
    },
    global: {
      ...global,
      stubs: {
        ...stubs,
        TaskBoardSettings: false,
        UInput: {
          props: ['modelValue'],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\',$event.target.value)"/>',
        },
        UCheckbox: { props: ['label'], template: '<label>{{label}}</label>' },
      },
    },
  });
  const choices = wrapper
    .findAll('fieldset')
    .find((el) => el.text().includes('Допустимые типы задач'))!;
  expect(choices.text()).toContain('meeting');
  expect(choices.text()).not.toContain('task');
  await wrapper.get('input').setValue('Новая доска');
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Сохранить')!
    .trigger('click');
  expect(api.saveTaskBoards).toHaveBeenCalledWith(
    listId,
    catalog.revision,
    [expect.objectContaining({ allowedTypeIds: ['meeting'] })],
    undefined,
    undefined,
  );
  wrapper.unmount();
});

it('writes a column rule to its list board and retains the sibling board graph', async () => {
  const other = { ...board, id: crypto.randomUUID(), key: 'other', name: 'Другая доска' };
  const { global, api } = setup([board, other]);
  const menu = defineComponent({
    props: {
      loadRules: { type: Function as PropType<() => Promise<ColumnRuleSource>>, required: true },
    },
    setup(props) {
      async function change() {
        const rules = await props.loadRules();
        const model = structuredClone(rules.models[0]!);
        setColumnRule(model, model.stages[0]!, 'exitRequiredFields', ['description']);
        await rules.save(model);
      }
      return { change };
    },
    template: '<button class="rule" @click="change">Правило</button>',
  });
  const wrapper = mount(TaskListBoards, {
    props: { metadata: { ...object(), key: 'Task' }, listId },
    global: { ...global, stubs: { ...stubs, ColumnRuleMenu: menu } },
  });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Монтаж')!
    .trigger('click');
  await flushPromises();
  await wrapper.get('.rule').trigger('click');
  await flushPromises();
  const [id, revision, boards] = api.saveTaskBoards.mock.calls[0]!;
  expect([id, revision]).toEqual([listId, catalog.revision]);
  expect(boards[0]?.stages[0]?.exitRequiredFields).toEqual(['description']);
  expect(boards[1]).toEqual(other);
  wrapper.unmount();
});

it('reorders the selected board from the shared kanban header and retains the other board', async () => {
  const other = { ...board, id: crypto.randomUUID() };
  const { global, api } = setup([board, other]);
  const wrapper = mount(TaskListBoards, {
    attachTo: document.body,
    props: { listId, metadata: { ...object(), key: 'Task' } },
    global,
  });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === board.name)!
    .trigger('click');
  await flushPromises();
  const lane = wrapper.get('[data-task-stage="' + first.id + '"]');
  expect(lane.find('header.kanban-draggable-header').exists()).toBe(true);
  const surface = wrapper.get('.kanban-scroll').element;
  vi.spyOn(surface, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1500, 500));
  wrapper.findAll('.kanban-column').forEach((column, index) => {
    vi.spyOn(column.element, 'getBoundingClientRect').mockReturnValue(
      new DOMRect(index * 200, 0, 200, 500),
    );
  });
  await lane.get('header').trigger('pointerdown', {
    pointerId: 1,
    isPrimary: true,
    clientX: 300,
    clientY: 10,
    button: 0,
  });
  document.dispatchEvent(
    new PointerEvent('pointermove', { pointerId: 1, clientX: 500, clientY: 10 }),
  );
  document.dispatchEvent(
    new PointerEvent('pointerup', { pointerId: 1, clientX: 500, clientY: 10 }),
  );
  await flushPromises();
  const [owner, revision, boards] = api.saveTaskBoards.mock.calls[0]!;
  expect([owner, revision]).toEqual([listId, catalog.revision]);
  expect(boards[0]!.stages.slice(0, 2).map((s) => [s.id, s.order])).toEqual([
    [next.id, 0],
    [first.id, 1],
  ]);
  expect(boards[1]).toEqual(other);
  wrapper.unmount();
});

it('accepts another drag while saving and rolls back only the rejected card', async () => {
  const singleType = { ...board, allowedTypeIds: ['task'] };
  const { global, api, pinia } = setup([singleType]);
  let reject!: (error: Error) => void;
  api.distributeTask.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  let rejectSecond!: (error: Error) => void;
  api.distributeTask.mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        rejectSecond = fail;
      }),
  );
  const second = { ...record, id: crypto.randomUUID() };
  const wrapper = mount(TaskListBoards, {
    props: { listId, metadata: { ...object(), key: 'Task' } },
    global,
  });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === board.name)!
    .trigger('click');
  await flushPromises();
  const toggle = wrapper.get('[aria-label="Развернуть Без доски"]');
  expect(toggle.attributes('aria-expanded')).toBe('false');
  await toggle.trigger('click');
  await expect
    .poll(() => wrapper.find('section[data-task-drop-kind="backlog"]').exists())
    .toBe(true);
  const backlog = wrapper.get('section[data-task-drop-kind="backlog"]');
  const target = wrapper.get('[data-task-stage="' + first.id + '"]');
  const selector = '[data-kanban-record="' + record.id + '"]';
  expect(backlog.find(selector).exists()).toBe(true);
  useTaskDrag(pinia).dropped = {
    source: { sourceListId: listId, modelRevision: 'r', record },
    target: { kind: 'board', id: board.id, stageId: first.id },
  };
  await flushPromises();
  expect(backlog.find(selector).exists()).toBe(false);
  expect(target.find(selector).exists()).toBe(true);
  expect(wrapper.findAllComponents(KanbanColumn).every((column) => !column.props('busy'))).toBe(
    true,
  );
  useTaskDrag(pinia).dropped = {
    source: { sourceListId: listId, modelRevision: 'r', record: second },
    target: { kind: 'board', id: board.id, stageId: first.id },
  };
  await flushPromises();
  const secondCard = '[data-kanban-record="' + second.id + '"]';
  expect(target.find(secondCard).exists()).toBe(true);
  expect(api.distributeTask).toHaveBeenCalledTimes(1);
  reject(new Error('Rejected'));
  await flushPromises();
  expect(backlog.find(selector).exists()).toBe(true);
  expect(target.find(selector).exists()).toBe(false);
  expect(target.find(secondCard).exists()).toBe(true);
  expect(api.distributeTask).toHaveBeenCalledTimes(2);
  rejectSecond(new Error('Second rejected'));
  await flushPromises();
  expect(target.find(secondCard).exists()).toBe(false);
  wrapper.unmount();
});

it('saves a new stage at the requested position with contiguous ordering', async () => {
  const { global, api } = setup();
  const wrapper = mount(TaskBoardSettings, {
    props: { listId, catalog, boardId: board.id, stageId: 'new', insertAt: 1 },
    global: {
      ...global,
      stubs: { ...stubs, TaskBoardSettings: false, StageProperties: true, UCheckbox: true },
    },
  });
  await wrapper
    .findAll('button')
    .find((el) => el.text() === 'Сохранить')!
    .trigger('click');
  await flushPromises();
  const stages = api.saveTaskBoards.mock.calls[0]![2][0]!.stages;
  expect(
    stages.map((stage) => stage.id).filter((id) => board.stages.some((stage) => stage.id === id)),
  ).toEqual(board.stages.map((stage) => stage.id));
  expect(stages[1]?.label).toBe('Новая колонка');
  expect(stages.map((stage) => stage.order)).toEqual(stages.map((_, index) => index));
  wrapper.unmount();
});

it('warms the CRM owner scope before selection and appends the 51st card below a full-column aggregate', async () => {
  const rows = Array.from({ length: 51 }, (_, index) => ({
    ...record,
    id: crypto.randomUUID(),
    values: { name: 'Task ' + index, stageId: first.id, boardId: board.id },
  }));
  const { global, api } = setup([board], rows);
  api.cards.mockResolvedValue({
    items: [rows[50]],
    offset: 50,
    hasMore: false,
    policyRevision: 1,
    boardRevision: 1,
  });
  const wrapper = mount(TaskListBoards, {
    props: { listId, crmObject: 'Deal', metadata: { ...object(), key: 'Task' } },
    global,
  });
  const scope = { kind: 'crm', objectKey: 'Deal', boardId: board.id };
  await vi.waitFor(() =>
    expect(api.page.mock.calls.some((args) => args[6].boardId === board.id)).toBe(true),
  );
  const readsBeforeSelection = api.page.mock.calls.length;
  await wrapper
    .findAll('button')
    .find((el) => el.text() === board.name)!
    .trigger('click');
  await flushPromises();
  const lane = wrapper.get('[data-task-stage="' + first.id + '"]');
  expect(api.page.mock.calls).toHaveLength(readsBeforeSelection);
  expect(lane.findAll('[data-kanban-record]')).toHaveLength(50);
  expect(lane.get('[aria-label="Итоги колонки"]').text()).toContain('Количество');
  await lane
    .findAll('button')
    .find((el) => el.text() === 'loadMore')!
    .trigger('click');
  await flushPromises();
  expect(api.cards).toHaveBeenCalledWith(
    'Task',
    first.id,
    50,
    [],
    expect.anything(),
    undefined,
    undefined,
    undefined,
    scope,
  );
  expect(lane.findAll('[data-kanban-record]')).toHaveLength(51);
  expect(lane.find('[data-kanban-record="' + rows[50]!.id + '"]').exists()).toBe(true);
  wrapper.unmount();
});

it('sends the anchor for a manual move within the same stage without requiring a self transition', async () => {
  const rows = ['one', 'two'].map((name) => ({
    ...record,
    id: crypto.randomUUID(),
    values: { name, boardId: board.id, stageId: first.id, typeId: 'meeting' },
  }));
  const { global, api } = setup([board], rows);
  const metadata = { ...object(), key: 'Task' };
  metadata.actions['update'] = true;
  const wrapper = mount(TaskListBoards, {
    attachTo: document.body,
    props: { listId, metadata },
    global,
  });
  await flushPromises();
  await wrapper
    .findAll('button')
    .find((el) => el.text() === board.name)!
    .trigger('click');
  await flushPromises();
  const lane = wrapper
    .findAllComponents(KanbanColumn)
    .find((c) => c.props('column').optionKey === first.id)!;
  // Happy DOM does not report horizontal intersections for the virtual column.
  await lane.trigger('focusin');
  const current = lane.get('article[data-kanban-record="' + rows[1]!.id + '"]').element;
  const event = new PointerEvent('pointerdown', {
    bubbles: true,
    isPrimary: true,
    pointerId: 3,
    button: 0,
    clientX: 10,
    clientY: 60,
  });
  const hit = vi.spyOn(document, 'elementFromPoint').mockReturnValue(lane.element);
  try {
    current.dispatchEvent(event);
    document.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 3, clientX: 10, clientY: -1 }),
    );
    await nextTick();
    document.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 3, clientX: 10, clientY: -1 }),
    );
    await flushPromises();
    expect(api.distributeTask).toHaveBeenCalledWith(
      rows[1]!.id,
      expect.objectContaining({
        stageId: first.id,
        placement: { kind: 'before', recordId: rows[0]!.id },
      }),
    );
  } finally {
    hit.mockRestore();
    wrapper.unmount();
  }
});

it.each(['column-total', 'column-performer', 'board-total', 'board-performer'] as const)(
  'blocks a full %s scope during drag even for an undecided non-resource task type',
  async (kind) => {
    const configured: TaskBoard = {
      ...board,
      wipLimit: kind === 'board-total' ? 2 : null,
      wipLimitPerPerformer: kind === 'board-performer' ? 1 : null,
      stages: board.stages.map((stage) =>
        stage.id === first.id
          ? {
              ...stage,
              wipLimit: kind === 'column-total' ? 2 : null,
              wipLimitPerPerformer: kind === 'column-performer' ? 1 : null,
              countsTowardBoardWip: kind.startsWith('board-'),
              countsTowardWip: false,
            }
          : stage,
      ),
    };
    const { global, pinia } = setup([configured]);
    let respond!: (value: { allowed: boolean }) => void;
    const wip = vi.fn(
      () =>
        new Promise<{ allowed: boolean }>((resolve) => {
          respond = resolve;
        }),
    );
    const wrapper = mount(TaskListBoards, {
      props: { metadata: { ...object(), key: 'Task' }, listId },
      global: {
        ...global,
        provide: { ...global.provide, [resourcePlanningPort as symbol]: { wip } },
      },
    });
    await flushPromises();
    await wrapper
      .findAll('button')
      .find((el) => el.text() === board.name)!
      .trigger('click');
    await flushPromises();
    useTaskDrag(pinia).sourceTask = { record, modelRevision: 'r', sourceListId: listId };
    await flushPromises();
    const target = wrapper.get('[data-task-stage="' + first.id + '"]');
    expect(wip).toHaveBeenCalledWith(
      record.id,
      expect.objectContaining({ boardId: board.id, stageId: first.id }),
      expect.anything(),
    );
    expect(target.attributes('data-task-drop')).toBeUndefined();
    respond({ allowed: false });
    await flushPromises();
    expect(target.attributes('data-task-drop')).toBeUndefined();
    wrapper.unmount();
  },
);

it('configures list resources and automatic board bookings from a new list in one save', async () => {
  const { global, api } = setup();
  const room = crypto.randomUUID();
  const wrapper = mount(TaskBoardSettings, {
    props: { listId, catalog, boardId: board.id },
    global: {
      ...global,
      provide: {
        ...global.provide,
        [resourcePlanningPort as symbol]: {
          catalog: async () => ({ targets: [{ id: room, name: 'Студия' }] }),
        },
      },
      stubs: {
        ...stubs,
        USelect: {
          props: ['modelValue', 'items'],
          template: `<select multiple @change="$emit('update:modelValue', [...$event.target.selectedOptions].map(o => o.value))"><option v-for="o in items" :value="o.value">{{o.label}}</option></select>`,
        },
        TaskBoardSettings: false,
      },
    },
  });
  const toggle = wrapper.get(
    'button[role="checkbox"][aria-disabled="true"],button[role="checkbox"][disabled]',
  );
  expect(toggle.attributes('disabled')).toBeDefined();
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Выбрать доступные ресурсы списка')!
    .trigger('click');
  await flushPromises();
  await wrapper.get('select[placeholder="Выберите ресурсы списка"]').setValue([room]);
  await toggle.trigger('click');
  await wrapper.get('select[aria-label="Ресурсы доски"]').setValue([room]);
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Сохранить')!
    .trigger('click');
  expect(api.saveTaskBoards).toHaveBeenCalledWith(
    listId,
    0,
    [expect.objectContaining({ autoResourceIds: [room] })],
    undefined,
    [room],
  );
  wrapper.unmount();
});

it('saves CRM tree depth, manual booking, routing and child defaults together', async () => {
  const { global, api } = setup();
  const wrapper = mount(TaskBoardSettings, {
    props: {
      listId,
      catalog: { ...catalog, crmOptions: { subtaskDepth: 4, manualBooking: null } },
      boardId: '',
      types: true,
    },
    global: {
      ...global,
      stubs: {
        ...stubs,
        TaskBoardSettings: false,
        UInput: {
          props: ['modelValue'],
          template:
            '<input :value="modelValue" @input="$emit(\'update:modelValue\', Number($event.target.value))"/>',
        },
      },
    },
  });
  await wrapper.get('input[inputmode="numeric"]').setValue('6');
  const select = (label: string) =>
    wrapper
      .findAllComponents(UFormField)
      .find((field) => field.props('label') === label)!
      .get('select');
  await select('Показывать список при ручном бронировании').setValue('enabled');
  await select('Тип подзадач по умолчанию').setValue('task');
  await select('meeting').setValue(board.id);
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Сохранить')!
    .trigger('click');
  await flushPromises();
  expect(api.saveTaskBoards).toHaveBeenCalledWith(
    listId,
    catalog.revision,
    [expect.objectContaining({ id: board.id, autoTypeIds: ['meeting'] })],
    null,
    [],
    'task',
    { subtaskDepth: 6, manualBooking: true },
    false,
  );
  wrapper.unmount();
});
