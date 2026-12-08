// @vitest-environment happy-dom
import { mount, flushPromises } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { ref } from 'vue';
import ColumnRuleDialog from '@core/pipelines/ColumnRuleDialog.vue';
import TaskBoardSettings from '@platform/tasks/TaskBoardSettings.vue';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { pipelinesPort, pipelineSchema, type Pipeline } from '@core/pipelines/pipelines-api';
import { pipelineWorkflowsPort } from '@core/pipelines/pipeline-workflows';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import { recordsPort, sessionPort } from '@core/runtime/ports';
import { taskBoardCatalogSchema, type TaskBoard } from '@core/records/task-boards';

const { push } = vi.hoisted(() => ({ push: vi.fn() }));
vi.mock('vue-router', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useRouter: () => ({ push }),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrativeAccess: () => true }),
}));
vi.mock('@core/records/use-record-queries', () => ({ useObject: () => ({ data: ref() }) }));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({}) }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));

const stubs = {
  UModal: { template: '<div><slot name="body"/><slot name="footer"/></div>' },
  UInput: {
    props: ['modelValue'],
    template: `<input :value="modelValue" @input="$emit('update:modelValue',$event.target.value)" />`,
  },
  UCheckbox: {
    props: ['modelValue', 'label'],
    template: `<label><input type="checkbox" :checked="modelValue" @change="$emit('update:modelValue',$event.target.checked)" />{{label}}</label>`,
  },
  UButton: { template: '<button><slot/></button>' },
  LoadingState: true,
  USelect: true,
  StageProperties: true,
};
const shared = {
  plugins: [
    [
      VueQueryPlugin,
      { queryClient: new QueryClient({ defaultOptions: { queries: { retry: false } } }) },
    ],
  ] as [typeof VueQueryPlugin, { queryClient: QueryClient }][],
  stubs,
};
it('saves independent CRM board and column caps and mirrors stage membership without touching resource WiP', async () => {
  let pipeline = newPipeline(0);
  pipeline.stages[0]!.countsTowardWip = true;
  const api = {
    settings: async () => ({ pipelines: [pipeline], revision: 1, statusField: 'status' }),
    save: vi.fn(async (_object: string, _revision: number, next: Pipeline[]) => {
      pipeline = pipelineSchema.parse(next[0]);
    }),
  };
  const global = {
    ...shared,
    provide: { [pipelinesPort as symbol]: api, [pipelineWorkflowsPort as symbol]: {} },
  };
  const common = { objectKey: 'Deal', statusField: 'status', label: pipeline.name };
  const board = mount(ColumnRuleDialog, { props: { ...common, rule: 'boardWip' }, global });
  await flushPromises();
  const boardInputs = board.findAll('input[inputmode="numeric"]');
  await boardInputs[0]!.setValue('10');
  await boardInputs[1]!.setValue('3');
  await board.findAll('input[type="checkbox"]')[0]!.setValue(true);
  await board
    .findAll('button')
    .find((b) => b.text() === 'Сохранить')!
    .trigger('click');
  await flushPromises();
  expect(pipeline).toMatchObject({ wipLimit: 10, wipLimitPerPerformer: 3 });
  expect(pipeline.stages[0]).toMatchObject({ countsTowardBoardWip: true, countsTowardWip: true });
  board.unmount();
  const column = mount(ColumnRuleDialog, {
    props: { ...common, rule: 'wip', optionKey: pipeline.stages[0]!.key },
    global,
  });
  await flushPromises();
  const checks = column.findAll<HTMLInputElement>('input[type="checkbox"]');
  expect(checks.map((check) => check.element.checked)).toEqual([true, true]);
  await checks[0]!.setValue(false);
  const columnInputs = column.findAll('input[inputmode="numeric"]');
  await columnInputs[0]!.setValue('0');
  expect(column.find('[role="alert"]').exists()).toBe(true);
  const save = column.findAll('button').find((b) => b.text() === 'Сохранить')!;
  expect(save.element.disabled).toBe(true);
  await columnInputs[0]!.setValue('5');
  await columnInputs[1]!.setValue('2');
  await save.trigger('click');
  await flushPromises();
  expect(pipeline.stages[0]).toMatchObject({
    countsTowardBoardWip: false,
    countsTowardWip: true,
    wipLimit: 5,
    wipLimitPerPerformer: 2,
  });
  expect(pipeline).toMatchObject({ wipLimit: 10, wipLimitPerPerformer: 3 });
  column.unmount();
  const reopened = mount(ColumnRuleDialog, { props: { ...common, rule: 'boardWip' }, global });
  await flushPromises();
  expect(reopened.findAll<HTMLInputElement>('input[type="checkbox"]')[0]!.element.checked).toBe(
    false,
  );
  reopened.unmount();
});
it('preserves task column caps when editing the board-wide cap and toggling participation', async () => {
  const model = newPipeline(0);
  const stage = model.stages[0]!;
  stage.wipLimit = 5;
  stage.wipLimitPerPerformer = 2;
  stage.countsTowardWip = true;
  const catalog = taskBoardCatalogSchema.parse({
    revision: 3,
    typesRevision: 1,
    types: [],
    canConfigure: true,
    boards: [
      {
        ...model,
        allowedTypeIds: ['task'],
        defaultStageId: stage.id,
        entryStageIds: [stage.id],
        wipLimit: 9,
        wipLimitPerPerformer: 3,
      },
    ],
  });
  const saveTaskBoards = vi.fn(async (_id: string, _revision: number, boards: TaskBoard[]) => ({
    ...catalog,
    boards,
  }));
  const wrapper = mount(TaskBoardSettings, {
    props: { listId: 'list', boardId: model.id, catalog, boardWip: true },
    global: {
      ...shared,
      provide: {
        [recordsPort as symbol]: { saveTaskBoards },
        [resourcePlanningPort as symbol]: { catalog: async () => ({ targets: [] }) },
      },
    },
  });
  await wrapper.findAll('input[inputmode="numeric"]')[1]!.setValue('');
  await wrapper.findAll('input[type="checkbox"]')[0]!.setValue(true);
  await wrapper
    .findAll('button')
    .find((b) => b.text() === 'Сохранить')!
    .trigger('click');
  await flushPromises();
  const saved = saveTaskBoards.mock.calls[0]![2][0]!;
  expect(saved).toMatchObject({ wipLimit: 9, wipLimitPerPerformer: null });
  expect(saved.stages[0]).toMatchObject({
    countsTowardBoardWip: true,
    countsTowardWip: true,
    wipLimit: 5,
    wipLimitPerPerformer: 2,
  });
  wrapper.unmount();
});

