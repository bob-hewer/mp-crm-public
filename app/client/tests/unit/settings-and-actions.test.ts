// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import '../fixtures/tabler-icons';
import { defineComponent, h, ref } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import SettingsShell from '@core/shell/SettingsShell.vue';
import SettingsNavigation from '@core/shell/SettingsNavigation.vue';
import RecordActionBar from '@core/records/views/RecordActionBar.vue';
import WorkflowActionSettings from '../../src/platform/automations/views/WorkflowActionSettings.vue';
import { menuPort } from '@core/runtime/ports';
import { recordActionsPort, type RecordAction } from '@core/records/action-port';
const state = vi.hoisted(() => ({ grants: ['settings.read'], actions: [] as RecordAction[] }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    administrator: ref(false),
    administrativeAccess: (capability?: string) => state.grants.includes(`${capability}.read`),
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<i />' } }));
vi.mock('@core/ui/AppearancePicker.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@core/records/use-record-action-catalogue', () => ({
  useRecordActionCatalogue: () => ({
    data: ref({ items: state.actions }),
    error: ref(),
    refetch: vi.fn(),
  }),
}));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({
  default: { template: '<div data-group><slot /></div>' },
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: {
    props: ['items'],
    template:
      '<div data-overflow><slot /><button v-for="item in items.flat()" :key="item.label" :disabled="item.disabled" @click="item.onSelect()">{{ item.label }}<small>{{ item.description }}</small></button></div>',
  },
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: defineComponent({
    props: ['variant', 'disabled'],
    setup(props, { slots, attrs }) {
      return () =>
        h(
          'button',
          { ...attrs, disabled: props.disabled, 'data-variant': props.variant },
          slots.default?.(),
        );
    },
  }),
}));
describe('shared settings navigation and existing action execution', () => {
  it('collects selection actions and built-in operations in one menu with the selected record context', async () => {
    state.actions = [
      {
        workflowId: 'bulk-workflow',
        versionId: 'v1',
        key: 'bulk',
        label: 'Approve selected',
        icon: 'check',
        color: 'primary',
        target: 'selection',
        scope: 'selection',
        position: 0,
      },
    ];
    const invoke = vi.fn().mockResolvedValue({ runId: 'run', status: 'queued' });
    const remove = vi.fn();
    const wrapper = mount(RecordActionBar, {
      props: {
        objectKey: 'Item',
        surface: 'selection',
        recordIds: ['r1', 'r2'],
        menuLabel: 'Массовые действия',
        extraItems: [{ label: 'Delete selected', onSelect: remove }],
      },
      global: { provide: { [recordActionsPort as symbol]: { invoke } } },
    });
    expect(wrapper.find('.record-action-bar__cluster').exists()).toBe(false);
    expect(wrapper.findAll('[data-overflow]')).toHaveLength(1);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Approve selected')!
      .trigger('click');
    await flushPromises();
    expect(invoke.mock.calls[0]?.slice(0, 4)).toEqual([
      'bulk-workflow',
      'Item',
      ['r1', 'r2'],
      'selection',
    ]);
    await wrapper
      .findAll('button')
      .find((button) => button.text() === 'Delete selected')!
      .trigger('click');
    expect(remove).toHaveBeenCalledOnce();
    const records = Array.from({ length: 500 }, (_, index) => String(index));
    await wrapper.setProps({ recordIds: records });
    const workflowButton = wrapper
      .findAll('button')
      .find((button) => button.text() === 'Approve selected')!;
    await workflowButton.trigger('click');
    await flushPromises();
    expect(invoke.mock.calls[1]?.[2]).toEqual(records);
    await wrapper.setProps({ recordIds: [...records, 'extra'] });
    expect(workflowButton.attributes('disabled')).toBeDefined();
    expect(workflowButton.text()).toContain('Выберите не более 500 записей');
    await workflowButton.trigger('click');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(
      wrapper
        .findAll('button')
        .find((button) => button.text() === 'Delete selected')
        ?.attributes('disabled'),
    ).toBeUndefined();
    await wrapper.setProps({ customActions: false });
    expect(wrapper.text()).not.toContain('Approve selected');
    expect(wrapper.text()).toContain('Delete selected');
    wrapper.unmount();
  });
  it('shows personal and permitted administrative sections in one list, preserving destination URLs', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: ['settings-general', 'profile', 'preferences', 'entity-manager', 'roles'].map(
        (name) => ({
          name,
          path: `/${name}`,
          component: { template: '<div />' },
        }),
      ),
    });
    await router.push('/profile');
    const wrapper = mount(SettingsNavigation, {
      global: {
        plugins: [router],
        provide: {
          [menuPort as symbol]: [
            { to: { name: 'entity-manager' }, labelKey: 'objects', icon: 'settings', admin: true },
            { to: { name: 'roles' }, labelKey: 'roles', icon: 'shield', admin: true },
          ],
        },
      },
    });
    expect(wrapper.findAll('a').map((item) => item.text())).toEqual([
      'generalSettings',
      'profile',
      'preferences',
      'objects',
    ]);
    expect(wrapper.get('a[href="/entity-manager"]').text()).toBe('objects');
    expect(wrapper.findAll('nav')).toHaveLength(1);
    wrapper.unmount();
  });
  it('chooses the compact layout for personal settings without a second navigation column', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/', name: 'settings-general', component: { template: '<div />' } },
        { path: '/users', name: 'users', component: { template: '<div />' } },
      ],
    });
    await router.push('/');
    const wrapper = mount(SettingsShell, {
      global: { plugins: [router] },
      slots: { default: '<section>Settings content</section>' },
    });
    expect(wrapper.find('nav').exists()).toBe(false);
    expect(wrapper.get('#settings-content').text()).toBe('Settings content');
    expect(wrapper.classes()).toContain('settings-shell--compact');
    await router.push('/users');
    expect(wrapper.classes()).not.toContain('settings-shell--compact');
    wrapper.unmount();
  });
  it('keeps action context, target guards and retry keys while changing cosmetics and grouping', async () => {
    const base: RecordAction = {
      workflowId: 'w1',
      versionId: 'v1',
      key: 'one',
      label: 'One',
      icon: 'bolt',
      color: '#000000',
      target: 'record',
      position: -10,
      variant: 'solid',
    };
    state.actions = [
      base,
      {
        ...base,
        workflowId: 'w2',
        key: 'two',
        label: 'Two',
        target: 'record',
        position: 10,
        variant: 'soft',
      },
    ];
    const invoke = vi.fn().mockRejectedValue(new Error('Lost response'));
    const wrapper = mount(RecordActionBar, {
      props: { objectKey: 'Item', surface: 'record', recordIds: ['r1'] },
      slots: { default: '<button>Standard navigation</button>' },
      global: { provide: { [recordActionsPort as symbol]: { invoke } } },
    });
    const one = wrapper.get('button[aria-label="One"]');
    expect(one.attributes('data-variant')).toBe('solid');
    expect(one.attributes('style')).toContain('color: #ffffff');
    expect(one.attributes('style')).toContain('--primary: #000000');
    expect(one.element.parentElement?.hasAttribute('data-group')).toBe(true);
    expect(one.element.parentElement?.querySelector('button:not([aria-label])')?.textContent).toBe(
      'Standard navigation',
    );
    await one.trigger('click');
    await flushPromises();
    await one.trigger('click');
    await flushPromises();
    expect(invoke.mock.calls[0]).toEqual(invoke.mock.calls[1]);
    expect(invoke.mock.calls[0]?.slice(0, 4)).toEqual(['w1', 'Item', ['r1'], 'record']);
    await wrapper.setProps({ recordIds: [] });
    expect(one.attributes('disabled')).toBeDefined();
    expect(
      wrapper
        .findAll('button')
        .find((item) => item.text() === 'Standard navigation')
        ?.exists(),
    ).toBe(true);
    wrapper.unmount();
  });
  it('shows one action and an overflow menu only when the actual available width is insufficient', async () => {
    let resize: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const base: RecordAction = {
      workflowId: 'w1',
      versionId: 'v1',
      key: 'one',
      label: 'One',
      icon: 'bolt',
      color: 'primary',
      target: 'record',
      scope: 'record',
      position: 0,
    };
    state.actions = [
      base,
      { ...base, workflowId: 'w2', key: 'two', label: 'Two', position: 10, iconOnly: true },
      {
        ...base,
        workflowId: 'bulk',
        key: 'bulk',
        label: 'Bulk only',
        target: 'selection',
        scope: 'selection',
      },
    ];
    const invoke = vi.fn().mockResolvedValue({ runId: 'run', status: 'queued' });
    const wrapper = mount(RecordActionBar, {
      props: { objectKey: 'Item', surface: 'compact', recordIds: ['r1'] },
      global: { provide: { [recordActionsPort as symbol]: { invoke } } },
    });
    expect(wrapper.get('button[aria-label="Two"]').text()).toBe('');
    expect(wrapper.find('button[aria-label="Bulk only"]').exists()).toBe(false);
    Object.defineProperty(wrapper.element, 'clientWidth', { configurable: true, value: 100 });
    Object.defineProperty(wrapper.get('.record-action-bar__measure').element, 'scrollWidth', {
      configurable: true,
      value: 250,
    });
    resize?.();
    await flushPromises();
    expect(wrapper.find('button[aria-label="One"]').exists()).toBe(true);
    expect(wrapper.find('button[aria-label="Two"]').exists()).toBe(false);
    await wrapper.get('[data-overflow] button:last-child').trigger('click');
    await flushPromises();
    expect(invoke.mock.calls[0]?.slice(0, 4)).toEqual(['w2', 'Item', ['r1'], 'record']);
    // A shrink-to-content card slot supplies capacity separately from the current collapsed width.
    await wrapper.setProps({ availableWidth: 400 });
    await flushPromises();
    expect(wrapper.element.clientWidth).toBe(100);
    expect(wrapper.find('[data-overflow]').exists()).toBe(false);
    expect(wrapper.find('button[aria-label="Two"]').exists()).toBe(true);
    await wrapper.setProps({ availableWidth: 100 });
    await flushPromises();
    expect(wrapper.find('[data-overflow]').exists()).toBe(true);
    Object.defineProperty(wrapper.element, 'clientWidth', { configurable: true, value: 400 });
    await wrapper.setProps({ availableWidth: undefined });
    resize?.();
    await flushPromises();
    expect(wrapper.find('[data-overflow]').exists()).toBe(false);
    expect(wrapper.find('button[aria-label="Two"]').exists()).toBe(true);
    wrapper.unmount();
    vi.unstubAllGlobals();
  });
  it('remeasures changing service controls at a fixed available width', async () => {
    const observed = new Set<Element>();
    let resized!: () => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback;
        }
        observe(element: Element) {
          observed.add(element);
        }
        disconnect() {
          observed.clear();
        }
      },
    );
    const base: RecordAction = {
      workflowId: 'w1',
      versionId: 'v1',
      key: 'one',
      label: 'One',
      icon: 'bolt',
      color: 'primary',
      target: 'record',
      scope: 'record',
      position: 0,
    };
    state.actions = [base, { ...base, workflowId: 'w2', key: 'two', label: 'Two', position: 10 }];
    const editing = ref(false);
    const wrapper = mount(RecordActionBar, {
      props: { objectKey: 'Item', surface: 'record', recordIds: ['r1'] },
      slots: {
        default: () =>
          editing.value ? [h('button', 'Cancel'), h('button', 'Save')] : h('button', 'Edit'),
      },
    });
    const standard = wrapper.get('.record-action-bar__cluster button:not([aria-label])').element;
    Object.defineProperty(wrapper.element, 'clientWidth', { configurable: true, value: 200 });
    Object.defineProperty(wrapper.get('.record-action-bar__measure').element, 'scrollWidth', {
      configurable: true,
      value: 120,
    });
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.textContent === 'Edit'
        ? 32
        : ['Cancel', 'Save'].includes(this.textContent ?? '')
          ? 48
          : 0;
    });
    expect(observed.has(standard)).toBe(true);
    resized();
    await flushPromises();
    expect(wrapper.find('[data-overflow]').exists()).toBe(false);
    editing.value = true;
    await flushPromises();
    resized();
    await flushPromises();
    expect(wrapper.element.clientWidth).toBe(200);
    expect(wrapper.find('[data-overflow]').exists()).toBe(true);
    expect(wrapper.get('.record-action-bar__cluster').text()).toContain('CancelSave');
    expect(wrapper.find('button[aria-label="One"]').exists()).toBe(true);
    expect(wrapper.find('button[aria-label="Two"]').exists()).toBe(false);
    editing.value = false;
    await flushPromises();
    resized();
    await flushPromises();
    expect(wrapper.find('[data-overflow]').exists()).toBe(false);
    wrapper.unmount();
    vi.unstubAllGlobals();
  });
  it.each([1, 2])(
    'caps the first long label while preserving service controls with %s actions',
    async (count) => {
      let resized!: () => void;
      vi.stubGlobal(
        'ResizeObserver',
        class {
          constructor(callback: () => void) {
            resized = callback;
          }
          observe() {}
          disconnect() {}
        },
      );
      const label = 'Long action label '.repeat(7);
      const first: RecordAction = {
        workflowId: 'first',
        versionId: 'v1',
        key: 'first',
        label,
        icon: 'bolt',
        color: 'primary',
        target: 'record',
        scope: 'record',
        position: -10,
      };
      state.actions = [
        first,
        ...(count === 2
          ? [{ ...first, workflowId: 'second', key: 'second', label: 'Second', position: 10 }]
          : []),
      ];
      const wrapper = mount(RecordActionBar, {
        props: { objectKey: 'Item', surface: 'record', recordIds: ['r1'] },
        slots: { default: '<button>Save</button>' },
      });
      Object.defineProperty(wrapper.element, 'clientWidth', { configurable: true, value: 100 });
      Object.defineProperty(wrapper.get('.record-action-bar__measure').element, 'scrollWidth', {
        configurable: true,
        value: 700,
      });
      Object.defineProperty(
        wrapper.get('.record-action-bar__cluster button:not([aria-label])').element,
        'offsetWidth',
        {
          configurable: true,
          value: 32,
        },
      );
      resized();
      await flushPromises();
      const button = wrapper.get(`button[aria-label="${label}"]`);
      expect(button.attributes('title')).toBe(label);
      expect(button.classes()).toContain('record-action-bar__action');
      expect(button.get('span').classes()).toEqual(expect.arrayContaining(['min-w-0', 'truncate']));
      expect(wrapper.get('.record-action-bar__cluster').text()).toContain('Save');
      expect(wrapper.find('.record-action-bar__overflow-button').exists()).toBe(count === 2);
      expect(wrapper.find('button[aria-label="Second"]').exists()).toBe(false);
      wrapper.unmount();
      vi.unstubAllGlobals();
    },
  );
  it('edits one semantic scope and removes legacy placement checkboxes from the saved definition', async () => {
    const wrapper = mount(WorkflowActionSettings, {
      props: {
        objects: [],
        trigger: {
          kind: 'action',
          object_key: 'Item',
          config: {
            action: {
              key: 'approve',
              label: 'Approve',
              object_key: 'Item',
              target: 'entity',
              placements: [{ surface: 'list', position: -10 }],
              grouped: false,
            },
          },
        },
      },
    });
    const scope = wrapper
      .findAllComponents(USelect)
      .find((select) => JSON.stringify(select.props()).includes('"selection"'))!;
    const scopeProps = scope.props() as { modelValue: string; items: { value: string }[] };
    expect(scopeProps.modelValue).toBe('object');
    expect(scopeProps.items.map((item) => item.value)).toEqual(['object', 'record', 'selection']);
    scope.vm.$emit('update:modelValue', 'record');
    await flushPromises();
    const change = wrapper.emitted('change')?.[0]?.[0];
    const action = change?.config['action'];

    expect(action).toMatchObject({ scope: 'record', position: -10 });
    expect(action).not.toHaveProperty('target');
    expect(action).not.toHaveProperty('placements');
    expect(action).not.toHaveProperty('grouped');
    expect(wrapper.text()).not.toContain('Объединять с соседними кнопками');
    wrapper.unmount();
  });
});
