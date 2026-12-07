// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { ref } from 'vue';
import { mount, flushPromises, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import USelect from '@nuxt/ui/components/Select.vue';
import AnalyticsWidgetSettings from '@core/analytics/AnalyticsWidgetSettings.vue';
import AnalyticsChart from '@core/analytics/AnalyticsChart.vue';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import DateEditor from '@core/fields/views/DateEditor.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import ColorPicker from '@core/ui/ColorPicker.vue';
import { fieldsPort, metadataPort, recordsPort } from '@core/runtime/ports';
import { pipelinesPort } from '@core/pipelines/pipelines-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import type { IHttpClient, RequestOptions } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { field, object } from './fixtures';

const zone = ref('Europe/Moscow');
beforeEach(() => setActivePinia(createPinia()));
vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    locale: ref('ru'),
    timeZone: zone,
    t: (key: string) => key,
    field: (_object: string, key: string) => key,
    entity: (key: string) => key,
  }),
}));
vi.mock('@iconify/vue', () => ({ Icon: { template: '<span />' }, iconLoaded: () => true }));
let view: VueWrapper | undefined;
let cache: QueryClient | undefined;
afterEach(() => {
  view?.unmount();
  cache?.clear();
  zone.value = 'Europe/Moscow';
});
const durationWidget: LayoutWidget = {
  id: 'duration',
  kind: 'analytics',
  title: 'Average',
  x: 0,
  y: 0,
  width: 4,
  height: 1.5,
  analytics: { type: 'metric', objectKey: 'WorkItem', aggregate: 'avg', field: 'elapsed' },
};
async function render(widget = durationWidget, scopeObject?: string, failCatalogue = false) {
  const source = object([
    field(),
    field('elapsed', 'duration'),
    field('when', 'datetime'),
    field('groupable', 'integer', { query: { filter: false, sort: false, search: false } }),
  ]);
  const requests: { path: string; options?: RequestOptions }[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      requests.push({ path, options });
      if (path === '/api/metadata/objects' && failCatalogue) {
        failCatalogue = false;
        throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Metadata temporarily unavailable');
      }
      return decoder.parse(
        path === '/api/metadata/objects'
          ? { objects: [source], administrator: true, policyRevision: 1 }
          : path.startsWith('/api/metadata/objects/')
            ? source
            : {
                items: [{ group: null, value: '93643.5', rows: 2, nonNull: 2 }],
                truncated: false,
                dependencies: ['WorkItem'],
              },
      );
    },
  };
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  view = mount(AnalyticsWidgetSettings, {
    props: { modelValue: widget, scopeObject },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [fieldsPort as symbol]: createFieldRuntime(),
        [metadataPort as symbol]: new MetadataApi(http),
        [recordsPort as symbol]: new RecordsApi(http),
        [pipelinesPort as symbol]: { list: async () => ({ pipelines: [] }) },
      },
    },
  });
  await flushPromises();
  return { view, requests };
}
it('shows source catalogue failures through the shared error state and recovers on retry', async () => {
  const { view } = await render(durationWidget, undefined, true);
  const failure = useNotificationHistory().entries.find((entry) => entry.humanCode === 'E501');
  expect(failure?.description).toBe('Повторите попытку, когда сервис станет доступен.');
  expect(failure?.retryAvailable?.()).toBe(true);
  expect(view.findComponent(AnalyticsWidget).exists()).toBe(false);
  await failure!.retry!();
  await flushPromises();
  expect(view.find('[role="alert"]').exists()).toBe(false);
  expect(view.getComponent(AnalyticsWidget).get('.analytics-widget__metric').text()).toBe(
    '1 д, 2 ч, 0 м',
  );
});
it('can group on a readable field that cannot filter, but keeps its chart non-interactive', async () => {
  const { view } = await render({
    ...durationWidget,
    analytics: {
      type: 'chart',
      objectKey: 'WorkItem',
      aggregate: 'count',
      groupBy: 'groupable',
      chart: 'bar',
    },
  });
  const picker = view
    .findAllComponents(ExpressionSourcePicker)
    .find((item) => item.props('modelValue') === 'groupable')!;
  expect(picker.props('items').some((item) => item.value === 'groupable')).toBe(true);
  expect(view.getComponent(AnalyticsChart).props('interactive')).toBe(false);
  picker.vm.$emit('update:modelValue', 'name');
  await flushPromises();
  expect(view.getComponent(AnalyticsChart).props('interactive')).toBe(true);
});
it('previews the actual formatted widget and reacts to draft title, color, height and filters before saving', async () => {
  const { view, requests } = await render();
  const preview = view.getComponent(AnalyticsWidget);
  expect(preview.get('.analytics-widget__metric').text()).toBe('1 д, 2 ч, 0 м');
  await view.get('input[placeholder="Название виджета"]').setValue('New title');
  await view.getComponent(ColorPicker).vm.$emit('update:modelValue', '#123456');
  await view
    .findAllComponents(USelect)
    .find((select) =>
      (select.props() as { items?: unknown[] }).items?.some(
        (item) =>
          typeof item === 'object' && item !== null && 'value' in item && item.value === 0.5,
      ),
    )!
    .vm.$emit('update:modelValue', 2.5);
  view
    .getComponent(FilterBuilder)
    .vm.$emit('update:modelValue', [{ field: 'name', op: 'contains', value: 'Draft' }]);
  await flushPromises();
  expect(preview.get('h3').text()).toBe('New title');
  expect(preview.get('.analytics-widget__metric').attributes('style')).toContain('color: #123456');
  expect(preview.props('widget').height).toBe(2.5);
  expect(
    requests.filter((request) => request.path.endsWith('/aggregate')).at(-1)?.options?.body,
  ).toMatchObject({ filters: [{ field: 'name', op: 'contains', value: 'Draft' }] });
  expect(view.emitted('save')).toBeUndefined();
  await view
    .findAll('button')
    .find((button) => button.text() === 'Применить')!
    .trigger('click');
  expect(view.emitted('save')?.[0]?.[0]).toMatchObject({
    title: 'New title',
    height: 2.5,
    analytics: { textColor: '#123456' },
  });
});
it('uses the existing date editor in profile timezone and blocks nonexistent local times', async () => {
  const { view } = await render(
    {
      ...durationWidget,
      analytics: {
        type: 'metric',
        objectKey: 'WorkItem',
        pipelineMetric: {
          pipelineId: '11111111-1111-4111-8111-111111111111',
          operation: 'stage_duration_avg',
          from: '2026-10-15T00:00:00Z',
        },
      },
    },
    'WorkItem',
  );
  const inputs = view.findAllComponents(DateEditor);
  expect(inputs).toHaveLength(2);
  expect(inputs[0]!.props('input')).toBe('2026-10-15T03:00:00');
  const apply = view.findAll('button').find((button) => button.text() === 'Применить')!;
  expect(apply.attributes('disabled')).toBeUndefined();
  await inputs[0]!.vm.$emit('incomplete', true);
  await inputs[1]!.vm.$emit('incomplete', true);
  await flushPromises();
  expect(apply.attributes('disabled')).toBeDefined();
  await inputs[0]!.vm.$emit('incomplete', false);
  await flushPromises();
  expect(apply.attributes('disabled')).toBeDefined();
  await inputs[1]!.vm.$emit('incomplete', false);
  await flushPromises();
  expect(apply.attributes('disabled')).toBeUndefined();
  zone.value = 'Europe/Berlin';
  await flushPromises();
  inputs[0]!.vm.$emit('change', '2026-03-29T02:30:00');
  await flushPromises();
  expect(
    useNotificationHistory().entries.some((entry) => entry.description === 'invalidDate'),
  ).toBe(true);
  expect(
    view
      .findAll('button')
      .find((button) => button.text() === 'Применить')!
      .attributes('disabled'),
  ).toBeDefined();
});

it('preserves hidden titles and alignment through preview and save', async () => {
  const { view } = await render({
    ...durationWidget,
    hideTitle: true,
    analytics: { ...durationWidget.analytics!, alignment: 'right' },
  });
  const preview = view.getComponent(AnalyticsWidget);
  expect(preview.find('h3').exists()).toBe(false);
  expect(preview.get('.analytics-widget__metric').attributes('style')).toContain(
    'text-align: right',
  );
  await view
    .findAll('button')
    .find((button) => button.text() === 'Применить')!
    .trigger('click');
  expect(view.emitted('save')?.[0]?.[0]).toMatchObject({
    hideTitle: true,
    analytics: { alignment: 'right' },
  });
});