it.each(['workflowIds', 'exitWorkflowIds'] as const)(
  'creates and attaches a draft from the %s column dialog',
  async (rule) => {
    const pipeline = newPipeline(0);
    const existing = crypto.randomUUID();
    const created = crypto.randomUUID();
    pipeline.stages[0]![rule] = [existing];
    const save = vi.fn();
    const create = vi.fn(async () => ({ id: created, name: 'Новая автоматизация' }));
    const wrapper = mount(ColumnRuleDialog, {
      props: {
        objectKey: 'Deal',
        statusField: 'stage',
        label: 'Ревью',
        optionKey: pipeline.stages[0]!.key,
        rule,
      },
      global: {
        ...shared,
        provide: {
          [sessionPort as symbol]: {},
          [pipelinesPort as symbol]: {
            settings: async () => ({ pipelines: [pipeline], revision: 2, statusField: 'stage' }),
            save,
          },
          [pipelineWorkflowsPort as symbol]: {
            list: async () => ({
              items: [{ id: existing, name: 'Проверить поля', published: true }],
            }),
            create,
          },
        },
      },
    });
    await flushPromises();
    expect(wrapper.text()).toContain('Проверить поля');
    await wrapper
      .findAll('button')
      .find((b) => b.text() === 'Создать автоматизацию')!
      .trigger('click');
    await flushPromises();
    expect(create).toHaveBeenCalledWith(
      'Deal',
      rule === 'workflowIds' ? 'Вход в стадию «Ревью»' : 'Выход из стадии «Ревью»',
    );
    expect(save.mock.calls[0]![2][0].stages[0][rule]).toEqual([existing, created]);
    expect(push).toHaveBeenCalledWith(expect.objectContaining({ params: { workflowId: created } }));
    wrapper.unmount();
  },
);
