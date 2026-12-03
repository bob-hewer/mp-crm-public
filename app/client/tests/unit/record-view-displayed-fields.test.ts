// @vitest-environment happy-dom
import { mount } from '@vue/test-utils';
import { defineComponent, nextTick, ref } from 'vue';
import { expect, it, vi } from 'vitest';
import RecordViewMenu from '@core/records/views/RecordViewMenu.vue';
import { contextConfigurationDialogPort, recordViewSettingsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const writable = ref(true);
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrator: ref(true), administrativeAccess: () => writable.value }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ field: (_object: string, key: string) => key }),
}));
const Dialog = defineComponent({
  name: 'ViewDialogProbe',
  props: ['section', 'view'],
  template: '<div />',
});

function setup(view: 'table' | 'kanban' | 'calendar', layoutEditing = true, local = false) {
  return mount(RecordViewMenu, {
    props: {
      view,
      layoutEditing,
      local,
      metadata: object([field()]),
      preferences: {},
      fields: [{ key: 'name' }],
      visibleColumns: ['name'],
      resizeEnabled: false,
    },
    global: {
      provide: {
        [recordViewSettingsPort as symbol]: Dialog,
        [contextConfigurationDialogPort as symbol]: {
          name: 'ObjectDialogProbe',
          props: ['request'],
          template: '<div />',
        },
      },
      stubs: {
        UDropdownMenu: {
          props: ['items'],
          template:
            '<div><button v-for="item in items.flat()" @click="item.onSelect?.()">{{item.label}}</button></div>',
        },
      },
    },
  });
}
it.each(['table', 'kanban', 'calendar'] as const)(
  'opens published field settings for the active %s view',
  async (view) => {
    const wrapper = setup(view);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Отображаемые поля')!
      .trigger('click');
    expect(wrapper.getComponent(Dialog).props()).toMatchObject({ view, section: 'displayFields' });
  },
);
it('keeps related layout editing inside the current widget', async () => {
  const wrapper = setup('kanban', true, true);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Отображаемые поля')!
    .trigger('click');
  expect(wrapper.emitted('displayFields')).toHaveLength(1);
  expect(wrapper.findComponent(Dialog).exists()).toBe(false);
});
it('requires both edit mode and configuration write access', async () => {
  const wrapper = setup('calendar', false);
  expect(wrapper.text()).not.toContain('Отображаемые поля');
  writable.value = false;
  try {
    await wrapper.setProps({ layoutEditing: true });
    expect(wrapper.text()).not.toContain('Отображаемые поля');
  } finally {
    writable.value = true;
    await nextTick();
  }
});

it('opens object settings in place during layout editing', async () => {
  const wrapper = setup('table');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Настроить объект')!
    .trigger('click');
  expect(wrapper.getComponent({ name: 'ObjectDialogProbe' }).props('request')).toEqual({
    kind: 'object',
    objectKey: object().key,
  });
});
