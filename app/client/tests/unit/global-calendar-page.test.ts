// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import FullCalendar from '@fullcalendar/vue3';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import GlobalCalendarPage from '@core/presentation/calendar/GlobalCalendarPage.vue';
import RecordCalendar from '@core/presentation/calendar/RecordCalendar.vue';
import CalendarSettingsEditor from '@core/presentation/calendar/CalendarSettingsEditor.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import RecordCreate from '@core/records/views/RecordCreate.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import type { CalendarSpec } from '@core/metadata/contracts';
import type { GlobalCalendarPreferences } from '@core/presentation/calendar/global-calendar-preferences';
import { metadataPort, presentationsPort, resourcesPort, recordsPort } from '@core/runtime/ports';
import { field, object } from './fixtures';

const state = vi.hoisted(() => ({
  calendar: undefined as GlobalCalendarPreferences | undefined,
  save: vi.fn(),
  patch: vi.fn(),
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({
    values: ref({ calendar: state.calendar }),
    data: ref({ version: 1, values: { calendar: state.calendar } }),
    error: ref(),
    api: { save: state.save },
    writer: { patch: state.patch, flush: async () => true, error: ref() },
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('en-US'),
    timeZone: ref('UTC'),
    t: (key: string) => key,
    entity: (key: string) => key,
    field: (_object: string, key: string) => key,
  }),
}));
vi.mock('@core/ui/use-notifications', () => ({ useNotifications: () => ({ error: vi.fn() }) }));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
vi.mock('@core/records/views/RecordCreate.vue', () => ({
  default: defineComponent({
    name: 'RecordCreate',
    props: ['objectKey', 'initialValues', 'filters'],
    emits: ['cancel', 'created'],
    template: '<form aria-label="Record create"><input aria-label="Record name" /></form>',
  }),
}));
vi.mock('@core/filters/FilterBuilder.vue', () => ({
  default: defineComponent({
    name: 'FilterBuilder',
    props: ['metadata', 'modelValue', 'size'],
    emits: ['update:modelValue'],
    template: '<button aria-label="Filters" />',
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/FieldGroup.vue', () => ({
  default: { template: '<div><slot /></div>' },
}));
vi.mock('@nuxt/ui/components/Input.vue', () => ({
  default: defineComponent({
    props: ['modelValue', 'size'],
    emits: ['update:modelValue'],
    setup(props, { emit, attrs }) {
      return () =>
        h('input', {
          ...attrs,
          value: props.modelValue,
          onInput: (event: Event) =>
            emit('update:modelValue', (event.target as HTMLInputElement).value),
        });
    },
  }),
}));
vi.mock('@nuxt/ui/components/Select.vue', () => ({
  default: defineComponent({
    props: ['modelValue', 'items', 'size'],
    emits: ['update:modelValue'],
    setup(props, { emit, attrs }) {
      return () =>
        h(
          'select',
          {
            ...attrs,
            value: props.modelValue,
            onChange: (event: Event) =>
              emit('update:modelValue', (event.target as HTMLSelectElement).value),
          },
          (props.items ?? []).map((item: { value: string; label: string }) =>
            h('option', { value: item.value }, item.label),
          ),
        );
    },
  }),
}));

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const close of cleanup.splice(0).reverse()) close();
});

async function render(keys: string[], readonlyKeys: string[] = []) {
  const spec: CalendarSpec = {
    enabled: true,
    defaultView: 'month',
    startField: 'start',
    endField: 'end',
  };
  const objects = keys.map((key) => {
    const metadata = object([field('name'), field('start', 'date'), field('end', 'date')]);
    metadata.key = key;
    metadata.actions['create'] = !readonlyKeys.includes(key);
    return metadata;
  });
  state.calendar = {
    objects: keys.map((objectKey) => ({ objectKey, mapping: spec })),
    defaultView: 'month',
    startHour: 8,
    endHour: 24,
    colorByObject: true,
  };
  state.save.mockImplementation(async (_version: number, values: object) => ({
    version: 2,
    values,
  }));
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  await router.isReady();
  const calendar = vi.fn().mockResolvedValue({ events: [] });
  const view = mount(GlobalCalendarPage, {
    attachTo: document.body,
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [metadataPort as symbol]: { catalogue: vi.fn().mockResolvedValue({ objects }) },
        [presentationsPort as symbol]: { calendar },
        [resourcesPort as symbol]: {
          presets: vi.fn().mockResolvedValue({ items: [], canManageShared: false }),
        },
        [recordsPort as symbol]: {},
      },
    },
  });
  cleanup.push(
    () => cache.clear(),
    () => view.unmount(),
  );
  await flushPromises();
  return { view, calendar };
}

