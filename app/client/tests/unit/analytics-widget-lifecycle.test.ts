// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import { useNotificationHistory } from '@core/shell/ui-state';
import { h } from 'vue';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import WidgetLayout from '@core/layouts/WidgetLayout.vue';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { fieldsPort, metadataPort, recordsPort, resourcesPort } from '@core/runtime/ports';
import { ResourcesApi } from '@core/resources/resources-api';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { configureLiveQueries, invalidateRecords } from '@core/query/invalidation';
import type { IHttpClient, RequestOptions } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import { object } from './fixtures';

vi.mock('@core/i18n/use-labels', async () => {
  const { ref } = await import('vue');
  return {
    useLabels: () => ({
      locale: ref('ru'),
      timeZone: ref('UTC'),
      t: (key: string) => key,
      field: (_object: string, key: string) => key,
      entity: (key: string) => key,
    }),
  };
});

let view: VueWrapper | undefined;
let cache: QueryClient | undefined;
beforeEach(() => {
  setActivePinia(createPinia());
  useNotificationHistory().clear();
});
afterEach(() => {
  view?.unmount();
  cache?.clear();
  vi.useRealTimers();
});

function metric(id: string, objectKey = 'WorkItem'): LayoutWidget {
  return {
    id,
    title: id,
    kind: 'analytics',
    x: 0,
    y: 0,
    width: 4,
    height: 2,
    analytics: { type: 'metric', objectKey, aggregate: 'count' },
  };
}
function layout(widgets: LayoutWidget[]): LayoutDocument {
  return {
    formatVersion: 4,
    entity: 'Home',
    kind: 'detail',
    left: [],
    tabs: [
      { id: 'visible', title: 'Visible', widgets },
      { id: 'hidden', title: 'Other tab', widgets: [] },
    ],
    startTab: 'visible',
  };
}
function aggregate(dependencies = ['WorkItem']) {
  return {
    items: [{ group: null, value: '7', rows: 7, nonNull: 7 }],
    truncated: false,
    dependencies,
  };
}
async function mountBoard(
  document: LayoutDocument,
  respond: (path: string, options?: RequestOptions) => Promise<unknown>,
  scope?: { objectKey: string; recordId: string },
) {
  const requests: { path: string; options?: RequestOptions }[] = [];
  const http: IHttpClient = {
    async request(path, decoder, options) {
      requests.push({ path, options });
      const value = path.startsWith('/api/metadata/objects/')
        ? { ...object(), key: path.split('/').at(-1) }
        : await respond(path, options);
      return decoder.parse(value);
    },
  };
  cache = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } });
  configureLiveQueries(cache);
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
  view = mount(WidgetLayout, {
    props: { layout: document, fields: [], objectKey: 'Home', board: true, activeTab: 'visible' },
    slots: {
      analytics: ({ widget }: { widget: LayoutWidget }) => h(AnalyticsWidget, { widget, scope }),
    },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: cache }]],
      provide: {
        [fieldsPort as symbol]: createFieldRuntime(),
        [recordsPort as symbol]: new RecordsApi(http),
        [resourcesPort as symbol]: new ResourcesApi(http),
        [metadataPort as symbol]: new MetadataApi(http),
      },
      stubs: { AppIcon: true, UDropdownMenu: true },
    },
  });
  await flushPromises();
  return { view, cache, requests };
}

it('uses current preset conditions and stops aggregating after the preset becomes inaccessible', async () => {
  const widget = metric('preset');
  const id = 'b64400a4-89dc-4557-8bab-e0668155d4a1';
  const condition = { field: 'name', op: 'eq', value: 'Demo' };
  widget.analytics!.presetId = id;
  let visible = true;
  const board = await mountBoard(layout([widget]), async (path) => {
    if (path.endsWith('/presets')) {
      const preset = {
        id,
        name: 'Selected',
        filters: [condition],
        shared: true,
        incremental: true,
        version: 1,
        editable: false,
        favorite: false,
      };
      return { items: visible ? [preset] : [], canManageShared: false };
    }
    return aggregate();
  });
  const reads = () => board.requests.filter((r) => r.path.endsWith('/aggregate'));
  expect(reads().map((r) => r.options?.body)).toEqual([
    expect.objectContaining({ filters: [condition] }),
  ]);
  visible = false;
  await board.cache.invalidateQueries({ queryKey: ['filter-presets'] });
  await flushPromises();
  await board.cache.invalidateQueries({ queryKey: ['records'] });
  expect(reads()).toHaveLength(1);
  expect(board.view.find('.analytics-widget__metric').exists()).toBe(false);
});

