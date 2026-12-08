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
const SelectProbe = defineComponent({
  props: ['items', 'modelValue'],
  emits: ['update:modelValue'],
  template: '<div />',
});
const FormProbe = defineComponent({ template: '<div><slot /></div>' });
const ButtonProbe = defineComponent({
  props: { disabled: Boolean },
  template: '<button :disabled="disabled"><slot /></button>',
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

  it('persists only complete unique sets and leaves other index declarations intact', async () => {
    const other = [
      { key: 'names', fields: ['name'], unique: true },
      { key: 'search', fields: ['name'], method: 'gin_trgm' },
      { key: 'ordinary', fields: ['name', 'code'], unique: false },
    ];
    const entity = entitySourceSchema.parse({
      ...source,
      fields: {
        ...source.fields,
        code: { type: 'integer' },
        order: { type: 'relation' },
        payment: { type: 'relation' },
        lines: { type: 'relation_many' },
        docs: { type: 'attachments' },
        old: { type: 'integer', archived: true },
      },
      indexes: other,
    });
    const persist = vi.fn(async (_next: typeof entity) => {});
    const wrapper = shallowMount(IndexesEditor, {
      props: { entity, persist, fieldLabel: (key) => key },
      global: { stubs: { UButton: ButtonProbe, UFormField: FormProbe, USelectMenu: SelectProbe } },
    });
    const select = wrapper.findComponent(SelectProbe);
    expect(select.props('items').map((item: { value: string }) => item.value)).toEqual([
      'name',
      'code',
      'order',
      'payment',
    ]);
    const button = (label: string) => wrapper.findAll('button').find((b) => b.text() === label)!;
    const selectFields = async (...keys: string[]) => {
      select.vm.$emit('update:modelValue', keys);
      await wrapper.vm.$nextTick();
    };
    await selectFields('order');
    expect(button('add').element.disabled).toBe(true);
    await selectFields('order', 'payment');
    await button('add').trigger('click');
    const changed = persist.mock.calls[0]![0];
    const index = changed.indexes!.at(-1)!;
    expect(changed.indexes).toEqual([
      ...other,
      { key: index.key, fields: ['order', 'payment'], unique: true },
    ]);
    await wrapper.setProps({ entity: changed });
    await selectFields('payment', 'order');
    expect(button('add').element.disabled).toBe(true);
    await wrapper.get('button[aria-label="edit"]').trigger('click');
    await selectFields('order', 'code');
    await button('apply').trigger('click');
    const edited = persist.mock.calls[1]![0];
    expect(edited.indexes).toEqual([...other, { ...index, fields: ['order', 'code'] }]);
    await wrapper.setProps({ entity: edited });
    await wrapper.get('button[aria-label="remove"]').trigger('click');
    expect(persist.mock.calls[2]![0].indexes).toEqual(other);
    expect(entity.indexes).toEqual(other);
  });
});
