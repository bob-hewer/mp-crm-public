// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { mount, flushPromises } from '@vue/test-utils';
import { ref, nextTick } from 'vue';
import { createPinia } from 'pinia';
import type { DropdownMenuItem } from '@nuxt/ui';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { initialAppearance } from '@core/preferences/contracts';
import UserMenu from '@core/shell/UserMenu.vue';
import { preferencesPort } from '@core/runtime/ports';
const save = vi.hoisted(() => vi.fn());
const profile = vi.hoisted(() => ({ displayName: 'Test User' as string | undefined }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({
    authenticated: ref(true),
    user: ref({ values: { displayName: profile.displayName } }),
    coordinator: { logout: vi.fn() },
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
function setup(layoutEditorAvailable = false, language = initialAppearance.language) {
  const cache = new QueryClient();
  cache.setQueryData(['session'], { authenticated: true, user: { id: 'actor' } });
  cache.setQueryData(['preferences'], { version: 1, values: { ...initialAppearance, language } });
  const wrapper = mount(UserMenu, {
    props: { layoutEditorAvailable },
    global: {
      plugins: [createPinia(), [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [preferencesPort as symbol]: {
          get: async () => ({ version: 1, values: { ...initialAppearance, language } }),
          save,
        },
      },
      stubs: {
        ImageValue: true,
        UDropdownMenu: {
          name: 'MenuItems',
          props: ['items'],
          template: '<div><slot /><slot name="palette" /></div>',
        },
        UButton: { template: '<button><slot /></button>' },
        ColorPalette: {
          emits: ['update:modelValue'],
          template: `<div><button @click="$emit('update:modelValue', '#ff0000')">Red</button><button @click="$emit('update:modelValue', '#00ff00')">Green</button></div>`,
        },
      },
    },
  });
  return { wrapper, cache };
}

it.each([
  ['ru', 'Пользователь'],
  ['en', 'User'],
])('uses the %s user caption when there is no profile name', (language, caption) => {
  profile.displayName = undefined;
  const { wrapper, cache } = setup(false, language);
  try {
    const groups = wrapper.getComponent({ name: 'MenuItems' }).props('items');
    expect(groups[0][0].label).toBe(caption);
  } finally {
    wrapper.unmount();
    cache.clear();
    profile.displayName = 'Test User';
  }
});

it('keeps the layout toggle in the user menu while Settings is a separate shell mode', async () => {
  const { wrapper, cache } = setup();
  const group = () =>
    (wrapper.getComponent({ name: 'MenuItems' }).props('items') as DropdownMenuItem[][])[1]!;
  const labels = () => group().map((row) => row.label);
  expect(labels()).not.toContain('Редактировать макет');
  expect(labels()).not.toContain('Настройки');
  await wrapper.setProps({ layoutEditorAvailable: true });
  const index = labels().indexOf('Редактировать макет');
  expect(labels()[index]).toBe('Редактировать макет');
  group()[index]!.onSelect!(new Event('select'));
  await nextTick();
  expect(labels()[index]).toBe('Выйти из редактора макета');
  group()[index]!.onSelect!(new Event('select'));
  await nextTick();
  expect(labels()[index]).toBe('Редактировать макет');
  wrapper.unmount();
  cache.clear();
});

it('embeds the shared palette in the submenu and retains the latest color while a save is pending', async () => {
  let finish!: (value: { version: number; values: typeof initialAppearance }) => void;
  save
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockImplementationOnce(async (version: number, values: typeof initialAppearance) => ({
      version: version + 1,
      values,
    }));
  const { wrapper, cache } = setup();
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false);
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Red')!
    .trigger('click');
  await wrapper
    .findAll('button')
    .find((button) => button.text() === 'Green')!
    .trigger('click');
  expect(save).toHaveBeenCalledTimes(1);
  finish({ version: 2, values: { ...initialAppearance, accentColor: '#ff0000' } });
  await flushPromises();
  expect(save).toHaveBeenLastCalledWith(2, { ...initialAppearance, accentColor: '#00ff00' });
  wrapper.unmount();
  cache.clear();
});
