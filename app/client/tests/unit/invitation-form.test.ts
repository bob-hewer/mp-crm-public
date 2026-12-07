// @vitest-environment happy-dom
import type * as Iconify from '@iconify/vue';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import InvitationPage from '@platform/auth/views/InvitationPage.vue';
import PasswordResetPage from '@platform/auth/views/PasswordResetPage.vue';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { AuthApi } from '@core/auth/auth-api';
import { SessionCoordinator } from '@core/auth/session-coordinator';
import { RequestEpoch } from '@core/http/request-epoch';
import { ApiError } from '@core/http/errors';
import { fieldsPort, recordsPort, sessionPort } from '@core/runtime/ports';
import { field, object, runtime } from './fixtures';
beforeEach(() => setActivePinia(createPinia()));
vi.mock('@core/i18n/use-labels', async () => {
  const { factoryUiText } = await import('@core/i18n/message-runtime');
  return {
    useLabels: () => ({
      t: (key: string) => factoryUiText('ru', key),
      field: (_object: string, key: string) => key,
      timeZone: ref('UTC'),
      locale: ref('ru'),
    }),
  };
});
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: {
    props: ['open'],
    template: '<div v-if="open" role="dialog"><slot name="footer" /></div>',
  },
}));
vi.mock('@nuxt/ui/components/Icon.vue', () => ({ default: { template: '<span />' } }));
vi.mock('@iconify/vue', async (importOriginal) => ({
  ...(await importOriginal<typeof Iconify>()),
  Icon: { template: '<span />' },
  iconLoaded: () => true,
}));
const cleanups: (() => void)[] = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});
async function setup(reset = false) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/invite', component: { template: '<div />' } },
      { path: '/reset-password', component: { template: '<div />' } },
      { path: '/login', component: { template: '<div />' } },
    ],
  });
  await router.push(`${reset ? '/reset-password' : '/invite'}#token=one-use-test-token`);
  const cache = new QueryClient();
  const accept = vi.fn().mockResolvedValue(undefined);
  const preview = vi.fn();
  const source = {
    ...object([
      field('username'),
      field('displayName'),
      field('description'),
      field('email', 'short_text', { editability: 'read_only', writable: false }),
    ]),
    key: 'User',
    titleField: 'displayName',
  };
  const api = new AuthApi({
    request: async (path, decoder, options) => {
      if (path.endsWith('/accept')) return decoder.parse(await accept(options?.body));
      return decoder.parse({
        metadata: source,
        user: {
          objectKey: 'User',
          id: '00000000-0000-4000-8000-000000000011',
          version: 3,
          values: {
            username: 'Prefilled.User',
            displayName: 'Prefilled name',
            description: 'Admin details',
            email: 'invited@example.com',
          },
          createdAt: '',
          updatedAt: '',
          createdBy: null,
          updatedBy: null,
          deletedAt: null,
        },
        expiresAt: '2026-10-05T10:00:00Z',
      });
    },
  });
  const coordinator = new SessionCoordinator(api, cache, new RequestEpoch());
  const wrapper = mount(reset ? PasswordResetPage : InvitationPage, {
    attachTo: document.body,
    global: {
      plugins: [router, ui, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [sessionPort as symbol]: { api, coordinator },
        [recordsPort as symbol]: { preview },
        [fieldsPort as symbol]: runtime,
      },
    },
  });
  cleanups.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  return { wrapper, accept, preview, cache, router };
}
it('uses ordinary fields, validates length and confirmation, and keeps both steps before activation', async () => {
  const { wrapper, accept, preview, cache, router } = await setup();
  const readyForm = (index: number) =>
    vi.waitFor(() => {
      const form = wrapper.findAll('form')[index]!;
      expect(form.isVisible()).toBe(true);
      expect(form.get<HTMLButtonElement>('button[type="submit"]').element.disabled).toBe(false);
      return form;
    });
  expect(wrapper.find('.record-heading-input').exists()).toBe(false);
  expect(wrapper.find('.record-field-shell').exists()).toBe(false);
  expect(wrapper.findAll('form')[0]!.isVisible()).toBe(true);
  expect(wrapper.findAll('form')[1]!.isVisible()).toBe(false);
  expect(wrapper.text()).toContain('Шаг 1 из 2');
  expect(wrapper.text()).not.toContain('Шаг 1 из 2 —');
  expect(wrapper.get<HTMLInputElement>('input[name="username"]').element.value).toBe(
    'Prefilled.User',
  );
  await wrapper.get('input[name="password"]').setValue('12345678');
  await wrapper.get('input[name="passwordConfirmation"]').setValue('12345678');
  await (await readyForm(0)).trigger('submit');
  await flushPromises();
  expect(useNotificationHistory().entries.at(0)?.description).toContain('Не менее 14 символов');
  expect(wrapper.get('input[name="password"]').attributes('aria-invalid')).toBe('true');
  expect(wrapper.find('[data-slot="error"]').exists()).toBe(false);
  expect(wrapper.get('[data-slot="help"]').text()).toContain('Не менее 14 символов');
  expect(wrapper.text()).not.toContain('required');
  await readyForm(0);
  await wrapper.get('input[name="password"]').setValue('Private password 123');
  await wrapper.get('input[name="passwordConfirmation"]').setValue('different password');
  await (await readyForm(0)).trigger('submit');
  await vi.waitFor(() =>
    expect(useNotificationHistory().entries.at(0)?.description).toContain('Пароли не совпадают'),
  );
  expect(wrapper.text()).not.toContain('Пароли не совпадают');
  await readyForm(0);
  await wrapper.get('input[name="passwordConfirmation"]').setValue('Private password 123');
  await (await readyForm(0)).trigger('submit');
  const profile = await readyForm(1);
  expect(accept).not.toHaveBeenCalled();
  expect(wrapper.text()).toContain('Шаг 2 из 2');
  expect(wrapper.text()).not.toContain('Шаг 2 из 2 —');
  expect(wrapper.get<HTMLInputElement>('input[name="displayName"]').element.value).toBe(
    'Prefilled name',
  );
  expect(wrapper.get<HTMLInputElement>('input[name="email"]').element.readOnly).toBe(true);
  await profile.trigger('submit');
  await vi.waitFor(() => {
    expect(accept).toHaveBeenCalledWith({
      token: 'one-use-test-token',
      expectedVersion: 3,
      values: {
        username: 'Prefilled.User',
        displayName: 'Prefilled name',
        description: 'Admin details',
      },
      password: 'Private password 123',
      passwordConfirmation: 'Private password 123',
    });
    expect(wrapper.text()).toContain('Учетная запись готова');
    expect(router.currentRoute.value.hash).toBe('');
  });
  expect(preview).not.toHaveBeenCalled();
  expect(cache.getQueryCache().getAll()).toHaveLength(0);
});
it('retains drafts between steps and failed submission and guards departure', async () => {
  const { wrapper, accept, router } = await setup();
  await wrapper.get('input[name="password"]').setValue('Private password 123');
  await wrapper.get('input[name="passwordConfirmation"]').setValue('Private password 123');
  await wrapper.findAll('form')[0]!.trigger('submit');
  await vi.waitFor(() => expect(wrapper.findAll('form')[1]!.isVisible()).toBe(true));
  await wrapper.get('input[name="displayName"]').setValue('Edited name');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Назад')!
    .trigger('click');
  expect(wrapper.get<HTMLInputElement>('input[name="password"]').element.value).toBe(
    'Private password 123',
  );
  await wrapper.findAll('form')[0]!.trigger('submit');
  await vi.waitFor(() => expect(wrapper.findAll('form')[1]!.isVisible()).toBe(true));
  expect(wrapper.get<HTMLInputElement>('input[name="displayName"]').element.value).toBe(
    'Edited name',
  );
  accept.mockRejectedValueOnce(new ApiError(409, 'CONFLICT', 'Profile changed'));
  await wrapper.findAll('form')[1]!.trigger('submit');
  await flushPromises();
  expect(useNotificationHistory().entries.at(0)).toMatchObject({
    humanCode: 'W301',
    description: 'Обновите текущее состояние перед повторной попыткой.',
  });
  expect(wrapper.text()).not.toContain('Profile changed');
  const departure = router.push('/login');
  await flushPromises();
  const dialog = wrapper.getComponent(UnsavedChangesDialog);
  expect(dialog.props('open')).toBe(true);
  dialog.vm.$emit('cancel');
  await departure;
  expect(router.currentRoute.value.path).toBe('/invite');
  expect(wrapper.get<HTMLInputElement>('input[name="password"]').element.value).toBe(
    'Private password 123',
  );
});

