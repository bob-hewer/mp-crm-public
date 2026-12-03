// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { flushPromises, mount, shallowMount } from '@vue/test-utils';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import { object } from './fixtures';
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
it('keeps create in the common right-hand actions and hides unsupported filtering only when requested', async () => {
  const wrapper = shallowMount(RecordViewToolbar, {
    props: {
      metadata: object(),
      view: 'table',
      views: ['table'],
      search: '',
      filters: [],
      canCreate: true,
    },
    global: {
      stubs: {
        UButton: false,
        CreateButtonContainer: false,
        UFieldGroup: { template: '<div><slot /></div>' },
        RecordActionBar: { template: '<div><slot /></div>' },
      },
    },
  });
  expect(wrapper.find('smart-filter-bar-stub').exists()).toBe(true);
  const create = wrapper
    .get('.object-list-actions')
    .findAll('button')
    .find((button) => button.text() === 'create')!;
  await create.trigger('click');
  expect(wrapper.emitted('create')).toHaveLength(1);
  await wrapper.setProps({ filterable: false });
  expect(wrapper.find('smart-filter-bar-stub').exists()).toBe(false);
  expect(create.exists()).toBe(true);
  await wrapper.setProps({ recordActions: false, views: [] });
  expect(wrapper.find('.record-view-switcher').exists()).toBe(false);
  expect(wrapper.findComponent({ name: 'RecordActionBar' }).exists()).toBe(false);
  const administrativeCreate = wrapper
    .get('.object-list-actions')
    .findAll('button')
    .find((button) => button.text() === 'create')!;
  await administrativeCreate.trigger('click');
  expect(wrapper.emitted('create')).toHaveLength(2);
  wrapper.unmount();
});

it('anchors optional create menus to the common button and keeps their open state when no model is bound', async () => {
  const selected = vi.fn();
  const wrapper = mount(RecordViewToolbar, {
    attachTo: document.body,
    props: {
      metadata: object(),
      view: 'table',
      views: [],
      search: '',
      filters: [],
      canCreate: true,
      recordActions: false,
      createMenuItems: [{ label: 'Project', onSelect: selected }],
    },
    global: {
      stubs: {
        UInput: true,
        SmartFilterBar: true,
        UFieldGroup: { template: '<div><slot /></div>' },
      },
    },
  });
  try {
    const create = wrapper.get('.record-view-actions button');
    expect(create.attributes('aria-haspopup')).toBe('menu');
    await create.trigger('click');
    await flushPromises();
    expect(wrapper.emitted('create')).toHaveLength(1);
    const menu = document.body.querySelector('[role="menu"]');
    expect(menu?.getAttribute('aria-labelledby')).toBe(create.attributes('id'));
    const item = menu?.querySelector<HTMLElement>('[role="menuitem"]');
    expect(item?.textContent?.trim()).toBe('Project');
    item?.click();
    await flushPromises();
    expect(selected).toHaveBeenCalledOnce();
    expect(wrapper.emitted('createMenuClose')).toHaveLength(1);
  } finally {
    wrapper.unmount();
  }
});

it('shows selection actions together and clears the bar when selection ends', async () => {
  const wrapper = shallowMount(RecordViewToolbar, {
    props: { metadata: object(), view: 'table', search: '', filters: [], canDelete: true },
    global: {
      stubs: {
        UButton: false,
        UBadge: { template: '<span><slot /></span>' },
        RecordActionBar: { template: '<div><slot /></div>' },
      },
    },
  });
  const selector = '[role="group"][aria-label="Массовые действия"]';
  expect(wrapper.find(selector).exists()).toBe(false);
  await wrapper.setProps({ selectedIds: ['a', 'b'] });
  const bar = wrapper.get(selector);
  expect(bar.text()).toContain('selected: 2');
  await bar.get('[icon="i-tabler-trash"]').trigger('click');
  expect(wrapper.emitted('deleteSelection')).toHaveLength(1);
  await bar.get('[aria-label="clearSelection"]').trigger('click');
  expect(wrapper.emitted('clearSelection')).toHaveLength(1);
  expect(bar.find('[icon="i-tabler-user-share"]').exists()).toBe(false);
  await wrapper.setProps({ canEditSelection: true, canAssignSelection: true, selectionTotal: 125 });
  await bar.get('[icon="i-tabler-edit"]').trigger('click');
  await bar.get('[icon="i-tabler-user-share"]').trigger('click');
  await bar.get('[icon="i-tabler-checks"]').trigger('click');
  expect(wrapper.emitted('editSelection')).toHaveLength(1);
  expect(wrapper.emitted('assignSelection')).toHaveLength(1);
  expect(wrapper.emitted('selectAll')).toHaveLength(1);
  await wrapper.setProps({ canDelete: false });
  expect(bar.find('[icon="i-tabler-trash"]').exists()).toBe(false);
  await wrapper.setProps({ selectedIds: [] });
  expect(wrapper.find(selector).exists()).toBe(false);
  wrapper.unmount();
});