it('deduplicates mounted placements, cancels the last hidden consumer and stops removed widgets', async () => {
  let pending = true;
  const board = await mountBoard(
    layout([metric('one'), { ...metric('two'), x: 4 }]),
    async (_path, options) => {
      if (pending)
        return new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () =>
            reject(new DOMException('Aborted', 'AbortError')),
          );
        });
      return aggregate();
    },
  );
  const reads = () => board.requests.filter((item) => item.path.endsWith('/aggregate'));
  expect(board.view.findAllComponents(AnalyticsWidget)).toHaveLength(2);
  expect(reads()).toHaveLength(1);
  const signal = reads()[0]?.options?.signal;
  expect(signal?.aborted).toBe(false);
  await board.view.setProps({ layout: layout([metric('one')]) });
  expect(board.view.findAllComponents(AnalyticsWidget)).toHaveLength(1);
  expect(signal?.aborted).toBe(false);
  expect(reads()).toHaveLength(1);

  await board.view.setProps({ activeTab: 'hidden' });
  await flushPromises();
  expect(board.view.findAllComponents(AnalyticsWidget)).toHaveLength(0);
  expect(signal?.aborted).toBe(true);
  await invalidateRecords(board.cache, { WorkItem: ['changed'] });
  await flushPromises();
  expect(reads()).toHaveLength(1);

  pending = false;
  await board.view.setProps({ activeTab: 'visible' });
  await flushPromises();
  expect(board.view.findAll('.analytics-widget__metric').map((item) => item.text())).toEqual(['7']);
  expect(reads()).toHaveLength(2);
  await board.view.setProps({ layout: layout([]) });
  await invalidateRecords(board.cache, { WorkItem: ['changed-again'] });
  await flushPromises();
  expect(board.view.findAllComponents(AnalyticsWidget)).toHaveLength(0);
  expect(reads()).toHaveLength(2);
});

it('keeps the rendered result while a background refresh is pending, then replaces it', async () => {
  let resolve: ((value: unknown) => void) | undefined;
  let first = true;
  const board = await mountBoard(layout([metric('Counter')]), async () => {
    if (first) {
      first = false;
      return aggregate();
    }
    return new Promise((done) => {
      resolve = done;
    });
  });
  expect(board.view.find('.analytics-widget__metric').text()).toBe('7');
  const refreshing = invalidateRecords(board.cache, { WorkItem: ['changed'] });
  await flushPromises();
  expect(resolve).toBeTypeOf('function');
  expect(board.view.find('.analytics-widget__metric').text()).toBe('7');
  expect(board.view.text()).not.toContain('Загрузка');
  resolve!({ ...aggregate(), items: [{ group: null, value: '8', rows: 8, nonNull: 8 }] });
  await refreshing;
  await flushPromises();
  expect(board.view.find('.analytics-widget__metric').text()).toBe('8');
});

it('refreshes source and declared anchor dependencies without waking unrelated widgets', async () => {
  const widgets = [metric('Scoped'), { ...metric('Other source', 'Other'), x: 4 }];
  for (const widget of widgets) widget.analytics!.relationField = 'client';
  const board = await mountBoard(
    layout(widgets),
    async (path) => aggregate([path.includes('/Other/') ? 'Other' : 'WorkItem', 'Client']),
    {
      objectKey: 'Client',
      recordId: 'client-1',
    },
  );
  const reads = (key: string) =>
    board.requests.filter((item) => item.path === `/api/analytics/${key}/aggregate`);
  expect(reads('WorkItem')).toHaveLength(1);
  expect(reads('Other')).toHaveLength(1);
  expect(reads('WorkItem')[0]?.options?.body).toMatchObject({
    scope: { objectKey: 'Client', recordId: 'client-1', relationField: 'client' },
  });
  await invalidateRecords(board.cache, { Unrelated: ['u'] });
  await flushPromises();
  expect(reads('WorkItem')).toHaveLength(1);
  expect(reads('Other')).toHaveLength(1);
  await invalidateRecords(board.cache, { Client: ['client-1'] });
  await flushPromises();
  expect(reads('WorkItem')).toHaveLength(2);
  expect(reads('Other')).toHaveLength(2);
  await invalidateRecords(board.cache, { WorkItem: ['new-record-outside-the-visible-result'] });
  await flushPromises();
  expect(reads('WorkItem')).toHaveLength(3);
  expect(reads('Other')).toHaveLength(2);
});

