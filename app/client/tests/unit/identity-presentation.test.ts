// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { h, nextTick, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import IdentityPage from '@platform/identity/views/IdentityPage.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { userCardLayout } from '@platform/identity/application/user-card-layout';
import { identityListLayout } from '@platform/identity/application/identity-list-layout';
import { layoutFields, layoutSchema } from '@core/layouts/contracts';
import { identityPort } from '@platform/identity/ports';
import { field, object } from './fixtures';

const source = {
  ...object([
    field('displayName'),
    field('username'),
    field('email'),
    field('recordImage', 'image'),
    field('blockedAt', 'datetime'),
    field('isSystemAdministrator', 'boolean'),
    field('credentialVersion', 'integer', { required: true }),
  ]),
  key: 'User',
  titleField: 'displayName',
};
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key, field: (_object: string, key: string) => key }),
}));
vi.mock('@core/records/use-record-queries', () => ({
  useObject: () => ({ data: ref(source), error: ref(), refetch: vi.fn() }),
}));
vi.mock('@core/ui/PageHeader.vue', () => ({ default: { template: '<header><slot /></header>' } }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@platform/identity/views/CreateUserDialog.vue', () => ({
  default: { template: '<div />' },
}));
vi.mock('@platform/identity/views/UserStatusField.vue', () => ({
  default: { template: '<span />' },
}));
const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

it('places the user panel beside the list and makes the list inert in full mode', async () => {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/users', component: { template: '<div />' } }],
  });
  await router.push('/users?record=selected');
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const record = { id: 'selected', objectKey: 'User', values: {}, version: 1 };
  const wrapper = mount(IdentityPage, {
    props: { kind: 'users' },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [identityPort as symbol]: {
          identity: { list: async () => [record], get: async () => record },
        },
      },
      stubs: {
        RecordTable: {
          name: 'RecordTable',
          props: ['metadata', 'layout', 'columnLabels', 'flush'],
          template: '<div data-table />',
        },
        RecordViewToolbar: {
          name: 'RecordViewToolbar',
          props: ['filterable', 'recordActions', 'canCreate'],
          template: '<div data-toolbar />',
        },
        RecordPanelStack: {
          name: 'RecordPanelStack',
          props: ['full'],
          emits: ['mode', 'close'],
          template: '<aside class="docked-record-pane" />',
        },
        IdentityEditor: true,
        UModal: true,
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  const pane = wrapper.get('.docked-record-pane');
  expect(pane.element.parentElement).toBe(wrapper.get('.records-split').element);
  expect(wrapper.get('[data-table]').element.closest('.records-split__list')).not.toBeNull();
  const table = wrapper.findComponent({ name: 'RecordTable' });
  expect(table.props('flush')).not.toBe(true);
  expect(table.props('columnLabels')).toMatchObject({ blockedAt: 'Статус' });
  expect(wrapper.getComponent({ name: 'RecordViewToolbar' }).props('recordActions')).toBe(false);
  wrapper.findComponent({ name: 'RecordPanelStack' }).vm.$emit('mode', true);
  await nextTick();
  expect(wrapper.get('.records-split').classes()).toContain('records-split--full');
  expect(wrapper.get('.records-split__list').attributes('inert')).toBeDefined();
});

it.each(['compact', 'full', 'mobile'] as const)(
  'opens access and ordinary field sections independently in %s mode',
  async (presentation) => {
    const metadata = {
      ...source,
      fields: [
        ...source.fields.filter((field) => field.key !== 'credentialVersion'),
        field('description'),
      ],
    };
    const layout = userCardLayout(metadata, true);
    expect(layout.main?.children?.map((widget) => widget.field)).toEqual([
      'username',
      'email',
      'isSystemAdministrator',
      '$createdAt',
      'blockedAt',
    ]);
    const wrapper = mount(LayoutRenderer, {
      attachTo: document.body,
      props: {
        layout,
        fields: metadata.fields.filter(
          (field) => !['displayName', 'recordImage'].includes(field.key),
        ),
        objectKey: 'User',
        presentation,
      },
      global: { stubs: { WidgetSurface: { template: '<div><slot :expanded="false" /></div>' } } },
      slots: {
        'section-user-access': () => h('section', { 'data-access': '' }, 'Reset and memberships'),
        default: ({ field }: { field: { key: string } }) =>
          h('output', { 'data-field': field.key }, field.key),
      },
    });
    cleanups.push(() => wrapper.unmount());
    await nextTick();
    expect(wrapper.find('[role="tab"]').exists()).toBe(false);
    expect(wrapper.find('[data-access]').exists()).toBe(false);
    await wrapper.get('[data-card-section="user-access"]').trigger('click');
    expect(
      wrapper.get('[data-access]').element.closest('[role="region"]')?.getAttribute('aria-label'),
    ).toBe('Доступ');
    expect(wrapper.get('[data-access]').isVisible()).toBe(true);
    await wrapper.get('[data-card-section="user-details"]').trigger('click');
    await flushPromises();
    expect(wrapper.get('[data-access]').isVisible()).toBe(true);
    expect(wrapper.get('[data-field="description"]').isVisible()).toBe(true);
    await wrapper.get('[data-card-section="user-access"]').trigger('click');
    expect(wrapper.get('[data-access]').isVisible()).toBe(false);
    expect(wrapper.get('[data-field="description"]').isVisible()).toBe(true);
  },
);

it('excludes internal account and duplicate avatar columns from all administrative lists', () => {
  expect(layoutFields(identityListLayout('users', source))).toEqual([
    'username',
    'email',
    'blockedAt',
    'isSystemAdministrator',
    '$createdAt',
  ]);
  const group = {
    ...object([field('name'), field('description'), field('disabled'), field('systemKey')]),
    key: 'Group',
  };
  for (const kind of ['groups', 'roles'] as const)
    expect(layoutFields(identityListLayout(kind, group))).toEqual(['description', 'disabled']);
  expect(userCardLayout(source, true).tabs?.map((tab) => tab.title)).toEqual(['Доступ']);
});

it('keeps the current personal profile valid even without access controls or additional profile fields', async () => {
  const metadata = {
    ...source,
    fields: source.fields.filter((field) =>
      ['username', 'email', 'displayName'].includes(field.key),
    ),
  };
  const layout = userCardLayout(metadata);
  expect(layoutSchema.safeParse(layout).success).toBe(true);
  const wrapper = mount(LayoutRenderer, {
    props: {
      layout,
      fields: metadata.fields.filter((field) => field.key !== 'displayName'),
      objectKey: 'User',
    },
    global: { stubs: { WidgetSurface: { template: '<div><slot :expanded="false" /></div>' } } },
    slots: { default: ({ field }: { field: { key: string } }) => h('output', field.key) },
  });
  cleanups.push(() => wrapper.unmount());
  await nextTick();
  expect(wrapper.text()).toContain('username');
  expect(wrapper.text()).toContain('email');
  expect(wrapper.find('[role="tab"]').exists()).toBe(false);
});
