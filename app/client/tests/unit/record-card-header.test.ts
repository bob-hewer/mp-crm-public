// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { h } from 'vue';
import UTheme from '@nuxt/ui/components/Theme.vue';
import RecordCardHeader from '@core/records/views/RecordCardHeader.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: { props: ['items'], template: '<div data-menu><slot /></div>' },
}));
it('owns compact controls and places record actions before settings', () => {
  const wrapper = mount(RecordCard, {
    props: { menu: [{ label: 'Layout' }], right: true },
    slots: {
      actions: ({ size }: { size: string }) =>
        h('button', { 'data-action': '', 'data-size': size }, 'Block'),
      tools: '<span data-tools />',
      default: '<div data-fields />',
      panel: '<aside data-panel />',
      dialogs: '<div data-dialog />',
    },
  });
  const actions = wrapper.get('.record-workspace-header__record-actions');
  expect(actions.element.children[0]).toBe(
    wrapper.get('.record-workspace-header__action-slot').element,
  );
  expect(actions.element.children[1]?.hasAttribute('data-menu')).toBe(true);
  expect(actions.element.children[2]?.getAttribute('aria-label')).toBe('Закрыть карточку');
  expect(wrapper.get('[data-action]').attributes('data-size')).toBe('sm');
  expect(wrapper.getComponent(UTheme).props('props')).toEqual({
    button: { size: 'sm' },
    fieldGroup: { size: 'sm' },
  });
  expect(wrapper.get('[data-fields]').element.closest('.record-workspace-data')).not.toBeNull();
  expect(wrapper.get('[data-panel]').element.parentElement).toBe(
    wrapper.get('.record-workspace-body--right').element,
  );
  wrapper.unmount();
});
it('orders completion and dates on the left and the draft commands before the favorite', () => {
  const wrapper = mount(RecordCardHeader, {
    props: { showMode: false, menu: [{ label: 'Delete' }], closable: false },
    slots: {
      leading: '<button>Complete</button><button>Dates</button>',
      priority: '<button>Priority</button>',
      default: '<button>Action</button>',
      commit: '<button>Cancel</button><button>Save</button>',
      favorite: '<button>Favorite</button>',
    },
  });
  expect(
    wrapper
      .get('.record-workspace-header__leading')
      .findAll('button')
      .map((b) => b.text()),
  ).toEqual(['Complete', 'Dates']);
  expect(
    wrapper
      .get('.record-workspace-header__record-actions')
      .findAll('button')
      .map((b) => b.attributes('aria-label') ?? b.text()),
  ).toEqual(['Priority', 'Action', 'Cancel', 'Save', 'Favorite', 'Настройки карточки']);
  expect(wrapper.find('[data-menu]').exists()).toBe(true);
  wrapper.unmount();
});
it('places custom record controls before close and retains shared navigation', async () => {
  const wrapper = mount(RecordCardHeader, {
    props: { back: true },
    slots: {
      tools: '<button data-tools>Layout</button>',
      default: '<button data-action>Reset password</button>',
    },
  });
  const controls = wrapper.get('.record-workspace-header__record-actions').findAll('button');
  expect(controls.map((button) => button.attributes('aria-label') ?? button.text())).toEqual([
    'Reset password',
    'Закрыть карточку',
  ]);
  expect(wrapper.get('[data-tools]').element.nextElementSibling).toBe(
    wrapper.get('.record-workspace-header__record-actions').element,
  );
  await wrapper.get('button[aria-label="Полная карточка"]').trigger('click');
  expect(wrapper.emitted('mode')).toEqual([[true]]);
  await wrapper.setProps({ expanded: true });
  await wrapper.get('button[aria-label="Сокращённая карточка"]').trigger('click');
  expect(wrapper.emitted('mode')).toEqual([[true], [false]]);
  await wrapper.get('button[aria-label="Назад к предыдущей карточке"]').trigger('click');
  await wrapper.get('button[aria-label="Закрыть карточку"]').trigger('click');
  expect(wrapper.emitted('back')).toHaveLength(1);
  expect(wrapper.emitted('close')).toHaveLength(1);
  await wrapper.setProps({ showMode: false, closable: false, back: false });
  expect(wrapper.findAll('button').map((button) => button.text())).toEqual([
    'Layout',
    'Reset password',
  ]);
  wrapper.unmount();
});
