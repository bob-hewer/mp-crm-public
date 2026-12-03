// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { resourcesPort } from '@core/runtime/ports';
import EntityEditor from '@platform/configuration/views/EntityEditor.vue';
import FieldDialog from '@platform/configuration/views/FieldDialog.vue';
import { setSchedule } from '@platform/configuration/application/schedule';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';

const state = vi.hoisted(() => ({ language: 'ru' }));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({
    data: ref({ version: 1 }),
    values: ref({ language: state.language, timeZone: 'UTC' }),
  }),
}));
vi.mock('@core/auth/use-session', () => ({ useSession: () => ({ authenticated: ref(true) }) }));
vi.mock('@platform/configuration/application/use-configuration-draft', () => ({
  useConfigurationDraft: () => ({ revision: ref('r1'), capabilities: { data: ref(undefined) } }),
}));
vi.mock('@nuxt/ui/components/Tabs.vue', () => ({
  default: {
    props: ['items'],
    emits: ['update:modelValue'],
    template:
      '<nav><button v-for="item in items" @click="$emit(\'update:modelValue\', item.value)">{{item.label}}</button></nav>',
  },
}));

const wrappers: ReturnType<typeof mount>[] = [];
const caches: QueryClient[] = [];
afterEach(() => {
  wrappers.splice(0).forEach((wrapper) => wrapper.unmount());
  caches.splice(0).forEach((cache) => cache.clear());
});

it.each([
  ['ru', 'Начало', 'Окончание', 'Длительность', 'Весь день'],
  ['en', 'Start', 'End', 'Duration', 'All day'],
])(
  'shows localized new %s scheduling fields in the field catalogue and dialog',
  async (locale, ...expected) => {
    state.language = locale;
    const entity = setSchedule(
      {
        formatVersion: 2,
        key: 'Project',
        titleField: 'name',
        fields: { name: { type: 'short_text' }, scheduleStart: { type: 'datetime' } },
      },
      true,
    );
    const bundle: ConfigurationBundle = {
      formatVersion: 3,
      entities: [entity],
      layouts: [],
      navigation: null,
      catalogs: [],
      pipelines: [],
      translations: {
        [locale]: { common: {}, entities: { Project: { fields: { scheduleStart: 'Authored' } } } },
      },
    };
    const cache = new QueryClient();
    caches.push(cache);
    const wrapper = mount(EntityEditor, {
      props: { entity, bundle, types: [] },
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: {
          [resourcesPort as symbol]: {
            translations: async () => ({ locale, common: {}, entities: {} }),
          },
        },
        stubs: {
          UButton: { template: '<button><slot/></button>' },
          UCheckbox: true,
          UInput: true,
          USelect: true,
          AppearancePicker: true,
          ViewSettingsEditor: true,
          MetadataLifecycleActions: true,
          RelationsEditor: true,
          PipelineSettings: true,
          ObjectAccessEditor: true,
          ConfirmDialog: true,
          FieldDialog: true,
        },
      },
    });
    wrappers.push(wrapper);
    await flushPromises();
    await wrapper
      .findAll('nav button')
      .find((item) => item.text() === (locale === 'ru' ? 'Поля' : 'Fields'))!
      .trigger('click');
    const row = (key: string) =>
      wrapper
        .findAll('tbody tr')
        .find((item) => item.find('code').exists() && item.find('code').text() === key)!;
    expect(row('scheduleStart').get('td button').text()).toBe('Authored');
    expect(
      ['scheduleStart2', 'scheduleEnd', 'scheduleDuration', 'scheduleAllDay'].map((key) =>
        row(key).get('td button').text(),
      ),
    ).toEqual(expected);
    await row('scheduleStart2').get('td button').trigger('click');
    expect(wrapper.getComponent(FieldDialog).props('fieldLabel')).toBe(expected[0]);
  },
);
