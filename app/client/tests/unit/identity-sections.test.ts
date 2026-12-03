// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { createRouter, createMemoryHistory } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import IdentityEditor from '@platform/identity/views/IdentityEditor.vue';
import RolePolicyEditor from '@platform/identity/views/RolePolicyEditor.vue';
import BindingsEditor from '@platform/identity/views/BindingsEditor.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import { identityPort } from '@platform/identity/ports';
import { fieldsPort, recordsPort, sessionPort } from '@core/runtime/ports';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import type { BindingAddress } from '@platform/identity/application/access-api';
import { field, object, runtime } from './fixtures';

vi.mock('@platform/identity/views/PasswordDialog.vue', () => ({
  default: { template: '<div />' },
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@platform/identity/application/use-identity-invalidation', () => ({
  useIdentityInvalidation: () => async () => {},
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="footer" /></div>',
  },
}));
vi.mock('@core/ui/PermissionScope.vue', () => ({
  default: {
    props: ['modelValue', 'items', 'readonly', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<select data-scope :disabled="readonly || disabled" :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="item in items" :value="item.value">{{ item.label }}</option></select>',
  },
}));

const input = defineComponent({
  props: ['input', 'disabled'],
  emits: ['change'],
  setup(props, { emit }) {
    return () =>
      h('input', {
        value: props.input,
        disabled: props.disabled,
        onInput: (event: Event) => emit('change', (event.target as HTMLInputElement).value),
      });
  },
});
const read = defineComponent({
  props: ['value'],
  setup: (props) => () => h('span', String(props.value ?? '')),
});
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));

async function setup(kind: 'roles' | 'groups' = 'roles', system = false) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:page', component: { template: '<div />' } }],
  });
  await router.push('/role');
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const record: RecordEnvelope = {
    objectKey: kind === 'roles' ? 'Role' : 'Group',
    id: kind === 'roles' ? 'role' : 'group',
    version: 1,
    values: { name: 'Original', disabled: false, ...(system ? { systemKey: 'admin' } : {}) },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  };
  let persisted = record;
  const update = vi.fn(
    async (_kind: string, _id: string, version: number, values: RecordValues) => {
      persisted = {
        ...persisted,
        version: version + 1,
        values: { ...persisted.values, ...values },
      };
      return persisted;
    },
  );
  const setDisabled = vi.fn(
    async (_kind: string, _id: string, version: number, disabled: boolean) => {
      persisted = { ...persisted, version: version + 1, values: { ...persisted.values, disabled } };
      return persisted;
    },
  );
  const savePolicy = vi.fn().mockResolvedValue({ changed: true, policyRevision: 2 });
  const binding = vi.fn(async (address: BindingAddress) => ({
    kind: address.kind,
    sourceId: address.id,
    targetIds: [],
    policyRevision: 1,
  }));
  const bind = vi.fn().mockResolvedValue({ changed: true, policyRevision: 2 });
  const wrapper = mount(IdentityEditor, {
    attachTo: document.body,
    props: {
      kind,
      metadata: {
        ...object([field('name', 'short_text', { required: true }), field('systemKey')]),
        key: record.objectKey,
      },
      record,
    },
    global: {
      plugins: [createPinia(), router, [VueQueryPlugin, { queryClient: cache }]],
      stubs: { UIcon: true },
      provide: {
        [fieldsPort as symbol]: {
          resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(descriptor),
            edit: input,
            read,
          }),
        },
        [recordsPort as symbol]: { creationTitleNumber: async () => ({ number: 1 }) },
        [sessionPort as symbol]: {
          coordinator: {
            current: () => undefined,
            isLogoutPending: () => false,
            sessionBoundaryRevision: () => 0,
          },
          api: { session: async () => ({ authenticated: false }) },
        },
        [identityPort as symbol]: {
          identity: {
            update,
            setDisabled,
            list: async () => [{ ...record, id: 'candidate', values: { name: 'Candidate' } }],
          },
          access: {
            catalogue: async () => ({
              capabilities: [{ key: 'settings', label: 'CRM settings', actions: ['read'] }],
              objects: [],
            }),
            policy: async () => ({ policyRevision: 1, permissions: [] }),
            savePolicy,
            binding,
            bind,
          },
        },
      },
    },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  const button = (text: string) => wrapper.findAll('button').find((item) => item.text() === text)!;
  const section = (name: string) => wrapper.get(`[data-card-section="identity-${name}"]`);
  const name = () => wrapper.get<HTMLInputElement>('[data-field-key="name"] input');
  const dirty = () => wrapper.emitted<[boolean]>('dirty')?.at(-1)?.[0];
  async function editPolicy() {
    (section('permissions').element as HTMLButtonElement).click();
    await expect.poll(() => button('edit')?.exists()).toBe(true);
    button('edit').element.click();
    await expect.poll(() => wrapper.find('select[data-scope]').exists()).toBe(true);
    const select = wrapper.get<HTMLSelectElement>('select[data-scope]').element;
    await expect.poll(() => select.disabled).toBe(false);
    select.value = 'all';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await expect.poll(dirty).toBe(true);
  }
  await flushPromises();
  return {
    wrapper,
    button,
    section,
    name,
    dirty,
    editPolicy,
    update,
    setDisabled,
    savePolicy,
    bind,
    binding,
    router,
  };
}

