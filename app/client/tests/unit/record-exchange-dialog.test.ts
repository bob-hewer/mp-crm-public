// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, flushPromises, enableAutoUnmount } from '@vue/test-utils';
import '../fixtures/tabler-icons';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { defineComponent } from 'vue';
import RecordExportDialog from '@core/records/views/RecordExportDialog.vue';
import RecordImportDialog from '@core/records/views/RecordImportDialog.vue';
import SearchableFieldChecklist from '@core/records/views/SearchableFieldChecklist.vue';
import { matchingFields } from '@core/records/views/record-exchange-dialog';

enableAutoUnmount(afterEach);

const parse = vi.hoisted(() => vi.fn());
vi.mock('@core/records/record-exchange-file', () => ({ readExchangeFile: parse }));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));

const modal = defineComponent({ template: '<div><slot name="body"/><slot name="footer"/></div>' });
const button = defineComponent({ template: '<button><slot/></button>' });
const inputComponent = defineComponent({
  props: { modelValue: String },
  emits: ['update:modelValue'],
  template:
    '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
});
const selectMenu = defineComponent({
  props: { modelValue: String, items: Array },
  emits: ['update:modelValue'],
  template: `
    <select :value="modelValue" @change="$emit('update:modelValue', $event.target.value)">
      <option v-for="item in items" :key="item.value" :value="item.value">
        {{ item.label }}
      </option>
    </select>
  `,
});

const global = {
  stubs: {
    UModal: modal,
    UButton: button,
    UInput: inputComponent,
    USelect: true,
    USelectMenu: selectMenu,
    UCheckbox: true,
    ErrorState: true,
  },
};
const fields = [
  { key: 'name', label: 'Имя' },
  { key: 'artist', label: 'Артист' },
  { key: 'artist.name', label: 'Артист.Имя' },
];

it('prioritizes exact labels and keys and keeps partial matches available', () => {
  expect(matchingFields(' ИМЯ ', fields).map((item) => item.field.key)).toEqual([
    'name',
    'artist.name',
  ]);
  expect(matchingFields('ARTIST', fields)[0]?.field.key).toBe('artist');
  expect(matchingFields(' ', fields)).toEqual([]);
});

it('exports configured columns and aliases in the chosen order', async () => {
  const submit = vi.fn().mockResolvedValue(undefined);
  const wrapper = mount(RecordExportDialog, {
    props: { fields, visibleColumns: ['artist', 'name'], selectedCount: 0, submit },
    global,
  });
  const selected = wrapper.findComponent(SearchableFieldChecklist);
  selected.vm.$emit('toggle', 'artist.name');
  await wrapper.vm.$nextTick();
  await wrapper.get('button[label="Порядок и названия"]').trigger('click');
  await wrapper.get('input[aria-label="Заголовок для Имя"]').setValue('Псевдоним');
  await wrapper.findAll('button').at(-1)!.trigger('click');
  expect(submit).toHaveBeenCalledWith(
    expect.objectContaining({
      fields: ['artist', 'name', 'artist.name'],
      headers: ['Артист', 'Псевдоним', 'Артист.Имя'],
      format: 'csv',
      scope: 'filtered',
      encoding: 'utf-8',
    }),
  );
});

it.each([undefined, 'UTC'])(
  'maps only exact headers and sends the selected timezone (%s)',
  async (zone) => {
    parse.mockResolvedValue({
      headers: ['Имя', 'Артист - Имя', 'Имя'],
      rows: [['private row', 'someone', 'duplicate']],
    });
    const submit = vi.fn().mockResolvedValue(undefined);
    const wrapper = mount(RecordImportDialog, {
      props: { fields: fields.slice(0, 2), canCreateFields: true, submit, preview: vi.fn() },
      global,
    });
    const input = wrapper.get('input[type=file]');
    Object.defineProperty(input.element, 'files', { value: [new File([''], 'records.csv')] });
    await input.trigger('change');
    await flushPromises();
    expect(wrapper.getComponent(UCheckbox).props()).toMatchObject({ modelValue: false });
    if (zone) {
      await wrapper.get('select[aria-label="importZone"]').setValue(zone);
      wrapper.getComponent(UCheckbox).vm.$emit('update:modelValue', true);
    }
    expect(wrapper.text()).toContain('Артист - Имя');
    expect(wrapper.text()).not.toContain('private row');
    await wrapper.findAll('button').at(-1)!.trigger('click');
    expect(submit).toHaveBeenCalledWith({
      headers: ['Имя', 'Артист - Имя', 'Имя'],
      rows: [['private row', 'someone', 'duplicate']],
      mapping: [{ column: 0, field: 'name' }],
      skipAutomations: !!zone,
      ...(zone ? { timeZone: zone } : {}),
    });
  },
);
