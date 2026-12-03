// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { mount, flushPromises } from '@vue/test-utils';
import { defineComponent, h, onMounted } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import LoginPage from '@platform/auth/views/LoginPage.vue';
import { sessionPort } from '@core/runtime/ports';
import { useNotificationHistory } from '@core/shell/ui-state';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({ t: (key: string) => (key === 'required' ? 'Обязательное значение' : key) }),
}));
vi.mock('@nuxt/ui/components/AuthForm.vue', () => ({
  default: defineComponent({
    props: { validate: { type: Function, required: true } },
    setup(props, { slots, expose }) {
      const state = { password: '' };
      expose({ state });
      onMounted(() => props.validate({ identifier: '', password: '' }));
      return () => h('form', slots.validation?.());
    },
  }),
}));
vi.mock('@platform/auth/views/AuthPage.vue', () => ({
  default: defineComponent({
    setup(_, { slots }) {
      return () => h('main', slots.default?.());
    },
  }),
}));

beforeEach(() => {
  setActivePinia(createPinia());
});

describe('login validation presentation', () => {
  it('shows required-field validation inline without adding an error notification', async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: '/login', component: LoginPage }],
    });
    await router.push('/login');
    const coordinator = {
      ensure: async () => ({ authenticated: false }),
      login: async () => {},
    };
    const wrapper = mount(LoginPage, {
      global: {
        plugins: [router],
        provide: { [sessionPort as symbol]: { coordinator, api: {} } },
      },
    });
    await flushPromises();

    expect(wrapper.get('[role="alert"]').text()).toContain('Пароль: Обязательное значение');
    expect(useNotificationHistory().entries).toHaveLength(0);

    wrapper.unmount();
    router.options.history.destroy();
  });
});
