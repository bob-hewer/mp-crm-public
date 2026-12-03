// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { mount } from '@vue/test-utils';
import { ref } from 'vue';
import SettingsPage from '@platform/identity/views/SettingsPage.vue';
import PageHeader from '@core/ui/PageHeader.vue';
import { initialAppearance } from '@core/preferences/contracts';

const state = vi.hoisted(() => ({ administrator: true, patch: vi.fn() }));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ administrator: ref(state.administrator) }),
}));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({
    data: ref({ version: 1 }),
    error: ref(),
    values: ref(initialAppearance),
    writer: { error: ref(), patch: state.patch },
  }),
}));
vi.mock('@nuxt/ui/components/SelectMenu.vue', () => ({
  default: {
    props: ['modelValue', 'items'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="item in items" :value="item.value">{{ item.label }}</option></select>',
  },
}));

afterEach(() => state.patch.mockClear());

it.each([true, false])(
  'opens General settings with a personal timezone and administrator-only phone defaults (%s)',
  async (administrator) => {
    state.administrator = administrator;
    const view = mount(SettingsPage, {
      global: { stubs: { PhoneDefaultsSettings: { template: '<section data-phone-defaults />' } } },
    });
    try {
      expect(view.get('h1').text()).toBe('generalSettings');
      expect(view.getComponent(PageHeader).props('breadcrumbs')).toEqual([
        { label: 'settings', to: { name: 'settings' } },
      ]);
      expect(view.find('[data-phone-defaults]').exists()).toBe(administrator);
      expect(view.find('a[href="/api/docs"]').exists()).toBe(false);
      await view.get('select').setValue('Europe/Moscow');
      expect(state.patch).toHaveBeenCalledWith({ timeZone: 'Europe/Moscow' });
    } finally {
      view.unmount();
    }
  },
);
