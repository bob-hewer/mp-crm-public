// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { createPinia } from 'pinia';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, type Router } from 'vue-router';
import LoginPage from '@platform/auth/views/LoginPage.vue';
import { sessionPort } from '@core/runtime/ports';
import { useNotificationHistory } from '@core/shell/ui-state';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => key }),
}));

let wrapper: VueWrapper | undefined;
let router: Router | undefined;
afterEach(() => {
  wrapper?.unmount();
  router?.options.history.destroy();
  wrapper = undefined;
  router = undefined;
});

async function loginForm(fill = true) {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/login', component: LoginPage },
      { path: '/', component: { template: '<main>Signed in</main>' } },
    ],
  });
  await router.push('/login');
  await router.isReady();
  const login = vi.fn().mockResolvedValue(undefined);
  const coordinator = { ensure: async () => ({ authenticated: false }), login };
  wrapper = mount(LoginPage, {
    attachTo: document.body,
    global: {
      plugins: [router, createPinia()],
      provide: { [sessionPort as symbol]: { coordinator, api: {} } },
      stubs: { UIcon: true },
    },
  });
  await flushPromises();
  if (fill) {
    await wrapper.get('input[name="identifier"]').setValue('admin@ci.test');
    await wrapper.get('input[name="password"]').setValue('disposable-login-password');
  }
  return { wrapper, router, login };
}

it('clicking the real submit button submits filled credentials', async () => {
  const { wrapper, router, login } = await loginForm();
  (wrapper.get('button[type="submit"]').element as HTMLButtonElement).click();
  await flushPromises();
  expect(login).toHaveBeenCalledExactlyOnceWith(
    'admin@ci.test',
    'disposable-login-password',
    false,
  );
  expect(router.currentRoute.value.path).toBe('/');
  expect((wrapper.get('input[name="password"]').element as HTMLInputElement).value).toBe('');
});

it('does not insert a validation summary while the user moves between login fields', async () => {
  const { wrapper, login } = await loginForm(false);
  const identifier = wrapper.get<HTMLInputElement>('input[name="identifier"]');
  const password = wrapper.get<HTMLInputElement>('input[name="password"]');
  identifier.element.focus();
  identifier.element.value = 'admin@ci.test';
  await identifier.trigger('input');
  password.element.focus();
  await flushPromises();
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  password.element.value = 'disposable-login-password';
  await password.trigger('input');
  password.element.blur();
  await flushPromises();
  expect(wrapper.find('[role="alert"]').exists()).toBe(false);
  expect(login).not.toHaveBeenCalled();
});

it('validates required credentials on submit through the real auth form', async () => {
  const { wrapper, router, login } = await loginForm(false);
  await wrapper.get('form').trigger('submit');
  await flushPromises();
  expect(wrapper.get('[role="alert"]').text()).toContain('Логин: required');
  expect(wrapper.get('[role="alert"]').text()).toContain('Пароль: required');
  expect(login).not.toHaveBeenCalled();
  expect(router.currentRoute.value.path).toBe('/login');
});

it('clears a rejected password and permits a subsequent login attempt', async () => {
  const { wrapper, router, login } = await loginForm();
  login.mockRejectedValueOnce(new Error('Test login rejected'));
  (wrapper.get('button[type="submit"]').element as HTMLButtonElement).click();
  await flushPromises();
  expect(router.currentRoute.value.path).toBe('/login');
  expect((wrapper.get('input[name="password"]').element as HTMLInputElement).value).toBe('');
  expect(useNotificationHistory().entries).toHaveLength(1);
  await wrapper.get('input[name="password"]').setValue('corrected-disposable-password');
  (wrapper.get('button[type="submit"]').element as HTMLButtonElement).click();
  await flushPromises();
  expect(login).toHaveBeenCalledTimes(2);
  expect(login).toHaveBeenLastCalledWith('admin@ci.test', 'corrected-disposable-password', false);
  expect(router.currentRoute.value.path).toBe('/');
});