it('keeps Details visible and preserves both drafts when Permissions collapses and reopens', async () => {
  const { wrapper, section, name, editPolicy, dirty } = await setup();
  expect(section('permissions').attributes('aria-expanded')).toBe('false');
  expect(wrapper.findComponent(RolePolicyEditor).exists()).toBe(false);
  await name().setValue('Draft name');
  const formElement = wrapper.getComponent(RecordForm).element;
  await editPolicy();
  const policyElement = wrapper.getComponent(RolePolicyEditor).element;
  expect(wrapper.getComponent(RecordForm).isVisible()).toBe(true);
  await section('permissions').trigger('click');
  expect(wrapper.getComponent(RolePolicyEditor).isVisible()).toBe(false);
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  expect(name().element.value).toBe('Draft name');
  await section('permissions').trigger('click');
  expect(wrapper.getComponent(RolePolicyEditor).element).toBe(policyElement);
  expect(wrapper.getComponent(RecordForm).element).toBe(formElement);
  expect(wrapper.get<HTMLSelectElement>('select[data-scope]').element.value).toBe('all');
  await wrapper
    .getComponent(RolePolicyEditor)
    .findAll('button')
    .find((item) => item.text() === 'cancel')!
    .trigger('click');
  expect(dirty()).toBe(true);
  expect(name().element.value).toBe('Draft name');
});

it('keeps pending work after either save fails and leaves only after all remaining work succeeds', async () => {
  const { wrapper, button, name, editPolicy, dirty, update, savePolicy, router } = await setup();
  await name().setValue('Draft name');
  await editPolicy();
  savePolicy.mockRejectedValueOnce(new Error('Policy conflict'));
  const first = wrapper.vm.requestLeave();
  await flushPromises();
  await button('Да').trigger('click');
  await flushPromises();
  expect(await first).toBe(false);
  expect(update).not.toHaveBeenCalled();
  expect(name().element.value).toBe('Draft name');
  expect(wrapper.get<HTMLSelectElement>('select[data-scope]').element.value).toBe('all');
  expect(dirty()).toBe(true);
  update.mockRejectedValueOnce(new Error('Record conflict'));
  const second = wrapper.vm.requestLeave();
  await flushPromises();
  await button('Да').trigger('click');
  await flushPromises();
  expect(await second).toBe(false);
  expect(savePolicy).toHaveBeenCalledTimes(2);
  expect(name().element.value).toBe('Draft name');
  expect(dirty()).toBe(true);
  expect(wrapper.emitted('saved')).toBeUndefined();
  const navigation = router.push('/other');
  await flushPromises();
  await button('Да').trigger('click');
  await navigation;
  await flushPromises();
  expect(router.currentRoute.value.path).toBe('/other');
  expect(savePolicy).toHaveBeenCalledTimes(2);
  expect(update).toHaveBeenLastCalledWith('roles', 'role', 1, { name: 'Draft name' }, 'en');
  expect(wrapper.getComponent(RecordForm).props('record')).toMatchObject({ version: 2 });
  expect(wrapper.getComponent(RecordForm).vm.collect()).toEqual({});
  expect(dirty()).toBe(false);
  expect(wrapper.emitted('saved')).toBeUndefined();
});

it('validates Details before mutating Permissions and emits completion only after both explicit saves finish', async () => {
  const { wrapper, name, editPolicy, update, savePolicy } = await setup();
  await editPolicy();
  const enterName = (value: string) => {
    const input = name().element;
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const submit = () =>
    wrapper
      .get('form')
      .element.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  enterName('');
  submit();
  await flushPromises();
  expect(update).not.toHaveBeenCalled();
  expect(savePolicy).not.toHaveBeenCalled();
  enterName('Saved name');
  let resolvePolicy!: (value: { changed: boolean; policyRevision: number }) => void;
  let resolveUpdate!: (value: RecordEnvelope) => void;
  savePolicy.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolvePolicy = resolve;
      }),
  );
  update.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveUpdate = resolve;
      }),
  );
  submit();
  await vi.waitFor(() => expect(savePolicy).toHaveBeenCalledTimes(1));
  expect(wrapper.emitted('saved')).toBeUndefined();
  expect(update).not.toHaveBeenCalled();
  resolvePolicy({ changed: true, policyRevision: 2 });
  await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  const permissions = wrapper.getComponent(RolePolicyEditor).element.closest('[role="region"]')!;
  expect(permissions.hasAttribute('inert')).toBe(true);
  expect(name().element.disabled).toBe(true);
  expect(wrapper.emitted('saved')).toBeUndefined();
  resolveUpdate({
    ...wrapper.props('record')!,
    version: 2,
    values: { name: 'Saved name', disabled: false },
  });
  await vi.waitFor(() => {
    expect(permissions.hasAttribute('inert')).toBe(false);
    expect(wrapper.emitted<[RecordEnvelope]>('saved')).toEqual([
      [
        expect.objectContaining({
          version: 2,
          values: expect.objectContaining({ name: 'Saved name' }),
        }),
      ],
    ]);
  });
});

