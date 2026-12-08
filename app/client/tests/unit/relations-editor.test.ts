// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount, type DOMWrapper, type VueWrapper } from '@vue/test-utils';
import { ref, type ComponentPublicInstance } from 'vue';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import UCheckbox, { type CheckboxProps } from '@nuxt/ui/components/Checkbox.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import RelationsEditor from '@platform/configuration/views/RelationsEditor.vue';
import type {
  ConfigurationBundle,
  RelationSource,
} from '@platform/configuration/application/contracts';
import { relatedView, setRelatedView } from '@platform/configuration/application/related-layout';
import { fieldsPort, metadataPort } from '@core/runtime/ports';
import { factoryLabels } from '@core/i18n/factory-labels';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => factoryLabels.ru.common[key] ?? key,
    entity: (key: string, plural = false, fallback = key) =>
      key === 'Order'
        ? plural
          ? 'Заказы'
          : 'Заказ'
        : key === 'Contact'
          ? plural
            ? 'Контакты'
            : 'Контакт'
          : fallback,
    field: (_object: string, key: string) =>
      (({ contacts: 'Контакты', orders: 'Заказы' }) as Record<string, string>)[key] ?? key,
    locale: ref('ru'),
  }),
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({
  default: { template: '<span aria-hidden="true" />' },
}));

const views: VueWrapper[] = [];
const clients: QueryClient[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.unmount());
  clients.splice(0).forEach((client) => client.clear());
});

function source(kind?: RelationSource['kind']): ConfigurationBundle {
  const many = kind === 'one_to_many' || kind === 'many_to_many' || kind === 'polymorphic_to_many';
  const inverseMany = kind === 'many_to_one' || kind === 'many_to_many';
  const polymorphic = kind?.startsWith('polymorphic_');
  return {
    formatVersion: 1,
    entities: [
      {
        formatVersion: 2,
        key: 'Order',
        titleField: 'name',
        fields: {
          name: { type: 'short_text' },
          ...(kind
            ? {
                contacts: {
                  type: many ? 'relation_many' : 'relation',
                  storage: 'relation' as const,
                  config: { allowCreate: false, filters: { Contact: [] } },
                },
              }
            : {}),
        },
        ...(kind
          ? {
              relations: {
                contactLink: {
                  kind,
                  sourceField: 'contacts',
                  ...(polymorphic
                    ? { allowedTargets: ['Contact'] }
                    : { target: 'Contact', targetField: 'orders' }),
                },
              },
            }
          : {}),
      },
      {
        formatVersion: 2,
        key: 'Contact',
        titleField: 'name',
        fields: {
          name: { type: 'short_text' },
          ...(kind && !polymorphic
            ? {
                orders: {
                  type: inverseMany ? 'relation_many' : 'relation',
                  storage: 'relation' as const,
                  config: { filters: { Order: [] } },
                },
              }
            : {}),
        },
      },
    ],
    layouts: [],
    navigation: null,
    translations: {
      ru: {
        common: {},
        entities: {
          Order: { plural: 'Заказы', fields: { contacts: 'Контакты' } },
          Contact: { plural: 'Контакты', fields: { orders: 'Заказы' } },
        },
      },
    },
  };
}

async function editor(
  bundle: ConfigurationBundle,
  inverse = false,
  persist?: () => Promise<boolean>,
  options: { objectKey?: string; contextual?: boolean } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  clients.push(client);
  const view = mount(RelationsEditor, {
    props: {
      contextual: options.contextual ?? true,
      bundle,
      entity:
        bundle.entities.find((entity) => entity.key === options.objectKey) ?? bundle.entities[0]!,
      ...(bundle.entities[0]!.relations ? { relationKey: 'contactLink' } : {}),
      ...(inverse ? { contextObjectKey: 'Contact', contextFieldKey: 'orders' } : {}),
      ...(persist ? { persist } : {}),
    },
    global: {
      plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: client }]],
      stubs: { UIcon: true, MetadataLifecycleActions: true },
      provide: {
        [fieldsPort as symbol]: runtime,
        [metadataPort as symbol]: {
          object: async (key: string) => ({ ...object([field('name')]), key }),
        },
      },
    },
  });
  views.push(view);
  await flushPromises();
  return view;
}

