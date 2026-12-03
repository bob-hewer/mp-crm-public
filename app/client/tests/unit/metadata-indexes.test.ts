// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { shallowMount } from '@vue/test-utils';
import { defineComponent } from 'vue';
import { entitySourceSchema } from '@platform/configuration/application/contracts';
import IndexesEditor from '@platform/configuration/views/IndexesEditor.vue';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));

const source = {
  formatVersion: 2 as const,
  key: 'IndexFixture',
  titleField: 'name',
  fields: { name: { type: 'short_text' } },
};
const CheckboxProbe = defineComponent({
  props: { disabled: Boolean },
  template: '<input type="checkbox" :disabled="disabled" />',
});
const InputProbe = defineComponent({
  emits: ['update:modelValue'],
  template: '<input />',
});

describe('metadata indexes', () => {
  it('keeps the legacy BTree source without inserting a method default', () => {
    const legacy = {
      ...source,
      indexes: [{ key: 'names', fields: ['name'], unique: true }],
    };
    expect(entitySourceSchema.parse(legacy)).toEqual(legacy);
  });

  it('preserves explicit index methods through the source codec', () => {
    for (const method of ['btree', 'gin_trgm'] as const) {
      const declared = {
        ...source,
        indexes: [{ key: 'names', fields: ['name'], method }],
      };
      expect(entitySourceSchema.parse(JSON.parse(JSON.stringify(declared)))).toEqual(declared);
    }
    expect(
      entitySourceSchema.safeParse({
        ...source,
        indexes: [{ key: 'names', fields: ['name'], method: 'hash' }],
      }).success,
    ).toBe(false);
  });

  it('disables uniqueness only for GIN and preserves its method when editing the key', async () => {
    const entity = entitySourceSchema.parse({
      ...source,
      indexes: [
        { key: 'legacy', fields: ['name'], unique: true },
        { key: 'btree', fields: ['name'], method: 'btree', unique: false },
        { key: 'trigram', fields: ['name'], method: 'gin_trgm', unique: false },
      ],
    });
    const wrapper = shallowMount(IndexesEditor, {
      props: { entity },
      global: { stubs: { UCheckbox: CheckboxProbe, UInput: InputProbe } },
    });
    const checks = wrapper.findAllComponents(CheckboxProbe);
    expect(checks.map((checkbox) => checkbox.props('disabled'))).toEqual([false, false, true]);
    const inputs = wrapper.findAllComponents(InputProbe);
    inputs[2]!.vm.$emit('update:modelValue', 'renamed');
    const changes = wrapper.emitted('change');
    expect(changes?.[0]?.[0]).toMatchObject({
      indexes: [
        { key: 'legacy', fields: ['name'], unique: true },
        { key: 'btree', fields: ['name'], method: 'btree', unique: false },
        { key: 'renamed', fields: ['name'], method: 'gin_trgm', unique: false },
      ],
    });
    expect(entity.indexes?.[2]?.key).toBe('trigram');
    wrapper.unmount();
  });
});
