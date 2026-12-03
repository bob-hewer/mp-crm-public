// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';
import { flushPromises, mount } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import DashboardPage from '@core/shell/DashboardPage.vue';
import BoardTabs from '@core/layouts/BoardTabs.vue';
import WidgetLayout from '@core/layouts/WidgetLayout.vue';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import type { DashboardDocument } from '@core/analytics/dashboard-contracts';

const state = vi.hoisted(() => ({
  document: undefined as DashboardDocument | undefined,
  save: vi.fn(),
  patch: vi.fn(),
}));
vi.mock('@core/preferences/use-preferences', () => ({
  usePreferences: () => ({
    values: ref({ dashboard: state.document }),
    data: ref({ version: 7, values: { dashboard: state.document } }),
    error: ref(),
    api: { save: state.save },
    writer: { patch: state.patch, flush: async () => true, error: ref() },
  }),
}));
vi.mock('@core/i18n/use-labels', () => ({ useLabels: () => ({ t: (key: string) => key }) }));
vi.mock('@core/analytics/AnalyticsWidget.vue', () => ({
  default: defineComponent({
    name: 'AnalyticsWidget',
    props: ['widget', 'globalFilters'],
    template: '<div data-analytics />',
  }),
}));
vi.mock('@core/analytics/AnalyticsWidgetSettings.vue', () => ({
  default: { template: '<div />' },
}));
vi.mock('@core/layouts/WidgetCanvas.vue', () => ({
  default: defineComponent({
    name: 'WidgetCanvas',
    props: ['widgets'],
    setup(props, { slots }) {
      return () =>
        h(
          'div',
          (props.widgets ?? []).map((widget: object) => slots.default?.({ widget })),
        );
    },
  }),
}));
vi.mock('@nuxt/ui/components/Button.vue', () => ({
  default: { template: '<button><slot /></button>' },
}));
vi.mock('@nuxt/ui/components/DropdownMenu.vue', () => ({
  default: defineComponent({
    name: 'UDropdownMenu',
    props: ['items'],
    template: '<div><slot /></div>',
  }),
}));
vi.mock('@nuxt/ui/components/Modal.vue', () => ({
  default: { props: ['open'], template: '<div v-if="open"><slot name="body" /></div>' },
}));
vi.mock('@core/ui/AppIcon.vue', () => ({ default: { template: '<span />' } }));

const cleanup: (() => void)[] = [];
afterEach(() => {
  cleanup
    .splice(0)
    .reverse()
    .forEach((close) => close());
  vi.clearAllMocks();
});

async function render() {
  state.document = {
    tabs: [
      {
        id: 'main',
        title: 'Main',
        widgets: [
          {
            id: 'metric',
            kind: 'analytics',
            x: 0,
            y: 0,
            width: 4,
            height: 2,
            analytics: {
              type: 'metric',
              objectKey: 'Client',
              aggregate: 'count',
              filters: [{ field: 'name', op: 'contains', value: 'Own' }],
            },
          },
        ],
      },
    ],
    startTab: 'main',
    filters: { Client: [{ field: 'name', op: 'contains', value: 'Legacy global' }] },
  };
  state.save.mockImplementation(async (_version: number, values: object) => ({
    version: 8,
    values,
  }));
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: DashboardPage }],
  });
  await router.push('/');
  await router.isReady();
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  const wrapper = mount(DashboardPage, {
    global: { plugins: [[VueQueryPlugin, { queryClient: cache }], router] },
  });
  cleanup.push(() => {
    wrapper.unmount();
    cache.clear();
  });
  await flushPromises();
  return wrapper;
}

it('keeps a single shared board tab row and never applies legacy dashboard filters', async () => {
  const wrapper = await render();
  expect(wrapper.findAllComponents(WidgetLayout)).toHaveLength(1);
  expect(wrapper.findAllComponents(BoardTabs)).toHaveLength(1);
  expect(wrapper.find('header button').exists()).toBe(false);
  expect(wrapper.text()).not.toContain('Глобальные фильтры');
  const widget = wrapper.getComponent(AnalyticsWidget);
  expect((widget.props() as { globalFilters?: unknown }).globalFilters).toBeUndefined();
  expect(widget.props('widget')?.analytics?.filters).toEqual([
    { field: 'name', op: 'contains', value: 'Own' },
  ]);
  expect(wrapper.find('.board-tabs [aria-label="Настройки виджетов"]').exists()).toBe(true);
  expect(wrapper.find('.board-tabs').text()).not.toContain('Сохранить');
});

it('places authoring actions in the existing tabs row and clears legacy filters on save', async () => {
  const wrapper = await render();
  const menu = wrapper.findAllComponents({ name: 'UDropdownMenu' }).find((item) => {
    const items = item.props('items') as { label: string }[];
    return items.some((entry) => entry.label === 'Настроить виджеты');
  })!;
  (menu.props('items') as { onSelect: () => void }[])[0]!.onSelect();
  await flushPromises();
  const row = wrapper.get('.board-tabs');
  expect(row.text()).toContain('Виджет');
  expect(row.text()).toContain('Сохранить');
  expect(row.text()).toContain('Отмена');
  await row
    .findAll('button')
    .find((button) => button.text() === 'Сохранить')!
    .trigger('click');
  await flushPromises();
  expect(state.patch).toHaveBeenCalledWith(
    { dashboard: { ...state.document, filters: {} } },
    { dashboard: state.document },
  );
  expect(wrapper.getComponent(AnalyticsWidget).props('widget')?.analytics?.filters).toEqual([
    { field: 'name', op: 'contains', value: 'Own' },
  ]);
  expect(wrapper.get('.board-tabs').text()).not.toContain('Сохранить');
});