async function chooseObject(label: string) {
  await flushPromises();
  const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
    (element) => element.textContent?.trim() === label,
  );
  expect(item, `Create menu item ${label}`).toBeDefined();
  item?.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerType: 'mouse' }));
  await flushPromises();
  item?.dispatchEvent(
    new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse', button: 0, buttons: 1 }),
  );
  item?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0, buttons: 1 }));
  item?.focus();
  await flushPromises();
  item?.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerType: 'mouse' }));
  item?.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
  item?.click();
  await flushPromises();
}

it('uses shared display and mapping settings and saves bounded hour selections', async () => {
  const { view } = await render(['First']);
  await view.get('button[aria-label="Настройки календаря"]').trigger('click');
  await flushPromises();
  const editors = view.findAllComponents(CalendarSettingsEditor);
  expect(editors).toHaveLength(2);
  const display = editors.find((editor) => editor.props('display'))!;
  const mapping = editors.find((editor) => !editor.props('display'))!;
  expect(display.props('mappings')).toBe(false);
  expect(mapping.props('startType')).toBe('date');
  expect(view.find('input[type="number"]').exists()).toBe(false);
  display.vm.$emit('change', { startHour: 9 });
  await flushPromises();
  const save = [...document.body.querySelectorAll<HTMLButtonElement>('button')].find(
    (button) => button.textContent?.trim() === 'Сохранить',
  )!;
  expect(save).toBeDefined();
  expect(save.disabled).toBe(false);
  save.click();
  await flushPromises();
  expect(state.patch).toHaveBeenCalledWith(
    { calendar: { ...state.calendar, startHour: 9 } },
    { calendar: state.calendar },
  );
});

it('uses the same record toolbar for global search, per-object filters and calendar navigation', async () => {
  const { view } = await render(['First', 'Second']);
  const toolbar = view.getComponent(RecordViewToolbar);
  expect(view.findAll('.records-workspace-toolbar')).toHaveLength(1);
  expect(view.findAll('input[type="search"]')).toHaveLength(0);
  await toolbar.get('.local-search button').trigger('click');
  expect(toolbar.props('recordActions')).toBe(false);
  expect(toolbar.props('views')).toEqual([]);
  expect(toolbar.props('metadata').ui.recordViews.calendar.enabled).toBe(true);
  expect(view.classes()).toContain('object-list-page');
  expect(view.find('.global-calendar-legend').exists()).toBe(false);
  expect(view.get('.global-calendar-surface').getComponent(RecordCalendar).props('active')).toBe(
    true,
  );

  await toolbar.get('input[type="search"]').setValue('shared');
  const openFilters = async () => {
    await toolbar.get('button[icon="i-tabler-filter"]').trigger('click');
    await vi.waitFor(() => expect(toolbar.findComponent(FilterBuilder).exists()).toBe(true));
  };
  await openFilters();
  expect(toolbar.getComponent(FilterBuilder).props('size')).toBe('sm');
  const filters = [{ field: 'name', op: 'eq', value: 'First match' }];
  toolbar.getComponent(FilterBuilder).vm.$emit('update:modelValue', filters);
  await flushPromises();
  const sources = view.getComponent(RecordCalendar).props('sources');
  expect(sources?.map((source) => source.search)).toEqual(['shared', 'shared']);
  expect(sources?.map((source) => source.filters)).toEqual([filters, []]);
  await toolbar.get('select[aria-label="Объект для фильтра"]').setValue('Second');
  await openFilters();
  expect(toolbar.getComponent(FilterBuilder).props('metadata').key).toBe('Second');
  expect(toolbar.getComponent(FilterBuilder).props('modelValue')).toEqual([]);

  toolbar.vm.$emit('calendarView', 'day');
  await flushPromises();
  expect(view.getComponent(FullCalendar).vm.getApi().view.type).toBe('timeGridDay');
});

