// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import FieldDialog from '@platform/configuration/views/FieldDialog.vue';
import FieldRebuildButton from '@platform/configuration/views/FieldRebuildButton.vue';
import type { FieldSource } from '@platform/configuration/application/contracts';
import { bundle, fieldEditorEnvironment } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: { template: '<div><slot name="body"/><slot name="footer"/></div>' },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot/></button>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: {
    props: ['modelValue', 'items'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="item in items" :key="item.value" :value="item.value">{{ item.label }}</option></select>',
  },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: {
    props: ['modelValue', 'label', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<label><input type="checkbox" :checked="modelValue" :disabled="disabled" @change="$emit(\'update:modelValue\', $event.target.checked)"/>{{ label }}</label>',
  },
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));

const wrappers: ReturnType<typeof mount>[] = [];
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount();
});

function dialog(fieldKey?: string, source?: FieldSource) {
  const entity = {
    ...bundle.entities[0]!,
    fields: fieldKey && source ? { [fieldKey]: source } : {},
  };
  const persist = vi
    .fn<
      (
        key: string,
        field: FieldSource,
        label: string,
        options?: { unique?: boolean },
      ) => Promise<void>
    >()
    .mockResolvedValue(undefined);
  const view = mount(FieldDialog, {
    props: {
      open: true,
      entity,
      bundle: { ...bundle, entities: [entity] },
      types: [{ key: 'short_text' }, { key: 'uuid' }, { key: 'auto_number' }],
      persist,
      ...(fieldKey ? { fieldKey, fieldLabel: fieldKey } : {}),
    },
    global: {
      ...fieldEditorEnvironment(),
      stubs: { FieldRebuildButton: true, FieldRuleSettings: true },
    },
  });
  wrappers.push(view);
  return { view, persist };
}

describe('generated field settings', () => {
  it('creates UUID fields as read-only and unique by default', async () => {
    const { view, persist } = dialog();
    await view.get('select[aria-label="type"]').setValue('uuid');
    await view.get('input[aria-label="label"]').setValue('External UUID');
    await view.get('input[aria-label="key"]').setValue('externalUuid');
    expect(view.text()).not.toContain('editability');
    expect(view.text()).not.toContain('inlineEditable');
    expect(view.text()).not.toContain('hasDefault');
    expect(view.getComponent(FieldRebuildButton).props('saveRequired')).toBe(true);
    const save = view.findAll('button').find((button) => button.text() === 'save')!;
    await save.trigger('click');
    await flushPromises();
    expect(persist).toHaveBeenCalledWith(
      'externalUuid',
      expect.objectContaining({ type: 'uuid', editability: 'read_only', config: { unique: true } }),
      'External UUID',
    );
  });

  it('reflects and updates the published UUID uniqueness setting', async () => {
    const { view, persist } = dialog('externalUuid', {
      type: 'uuid',
      editability: 'read_only',
      config: { version: 7 },
    });
    const label = view.findAll('label').find((item) => item.text() === 'unique')!;
    const checkbox = label.get('input');
    expect(checkbox.element.checked).toBe(true);
    await checkbox.setValue(false);
    const save = view.findAll('button').find((button) => button.text() === 'save')!;
    await save.trigger('click');
    await flushPromises();
    expect(persist).toHaveBeenCalledWith(
      'externalUuid',
      expect.objectContaining({ config: { version: 7, unique: false } }),
      'externalUuid',
    );
  });

  it('keeps bulk fill visible while requiring changes to be saved first', async () => {
    const { view } = dialog('serialNumber', {
      type: 'auto_number',
      editability: 'read_only',
      config: { prefix: 'INV-' },
    });
    const saveRequired = () => view.getComponent(FieldRebuildButton).props('saveRequired');
    expect(saveRequired()).toBe(false);
    const prefix = view
      .findAllComponents(UFormField)
      .find((field) => field.props('label') === 'fieldConfig_prefix')!;
    await prefix.get('input').setValue('NEW-');
    expect(saveRequired()).toBe(true);
    await prefix.get('input').setValue('INV-');
    expect(saveRequired()).toBe(false);
  });

  it('does not expose bulk fill for the envelope UUID', () => {
    const { view } = dialog('recordId', {
      type: 'uuid',
      storage: 'envelope',
      editability: 'read_only',
    });
    expect(view.find('field-rebuild-button-stub').exists()).toBe(false);
  });
});
