// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import { userCreation } from '@platform/identity/application/user-creation';
import { IdentityApi } from '@platform/identity/application/identity-api';
import TextEditor from '@core/fields/views/TextEditor.vue';
import CreateUserDialog from '@platform/identity/views/CreateUserDialog.vue';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { identityPort } from '@platform/identity/ports';
import {
  fieldsPort,
  presentationsPort,
  filterBuilderViewPort,
  metadataPort,
  recordCreationViewPort,
  recordsPort,
  relationsPort,
} from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    entity: (key: string) => key,
    timeZone: ref('UTC'),
    locale: ref('en'),
    field: (_object: string, key: string) => key,
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ success: vi.fn(), error: vi.fn() }),
}));
vi.mock('@core/forms/RemoteFieldChange.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@core/forms/PreviewFieldValue.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@platform/identity/application/use-identity-invalidation', () => ({
  useIdentityInvalidation: () => vi.fn(),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button type="button"><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}));
vi.mock('@nuxt/ui/components/FormField.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({ default: { template: '<select />' } }));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    emits: ['update:open'],
    template:
      '<div v-if="open" role="dialog"><button data-close @click="$emit(\'update:open\', false)">Close</button><slot name="body"/><slot name="footer"/></div>',
  },
}));
vi.mock('@nuxt/ui/components/Badge.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@nuxt/ui/components/Tooltip.vue', () => ({
  default: { template: '<span><slot /></span>' },
}));
vi.mock('@core/records/views/RecordActionBar.vue', () => ({ default: { template: '<span />' } }));
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});
async function editor() {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', component: { template: '<div />' } },
      { path: '/users/:userId', name: 'user-detail', component: { template: '<div />' } },
    ],
  });
  await router.push('/');
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const createUser = vi.fn();
  const preview = vi.fn();
  const identity = new IdentityApi({
    request: async (_path, decoder, options) =>
      decoder.parse({
        user: await createUser(options?.body),
        url: 'http://127.0.0.1:3200/invite#token=private-test-token',
        expiresAt: '2026-10-05T10:00:00Z',
      }),
  });
  const user = {
    ...object([field('email', 'short_text', { editability: 'read_only' }), field('displayName')]),
    key: 'User',
    titleField: 'displayName',
  };
  const Parent = defineComponent({
    setup() {
      const draft = ref('Contact draft');
      const open = ref(true);
      return () =>
        h('div', [
          h('input', { 'data-parent': '', value: draft.value }),
          h(CreateUserDialog, {
            open: open.value,
            'onUpdate:open': (value: boolean) => {
              open.value = value;
            },
          }),
        ]);
    },
  });
  const wrapper = mount(Parent, {
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [identityPort as symbol]: { identity },
        [fieldsPort as symbol]: {
          resolve: (descriptor: Parameters<typeof runtime.resolve>[0]) => ({
            ...runtime.resolve(descriptor),
            edit: TextEditor,
          }),
        },
        [presentationsPort as symbol]: {},
        [metadataPort as symbol]: { object: async () => user },
        [recordCreationViewPort as symbol]: {
          resolve: () => RecordCreate,
          command: () => userCreation(user, identity),
        },
        [filterBuilderViewPort as symbol]: { template: '<div />' },
        [recordsPort as symbol]: { preview, creationTitleNumber: async () => ({ number: 1 }) },
        [relationsPort as symbol]: {},
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  return { wrapper, createUser, preview, cache };
}

it('closes an untouched Settings user invitation form without losing its parent', async () => {
  const { wrapper, createUser } = await editor();
  expect(wrapper.findComponent(RecordCreate).exists()).toBe(true);
  const creation = wrapper.getComponent(RecordCreate);
  expect(creation.find('input[aria-label="displayName"]').exists()).toBe(true);
  expect(creation.findAll('button').some((button) => button.text() === 'create')).toBe(true);
  await wrapper.get('[data-close]').trigger('click');
  await flushPromises();
  expect(wrapper.findComponent(RecordCreate).exists()).toBe(false);
  expect(wrapper.get<HTMLInputElement>('[data-parent]').element.value).toBe('Contact draft');
  expect(createUser).not.toHaveBeenCalled();
});

it.each(['cross', 'cancel'])(
  'guards dirty user drafts through %s and preserves them when staying',
  async (action) => {
    const { wrapper } = await editor();
    const form = wrapper.getComponent(RecordCreate);
    await form.get('input[aria-label="email"]').setValue('draft@example.org');
    if (action === 'cross') await wrapper.get('[data-close]').trigger('click');
    else
      await form
        .findAll('button')
        .find((button) => button.text() === 'cancel')!
        .trigger('click');
    await flushPromises();
    const dialog = form.getComponent(UnsavedChangesDialog);
    expect(dialog.props('open')).toBe(true);
    dialog.vm.$emit('cancel');
    await flushPromises();
    expect(form.get<HTMLInputElement>('input[aria-label="email"]').element.value).toBe(
      'draft@example.org',
    );
    await wrapper.get('[data-close]').trigger('click');
    await flushPromises();
    dialog.vm.$emit('discard');
    await flushPromises();
    expect(wrapper.findComponent(RecordCreate).exists()).toBe(false);
    expect(wrapper.get<HTMLInputElement>('[data-parent]').element.value).toBe('Contact draft');
  },
);

it('keeps invalid and failed user drafts open, and blocks dismissal during saving', async () => {
  const { wrapper, createUser } = await editor();
  const form = wrapper.getComponent(RecordCreate);
  await form.get('input[aria-label="email"]').setValue('');
  await form.get('input[aria-label="displayName"]').setValue('Draft');

  await wrapper.get('[data-close]').trigger('click');
  await flushPromises();
  form.getComponent(UnsavedChangesDialog).vm.$emit('save');
  await flushPromises();
  expect(createUser).not.toHaveBeenCalled();
  expect(wrapper.findComponent(RecordCreate).exists()).toBe(true);
  await form.get('input[aria-label="email"]').setValue('draft@example.org');
  let rejectSave: (error: Error) => void = () => {};
  createUser.mockImplementation(
    () =>
      new Promise((_resolve, reject) => {
        rejectSave = reject;
      }),
  );
  await form.get('form').trigger('submit');
  expect(await form.vm.requestLeave()).toBe(false);
  rejectSave(new Error('Save failed'));
  await flushPromises();
  expect(form.get<HTMLInputElement>('input[aria-label="email"]').element.value).toBe(
    'draft@example.org',
  );
  expect(wrapper.findComponent(RecordCreate).exists()).toBe(true);
});

it('saves the Settings invitation through the departure prompt and waits for Done', async () => {
  const { wrapper, createUser } = await editor();
  const form = wrapper.getComponent(RecordCreate);
  await form.get('input[aria-label="email"]').setValue('draft@example.org');
  await form.get('input[aria-label="displayName"]').setValue('Draft user');
  createUser.mockResolvedValue({
    objectKey: 'User',
    id: '00000000-0000-4000-8000-000000000011',
    version: 1,
    values: { displayName: 'Created user' },
    createdAt: '',
    updatedAt: '',
    createdBy: null,
    updatedBy: null,
    deletedAt: null,
  });
  await wrapper.get('[data-close]').trigger('click');
  await flushPromises();
  form.getComponent(UnsavedChangesDialog).vm.$emit('save');
  await flushPromises();
  expect(createUser).toHaveBeenCalledTimes(1);
  expect(wrapper.text()).toContain('Передайте пользователю одноразовую ссылку');
  expect(wrapper.findComponent(RecordCreate).exists()).toBe(true);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Готово')!
    .trigger('click');
  await flushPromises();
  expect(wrapper.findComponent(RecordCreate).exists()).toBe(false);
  expect(wrapper.getComponent(CreateUserDialog).emitted('update:open')?.at(-1)).toEqual([false]);
});

it('requires only email and never asks the administrator for a password', async () => {
  const { wrapper, createUser, preview } = await editor();
  const form = wrapper.getComponent(RecordCreate);
  const inputs = form.findAll('input');
  expect(inputs.map((input) => input.attributes('aria-label')).sort()).toEqual([
    'displayName',
    'email',
  ]);
  expect(inputs.some((input) => input.attributes('type') === 'password')).toBe(false);
  await form.get('input[aria-label="displayName"]').setValue('Optional name');
  await form.get('form').trigger('submit');
  await flushPromises();
  expect(createUser).not.toHaveBeenCalled();
  expect(preview).not.toHaveBeenCalled();
});
