// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import USelect from '@nuxt/ui/components/Select.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import PipelineSettings from '@platform/configuration/views/PipelineSettings.vue';
import PipelineEffectsEditor from '@platform/configuration/views/PipelineEffectsEditor.vue';
import { PipelinesApi, pipelinesPort, type Pipeline } from '@core/pipelines/pipelines-api';
import { fieldsPort } from '@core/runtime/ports';
import { pipelineWorkflowsPort } from '@core/pipelines/pipeline-workflows';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import type { IHttpClient } from '@core/http/i-http-client';
import type { EntitySource } from '@platform/configuration/application/contracts';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({
    data: ref(object([field('name'), field('existingStatus', 'enum')])),
    error: ref(),
  }),
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
// Preserve the real Nuxt/Reka select; icon painting is unrelated to item selection.
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: { template: '<input type="checkbox" />' },
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open"><slot name="body"/><slot name="footer"/></div>',
  },
}));

const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) close();
  await flushPromises();
});

async function settings(active = false, workLabel = 'В работе') {
  const entity: EntitySource = {
    formatVersion: 2,
    key: 'WorkItem',
    titleField: 'name',
    fields: {
      name: { type: 'short_text' },
      existingStatus: {
        type: 'enum',
        config: { options: [{ key: 'new', label: 'Новый', color: '#6699dd' }] },
      },
    },
  };
  const pipeline = newPipeline(1);
  for (const stage of pipeline.stages) stage.effects = [];
  for (const edge of pipeline.transitions) edge.effects = [];
  pipeline.isDefault = true;
  pipeline.stages[1]!.label = workLabel;
  const workflowId = crypto.randomUUID();
  pipeline.stages[0]!.requiredFields = ['name'];
  pipeline.stages[0]!.conditions = [{ field: 'name', op: 'is_not_null' }];
  pipeline.stages[0]!.workflowIds = [workflowId];
  const activations: unknown[] = [];
  const saves: { expectedRevision: number; pipelines: Pipeline[]; statusField: string }[] = [];
  const configuration = {
    revision: active ? 1 : 0,
    pipelines: active ? [pipeline] : [],
    statusField: active ? 'status' : null,
    pipelineField: 'pipeline',
    enteredAtField: 'stageEnteredAt',
    durationField: 'stageDuration',
  };
  const http: IHttpClient = {
    async request(path, decoder, options) {
      if (path === `/api/pipelines/${entity.key}/activate`) {
        activations.push(options?.body);
        return decoder.parse({
          ...configuration,
          revision: 1,
          statusField: 'status',
          pipelines: [pipeline],
        });
      }
      if (path === `/api/pipelines/${entity.key}`) {
        if (options?.method === 'PUT') {
          const body = options.body as (typeof saves)[number];
          if (body.pipelines.some((model) => model.transitions.some((edge) => !edge.name.trim())))
            throw new Error('Transition name must satisfy the backend min_length=1 contract');
          saves.push(structuredClone(body));
          return decoder.parse({ ...configuration, revision: 2, pipelines: body.pipelines });
        }
        return decoder.parse(configuration);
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
  const view = mount(PipelineSettings, {
    attachTo: document.body,
    props: { entity },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [pipelinesPort as symbol]: new PipelinesApi(http),
        [pipelineWorkflowsPort as symbol]: {
          list: async () => ({ items: [{ id: workflowId, name: 'Stage workflow' }] }),
        },
        [fieldsPort as symbol]: runtime,
      },
      stubs: { PipelineCanvas: true },
    },
  });
  cleanup.push(() => {
    view.unmount();
    cache.clear();
  });
  await flushPromises();
  return { view, activations, saves, pipeline };
}

it('renders real select items and omits statusField when activating with automatic field creation', async () => {
  const { view, activations } = await settings();
  expect(view.text()).toContain('Активировать пайплайн');
  expect(view.findComponent(USelect).exists()).toBe(true);
  await view.get('[role="combobox"]').trigger('keydown', { key: 'ArrowDown' });
  await flushPromises();
  const options = [...document.querySelectorAll('[role="option"]')];
  expect(options.map((option) => option.textContent)).toEqual(
    expect.arrayContaining(['Создать поле Статус автоматически', 'existingStatus']),
  );
  await view.get('[role="combobox"]').trigger('keydown', { key: 'Escape' });
  await view
    .findAll('button')
    .find((button) => button.text() === 'Активировать пайплайн')!
    .trigger('click');
  await flushPromises();
  expect(activations).toEqual([{}]);
  expect(view.emitted('saved')).toHaveLength(1);
});

it('sends the selected existing enum key through the activation decoder', async () => {
  const { view, activations } = await settings();
  await view.get('[role="combobox"]').trigger('keydown', { key: 'ArrowDown' });
  await flushPromises();
  const option = [...document.querySelectorAll('[role="option"]')].find(
    (option) => option.textContent === 'existingStatus',
  );
  expect(option).toBeTruthy();
  await new DOMWrapper(option!).trigger('keydown', { key: 'Enter' });
  await flushPromises();
  expect(view.get('[role="combobox"]').text()).toContain('existingStatus');
  await view
    .findAll('button')
    .find((button) => button.text() === 'Активировать пайплайн')!
    .trigger('click');
  await flushPromises();
  expect(activations).toEqual([{ statusField: 'existingStatus' }]);
  expect(view.emitted('saved')).toHaveLength(1);
});

it('offers add actions for the selected editor view', async () => {
  const { view } = await settings(true);
  const button = (text: string) => view.findAll('button').find((item) => item.text() === text)!;
  await button('Пайплайн 1').trigger('click');
  expect(button('Добавить стадию')).toBeDefined();
  expect(button('Добавить переход')).toBeDefined();
  await button('Стадии').trigger('click');
  expect(button('Добавить стадию')).toBeDefined();
  expect(button('Добавить переход')).toBeUndefined();
  await button('Переходы').trigger('click');
  expect(button('Добавить стадию')).toBeUndefined();
  expect(button('Добавить переход')).toBeDefined();
});

it.each([
  { name: '', work: 'В работе', close: true, expected: 'В работе → Новый' },
  { name: ' \t ', work: 'Согласование / 2', close: false, expected: 'Согласование / 2 → Новый' },
  { name: 'Проверить вручную', work: 'В работе', close: true, expected: 'Проверить вручную' },
])(
  'saves optional transition name "$name" using current stage labels',
  async ({ name, work, close, expected }) => {
    const { view, saves, pipeline } = await settings(true, work);
    const button = (text: string) => view.findAll('button').find((item) => item.text() === text)!;
    button('Пайплайн 1').element.click();
    await expect.poll(() => button('Добавить переход')?.exists()).toBe(true);
    button('Добавить переход').element.click();
    const stages = '[role="group"][aria-label="Стадии перехода"]';
    await expect.poll(() => view.find(stages).exists()).toBe(true);
    const pair = view.get(stages);
    const selectors = pair.findAllComponents(USelect);
    expect(selectors).toHaveLength(2);
    for (const [index, [label, choice]] of [
      ['Из стадии', work],
      ['В стадию', 'Новый'],
    ].entries()) {
      const trigger = pair.get<HTMLButtonElement>(`[aria-label="${label}"]`);
      trigger.element.focus();
      await trigger.trigger('keydown', { key: 'ArrowDown' });
      const options = () => [
        ...(document
          .getElementById(trigger.attributes('aria-controls') ?? '')
          ?.querySelectorAll<HTMLElement>('[role="option"]') ?? []),
      ];
      if (label === 'Из стадии')
        await expect.poll(() => options().map((item) => item.textContent)).toEqual(['Новый', work]);
      await expect.poll(() => options().map((item) => item.textContent)).toContain(choice);
      const stage = pipeline.stages.find((item) => item.label === choice)!;
      selectors[index]!.vm.$emit('update:modelValue', stage.id);
      await expect.poll(() => trigger.text()).toContain(choice);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await expect.poll(() => trigger.attributes('aria-expanded')).toBe('false');
    }
    await view.get('input[aria-label="Название перехода"]').setValue(name);
    if (close) {
      await button('Готово').trigger('click');
      await flushPromises();
      await button('Сохранить').trigger('click');
    } else await (view.vm as unknown as { save(): Promise<boolean> }).save();
    await flushPromises();
    expect(saves).toHaveLength(1);
    const saved = saves[0]!.pipelines[0]!;
    const edge = saved.transitions.at(-1)!;
    expect(edge.name).toBe(expected);
    expect(edge.fromStageId).toBe(pipeline.stages[1]!.id);
    expect(edge.toStageId).toBe(pipeline.stages[0]!.id);
    expect(saved.stages[0]!.requiredFields).toEqual(['name']);
    expect(saved.stages[0]!.conditions).toEqual(pipeline.stages[0]!.conditions);
    expect(saved.stages[0]!.workflowIds).toEqual(pipeline.stages[0]!.workflowIds);
    expect(saved.protectedStageIds).toEqual(pipeline.protectedStageIds);
  },
);

it('uses the shared stage color picker and preserves protected stage settings', async () => {
  const { view, saves, pipeline } = await settings(true);
  const button = (text: string) => view.findAll('button').find((item) => item.text() === text)!;
  await button('Пайплайн 1').trigger('click');
  await button('Стадии').trigger('click');
  await button('Новый').trigger('click');
  await flushPromises();
  expect(view.find('input[type="color"]').exists()).toBe(false);
  const picker = view.getComponent(ColorPicker);
  expect(picker.props('label')).toBe('Цвет стадии');
  picker.vm.$emit('update:modelValue', '#abcdef');
  expect(view.get('input[aria-label="Значение статуса"]').attributes('disabled')).toBeDefined();
  expect(button('Удалить')).toBeUndefined();
  await button('Готово').trigger('click');
  await button('Сохранить').trigger('click');
  await flushPromises();
  expect(saves).toHaveLength(1);
  expect(saves[0]!.pipelines[0]!.stages[0]).toEqual({ ...pipeline.stages[0], color: '#abcdef' });
});

it('saves the configurable reopening label without creating outgoing final transitions', async () => {
  const { view, saves, pipeline } = await settings(true);
  const button = (text: string) => view.findAll('button').find((item) => item.text() === text)!;
  await button('Пайплайн 1').trigger('click');
  await view.get('input[aria-label="Кнопка переоткрытия"]').setValue('Возобновить');
  await button('Сохранить').trigger('click');
  await flushPromises();
  expect(saves[0]!.pipelines[0]!.reopenLabel).toBe('Возобновить');
  expect(saves[0]!.pipelines[0]!.transitions).toEqual(pipeline.transitions);
  const finals = new Set(
    pipeline.stages
      .filter((stage) => ['success', 'failure'].includes(stage.role))
      .map((stage) => stage.id),
  );
  expect(pipeline.transitions.some((edge) => finals.has(edge.fromStageId))).toBe(false);
});

it('keeps stage assignments in the shared settings modal and publication payload', async () => {
  const { view, saves, pipeline } = await settings(true);
  const button = (text: string) => view.findAll('button').find((item) => item.text() === text)!;
  await button('Пайплайн 1').trigger('click');
  await button('Стадии').trigger('click');
  await button('Новый').trigger('click');
  const effects = view.getComponent(PipelineEffectsEditor);
  effects.vm.$emit('update:modelValue', [{ field: 'name', kind: 'set', value: 'Новая запись' }]);
  await button('Готово').trigger('click');
  await button('Сохранить').trigger('click');
  await flushPromises();
  expect(saves[0]!.pipelines[0]!.stages[0]).toEqual({
    ...pipeline.stages[0],
    effects: [{ field: 'name', kind: 'set', value: 'Новая запись' }],
  });
});