it('guards enable/disable with both draft owners and uses the committed record version after saving', async () => {
  const { wrapper, button, name, editPolicy, setDisabled, savePolicy, update } = await setup();
  await name().setValue('Draft name');
  await editPolicy();
  await button('disable').trigger('click');
  expect(setDisabled).not.toHaveBeenCalled();
  await button('Отмена').trigger('click');
  expect(name().element.value).toBe('Draft name');
  expect(wrapper.get<HTMLSelectElement>('select[data-scope]').element.value).toBe('all');
  await button('disable').trigger('click');
  await button('Да').trigger('click');
  await flushPromises();
  expect(savePolicy).toHaveBeenCalledTimes(1);
  expect(update).toHaveBeenCalledTimes(1);
  expect(setDisabled).toHaveBeenCalledWith('roles', 'role', 2, true);
  expect(wrapper.emitted('saved')).toHaveLength(1);
});

it('discards both Role drafts before toggling and keeps the still-mounted editor clean', async () => {
  const { wrapper, button, name, editPolicy, dirty, setDisabled, savePolicy, update } =
    await setup();
  await name().setValue('Discarded name');
  await editPolicy();
  await button('disable').trigger('click');
  await button('Нет').trigger('click');
  await flushPromises();
  expect(update).not.toHaveBeenCalled();
  expect(savePolicy).not.toHaveBeenCalled();
  expect(setDisabled).toHaveBeenCalledWith('roles', 'role', 1, true);
  expect(name().element.value).toBe('Original');
  expect(wrapper.get<HTMLSelectElement>('select[data-scope]').element.value).toBe('denied');
  expect(dirty()).toBe(false);
  expect(await wrapper.vm.requestLeave()).toBe(true);
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
});

it('opens Group member and role bindings without replacing or discarding its Details draft', async () => {
  const { wrapper, section, name, bind, binding } = await setup('groups');
  expect(section('bindings').attributes('aria-expanded')).toBe('false');
  expect(wrapper.findComponent(BindingsEditor).exists()).toBe(false);
  expect(binding).not.toHaveBeenCalled();
  await name().setValue('Group draft');
  await section('bindings').trigger('click');
  await flushPromises();
  const bindings = wrapper.findAllComponents(BindingsEditor);
  expect(bindings.map((item) => item.props('address'))).toEqual([
    { kind: 'groups', id: 'group', relation: 'members' },
    { kind: 'groups', id: 'group', relation: 'roles' },
  ]);
  expect(bindings.every((item) => item.isVisible())).toBe(true);
  expect(wrapper.getComponent(RecordForm).isVisible()).toBe(true);
  await expect.poll(() => bindings[0]!.findComponent(OptionPillMenu).exists()).toBe(true);
  bindings[0]!.getComponent(OptionPillMenu).vm.$emit('change', ['candidate']);
  await expect
    .poll(() => bind.mock.calls)
    .toContainEqual([{ kind: 'groups', id: 'group', relation: 'members' }, 'candidate', 1, true]);
  const region = wrapper.get<HTMLElement>(
    `[id="${section('bindings').attributes('aria-controls')}"]`,
  );
  await section('bindings').trigger('click');
  expect(section('bindings').attributes('aria-expanded')).toBe('false');
  expect(region.element.style.display).toBe('none');
  expect(wrapper.findAllComponents(BindingsEditor)).toHaveLength(2);
  expect(name().element.value).toBe('Group draft');
});

it('keeps system Role details and permissions read-only', async () => {
  const { wrapper, section, update, savePolicy } = await setup('roles', true);
  const descriptor = wrapper.getComponent(RecordForm).props('descriptor');
  expect(descriptor.fields.every((item) => !item.writable && !item.uiEditable)).toBe(true);
  expect(descriptor.fields.some((item) => item.key === 'systemKey')).toBe(false);
  expect(wrapper.findAll('button').some((item) => ['save', 'disable'].includes(item.text()))).toBe(
    false,
  );
  await section('permissions').trigger('click');
  await flushPromises();
  const policy = wrapper.getComponent(RolePolicyEditor);
  expect(policy.props('readonly')).toBe(true);
  expect(policy.findAll('button').some((item) => item.text() === 'edit')).toBe(false);
  expect(await policy.vm.save()).toBe(false);
  expect(update).not.toHaveBeenCalled();
  expect(savePolicy).not.toHaveBeenCalled();
});