it('recovery prefills the editable username, confirms the new password and clears the link', async () => {
  const { wrapper, accept, preview, cache, router } = await setup(true);
  expect(wrapper.get<HTMLInputElement>('input[name="username"]').element.value).toBe(
    'Prefilled.User',
  );
  expect(wrapper.get<HTMLInputElement>('input[name="username"]').element.readOnly).toBe(false);
  await wrapper.get('input[name="password"]').setValue('Private password 123');
  await wrapper.get('input[name="passwordConfirmation"]').setValue('mismatched password');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(useNotificationHistory().entries.at(0)?.description).toContain('Пароли не совпадают');
  expect(wrapper.text()).not.toContain('Пароли не совпадают');
  expect(accept).not.toHaveBeenCalled();
  await wrapper.get('input[name="username"]').setValue('Changed.User');
  await wrapper.get('input[name="passwordConfirmation"]').setValue('Private password 123');
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(accept).toHaveBeenCalledWith({
    token: 'one-use-test-token',
    username: 'Changed.User',
    password: 'Private password 123',
    passwordConfirmation: 'Private password 123',
  });
  expect(wrapper.text()).toContain('Пароль изменен');
  expect(wrapper.find('input[name="password"]').exists()).toBe(false);
  expect(router.currentRoute.value.hash).toBe('');
  expect(preview).not.toHaveBeenCalled();
  expect(cache.getQueryCache().getAll()).toHaveLength(0);
});

it('explains a password length violation using Unicode code points in the recovery form', async () => {
  const { wrapper, accept } = await setup(true);
  const password = wrapper.get('input[name="password"]');
  const confirmation = wrapper.get('input[name="passwordConfirmation"]');
  const input = '🔑'.repeat(7);
  await password.setValue(input);
  await confirmation.setValue(input);
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(accept).not.toHaveBeenCalled();
  expect(useNotificationHistory().entries.at(0)?.description).toContain('Не менее 14 символов');

  const atMaximum = ' ' + '🔑'.repeat(1022) + ' ';
  await password.setValue(atMaximum);
  await confirmation.setValue(atMaximum);
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(accept).toHaveBeenCalledWith(
    expect.objectContaining({ password: atMaximum, passwordConfirmation: atMaximum }),
  );
});

it('rejects invalid Unicode before submitting a matching password pair', async () => {
  const { wrapper, accept } = await setup(true);
  const value = 'a'.repeat(13) + '\ud800';
  await wrapper.get('input[name="password"]').setValue(value);
  await wrapper.get('input[name="passwordConfirmation"]').setValue(value);
  expect(wrapper.get('[data-slot="help"]').text()).toMatch(/введите пароль заново/i);
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(accept).not.toHaveBeenCalled();
  expect(useNotificationHistory().entries.at(0)?.description).toMatch(/введите пароль заново/i);
});
