// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import FieldDialog from '@platform/configuration/views/FieldDialog.vue';
import EntityEditor from '@platform/configuration/views/EntityEditor.vue';
import { ApiError } from '@core/http/errors';
import type { FieldSource } from '@platform/configuration/application/contracts';
import { bundle, fieldEditorEnvironment } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) =>
      ({ fields: 'Поля', configureNamedResource: 'Настроить {name}' })[
        key as 'fields' | 'configureNamedResource'
      ] ?? key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
const configuration = vi.hoisted(() => ({ saveField: vi.fn(async () => {}) }));
vi.mock('@platform/configuration/application/use-configuration-draft', () => ({
  useConfigurationDraft: () => ({
    revision: ref('r1'),
    saveField: configuration.saveField,
    capabilities: {
      data: ref({
        envelopeFields: {
          createdBy: {
            type: 'short_text',
            storage: 'envelope',
            editability: 'read_only',
            config: { referenceTarget: 'User' },
            api: { read: true, write: false },
          },
          updatedBy: {
            type: 'short_text',
            storage: 'envelope',
            editability: 'read_only',
            config: { referenceTarget: 'User' },
            api: { read: true, write: false },
          },
          createdAt: {
            type: 'datetime',
            storage: 'envelope',
            editability: 'read_only',
            api: { read: true, write: false },
          },
        },
        fieldSettingsPolicy: {
          '*': {
            createdAt: { allowedPaths: ['showInFeed'] },
            createdBy: { allowedPaths: ['showInFeed'] },
            updatedBy: { allowedPaths: ['showInFeed'] },
          },
          User: { contact: { allowedPaths: ['showInFeed'] } },
        },
      }),
    },
  }),
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    template: '<div><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: { props: ['modelValue'], template: '<input :value="modelValue"/>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: { props: ['modelValue', 'items'], template: '<select :value="modelValue"/>' },
}));
vi.mock('@nuxt/ui/components/Tabs.vue', () => ({
  default: {
    props: ['items'],
    emits: ['update:modelValue'],
    template:
      '<nav><button v-for="item in items" @click="$emit(\'update:modelValue\', item.value)">{{item.label}}</button></nav>',
  },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: {
    props: ['modelValue', 'label', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<label><input type="checkbox" :checked="modelValue" :disabled="disabled" @change="$emit(\'update:modelValue\', $event.target.checked)"/>{{label}}</label>',
  },
}));
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});
function render(key: string, source?: FieldSource, error?: Error) {
  const entity = {
    ...bundle.entities[0]!,
    persistence: 'system' as const,
    fields: source ? { [key]: source } : {},
  };
  const persist = vi.fn(async () => {
    if (error) throw error;
  });
  const wrapper = mount(FieldDialog, {
    props: {
      open: true,
      entity,
      bundle: { ...bundle, entities: [entity] },
      fieldKey: key,
      fieldLabel: key,
      types: [
        { key: 'boolean', formula: true },
        { key: 'datetime', formula: true },
      ],
      persist,
      envelopeFields: {
        createdAt: {
          type: 'datetime',
          storage: 'envelope',
          editability: 'read_only',
          api: { read: true, write: false },
        },
      },
      settingsPolicy: { allowedPaths: ['showInFeed', 'presentation.copyable'] },
    },
    global: {
      ...fieldEditorEnvironment(),
      stubs: {
        FieldTypeSettings: true,
        FieldDefaultSettings: true,
        FieldRuleSettings: true,
        FieldOptionRulesSettings: true,
        FieldRebuildButton: true,
      },
    },
  });
  wrappers.push(wrapper);
  const checkbox = (text: string) =>
    wrapper
      .findAll('label')
      .find((item) => item.text() === text)
      ?.find('input[type="checkbox"]');
  const save = () =>
    wrapper
      .findAll('button')
      .find((button) => button.text() === 'save')!
      .trigger('click');
  return { wrapper, persist, checkbox, save };
}