it('isolates an unavailable source and shows refetch failure without turning stale values into zero', async () => {
  let fail = false;
  const board = await mountBoard(
    layout([metric('Healthy'), { ...metric('Unavailable', 'Removed'), x: 4 }]),
    async (path) => {
      if (path.includes('/Removed/'))
        throw new ApiError(403, 'AUTHORIZATION_DENIED', 'Source unavailable');
      if (fail) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'Temporarily unavailable');
      return aggregate();
    },
  );
  expect(useNotificationHistory().entries).toHaveLength(1);
  expect(useNotificationHistory().entries[0]).toMatchObject({
    humanCode: 'W102',
    description: 'У вас нет прав для выполнения этого действия.',
  });
  expect(board.view.findAll('.analytics-widget__metric').map((item) => item.text())).toEqual(['7']);
  fail = true;
  await invalidateRecords(board.cache, { WorkItem: ['changed'] });
  await flushPromises();
  expect(useNotificationHistory().entries).toHaveLength(2);
  expect(board.view.findAll('.analytics-widget__metric')).toHaveLength(0);
  expect(useNotificationHistory().entries[0]).toMatchObject({
    humanCode: 'E501',
    description: 'Повторите попытку, когда сервис станет доступен.',
  });
});

it('stops open-visit snapshot refresh when its tab is hidden', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const widget = metric('Duration');
  widget.analytics!.pipelineMetric = {
    pipelineId: '11111111-1111-4111-8111-111111111111',
    operation: 'stage_duration_avg',
  };
  const board = await mountBoard(layout([widget]), async () => ({
    ...aggregate(),
    items: [{ group: null, value: '42', rows: 1, nonNull: 1, openVisits: 1, unknownVisits: 0 }],
    historyAvailable: true,
    historyComplete: true,
    recordCount: 1,
    trackedRecords: 1,
    baselineRecords: 0,
    trackedFrom: '2026-10-15T00:00:00Z',
    snapshot: new Date().toISOString(),
    cohort: { from: null, to: null, timeZone: 'UTC', basis: 'entered_at', endExclusive: true },
    unit: 'seconds',
    operation: 'stage_duration_avg',
    stageLabels: {},
    stageOrder: [],
  }));
  const reads = () => board.requests.filter((item) => item.path.endsWith('/pipeline'));
  expect(reads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(60_000);
  await flushPromises();
  expect(reads()).toHaveLength(2);
  await board.view.setProps({ activeTab: 'hidden' });
  await vi.advanceTimersByTimeAsync(180_000);
  await flushPromises();
  expect(board.view.findAllComponents(AnalyticsWidget)).toHaveLength(0);
  expect(reads()).toHaveLength(2);
});

it('refreshes clock filters without live events and stops on a hidden tab', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const widget = metric('Due');
  widget.analytics!.filters = [
    { field: 'dueAt', op: 'lt', value: { $context: 'current_datetime' } },
  ];
  const board = await mountBoard(layout([widget]), async () => aggregate());
  const reads = () => board.requests.filter((item) => item.path.endsWith('/aggregate'));
  expect(reads()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1000);
  await flushPromises();
  expect(reads()).toHaveLength(2);
  await board.view.setProps({ activeTab: 'hidden' });
  await vi.advanceTimersByTimeAsync(5000);
  expect(reads()).toHaveLength(2);
});