function side(view: VueWrapper, name: string) {
  const group = view.findAll('fieldset').find((item) => item.get('legend').text() === name);
  expect(group, `Expected relation side for ${name}`).toBeDefined();
  return group!;
}

function input(group: DOMWrapper<Element>, label: string) {
  const controlLabel = group.findAll('label').find((item) => item.text() === label);
  expect(controlLabel, `Expected relation setting ${label}`).toBeDefined();
  return group.get<HTMLInputElement>(`input[id="${controlLabel!.attributes('for')}"]`);
}

function checkbox(group: DOMWrapper<Element>, label: string) {
  const controls: VueWrapper<ComponentPublicInstance<CheckboxProps>>[] =
    group.findAllComponents(UCheckbox);
  return controls.find((item) => item.props('label') === label)!;
}

async function choose(view: VueWrapper, label: string, value: string | string[]) {
  const control = view.findAllComponents(UFormField).find((item) => item.props('label') === label);
  expect(control, `Expected relation setting ${label}`).toBeDefined();
  control!.getComponent(USelect).vm.$emit('update:modelValue', value);
  await flushPromises();
}

function submit(view: VueWrapper) {
  view.get('form').element.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

async function save(view: VueWrapper) {
  submit(view);
  const result = () => view.emitted<[ConfigurationBundle]>('change')?.[0]?.[0];
  await expect.poll(result).toBeDefined();
  return result()!;
}

async function enterText(group: DOMWrapper<Element>, label: string, value: string) {
  const control = input(group, label).element;
  control.value = value;
  control.dispatchEvent(new Event('input', { bubbles: true }));
  await flushPromises();
}

async function toggleCheckbox(group: DOMWrapper<Element>, label: string) {
  const control = checkbox(group, label);
  const current = control.props('modelValue');
  control.get<HTMLElement>('[role="checkbox"]').element.click();
  await expect.poll(() => control.props('modelValue')).toBe(!current);
}

describe('relation editor side ownership', () => {
  it('populates localized default labels and preserves edits when cardinality changes', async () => {
    const view = await editor(source());
    await choose(view, 'Целевой объект', 'Contact');
    const left = side(view, 'Заказы');
    const right = side(view, 'Контакты');
    expect(input(left, 'Ключ связи').element.value).toBe('contact');
    expect(input(left, 'Ключ поля').element.value).toBe('contact');
    expect(input(left, 'Название поля').element.value).toBe('Контакт');
    expect(input(right, 'Ключ связи').element.value).toBe('orders');
    expect(input(right, 'Ключ поля').element.value).toBe('orders');
    expect(input(right, 'Название поля').element.value).toBe('Заказы');
    await input(left, 'Ключ связи').setValue('customerLink');
    await input(left, 'Название поля').setValue('Клиенты');
    await choose(view, 'Тип связи', 'many_to_many');
    expect(input(left, 'Ключ связи').element.value).toBe('customerLink');
    expect(input(left, 'Ключ поля').element.value).toBe('contacts');
    expect(input(left, 'Название поля').element.value).toBe('Клиенты');
    const result = await save(view);
    expect(result.entities[0]!.relations?.['customerLink']).toEqual({
      kind: 'many_to_many',
      sourceField: 'contacts',
      target: 'Contact',
      targetField: 'orders',
      targetKey: 'orders',
    });
  });

  it('localizes a missing caption and refreshes untouched defaults after target changes', async () => {
    const bundle = source();
    bundle.entities.push({
      formatVersion: 2,
      key: 'ServiceItem',
      titleField: 'name',
      fields: { name: { type: 'short_text' } },
    });
    const view = await editor(bundle);
    await choose(view, 'Тип связи', 'one_to_many');
    await choose(view, 'Целевой объект', 'Contact');
    await enterText(side(view, 'Заказы'), 'Ключ поля', 'selectedItems');
    await choose(view, 'Целевой объект', 'ServiceItem');
    expect(input(side(view, 'Заказы'), 'Ключ связи').element.value).toBe('serviceItems');
    expect(input(side(view, 'Заказы'), 'Ключ поля').element.value).toBe('selectedItems');
    expect(input(side(view, 'Заказы'), 'Название поля').element.value).toBe('Связанные записи');
    expect(input(side(view, 'ServiceItem'), 'Ключ поля').element.value).toBe('order');
  });

  it('chooses distinct usable defaults for a self relation with occupied names', async () => {
    const bundle = source();
    bundle.entities[0]!.fields['orders'] = { type: 'short_text' };
    const view = await editor(bundle);
    await choose(view, 'Тип связи', 'many_to_many');
    await choose(view, 'Целевой объект', 'Order');
    const sides = view.findAll('fieldset');
    expect(input(sides[0]!, 'Ключ поля').element.value).toBe('orders2');
    expect(input(sides[1]!, 'Ключ поля').element.value).toBe('orders3');
    expect(input(sides[0]!, 'Ключ связи').element.value).toBe('orders');
    expect(input(sides[1]!, 'Ключ связи').element.value).toBe('orders2');
    const result = await save(view);
    expect(result.entities[0]!.relations?.['orders']).toMatchObject({
      sourceField: 'orders2',
      targetField: 'orders3',
      targetKey: 'orders2',
    });
    expect(result.entities[0]!.fields['orders']!.type).toBe('short_text');
  });

  it('keeps the untouched self endpoint distinct when the other endpoint is manually changed', async () => {
    const view = await editor(source());
    await choose(view, 'Тип связи', 'many_to_many');
    await choose(view, 'Целевой объект', 'Order');
    const sides = view.findAll('fieldset');
    await input(sides[0]!, 'Ключ поля').setValue('orders2');
    await input(sides[0]!, 'Ключ связи').setValue('orders2');
    expect(input(sides[1]!, 'Ключ поля').element.value).toBe('orders');
    expect(input(sides[1]!, 'Ключ связи').element.value).toBe('orders');
    const result = await save(view);
    expect(result.entities[0]!.relations?.['orders2']).toMatchObject({
      sourceField: 'orders2',
      targetField: 'orders',
      targetKey: 'orders',
    });
  });

  it('lists incoming relations and edits their canonical definition from the local side', async () => {
    const bundle = source('many_to_one');
    bundle.entities[0]!.relations!['contactLink']!['targetKey'] = 'purchases';
    const view = await editor(bundle, false, undefined, {
      objectKey: 'Contact',
      contextual: false,
    });
    expect(view.findAll('tbody tr')).toHaveLength(1);
    expect(view.get('tbody tr').text()).toContain('purchases');
    expect(view.get('tbody tr').text()).toContain('Один ко многим');
    await view.get('tbody tr button').trigger('click');
    expect(view.findAll('fieldset')[0]!.get('legend').text()).toBe('Контакты');
    expect(input(side(view, 'Контакты'), 'Ключ связи').attributes('disabled')).toBeDefined();
    await input(side(view, 'Контакты'), 'Название поля').setValue('История покупок');
    const result = await save(view);
    expect(result.entities[0]!.relations?.['contactLink']).toMatchObject({
      targetKey: 'purchases',
    });
    expect(result.entities[1]!.relations).toBeUndefined();
  });

  it('attaches a missing inverse field without replacing canonical metadata', async () => {
    const bundle = source('many_to_one');
    delete bundle.entities[0]!.relations!['contactLink']!.targetField;
    delete bundle.entities[1]!.fields['orders'];
    const before = structuredClone(bundle);
    const view = await editor(bundle, false, undefined, {
      objectKey: 'Contact',
      contextual: false,
    });
    expect(view.findAll('tbody tr')).toHaveLength(1);
    await view.get('tbody tr button').trigger('click');
    const local = side(view, 'Контакты');
    expect(input(local, 'Ключ поля').attributes('disabled')).toBeUndefined();
    await input(local, 'Ключ поля').setValue('purchases');
    await input(local, 'Название поля').setValue('История покупок');
    const result = await save(view);
    expect(result.entities[0]!.relations?.['contactLink']).toMatchObject({
      kind: 'many_to_one',
      sourceField: 'contacts',
      target: 'Contact',
      targetField: 'purchases',
    });
    expect(result.entities[1]!.fields['purchases']).toMatchObject({
      type: 'relation_many',
      storage: 'relation',
    });
    expect(result.translations['ru']!.entities['Contact']!.fields['purchases']).toBe(
      'История покупок',
    );
    expect(bundle).toEqual(before);
  });

  it('locks both existing static relation keys even when the inverse alias was never authored', async () => {
    const bundle = source('many_to_one');
    expect(bundle.entities[0]!.relations!['contactLink']!.targetKey).toBeUndefined();
    const view = await editor(bundle);
    const left = side(view, 'Заказы');
    const right = side(view, 'Контакты');
    expect(input(left, 'Ключ связи').element.value).toBe('contactLink');
    expect(input(right, 'Ключ связи').element.value).toBe('orders');
    expect(input(left, 'Ключ связи').attributes('disabled')).toBeDefined();
    expect(input(right, 'Ключ связи').attributes('disabled')).toBeDefined();
    await input(right, 'Название поля').setValue('История заказов');
    const result = await save(view);
    expect(result.entities[0]!.relations).toEqual(bundle.entities[0]!.relations);
    expect(result.translations['ru']!.entities['Contact']!.fields['orders']).toBe(
      'История заказов',
    );
  });

  it('opens archived incoming configuration without creating a second declaration', async () => {
    const bundle = source('many_to_one');
    bundle.entities[0]!.relations!['contactLink']!.archived = true;
    const view = await editor(bundle, false, undefined, {
      objectKey: 'Contact',
      contextual: false,
    });
    expect(view.findAll('tbody tr')).toHaveLength(0);
    await view
      .findAll('button')
      .find((button) => button.text() === 'Архив')!
      .trigger('click');
    expect(view.findAll('tbody tr')).toHaveLength(1);
    await view.get('tbody tr button').trigger('click');
    await input(side(view, 'Контакты'), 'Название поля').setValue('Архив заказов');
    const result = await save(view);
    expect(result.entities[0]!.relations).toEqual(bundle.entities[0]!.relations);
    expect(result.entities[1]!.relations).toBeUndefined();
    expect(result.translations['ru']!.entities['Contact']!.fields['orders']).toBe('Архив заказов');
  });

  it('upgrades legacy incoming polymorphic configuration with editable concrete inverse defaults', async () => {
    const bundle = source('polymorphic_to_many');
    bundle.entities.push({
      formatVersion: 2,
      key: 'ServiceItem',
      titleField: 'name',
      fields: { name: { type: 'short_text' } },
    });
    const view = await editor(bundle, false, undefined, {
      objectKey: 'Contact',
      contextual: false,
    });
    expect(view.get('tbody tr').text()).toContain('Нет поля');
    await view.get('tbody tr button').trigger('click');
    expect(view.findAll('fieldset')[0]!.get('legend').text()).toBe('Контакты');
    expect(input(side(view, 'Контакты'), 'Ключ поля').element.value).toBe('orders');
    expect(input(side(view, 'Контакты'), 'Ключ связи').element.value).toBe('orders');
    expect(input(side(view, 'Контакты'), 'Ключ связи').attributes('disabled')).toBeDefined();
    await input(side(view, 'Контакты'), 'Название поля').setValue('Покупки');
    expect(input(side(view, 'Заказы'), 'Ключ поля').element.value).toBe('contacts');
    await choose(view, 'Допустимые типы', ['Contact', 'ServiceItem']);
    const result = await save(view);
    expect(result.entities[0]!.relations?.['contactLink']).toEqual({
      kind: 'polymorphic_to_many',
      sourceField: 'contacts',
      allowedTargets: ['Contact', 'ServiceItem'],
      targetEndpoints: {
        Contact: { key: 'orders', field: 'orders' },
        ServiceItem: { key: 'orders', field: 'orders' },
      },
    });
    expect(result.entities[1]!.fields['orders']).toMatchObject({
      type: 'relation_many',
      storage: 'relation',
    });
    expect(result.translations['ru']!.entities['Contact']!.fields['orders']).toBe('Покупки');
    expect(result.entities[1]!.relations).toBeUndefined();
  });

  it('edits each side creation permission and tab settings without changing relation identity', async () => {
    const original = setRelatedView(
      setRelatedView(
        source('many_to_many'),
        'Order',
        'contacts',
        { views: ['table'], allowAdd: false },
        'Контакты',
      ),
      'Contact',
      'orders',
      { views: ['table'], allowAdd: true },
      'Заказы',
    );
    const before = structuredClone(original);
    const view = await editor(original);
    const left = side(view, 'Заказы');
    const right = side(view, 'Контакты');
    expect(input(left, 'Ключ поля').element.value).toBe('contacts');
    expect(input(right, 'Ключ поля').element.value).toBe('orders');
    expect(input(left, 'Ключ связи').attributes('disabled')).toBeDefined();
    expect(input(right, 'Ключ связи').element.value).toBe('orders');
    expect(input(right, 'Ключ связи').attributes('disabled')).toBeDefined();
    expect(checkbox(left, 'Разрешить создание связанных записей').props('modelValue')).toBe(false);
    expect(checkbox(right, 'Разрешить создание связанных записей').props('modelValue')).toBe(true);

    await enterText(left, 'Название поля', 'Клиенты');
    await enterText(right, 'Название поля', 'Покупки');
    await toggleCheckbox(left, 'Разрешить создание связанных записей');
    await toggleCheckbox(right, 'Разрешить создание связанных записей');
    await toggleCheckbox(right, 'Кнопка добавления');
    const result = await save(view);

    expect(result.entities[0]!.relations).toEqual(before.entities[0]!.relations);
    expect(result.entities[0]!.fields['contacts']!.config).toEqual({
      allowCreate: true,
      filters: { Contact: [] },
    });
    expect(result.entities[1]!.fields['orders']!.config).toEqual({
      allowCreate: false,
      filters: { Order: [] },
    });
    expect(result.translations['ru']!.entities['Order']!.fields['contacts']).toBe('Клиенты');
    expect(result.translations['ru']!.entities['Contact']!.fields['orders']).toBe('Покупки');
    expect(relatedView(result, 'Order', 'contacts')).toEqual({ views: ['table'], allowAdd: false });
    expect(relatedView(result, 'Contact', 'orders')).toEqual({ views: ['table'], allowAdd: false });
    expect(original).toEqual(before);
  });

  it('keeps the invoking inverse object on the left and saves to that endpoint', async () => {
    const original = source('many_to_one');
    const view = await editor(original, true);
    const left = side(view, 'Контакты');
    const right = side(view, 'Заказы');
    expect(view.findAll('fieldset')[0]!.get('legend').text()).toBe('Контакты');
    expect(input(left, 'Ключ поля').element.value).toBe('orders');
    expect(input(right, 'Ключ поля').element.value).toBe('contacts');
    const selectors = view.findAllComponents(USelect);
    expect(selectors[0]!.text()).toContain('Один ко многим');
    expect(selectors[1]!.text()).toContain('Заказы');
    expect(checkbox(right, 'Показывать в секции карточки: Заказы')).toBeUndefined();

    await enterText(left, 'Название поля', 'Все заказы');
    await toggleCheckbox(left, 'Разрешить создание связанных записей');
    await toggleCheckbox(left, 'Показывать в секции карточки: Контакты');
    const result = await save(view);

    expect(result.entities[0]!.relations).toEqual(original.entities[0]!.relations);
    expect(result.entities[0]!.fields['contacts']!.config?.['allowCreate']).toBe(false);
    expect(result.entities[1]!.fields['orders']!.config?.['allowCreate']).toBe(false);
    expect(result.translations['ru']!.entities['Contact']!.fields['orders']).toBe('Все заказы');
    expect(relatedView(result, 'Contact', 'orders')).toEqual({ views: ['table'], allowAdd: true });
    expect(relatedView(result, 'Order', 'contacts')).toBeUndefined();
    expect(original.entities[1]!.fields['orders']!.config).toEqual({ filters: { Order: [] } });
  });

  it('preserves inverse edits for retry without mutating the source when persistence fails', async () => {
    const original = source('many_to_one');
    const before = structuredClone(original);
    const persist = vi.fn(async () => false);
    const view = await editor(original, true, persist);
    const left = side(view, 'Контакты');
    await enterText(left, 'Название поля', 'Неопубликованные заказы');
    await toggleCheckbox(left, 'Разрешить создание связанных записей');
    await toggleCheckbox(left, 'Показывать в секции карточки: Контакты');
    submit(view);
    await vi.waitFor(() => expect(persist).toHaveBeenCalledTimes(1));
    await flushPromises();

    expect(view.emitted('change')).toBeUndefined();
    expect(view.emitted('close')).toBeUndefined();
    expect(input(side(view, 'Контакты'), 'Название поля').element.value).toBe(
      'Неопубликованные заказы',
    );
    expect(
      checkbox(side(view, 'Контакты'), 'Разрешить создание связанных записей').props('modelValue'),
    ).toBe(false);
    expect(original).toEqual(before);
  });

  it('creates both field endpoints and their settings through the existing relation source', async () => {
    const original = source();
    const view = await editor(original);
    await choose(view, 'Тип связи', 'many_to_many');
    await choose(view, 'Целевой объект', 'Contact');
    const left = side(view, 'Заказы');
    const right = side(view, 'Контакты');
    await input(left, 'Ключ связи').setValue('contactLink');
    await input(left, 'Ключ поля').setValue('contacts');
    await input(left, 'Название поля').setValue('Контакты');
    await input(right, 'Ключ поля').setValue('orders');
    await input(right, 'Название поля').setValue('Заказы');
    await checkbox(left, 'Разрешить создание связанных записей')
      .get('[role="checkbox"]')
      .trigger('click');
    await checkbox(right, 'Разрешить создание связанных записей')
      .get('[role="checkbox"]')
      .trigger('click');
    await checkbox(left, 'Показывать в секции карточки: Заказы')
      .get('[role="checkbox"]')
      .trigger('click');
    await checkbox(right, 'Показывать в секции карточки: Контакты')
      .get('[role="checkbox"]')
      .trigger('click');
    const result = await save(view);

    expect(result.entities[0]!.relations).toEqual({
      contactLink: {
        kind: 'many_to_many',
        sourceField: 'contacts',
        target: 'Contact',
        targetKey: 'orders',
        targetField: 'orders',
      },
    });
    expect(result.entities[1]!.relations).toBeUndefined();
    expect(result.entities[0]!.fields['contacts']).toEqual({
      type: 'relation_many',
      storage: 'relation',
      config: { allowCreate: false },
    });
    expect(result.entities[1]!.fields['orders']).toEqual({
      type: 'relation_many',
      storage: 'relation',
      config: { allowCreate: false },
    });
    expect(relatedView(result, 'Order', 'contacts')?.views).toEqual(['table']);
    expect(relatedView(result, 'Contact', 'orders')?.views).toEqual(['table']);
    expect(original.entities[0]!.relations).toBeUndefined();
  });

  it.each([
    ['one_to_one', false, false],
    ['one_to_many', true, false],
    ['many_to_one', false, true],
    ['many_to_many', true, true],
  ] as const)(
    'shows collection tab settings on the proper sides for %s',
    async (kind, leftTab, rightTab) => {
      const view = await editor(source(kind));
      expect(Boolean(checkbox(side(view, 'Заказы'), 'Показывать в секции карточки: Заказы'))).toBe(
        leftTab,
      );
      expect(
        Boolean(checkbox(side(view, 'Контакты'), 'Показывать в секции карточки: Контакты')),
      ).toBe(rightTab);
    },
  );

  it('preserves the selected target draft when switching to polymorphic cardinality', async () => {
    const view = await editor(source());
    await choose(view, 'Тип связи', 'many_to_many');
    await choose(view, 'Целевой объект', 'Contact');
    await input(side(view, 'Заказы'), 'Ключ связи').setValue('contacts');
    await input(side(view, 'Контакты'), 'Ключ поля').setValue('orders');
    await input(side(view, 'Контакты'), 'Название поля').setValue('Не сохранять');
    await checkbox(side(view, 'Контакты'), 'Показывать в секции карточки: Контакты')
      .get('[role="checkbox"]')
      .trigger('click');
    await choose(view, 'Тип связи', 'polymorphic_to_many');
    await choose(view, 'Допустимые типы', ['Contact']);
    const result = await save(view);

    expect(result.entities[0]!.relations).toEqual({
      contacts: {
        kind: 'polymorphic_to_many',
        sourceField: 'contacts',
        allowedTargets: ['Contact'],
        targetEndpoints: { Contact: { key: 'orders', field: 'orders' } },
      },
    });
    expect(result.entities[1]!.fields['orders']?.type).toBe('relation_many');
    expect(result.translations['ru']!.entities['Contact']!.fields['orders']).toBe('Не сохранять');
    expect(relatedView(result, 'Contact', 'orders')).toEqual({ views: ['table'], allowAdd: true });
  });
  it('retains independent target keys, fields and settings while switching the inverse side', async () => {
    const bundle = source();
    bundle.entities.push({
      formatVersion: 2,
      key: 'ServiceItem',
      titleField: 'name',
      fields: { name: { type: 'short_text' } },
    });
    const view = await editor(bundle);
    await choose(view, 'Тип связи', 'polymorphic_to_many');
    await choose(view, 'Допустимые типы', ['Contact', 'ServiceItem']);
    expect(input(side(view, 'Заказы'), 'Ключ связи').element.value).toBe('contacts');
    expect(input(side(view, 'Контакты'), 'Ключ поля').element.value).toBe('orders');
    await input(side(view, 'Контакты'), 'Ключ связи').setValue('purchases');
    await input(side(view, 'Контакты'), 'Ключ поля').setValue('purchaseItems');
    await input(side(view, 'Контакты'), 'Название поля').setValue('Покупки');
    await checkbox(side(view, 'Контакты'), 'Разрешить создание связанных записей')
      .get('[role="checkbox"]')
      .trigger('click');
    await choose(view, 'Обратная сторона', 'ServiceItem');
    expect(input(side(view, 'ServiceItem'), 'Ключ поля').element.value).toBe('orders');
    await input(side(view, 'ServiceItem'), 'Название поля').setValue('Работы');
    await checkbox(side(view, 'ServiceItem'), 'Показывать в секции карточки: ServiceItem')
      .get('[role="checkbox"]')
      .trigger('click');
    await choose(view, 'Обратная сторона', 'Contact');
    expect(input(side(view, 'Контакты'), 'Ключ поля').element.value).toBe('purchaseItems');
    expect(
      checkbox(side(view, 'Контакты'), 'Разрешить создание связанных записей').props('modelValue'),
    ).toBe(false);
    const result = await save(view);
    expect(result.entities[0]!.relations?.['contacts']?.targetEndpoints).toEqual({
      Contact: { key: 'purchases', field: 'purchaseItems' },
      ServiceItem: { key: 'orders', field: 'orders' },
    });
    expect(result.entities[1]!.fields['purchaseItems']?.config?.['allowCreate']).toBe(false);
    expect(result.translations['ru']!.entities['ServiceItem']!.fields['orders']).toBe('Работы');
    expect(relatedView(result, 'ServiceItem', 'orders')).toEqual({
      views: ['table'],
      allowAdd: true,
    });
    const reopened = await editor(result, false, undefined, {
      objectKey: 'Contact',
      contextual: false,
    });
    await reopened.get('tbody tr button').trigger('click');
    const local = side(reopened, 'Контакты');
    expect(input(local, 'Ключ связи').attributes('disabled')).toBeDefined();
    expect(input(local, 'Ключ поля').attributes('disabled')).toBeDefined();
    await input(local, 'Название поля').setValue('История покупок');
    const updated = await save(reopened);
    expect(updated.entities[0]!.relations).toEqual(result.entities[0]!.relations);
    expect(updated.entities[1]!.relations).toBeUndefined();
    expect(updated.translations['ru']!.entities['Contact']!.fields['purchaseItems']).toBe(
      'История покупок',
    );
  });
});
