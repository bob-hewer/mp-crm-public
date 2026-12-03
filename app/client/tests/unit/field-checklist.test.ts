// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import SearchableFieldChecklist from '@core/records/views/SearchableFieldChecklist.vue';

vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));

it('groups fields by individual relation and selects a whole section without changing other columns', async () => {
  const section = { key: 'producer', label: 'Producer' };
  const editor = { key: 'editor', label: 'Editor' };
  const wrapper = mount(SearchableFieldChecklist, {
    props: {
      currentObject: 'Album',
      selected: ['title', 'producer.email'],
      fields: [
        { key: 'title', label: 'Title' },
        { key: 'producer.email', label: 'Producer.Email', localLabel: 'Email', section },
        { key: 'producer.name', label: 'Producer.Name', localLabel: 'Name', section },
        { key: 'editor.email', label: 'Editor.Email', localLabel: 'Email', section: editor },
      ],
    },
    global: { stubs: { UInput: true, UCheckbox: true, AppIcon: true } },
  });
  const [album, producer, hidden] = wrapper.findAll('section');
  expect(album!.get('button').attributes('aria-expanded')).toBe('true');
  expect(hidden!.get('button').attributes('aria-expanded')).toBe('false');
  expect(hidden!.findComponent(UCheckbox).exists()).toBe(false);
  const [all, email] = producer!.findAllComponents(UCheckbox);
  expect(email!.props('label')).toBe('Email');
  expect(all!.props('modelValue')).toBe('indeterminate');
  all!.vm.$emit('update:modelValue', true);
  expect(wrapper.emitted('select')?.at(-1)).toEqual([['title', 'producer.email', 'producer.name']]);
  await wrapper.setProps({ selected: ['title', 'producer.email', 'producer.name'] });
  expect(all!.props('modelValue')).toBe(true);
  all!.vm.$emit('update:modelValue', false);
  expect(wrapper.emitted('select')?.at(-1)).toEqual([['title']]);
  await producer!.get('button').trigger('click');
  expect(producer!.findComponent(UCheckbox).exists()).toBe(false);
});
