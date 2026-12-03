// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import ContextConfigurationDialog from '@platform/configuration/views/ContextConfigurationDialog.vue';
import EntityEditor from '@platform/configuration/views/EntityEditor.vue';
import RecordOpeningSettings from '@platform/configuration/views/RecordOpeningSettings.vue';
import { cloneJson, type ConfigurationBundle } from '@platform/configuration/application/contracts';
import { bundle } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@platform/configuration/application/use-configuration-draft', () => ({
  useConfigurationDraft: () => draft,
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    emits: ['update:open'],
    template:
      '<section v-if="open"><slot name="body"/><button data-close @click="$emit(\'update:open\', false)">Закрыть</button></section>',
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
vi.mock('@nuxt/ui/components/Tabs.vue', () => ({
  default: {
    props: ['items'],
    template: '<nav><span v-for="item in items">{{item.label}}</span></nav>',
  },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({ default: { template: '<input/>' } }));
vi.mock('@nuxt/ui/components/Select.vue', () => ({ default: { template: '<select/>' } }));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span><slot/></span>' } }));

function createDraft(source: ConfigurationBundle) {
  const current = ref(source);
  const dirty = ref(false);
  const saved: ConfigurationBundle[] = [];
  return {
    bundle: current,
    revision: ref('r1'),
    dirty,
    loaded: { error: ref<unknown>() },
    saveError: ref<unknown>(),
    capabilities: {
      data: ref({ types: [], derivedTypes: [], envelopeFields: {}, fieldSettingsPolicy: {} }),
      error: ref<unknown>(),
    },
    change: vi.fn((next: ConfigurationBundle) => {
      current.value = next;
      dirty.value = true;
    }),
    save: vi.fn(async () => {
      saved.push(cloneJson(current.value));
      dirty.value = false;
      return true;
    }),
    saveField: vi.fn(),
    saved,
  };
}
let draft: ReturnType<typeof createDraft>;
const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => wrappers.splice(0).forEach((wrapper) => wrapper.unmount()));

describe('existing object feed settings', () => {
  it.each(['Task', 'User', 'PlanningResource', 'Tag'])(
    'edits %s card opening policy without exposing protected identity settings',
    async (key) => {
      const entity = {
        ...bundle.entities[0]!,
        key,
        ...(key === 'User'
          ? { persistence: 'system' as const }
          : { persistence: 'physical' as const, serviceManaged: true }),
      };
      const source = { ...bundle, entities: [entity] };
      draft = createDraft(source);
      const wrapper = mount(ContextConfigurationDialog, {
        props: { request: { kind: 'object', objectKey: key } },
        global: {
          stubs: {
            ConfigurationSaveStatus: true,
            MetadataLifecycleActions: true,
            AppearancePicker: true,
            ViewSettingsEditor: true,
            FieldDialog: true,
            ConfirmDialog: true,
          },
        },
      });
      wrappers.push(wrapper);
      const settings = wrapper.getComponent(RecordOpeningSettings);
      const recordOpening = { table: { view: 'full_modal' as const } };
      settings.vm.$emit('update:modelValue', recordOpening);
      await wrapper.get('[data-close]').trigger('click');
      await flushPromises();
      expect(draft.saved).toEqual([
        { ...source, entities: [{ ...entity, ui: { ...entity.ui, recordOpening } }] },
      ]);
      if (key !== 'User') expect(wrapper.text()).not.toContain('metadataTitleField');
    },
  );
  it.each(['Task', 'User'])(
    'enables %s feed from contextual settings without changing protected structure',
    async (key) => {
      const entity = {
        ...bundle.entities[0]!,
        key,
        feedEnabled: false,
        ...(key === 'Task'
          ? { persistence: 'physical' as const, serviceManaged: true }
          : { persistence: 'system' as const }),
      };
      const source = { ...bundle, entities: [entity] };
      draft = createDraft(source);
      const wrapper = mount(ContextConfigurationDialog, {
        props: { request: { kind: 'object', objectKey: key } },
        global: {
          stubs: {
            ConfigurationSaveStatus: true,
            MetadataLifecycleActions: true,
            AppearancePicker: true,
            ViewSettingsEditor: true,
            FieldDialog: true,
            ConfirmDialog: true,
          },
        },
      });
      wrappers.push(wrapper);
      expect(wrapper.findComponent(EntityEditor).exists()).toBe(true);
      if (key === 'Task') {
        expect(wrapper.get('nav').text()).toBe('generalSettings');
        expect(wrapper.text()).not.toContain('metadataTitleField');
      }
      expect(wrapper.findComponent({ name: 'MetadataLifecycleActions' }).exists()).toBe(false);
      const toggle = wrapper
        .findAll('label')
        .find((label) => label.text() === 'changeFeed')
        ?.find('input');
      expect(toggle?.exists()).toBe(true);
      await toggle!.setValue(true);
      await wrapper.get('[data-close]').trigger('click');
      await flushPromises();
      expect(draft.save).toHaveBeenCalledOnce();
      expect(draft.saved).toEqual([{ ...source, entities: [{ ...entity, feedEnabled: true }] }]);
      expect(wrapper.emitted('update:request')).toEqual([[undefined]]);
    },
  );
});