describe('selective settings for protected fields', () => {
  it.each(['createdBy', 'updatedBy'])(
    'keeps legacy %s in ordinary field settings with editable controls',
    async (key) => {
      const entity = {
        ...bundle.entities[0]!,
        fields: { ...bundle.entities[0]!.fields, [key]: { type: 'short_text' } },
      };
      const wrapper = mount(EntityEditor, {
        props: {
          entity,
          bundle: { ...bundle, entities: [entity] },
          types: [{ key: 'short_text', formula: true }],
        },
        global: {
          ...fieldEditorEnvironment(),
          stubs: {
            AppearancePicker: true,
            ViewSettingsEditor: true,
            MetadataLifecycleActions: true,
            RelationsEditor: true,
            PipelineSettings: true,
            ObjectAccessEditor: true,
            ConfirmDialog: true,
            FieldTypeSettings: true,
            FieldDefaultSettings: true,
            FieldRuleSettings: true,
            FieldOptionRulesSettings: true,
            RelationFieldSettings: true,
          },
        },
      });
      wrappers.push(wrapper);
      await wrapper
        .findAll('nav button')
        .find((item) => item.text() === 'Поля')!
        .trigger('click');
      const row = wrapper.findAll('tbody tr').find((item) => item.find('code').text() === key)!;
      expect(row.classes()).not.toContain('system-row');
      const title = row.get('td:first-child button');
      expect(title.text()).toBe(key);
      await title.trigger('click');
      const dialog = wrapper.getComponent(FieldDialog);
      const editability = dialog
        .findAllComponents(UFormField)
        .find((item) => item.props('label') === 'editability')!
        .get('select');
      expect(editability.attributes('disabled')).toBeUndefined();
      expect(dialog.text()).not.toContain('Структура и запись значений этого поля защищены');
    },
  );

  it.each(['createdAt', 'contact'])(
    'opens protected field %s from the entity editor with its settings policy',
    async (key) => {
      const envelope = key === 'createdAt';
      const objectKey = envelope ? 'WorkItem' : 'User';
      const source: FieldSource = {
        type: envelope ? 'datetime' : 'relation',
        storage: envelope ? 'envelope' : 'relation',
        editability: 'read_only',
      };
      const entity = {
        ...bundle.entities[0]!,
        key: objectKey,
        persistence: 'system' as const,
        fields: envelope
          ? bundle.entities[0]!.fields
          : { ...bundle.entities[0]!.fields, contact: source },
      };
      const wrapper = mount(EntityEditor, {
        props: {
          entity,
          bundle: { ...bundle, entities: [entity] },
          types: [{ key: 'datetime', formula: true }],
        },
        global: {
          ...fieldEditorEnvironment(),
          stubs: {
            AppearancePicker: true,
            ViewSettingsEditor: true,
            MetadataLifecycleActions: true,
            RelationsEditor: true,
            PipelineSettings: true,
            ObjectAccessEditor: true,
            ConfirmDialog: true,
            FieldTypeSettings: true,
            FieldDefaultSettings: true,
            FieldRuleSettings: true,
            FieldOptionRulesSettings: true,
            RelationFieldSettings: true,
          },
        },
      });
      wrappers.push(wrapper);
      await wrapper
        .findAll('nav button')
        .find((item) => item.text() === 'Поля')!
        .trigger('click');
      await wrapper
        .findAll('button')
        .find((item) => item.text() === key)!
        .trigger('click');
      const dialog = wrapper.getComponent(FieldDialog);
      const editability = dialog
        .findAllComponents(UFormField)
        .find((item) => item.props('label') === 'editability')!
        .get('select');
      expect(editability.attributes('disabled')).toBeDefined();
      const audit = dialog
        .findAll('label')
        .find((item) => item.text() === 'Отображать в ленте')!
        .get('input');
      await audit.setValue(true);
      await dialog
        .findAll('button')
        .find((item) => item.text() === 'save')!
        .trigger('click');
      await flushPromises();
      expect(configuration.saveField).toHaveBeenCalledWith(
        objectKey,
        key,
        expect.objectContaining({
          ...source,
          showInFeed: true,
        }),
        key,
        'ru',
        { revision: 'r1' },
      );
    },
  );
  it('allows the audit toggle for an implicit system envelope field', async () => {
    const { wrapper, persist, checkbox, save } = render('createdAt');
    const audit = checkbox('Отображать в ленте');
    expect(audit?.exists()).toBe(true);
    expect(audit?.attributes('disabled')).toBeUndefined();
    await audit!.setValue(true);
    await save();
    await flushPromises();
    expect(persist).toHaveBeenCalledWith(
      'createdAt',
      expect.objectContaining({
        type: 'datetime',
        storage: 'envelope',
        editability: 'read_only',
        showInFeed: true,
        api: { read: true, write: false },
      }),
      'createdAt',
    );
    expect(wrapper.emitted('update:open')).toEqual([[false]]);
  });

  it('disables protected structural controls and preserves untouched defaults', async () => {
    const source: FieldSource = {
      type: 'boolean',
      required: true,
      editability: 'read_only',
      config: { nullable: false },
    };
    const { wrapper, persist, checkbox, save } = render('completed', source);
    const editability = wrapper
      .findAllComponents(UFormField)
      .find((item) => item.props('label') === 'editability')!
      .get('select');
    expect(editability.attributes('disabled')).toBeDefined();
    expect(checkbox('required')?.attributes('disabled')).toBeDefined();
    expect(checkbox('formula')?.attributes('disabled')).toBeDefined();
    expect(checkbox('copyable')?.attributes('disabled')).toBeUndefined();
    await checkbox('Отображать в ленте')!.setValue(true);
    await save();
    await flushPromises();
    expect(persist).toHaveBeenCalledWith('completed', { ...source, showInFeed: true }, 'completed');
  });

  it.each([
    "System field 'completed' cannot be changed or removed",
    "Field 'WorkItem.completed' property 'required' is managed by the application",
  ])('retains the dialog and explains a rejected protected-field change: %s', async (message) => {
    const { wrapper, save } = render(
      'completed',
      { type: 'boolean' },
      new ApiError(422, 'CONFIGURATION_INVALID', message),
    );
    await save();
    await flushPromises();
    expect(wrapper.get('[role="alert"]').text()).toContain('защищены');
    expect(wrapper.emitted('update:open')).toBeUndefined();
  });
});
