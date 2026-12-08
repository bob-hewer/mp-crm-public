// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { flushPromises, mount } from '@vue/test-utils';
import { defineComponent, h, ref } from 'vue';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { resourcesPort } from '@core/runtime/ports';
import { useLabels } from '@core/i18n/use-labels';
import { fieldTextForLocale, provideUiText, translateUi, useUiText } from '@core/i18n/ui-text';
import { presentationFilters, refreshPresentation } from '@core/query/presentation-invalidation';
import { translationsSchema } from '@core/resources/contracts';
import { objectSchema } from '@core/metadata/contracts';
import { field, object } from './fixtures';

const state = vi.hoisted(() => ({
  authenticated: { value: true },
  preferences: { value: undefined as unknown },
  values: { value: { language: 'ru', timeZone: 'UTC' } },
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({ data: state.preferences, values: state.values }),
}));
vi.mock('@core/auth/use-session', () => ({
  useSession: () => ({ authenticated: state.authenticated }),
}));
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

it('shares text interpolation, locale and published overrides with component and non-component callers', async () => {
  state.authenticated = ref(false);
  state.preferences = ref({ version: 1 });
  state.values = ref({ language: 'ru-RU', timeZone: 'Europe/Moscow' });
  const cache = new QueryClient();
  const value = '<em>$& {value3} @:app</em>';
  let published: Record<string, string> = {
    'ui.authSignInToMPCRM':
      'Sign in | @:app \\ {{ expression }} with {value2} and {value1}; {value3}',
    'ui.queue.outcome.checkpoint': '',
    arbitrary: 'Not a UI key',
  };
  // The endpoint may serve the English projection for an unpublished locale.
  const translations = vi.fn(async () => ({ locale: 'en', common: published, entities: {} }));
  const Child = defineComponent({
    setup() {
      const t = useUiText();
      return () => h('p', t('authSignInToMPCRM', value, '$1'));
    },
  });
  const root = mount(
    defineComponent({
      setup() {
        const labels = useLabels();
        provideUiText(labels.t, () => labels.locale.value);
        return () =>
          h('section', { 'data-time-zone': labels.timeZone.value }, [
            h(Child),
            h('span', labels.t('authSignInToMPCRM', value, '$1')),
          ]);
      },
    }),
    {
      global: {
        plugins: [[VueQueryPlugin, { queryClient: cache }]],
        provide: { [resourcesPort as symbol]: { translations } },
      },
    },
  );
  try {
    expect(translations).not.toHaveBeenCalled();
    expect(root.get('p').text()).toBe(`Авторизация ${value}`);
    expect(root.get('span').text()).toBe(root.get('p').text());
    expect(root.attributes('data-time-zone')).toBe('Europe/Moscow');
    state.authenticated.value = true;
    await flushPromises();
    const expected = `Sign in | @:app \\ {{ expression }} with $1 and ${value}; {value3}`;
    expect(root.get('p').text()).toBe(expected);
    expect(root.find('em').exists()).toBe(false);
    expect(translateUi('authSignInToMPCRM', value, '$1')).toBe(expected);
    expect(fieldTextForLocale('ru', 'authSignInToMPCRM', value, '$1')).toBe(expected);
    expect(fieldTextForLocale('en-US', 'authSignInToMPCRM', 'CRM')).toBe('Sign in to CRM');
    expect(translateUi('automationsExpression')).toBe('{{ выражение }}');
    expect(translateUi('queue.outcome.checkpoint')).toBe('');
    expect(translateUi('arbitrary')).toBe('arbitrary');

    const englishPublication = presentationFilters(['i18n/en/common.json'])!;
    published = { 'ui.authSignInToMPCRM': 'Published {value1}' };
    await refreshPresentation(cache, englishPublication);
    await flushPromises();
    expect(root.get('p').text()).toBe(`Published ${value}`);
    expect(translateUi('queue.outcome.checkpoint')).toBe('Контрольная точка сохранена');

    state.authenticated.value = false;
    await flushPromises();
    expect(root.get('p').text()).toBe(`Авторизация ${value}`);
    expect(translateUi('authSignInToMPCRM', 'CRM')).toBe('Авторизация CRM');
  } finally {
    root.unmount();
    cache.clear();
    state.authenticated = { value: true };
  }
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
