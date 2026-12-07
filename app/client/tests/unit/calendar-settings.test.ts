// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import USelect from '@nuxt/ui/components/Select.vue';
import CalendarSettingsEditor from '@core/presentation/calendar/CalendarSettingsEditor.vue';
import CalendarMappingEditor from '@core/presentation/calendar/CalendarMappingEditor.vue';
import AggregatePicker from '@core/presentation/AggregatePicker.vue';
import ViewSettingsEditor from '@platform/configuration/views/ViewSettingsEditor.vue';
import type { CalendarSpec } from '@core/metadata/contracts';
import type {
  EntitySource,
  ConfigurationBundle,
} from '@platform/configuration/application/contracts';
import { configurationPort } from '@platform/configuration/ports';
import { metadataPort } from '@core/runtime/ports';
import { field, fieldEditorEnvironment, object } from './fixtures';

const notificationError = vi.hoisted(() => vi.fn());
vi.mock('@core/ui/use-notifications', () => ({
  useNotifications: () => ({ error: notificationError }),
}));

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    t: (key: string) => key,
    field: (_object: string, key: string) => `Field ${key}`,
    locale: ref('ru'),
    timeZone: ref('UTC'),
  }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/Checkbox.vue', () => ({
  default: { template: '<input type="checkbox" />' },
}));

const cleanup: (() => void)[] = [];
afterEach(() => {
  notificationError.mockClear();
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close());
});

it('reports an enabled kanban without enum fields while preserving its configuration controls', async () => {
  const entity: EntitySource = {
    formatVersion: 2,
    key: 'WorkItem',
    titleField: 'name',
    fields: { name: { type: 'short_text' } },
    ui: { recordViews: { kanban: { enabled: true } } },
  };
  const bundle: ConfigurationBundle = {
    formatVersion: 2,
    entities: [entity],
    layouts: [],
    navigation: null,
    translations: {},
    catalogs: [],
  };
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const view = mount(ViewSettingsEditor, {
    props: { entity, bundle, view: 'kanban' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { object: async () => object() },
        [configurationPort as symbol]: {
          api: { viewFields: async () => ({ kanban: { statusField: [] } }) },
        },
      },
    },
  });
  cleanup.push(() => {
    view.unmount();
    cache.clear();
  });
  await flushPromises();
  expect(notificationError).toHaveBeenCalledWith(
    'Создайте обычное поле enum, чтобы использовать канбан.',
    expect.any(Object),
  );
  expect(view.text()).not.toContain('Создайте обычное поле enum');
  expect(view.findAll('input[type="checkbox"]').length).toBeGreaterThan(0);
  expect(view.findComponent(USelect).exists()).toBe(true);
  expect(view.props('entity')).toEqual(entity);
  expect(view.emitted('change')).toBeUndefined();
});

it('uses the published expression result type for a kanban column sum', async () => {
  const entity: EntitySource = {
    formatVersion: 2,
    key: 'WorkItem',
    fields: {
      name: { type: 'short_text' },
      status: { type: 'enum', config: { options: ['new'] } },
      cost: { type: 'expression', config: { source: '7 / 2' } },
    },
    titleField: 'name',
    ui: { recordViews: { kanban: { enabled: true, statusField: 'status' } } },
  };
  const bundle: ConfigurationBundle = {
    formatVersion: 2,
    entities: [entity],
    layouts: [],
    navigation: null,
    translations: {},
    catalogs: [],
  };
  const environment = fieldEditorEnvironment(async () =>
    object([field('cost', 'expression', { resultType: 'decimal' })]),
  );
  const view = mount(ViewSettingsEditor, {
    props: { entity, bundle, view: 'kanban' },
    global: {
      ...environment,
      provide: {
        ...environment.provide,
        [configurationPort as symbol]: {
          api: { viewFields: async () => ({ kanban: { statusField: ['status'] } }) },
        },
      },
    },
  });
  cleanup.push(() => view.unmount());
  await flushPromises();
  const picker = view.getComponent(AggregatePicker);
  expect(picker.props('fields')).toEqual([{ value: 'cost', label: 'Field cost' }]);
  picker.vm.$emit('update:modelValue', { operation: 'sum', field: 'cost' });
  expect(view.emitted('change')?.at(-1)?.[0]).toMatchObject({
    ui: { recordViews: { kanban: { aggregate: { operation: 'sum', field: 'cost' } } } },
  });
});

