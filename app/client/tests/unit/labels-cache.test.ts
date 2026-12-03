// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { resourcesPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';
import { translationsSchema } from '@core/resources/contracts';
import { objectSchema } from '@core/metadata/contracts';
import { field, object } from './fixtures';

const state = vi.hoisted(() => ({
  preferences: { value: undefined as unknown },
  values: { value: { language: 'ru', timeZone: 'UTC' } },
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ data: state.preferences, values: state.values }),
}));
vi.mock('@core/auth/use-session', () => ({ useSession: () => ({ authenticated: ref(true) }) }));
afterEach(() => vi.restoreAllMocks());

it('accepts optional default label keys in published field metadata', () => {
  const metadata = objectSchema.parse(
    object([field('scheduleStart', 'datetime', { labelKey: 'scheduleStart' }), field('name')]),
  );
  expect(metadata.fields[0]?.labelKey).toBe('scheduleStart');
  expect(metadata.fields[1]?.labelKey).toBeUndefined();
});

it('uses canonical audit captions for both ordinary fields and saved card aliases', async () => {
  state.preferences = ref({ version: 1 });
  state.values = ref({ language: 'ru', timeZone: 'UTC' });
  const cache = new QueryClient();
  const Probe = defineComponent({
    setup() {
      const labels = useLabels();
      return () =>
        h(
          'div',
          ['createdBy', '$createdBy', 'updatedAt']
            .map((key) => labels.field('WorkItem', key))
            .join('|'),
        );
    },
  });
  const view = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [resourcesPort as symbol]: {
          translations: async () => ({
            locale: 'ru',
            common: { 'ui.updatedAt': 'Updated at caption' },
            entities: {
              WorkItem: {
                singular: 'Item',
                plural: 'Items',
                fields: { createdBy: 'Project author' },
              },
            },
          }),
        },
      },
    },
  });
  await flushPromises();
  expect(view.text()).toBe('Project author|Project author|Updated at caption');
  view.unmount();
  cache.clear();
});

it('loads the chosen language once, reuses it across views and refreshes on publication', async () => {
  state.preferences = ref(undefined);
  state.values = ref({ language: 'ru', timeZone: 'UTC' });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const translations = vi.fn(async (locale: string) => ({
    locale,
    common: { 'ui.title': locale },
    entities: {},
  }));
  const Probe = defineComponent({
    setup() {
      const labels = useLabels();
      return () => h('div', labels.t('title'));
    },
  });
  const create = () =>
    mount(Probe, {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [resourcesPort as symbol]: { translations } },
      },
    });
  const first = create();
  await flushPromises();
  expect(translations).not.toHaveBeenCalled();
  state.preferences.value = { version: 1 };
  await flushPromises();
  const second = create();
  await flushPromises();
  expect(translations).toHaveBeenCalledOnce();
  expect(second.text()).toBe('ru');
  state.values.value.language = 'en';
  await flushPromises();
  expect(translations).toHaveBeenCalledTimes(2);
  state.values.value.language = 'ru';
  await flushPromises();
  expect(translations).toHaveBeenCalledTimes(2);
  await cache.invalidateQueries({ queryKey: ['translations'] });
  expect(translations).toHaveBeenCalledTimes(3);
  first.unmount();
  second.unmount();
  cache.clear();
});

it('localizes managed schedule defaults across languages without renaming colliding user fields', async () => {
  state.preferences = ref({ version: 1 });
  state.values = ref({ language: 'ru', timeZone: 'UTC' });
  const cache = new QueryClient();
  const Probe = defineComponent({
    setup() {
      const labels = useLabels();
      return () =>
        h(
          'div',
          [
            'scheduleStart2',
            'scheduleEnd',
            'scheduleDeadline2',
            'scheduleDuration',
            'scheduleAllDay',
            'scheduleStart',
            'scheduleDeadline',
          ]
            .map((key) => labels.field('Project', key))
            .join('|'),
        );
    },
  });
  const view = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [resourcesPort as symbol]: {
          translations: async (locale: string) =>
            translationsSchema.parse({
              locale,
              common: {},
              entities: {
                Project: {
                  fields: {},
                  fieldLabelKeys: {
                    scheduleStart2: 'scheduleStart',
                    scheduleEnd: 'scheduleEnd',
                    scheduleDeadline2: 'scheduleDeadline',
                    scheduleDuration: 'scheduleDuration',
                    scheduleAllDay: 'scheduleAllDay',
                  },
                },
              },
            }),
        },
      },
    },
  });
  await flushPromises();
  expect(view.text()).toBe(
    'Начало|Окончание|Крайний срок|Длительность|Весь день|scheduleStart|scheduleDeadline',
  );
  state.values.value.language = 'en';
  await flushPromises();
  expect(view.text()).toBe('Start|End|Deadline|Duration|All day|scheduleStart|scheduleDeadline');
  view.unmount();
  cache.clear();
});

it('keeps explicit schedule captions above defaults and refreshes defaults on publication', async () => {
  state.preferences = ref({ version: 1 });
  state.values = ref({ language: 'ru', timeZone: 'UTC' });
  const cache = new QueryClient();
  let scheduled = false;
  const Probe = defineComponent({
    setup() {
      const labels = useLabels();
      return () =>
        h(
          'div',
          ['scheduleStart', 'scheduleEnd', 'scheduleDeadline']
            .map((key) => labels.field('Project', key))
            .join('|'),
        );
    },
  });
  const view = mount(Probe, {
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [resourcesPort as symbol]: {
          translations: async () =>
            translationsSchema.parse({
              locale: 'ru',
              common: { 'ui.scheduleEnd': 'Общее окончание' },
              entities: {
                Project: {
                  fields: { scheduleStart: 'Отгрузка' },
                  ...(scheduled
                    ? {
                        fieldLabelKeys: {
                          scheduleStart: 'scheduleStart',
                          scheduleEnd: 'scheduleEnd',
                          scheduleDeadline: 'scheduleDeadline',
                        },
                      }
                    : {}),
                },
              },
            }),
        },
      },
    },
  });
  await flushPromises();
  expect(view.text()).toBe('Отгрузка|scheduleEnd|scheduleDeadline');
  scheduled = true;
  await cache.invalidateQueries({ queryKey: ['translations'] });
  await flushPromises();
  expect(view.text()).toBe('Отгрузка|Общее окончание|Крайний срок');
  view.unmount();
  cache.clear();
});
