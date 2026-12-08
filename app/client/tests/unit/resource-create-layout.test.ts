// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { expect, it, vi } from 'vitest';
import { h } from 'vue';
import ResourceCreateLayout from '@platform/tasks/ResourceCreateLayout.vue';
import { field } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));

it('keeps the known section implicit, prioritizes the name and reveals ACL validation errors', async () => {
  const show = field('showInCalendar', 'boolean');
  const zone = field('timeZone');
  const setFieldValue = vi.fn();
  const wrapper = mount(ResourceCreateLayout, {
    props: {
      objectKey: 'PlanningResource',
      fields: [field('section'), field('managers'), show, zone, field('name')],
      issues: {},
      values: {
        section: 'equipment-section',
        showInCalendar: false,
        timeZone: 'UTC',
      },
      setFieldValue,
    },
    slots: {
      default: ({ field }) => h('span', { 'data-test-field': field.key }, field.key),
    },
    global: {
      stubs: {
        USelect: {
          name: 'USelect',
          props: ['items', 'modelValue'],
          emits: ['update:modelValue'],
          template: '<button />',
        },
        USelectMenu: {
          name: 'USelectMenu',
          props: ['items', 'modelValue'],
          emits: ['update:modelValue'],
          template: '<button />',
        },
      },
    },
  });
  expect(wrapper.findAll('[data-test-field]').map((item) => item.text())).toEqual(['name']);
  const calendar = wrapper.getComponent({ name: 'USelect' });
  expect(calendar.props('modelValue')).toBe('no');
  expect(calendar.props('items')).toHaveLength(2);
  calendar.vm.$emit('update:modelValue', 'yes');
  expect(setFieldValue).toHaveBeenCalledWith(show, true);
  const timeZone = wrapper.getComponent({ name: 'USelectMenu' });
  expect(timeZone.props('items')).toEqual(expect.arrayContaining(['UTC', 'Europe/Moscow']));
  timeZone.vm.$emit('update:modelValue', 'Europe/Moscow');
  expect(setFieldValue).toHaveBeenCalledWith(zone, 'Europe/Moscow');
  await wrapper.setProps({ issues: { managers: 'required' } });
  expect(wrapper.get('details').element.open).toBe(true);
  expect(wrapper.get('[data-test-field="managers"]').text()).toBe('managers');
});

it('shows Everyone for own bookings and preserves an independent manager selection', async () => {
  const bookingMode = field('allBookingUsers', 'boolean');
  const managerMode = field('allManagers', 'boolean');
  const setFieldValue = vi.fn();
  const wrapper = mount(ResourceCreateLayout, {
    props: {
      objectKey: 'PlanningResource',
      fields: [field('bookingUsers'), bookingMode, field('managers'), managerMode],
      issues: {},
      values: { allBookingUsers: true, allManagers: false },
      setFieldValue,
    },
    slots: { default: ({ field }) => h('span', { 'data-slot': field.key }) },
    global: {
      stubs: {
        USelect: {
          name: 'USelect',
          props: ['items', 'modelValue'],
          emits: ['update:modelValue'],
          template: '<button />',
        },
      },
    },
  });
  wrapper.get('details').element.open = true;
  await wrapper.get('details').trigger('toggle');
  const [own, others] = wrapper.findAllComponents({ name: 'USelect' });
  expect(own!.props('modelValue')).toBe('all');
  expect(others!.props('modelValue')).toBe('selected');
  expect(wrapper.find('[data-slot="bookingUsers"]').exists()).toBe(false);
  expect(wrapper.find('[data-slot="managers"]').exists()).toBe(true);
  own!.vm.$emit('update:modelValue', 'selected');
  expect(setFieldValue).toHaveBeenCalledWith(bookingMode, false);
  others!.vm.$emit('update:modelValue', 'all');
  expect(setFieldValue).toHaveBeenCalledWith(managerMode, true);
});
