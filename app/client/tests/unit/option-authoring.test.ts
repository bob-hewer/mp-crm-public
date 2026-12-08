// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
import FieldConfigEditor from '@platform/configuration/views/FieldConfigEditor.vue';
import FieldOptionSourceSettings from '@platform/configuration/views/field-editor/FieldOptionSourceSettings.vue';
import FieldOptionRulesSettings from '@platform/configuration/views/field-editor/FieldOptionRulesSettings.vue';
import { sourceFieldDescriptor } from '@platform/configuration/application/source-field-descriptor';
import type { CatalogSource } from '@platform/configuration/application/catalogs';
import type {
  ConfigurationBundle,
  FieldSource,
} from '@platform/configuration/application/contracts';
import { fieldsPort, metadataPort, recordsPort } from '@core/runtime/ports';
import { routeNames } from '@core/routing/routes';
import EnumEditor from '@core/fields/views/EnumEditor.vue';
import TextEditor from '@core/fields/views/TextEditor.vue';
import { EnumHandler } from '@core/fields/handlers/enum-handler';
import { type field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));
const closers: (() => void)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) close();
  await flushPromises();
  notificationError.mockClear();
});
const catalog: CatalogSource = {
  id: crypto.randomUUID(),
  key: 'states',
  label: 'Общие стадии',
  active: true,
  items: [
    {
      id: crypto.randomUUID(),
      key: 'won',
      label: 'Успешно',
      active: true,
      order: 0,
      color: '#112233',
      icon: 'check',
      description: 'Описание',
    },
    { id: crypto.randomUUID(), key: 'old', label: 'Прежний', active: false, order: 1 },
  ],
};
it('keeps duplicate option validation on the affected controls without a notification', () => {
  const view = mount(EnumOptionsEditor, {
    props: {
      config: {
        options: [
          { key: 'same', label: 'First' },
          { key: 'same', label: 'Second' },
        ],
      },
      stableKeys: false,
    },
    global: setup(),
  });
  closers.push(() => view.unmount());
  const control = view.get('input[aria-label="Ключ варианта 1"]');
  expect(control.attributes('aria-invalid')).toBe('true');
  const description = control.attributes('aria-describedby');
  expect(description).toBeTruthy();
  expect(view.get(`[id="${description}"]`).text()).toBe('Ключи вариантов должны быть уникальными.');
  expect(notificationError).not.toHaveBeenCalled();
});
function setup() {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/catalogs', name: routeNames.catalogs, component: { template: '<div />' } },
    ],
  });
  void router.push('/');
  closers.push(() => {
    cache.clear();
    router.options.history.destroy();
  });
  return {
    plugins: [
      router,
      [VueQueryPlugin, { queryClient: cache }] as [
        typeof VueQueryPlugin,
        { queryClient: QueryClient },
      ],
    ],
    provide: {
      [metadataPort as symbol]: { object: async () => object() },
      [recordsPort as symbol]: {},
      [fieldsPort as symbol]: {
        resolve: (descriptor: ReturnType<typeof field>) => ({
          ...runtime.resolve(descriptor),
          ...(descriptor.resultType === 'enum'
            ? { handler: new EnumHandler(), edit: EnumEditor }
            : { edit: TextEditor }),
        }),
      },
    },
  };
}
async function select(trigger: HTMLElement, label: string) {
  await new DOMWrapper(trigger).trigger('keydown', { key: 'ArrowDown' });
  await flushPromises();
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) =>
    item.textContent?.includes(label),
  );
  expect(option).toBeDefined();
  await new DOMWrapper(option!).trigger('keydown', { key: 'Enter' });
  await flushPromises();
}

it('renames/deactivates/reorders options without changing their stable keys or IDs', async () => {
  const config = ref<Record<string, unknown>>({ options: catalog.items });
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(EnumOptionsEditor, {
          config: config.value,
          mode: 'catalog',
          showCustomOptions: false,
          onChange: (next: Record<string, unknown>) => {
            config.value = next;
          },
        }),
    }),
    { attachTo: document.body, global: setup() },
  );
  closers.push(() => view.unmount());
  expect(view.get('input[aria-label="Ключ варианта 1"]').attributes('readonly')).toBeDefined();
  await view.get('input[aria-label="Значение варианта 1"]').setValue('Successfully closed');
  await view.get('button[aria-label="Деактивировать вариант 1"]').trigger('click');
  await view
    .get('button[aria-label="Переместить вариант 1"]')
    .trigger('keydown', { key: 'ArrowDown' });
  const items = config.value['options'] as CatalogSource['items'];
  expect(items.map((item) => item.key)).toEqual(['old', 'won']);
  expect(items.find((item) => item.key === 'won')).toMatchObject({
    id: catalog.items[0]!.id,
    label: 'Successfully closed',
    active: false,
    order: 1,
    icon: 'check',
    description: 'Описание',
  });
  expect(view.find('button[aria-label^="Удалить вариант"]').exists()).toBe(false);
  await view.get('button[aria-label="Настройки варианта 2"]').trigger('click');
  await view.get('textarea[aria-label="Описание варианта 2"]').setValue('Новое описание');
  expect((config.value['options'] as CatalogSource['items'])[1]?.description).toBe(
    'Новое описание',
  );
});