it('retains the selected calendar date until an object is chosen from the creation menu', async () => {
  const { view } = await render(['First']);
  const calendar = view.getComponent(FullCalendar);
  const filters = [{ field: 'name', op: 'contains', value: 'demo' }];
  view.getComponent(RecordViewToolbar).vm.$emit('update:filters', filters);
  await flushPromises();
  expect(calendar.props('options')?.selectable).toBe(true);
  const click = calendar.props('options')?.dateClick;
  if (typeof click !== 'function') throw new Error('Calendar day click is missing');
  click({
    date: new Date('2026-10-15T00:00:00Z'),
    dateStr: '2026-10-15',
    allDay: true,
    dayEl: document.createElement('td'),
    jsEvent: new MouseEvent('click'),
    view: calendar.vm.getApi().view,
  });
  await flushPromises();
  expect(view.findComponent(RecordCreate).exists()).toBe(false);
  expect(view.getComponent(UDropdownMenu).props()).toMatchObject({ open: true });
  await chooseObject('First');
  const form = view.getComponent(RecordCreate);
  expect(form.props('objectKey')).toBe('First');
  expect(form.props('filters')).toEqual(filters);
  expect(form.props('initialValues')).toEqual({ start: '2026-10-15', end: '2026-10-15' });
  form.vm.$emit('cancel');
  await flushPromises();
  view.getComponent(RecordCalendar).vm.$emit('createSelection', '2026-10-15', '2026-10-18', true);
  await chooseObject('First');
  expect(view.getComponent(RecordCreate).props('initialValues')).toEqual({
    start: '2026-10-15',
    end: '2026-10-17',
  });
});

it.each([
  { keys: ['First'], readonly: [] },
  { keys: ['First', 'Second', 'Readonly'], readonly: ['Readonly'] },
])('opens the shared create button menu before the record form for $keys', async (scenario) => {
  const { view } = await render(scenario.keys, scenario.readonly);
  const create = view
    .getComponent(RecordViewToolbar)
    .findAll('button')
    .find((button) => button.text() === 'create')!;
  await create.trigger('click');
  await flushPromises();
  const dropdown = view.getComponent(UDropdownMenu);
  expect(dropdown.props()).toMatchObject({ open: true });
  expect(create.attributes('aria-haspopup')).toBe('menu');
  expect(create.attributes('id')).toBeTruthy();
  expect(document.body.querySelector('[role="menu"]')?.getAttribute('aria-labelledby')).toBe(
    create.attributes('id'),
  );
  expect(
    [...document.body.querySelectorAll('[role="menuitem"]')].map((item) =>
      item.textContent?.trim(),
    ),
  ).toEqual(scenario.keys.filter((key) => !scenario.readonly.includes(key)));
  expect(view.findComponent(RecordCreate).exists()).toBe(false);
  expect(document.body.querySelector('[role="menu"] select')).toBeNull();
  await chooseObject('First');
  expect(view.getComponent(RecordCreate).props('objectKey')).toBe('First');
  expect(view.getComponent(RecordCreate).props('initialValues')).toEqual({});
  await vi.waitFor(() => {
    const dialog = document.body.querySelector('[role="dialog"]');
    expect(dialog?.getAttribute('data-state')).toBe('open');
    expect(dialog?.querySelector('input[aria-label="Record name"]')).not.toBeNull();
    expect(dialog?.contains(document.activeElement)).toBe(true);
  });
  expect(document.body.querySelector('[role="menu"]')).toBeNull();
});

it('waits for the pointer-selected menu exit animation before opening the real record dialog', async () => {
  const style = document.createElement('style');
  style.textContent = `
    [role="menu"][data-state="open"] { animation-name: calendarMenuEnter; }
    [role="menu"][data-state="closed"] { animation-name: calendarMenuExit; }
  `;
  document.head.append(style);
  cleanup.push(() => style.remove());
  const { view } = await render(['First']);
  const create = view
    .getComponent(RecordViewToolbar)
    .findAll('button')
    .find((button) => button.text() === 'create')!;
  await create.trigger('click');
  await flushPromises();
  const menu = document.body.querySelector<HTMLElement>('[role="menu"]')!;
  const enter = new Event('animationstart', { bubbles: true });
  Object.defineProperty(enter, 'animationName', { value: 'calendarMenuEnter' });
  menu.dispatchEvent(enter);
  await flushPromises();
  await chooseObject('First');
  expect(menu.getAttribute('data-state')).toBe('closed');
  expect(document.body.contains(menu)).toBe(true);
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();

  const leave = new Event('animationend', { bubbles: true });
  Object.defineProperty(leave, 'animationName', { value: 'calendarMenuExit' });
  menu.dispatchEvent(leave);
  await flushPromises();
  expect(document.body.contains(menu)).toBe(false);
  const dialog = document.body.querySelector('[role="dialog"]');
  expect(dialog?.getAttribute('data-state')).toBe('open');
  expect(dialog?.querySelector('input[aria-label="Record name"]')).not.toBeNull();
});
