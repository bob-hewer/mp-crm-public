// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import CatalogsEditor from '@platform/configuration/views/CatalogsEditor.vue';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
import {
  bundleSchema,
  type ConfigurationBundle,
} from '@platform/configuration/application/contracts';
import type { CatalogSource } from '@platform/configuration/application/catalogs';
import { newPipeline } from '@core/pipelines/pipeline-editing';
import { ref } from 'vue';

const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, entity: (key: string) => key, locale: ref('ru') }),
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot/></button>' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: { props: ['modelValue'], template: '<input type="checkbox" :checked="modelValue" />' },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span><slot/></span>' } }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span/>' } }));
vi.mock('@core/fields/EnumOptionsEditor.vue', () => ({
  default: {
    props: ['config', 'mode', 'readOnly', 'showCustomOptions', 'stableKeys'],
    emits: ['change'],
    template: '<div>Options</div>',
  },
}));

const views: { unmount(): void }[] = [];
afterEach(() => {
  views.splice(0).forEach((view) => view.unmount());
  notificationError.mockClear();
});
function catalog(): CatalogSource {
  return {
    id: crypto.randomUUID(),
    key: 'colors',
    label: 'Цвета',
    active: true,
    items: [
      {
        id: crypto.randomUUID(),
        key: 'blue',
        label: 'Синий',
        active: true,
        order: 0,
        color: '#0000ff',
        icon: 'palette',
        description: 'Описание',
      },
    ],
  };
}
function bundle(catalogs: CatalogSource[] = []): ConfigurationBundle {
  return {
    formatVersion: 2,
    entities: [],
    layouts: [],
    navigation: null,
    translations: {},
    catalogs,
  };
}
function editor(source: ConfigurationBundle, catalogId?: string) {
  const view = mount(CatalogsEditor, {
    props: { bundle: source, catalogId },
    global: { stubs: { RouterLink: { template: '<a><slot/></a>' } } },
  });
  views.push(view);
  return view;
}

it('preserves the catalog validation reason for locale overrides', async () => {
  const original = catalog();
  const view = editor(bundle([original]), original.id);
  await view.get('input[aria-label="Название справочника"]').setValue('');
  await view.get('form').trigger('submit');
  expect(notificationError).toHaveBeenCalledWith(
    expect.objectContaining({ labelKey: 'settingsEnterANameAndCheckTheCatalog' }),
    expect.any(Object),
  );
  expect(view.emitted('change')).toBeUndefined();
});

it('creates a catalog with stable item identities through the existing items editor contract', async () => {
  const view = editor(bundle());
  await view
    .findAll('button')
    .find((item) => item.text() === 'Новый справочник')!
    .trigger('click');
  await view.get('input[aria-label="Название справочника"]').setValue('Цвета');
  const items = view.getComponent(EnumOptionsEditor);
  expect(items.props()).toMatchObject({
    mode: 'catalog',
    showCustomOptions: false,
    stableKeys: true,
  });
  items.vm.$emit('change', { options: [{ key: 'blue', label: 'Синий', color: '#0000ff' }] });
  await view.get('form').trigger('submit');
  const saved = bundleSchema.parse(view.emitted('change')![0]![0]);
  expect(saved.catalogs).toHaveLength(1);
  expect(saved.catalogs![0]!.items[0]).toMatchObject({
    key: 'blue',
    label: 'Синий',
    order: 0,
    active: true,
    id: expect.any(String),
  });
  expect(saved.catalogs![0]!.id).toBeTruthy();
  expect(view.find('[role="dialog"]').exists()).toBe(false);
});

it('renames and archives an item without changing identities or field source references', async () => {
  const original = catalog();
  const source = bundle([original]);
  source.entities.push({
    formatVersion: 2,
    key: 'Project',
    titleField: 'name',
    fields: {
      name: { type: 'short_text' },
      color: {
        type: 'enum',
        config: { optionSource: { kind: 'catalog', catalogId: original.id } },
      },
    },
  });
  const view = editor(source, original.id);
  await view.get('input[aria-label="Название справочника"]').setValue('Палитра');
  view
    .getComponent(EnumOptionsEditor)
    .vm.$emit('change', { options: [{ ...original.items[0], label: 'Лазурный', active: false }] });
  await view.get('form').trigger('submit');
  const saved = bundleSchema.parse(view.emitted('change')![0]![0]);
  expect(saved.catalogs![0]).toEqual({
    ...original,
    label: 'Палитра',
    items: [{ ...original.items[0], label: 'Лазурный', active: false }],
  });
  expect(saved.entities).toEqual(source.entities);
  await view.setProps({ bundle: saved });
  expect(view.find('[role="dialog"]').exists()).toBe(false);
});

it('does not publish invalid item input or mutate a pipeline-owned catalog', async () => {
  const original = catalog();
  const view = editor(bundle([original]), original.id);
  view
    .getComponent(EnumOptionsEditor)
    .vm.$emit('change', { options: [{ key: 'blue', label: '' }] });
  await view.get('form').trigger('submit');
  expect(view.emitted('change')).toBeUndefined();
  expect(notificationError).toHaveBeenCalledWith(
    expect.objectContaining({ labelKey: 'settingsCheckTheOptionNamesAndKeys' }),
    expect.any(Object),
  );
  expect(view.find('[role="alert"]').exists()).toBe(false);
  expect(view.text()).not.toContain('Проверьте названия и ключи вариантов.');
  view.unmount();
  views.splice(views.indexOf(view), 1);
  const managed = editor(
    bundle([
      { ...original, owner: { kind: 'pipeline', objectKey: 'Project', statusField: 'status' } },
    ]),
    original.id,
  );
  expect(managed.getComponent(EnumOptionsEditor).props('readOnly')).toBe(true);
  expect(
    managed.get('input[aria-label="Название справочника"]').attributes('disabled'),
  ).toBeDefined();
  managed.getComponent(EnumOptionsEditor).vm.$emit('change', { options: [] });
  await managed.get('form').trigger('submit');
  expect(managed.emitted('change')).toBeUndefined();
  expect(managed.text()).toContain('Вариантами управляют пайплайны');
});

it('preserves v3 pipeline owner documents when editing an ordinary catalog', async () => {
  const original = catalog();
  const source: ConfigurationBundle = {
    ...bundle([original]),
    formatVersion: 3,
    catalogs: [original],
    pipelines: [
      {
        objectKey: 'Project',
        configuration: {
          statusField: 'status',
          pipelineField: 'pipeline',
          enteredAtField: 'stageEnteredAt',
          durationField: 'stageDuration',
          pipelines: [newPipeline(1)],
        },
      },
    ],
  };
  const view = editor(source, original.id);
  await view.get('input[aria-label="Название справочника"]').setValue('Новая подпись');
  await view.get('form').trigger('submit');
  const saved = bundleSchema.parse(view.emitted('change')![0]![0]);
  expect(saved.formatVersion).toBe(3);
  expect(saved.pipelines).toEqual(source.pipelines);
  expect(saved.catalogs![0]!.label).toBe('Новая подпись');
});