it('keeps a managed catalog immutable in the shared item editor', async () => {
  const view = mount(EnumOptionsEditor, {
    global: setup(),
    props: { config: { options: catalog.items }, mode: 'catalog', readOnly: true },
  });
  closers.push(() => view.unmount());
  expect(view.find('input[aria-label="Ключ нового варианта"]').exists()).toBe(false);
  expect(view.get('input[aria-label="Значение варианта 1"]').attributes('disabled')).toBeDefined();
  expect(
    view.get('button[aria-label="Деактивировать вариант 1"]').attributes('disabled'),
  ).toBeDefined();
  expect(view.emitted('change')).toBeUndefined();
});

it('uses only a shared source reference and resolves default authoring from the same configuration draft', async () => {
  const config = ref<Record<string, unknown>>({
    options: [{ key: 'won', label: 'Local' }],
    allowCustomOptions: true,
  });
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(FieldOptionSourceSettings, {
          type: 'enum',
          config: config.value,
          catalogs: [catalog],
          onChange: (next: Record<string, unknown>) => {
            config.value = next;
          },
        }),
    }),
    { attachTo: document.body, global: setup() },
  );
  closers.push(() => view.unmount());
  await select(view.get('[role="combobox"]').element as HTMLElement, catalog.label);
  expect(config.value).toEqual({ optionSource: { kind: 'catalog', catalogId: catalog.id } });
  expect(
    sourceFieldDescriptor('state', { type: 'enum', config: config.value }, [catalog]).config[
      'options'
    ],
  ).toEqual(catalog.items);
  expect(view.get('a').attributes('href')).toContain(`catalog=${catalog.id}`);
  await select(view.get('[role="combobox"]').element as HTMLElement, 'Варианты поля');
  expect(config.value['optionSource']).toBeUndefined();
  expect(config.value['options']).toEqual(catalog.items);
});

it('reports a missing saved catalog while retaining the source selector and reference', async () => {
  const config = { optionSource: { kind: 'catalog', catalogId: 'missing' } };
  const view = mount(FieldOptionSourceSettings, {
    props: { type: 'enum', config, catalogs: [catalog] },
    global: setup(),
  });
  closers.push(() => view.unmount());
  expect(notificationError).not.toHaveBeenCalled();
  expect(view.text()).toContain('Справочник недоступен. Выберите существующий источник.');
  expect(view.find('[role="combobox"]').exists()).toBe(true);
  expect(view.props('config')).toEqual(config);
  expect(view.emitted('change')).toBeUndefined();
});

it('keeps malformed JSON in the field editor and marks the settings invalid', async () => {
  const view = mount(FieldConfigEditor, {
    props: { type: 'short_text', config: {} },
    global: setup(),
  });
  closers.push(() => view.unmount());
  const source = view.get('textarea');
  await source.setValue('{');
  expect(source.attributes('aria-invalid')).toBe('true');
  expect(view.text()).toContain('jsonInvalid');
  expect(view.emitted('validity')).toEqual([[true], [false]]);
  expect(view.emitted('change')).toBeUndefined();
  expect(notificationError).not.toHaveBeenCalled();
  await source.setValue('{"maxLength": 20}');
  expect(source.attributes('aria-invalid')).not.toBe('true');
  expect(view.emitted('validity')).toEqual([[true], [false], [true]]);
});

it('authors ordered allowlists with explicit current/persisted input and an empty allowed set', async () => {
  const source = ref<FieldSource>({ type: 'enum', config: { options: catalog.items } });
  const entity = {
    formatVersion: 2 as const,
    key: 'WorkItem',
    titleField: 'name',
    fields: { name: { type: 'short_text' }, state: source.value },
  };
  const bundle: ConfigurationBundle = {
    formatVersion: 1,
    entities: [entity],
    layouts: [],
    navigation: null,
    translations: {},
  };
  const view = mount(
    defineComponent({
      setup: () => () =>
        h(FieldOptionRulesSettings, {
          entity,
          bundle,
          field: source.value,
          catalogs: [],
          onChange: (config: Record<string, unknown>) => {
            source.value = { ...source.value, config };
          },
        }),
    }),
    { attachTo: document.body, global: setup() },
  );
  closers.push(() => view.unmount());
  await view.get('button').trigger('click');
  const trigger = view.get('[aria-label="Контекст правила 1"]');
  await select(trigger.element as HTMLElement, 'Сохранённые значения');
  expect((source.value.config?.['optionRules'] as { input: string }[])[0]?.input).toBe('persisted');
  await view.get('[role=combobox][aria-label="Разрешённые варианты правила 1"]').trigger('click');
  await flushPromises();
  const clear = [...document.querySelectorAll<HTMLButtonElement>('[role=dialog] button')].find(
    (item) => item.textContent?.trim() === 'Очистить',
  )!;
  clear.click();
  await flushPromises();
  expect(
    (source.value.config?.['optionRules'] as { optionKeys: string[] }[])[0]?.optionKeys,
  ).toEqual([]);
  const add = view
    .findAll('button')
    .find((button) => button.text() === 'Добавить правило вариантов')!;
  await add.trigger('click');
  await view.get('button[aria-label="Поднять правило 2"]').trigger('click');
  expect(
    (source.value.config?.['optionRules'] as { input: string }[]).map((rule) => rule.input),
  ).toEqual(['current', 'persisted']);
  expect(view.text()).toContain('Первое совпавшее условие');
});
