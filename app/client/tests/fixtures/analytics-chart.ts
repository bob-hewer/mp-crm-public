import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { createMemoryHistory, createRouter } from 'vue-router';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import AnalyticsChart from '@core/analytics/AnalyticsChart.vue';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import TaskMetrics from '@platform/tasks/TaskMetrics.vue';
import { initialAppearance } from '@core/preferences/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';

const query = new URLSearchParams(location.search);
const kind = query.get('chart');
const chart = kind === 'column' || kind === 'line' || kind === 'donut' ? kind : 'bar';
const legend = query.has('below') ? 'below' : 'hover';
const mode = query.get('mode') ?? 'chart';
const data = query.get('data') ?? 'mixed';
const locale = query.get('locale') ?? 'ru';
const width = ref(Number(query.get('width') ?? 320));
const height = ref(Number(query.get('height') ?? 160));
const items = [
  { label: 'Первая группа', value: 10, text: '10,00 EUR' },
  { label: 'Вторая группа', value: 5, text: '5,00 EUR' },
  { label: 'Значение отсутствует', value: null, text: 'Нет данных' },
  { label: 'Нулевое значение', value: 0, text: '0,00 EUR' },
  { label: 'Отрицательное значение', value: -5, text: '−5,00 EUR' },
  { label: 'Первая группа', value: 5, text: '5,00 EUR' },
];
const datasets = {
  mixed: items,
  empty: [],
  nonpositive: items.slice(2, 5),
  zero: [items[3]!],
  compact: [{ label: 'Итог', value: 1, text: '1,00 EUR' }, items[3]!],
  currency: [
    {
      label: 'Очень длинная подпись категории для узкого виджета',
      value: 1234567890123.45,
      text: '1\u00a0234\u00a0567\u00a0890\u00a0123,45\u00a0EUR',
    },
    { label: 'Итог', value: 0, text: '0,00 EUR' },
  ],
  duration: [
    {
      label: 'Очень длинная подпись категории для узкого виджета',
      value: 9876543210,
      text: '114311 д, 20 ч, 13 м',
    },
    items[3]!,
  ],
};
const changes = ref<number[]>([]);
const opened = ref(0);
const canFilter = !query.has('acl');
const source = object([
  field('name', 'text', { query: { filter: canFilter, sort: true, search: false } }),
  field('points', 'integer'),
]);
const task = { ...object([field('name')]), key: 'Task' };
const runtime = createRuntime();
runtime.cache.setQueryData(['session'], {
  authenticated: true,
  csrfToken: 'fixture',
  user: { id: 'fixture', values: {}, administrativePermissions: [] },
});
runtime.cache.setQueryData(['metadata', 'object', source.key], source);
runtime.cache.setQueryData(['metadata', 'object', task.key], task);
runtime.cache.setQueryData(['metadata', 'catalogue'], { objects: [source, task] });
runtime.cache.setQueryData(['preferences'], {
  version: 1,
  values: { ...initialAppearance, language: locale, timeZone: 'Europe/Moscow' },
});
const widget: LayoutWidget = {
  id: 'analytics-probe',
  kind: 'analytics',
  x: 0,
  y: 0,
  width: 4,
  height: 1.5,
  title: 'Отчёт',
  analytics: {
    type: 'chart',
    objectKey: source.key,
    aggregate: 'sum',
    field: 'points',
    groupBy: 'name',
    chart,
    legend,
    filters: [{ field: 'points', op: 'gt', value: '-10' }],
  },
};
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', component: { render: () => null } },
    { name: 'records', path: '/records/:objectKey', component: { render: () => null } },
    { name: 'tasks', path: '/tasks/:section', component: { render: () => null } },
  ],
});
router.afterEach((location) => {
  const state = router.options.history.state['metricFilter'];
  const output = document.querySelector('#route');
  if (output && typeof state === 'string') {
    const { name, filters } = JSON.parse(state);
    output.textContent = JSON.stringify({ path: location.path, name, filters });
  }
});
const app = createApp({
  render: () =>
    h(UApp, null, {
      default: () => [
        h(
          'button',
          {
            id: 'before',
            type: 'button',
            onClick: () => {
              width.value = 104;
              height.value = 65;
            },
          },
          'Resize compact',
        ),
        h(
          'main',
          {
            id: 'chart-frame',
            style: { display: 'flex', width: width.value + 'px', height: height.value + 'px' },
          },
          [
            mode === 'widget'
              ? h(AnalyticsWidget, { widget })
              : mode === 'tasks'
                ? h(TaskMetrics, {
                    filters: [{ field: 'name', op: 'contains', value: 'Сцена' }],
                    onOpen: () => opened.value++,
                  })
                : h(AnalyticsChart, {
                    items: datasets[data as keyof typeof datasets] ?? datasets.mixed,
                    chart,
                    legend,
                    interactive: canFilter,
                    onSelect: (index) => changes.value.push(index),
                  }),
          ],
        ),
        h('button', { id: 'after', type: 'button' }, 'End of chart'),
        h('output', { id: 'events' }, JSON.stringify(changes.value)),
        h('output', { id: 'opened' }, String(opened.value)),
        h('output', { id: 'route' }),
      ],
    }),
});
runtime.install(app);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(router);
app.use(ui);
app.mount('#probe');