const spec: CalendarSpec = {
  enabled: true,
  defaultView: 'week',
  startField: 'startsAt',
  endField: 'endsAt',
  durationField: 'duration',
  allDayField: 'allDay',
};
const choices = {
  startField: ['startsAt', 'endsAt', 'dateStart'],
  endField: ['endsAt'],
  durationField: ['duration'],
  allDayField: ['allDay'],
  colorField: ['color'],
};
function selectItems(select: { props: () => object } | undefined): unknown {
  return (select?.props() as { items?: unknown } | undefined)?.items;
}

it('uses real bounded selects for display hours and emits the shared settings patch', async () => {
  const wrapper = mount(CalendarSettingsEditor, {
    props: { modelValue: { defaultView: 'week', startHour: 8, endHour: 18 }, mappings: false },
  });
  cleanup.push(() => wrapper.unmount());
  const selects = wrapper.findAllComponents(USelect);
  expect(selects).toHaveLength(3);
  expect(selectItems(selects[1])).toEqual(
    Array.from({ length: 18 }, (_, value) => ({
      value,
      label: `${String(value).padStart(2, '0')}:00`,
    })),
  );
  expect(selectItems(selects[2])).toEqual(
    Array.from({ length: 16 }, (_, index) => ({
      value: index + 9,
      label: `${String(index + 9).padStart(2, '0')}:00`,
    })),
  );
  selects[1]!.vm.$emit('update:modelValue', 9);
  expect(wrapper.emitted('change')).toEqual([[{ startHour: 9 }]]);
  expect(wrapper.emitted('valid')?.at(-1)).toEqual([true]);
  await wrapper.setProps({ modelValue: { startHour: -1, endHour: 18 } });
  expect(wrapper.emitted('valid')?.at(-1)).toEqual([false]);
});

it('object exposes calendar switches while global mapping retains its field controls', async () => {
  const entity: EntitySource = {
    formatVersion: 2,
    key: 'WorkItem',
    titleField: 'name',
    fields: {
      name: { type: 'short_text' },
      startsAt: { type: 'datetime' },
      endsAt: { type: 'datetime' },
      dateStart: { type: 'date' },
      duration: { type: 'duration' },
      allDay: { type: 'boolean' },
      color: { type: 'enum', config: { options: ['new'] } },
    },
    ui: { recordViews: { calendar: spec } },
  };
  const bundle: ConfigurationBundle = {
    formatVersion: 2,
    entities: [entity],
    layouts: [],
    navigation: null,
    translations: {},
    catalogs: [],
  };
  const viewFields = vi.fn().mockResolvedValue({ calendar: choices, kanban: { statusField: [] } });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const configured = mount(ViewSettingsEditor, {
    props: { entity, bundle, view: 'calendar' },
    global: {
      plugins: [[VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [configurationPort as symbol]: { api: { viewFields } },
        [metadataPort as symbol]: { object: async () => object() },
      },
    },
  });
  cleanup.push(() => {
    configured.unmount();
    cache.clear();
  });
  await flushPromises();
  expect(configured.findComponent(CalendarSettingsEditor).exists()).toBe(false);
  expect(configured.findAll('input[type=checkbox]')).toHaveLength(2);
  const metadata = object(
    Object.entries(entity.fields).map(([key, value]) => field(key, value.type)),
  );
  const global = mount(CalendarMappingEditor, {
    props: { metadata, modelValue: spec, colorByObject: false },
  });
  cleanup.push(() => global.unmount());
  const globalEditor = global.getComponent(CalendarSettingsEditor);
  expect(globalEditor.props('choices')).toEqual(choices);
  expect(globalEditor.props('display')).toBe(false);
  expect(globalEditor.props('color')).toBe(true);
  expect(selectItems(globalEditor.findAllComponents(USelect).at(-1))).toEqual([
    { value: 'color', label: 'Field color' },
  ]);
  globalEditor.findAllComponents(USelect).at(-1)!.vm.$emit('update:modelValue', 'color');
  expect(global.emitted('update:modelValue')?.at(-1)).toEqual([{ ...spec, colorField: 'color' }]);
});
