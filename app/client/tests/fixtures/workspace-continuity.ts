import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { useLayoutEditorMode } from '@core/shell/use-layout-editor-mode';
import DashboardPage from '@core/shell/DashboardPage.vue';
import LayoutEditorActions from '@platform/configuration/views/LayoutEditorActions.vue';
import SidebarNavigation from '@core/shell/SidebarNavigation.vue';
import { NavigationAuthoringAdapter } from '@platform/configuration/application/navigation-authoring-adapter';
import { layoutEditorPort, navigationAuthoringPort } from '@core/runtime/ports';
import { LayoutDraftPreview } from '@platform/configuration/application/layout-draft-preview';
import LayoutPlayground from './LayoutPlayground.vue';
import { UserNotificationsApi, userNotificationsPort } from '@core/ui/user-notifications-api';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory, RouterView } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import ApplicationUpdate from '@core/ui/ApplicationUpdate.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';
import { metadataPort, recordsPort, presentationsPort } from '@core/runtime/ports';
import { recordActionsPort } from '@core/records/action-port';
import { RecordsApi } from '@core/records/records-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { PresentationsApi } from '@core/presentation/presentations-api';
import { workspaceIdentity } from '@core/routing/routes';
import { collaborationPort, CollaborationApi } from '@core/collaboration/api';
import type { IHttpClient } from '@core/http/i-http-client';
import { ApiError } from '@core/http/errors';
import type { RecordEnvelope } from '@core/records/contracts';
import { installDragFeedback } from '@core/ui/drag-feedback';
import { optimisticKanbanRows } from '@core/presentation/kanban/optimistic-move';
import type { Placement } from '@core/presentation/contracts';
import RecordListPage from '@core/records/views/RecordListPage.vue';
import { preferencesPort } from '@core/runtime/ports';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { usePreferences } from '@core/preferences/use-preferences';
import { useAppearance } from '@core/preferences/use-appearance';
import { provideMobileLayout } from '@core/layouts/use-mobile-layout';
import { initialAppearance } from '@core/preferences/contracts';
import { configurationPort } from '@platform/configuration/ports';
import RecordLayoutAuthoring from '@platform/configuration/views/RecordLayoutAuthoring.vue';
import { recordLayoutAuthoringPort } from '@core/runtime/ports';
import { sessionPort } from '@core/runtime/ports';
import { AuthApi } from '@core/auth/auth-api';
import { resourcesPort } from '@core/runtime/ports';
import { ResourcesApi } from '@core/resources/resources-api';
import { layoutSchema } from '@core/layouts/contracts';
import { authoringFixture } from './configuration-authoring';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import { FieldHighlights, fieldHighlightsPort } from '@core/fields/field-highlight';
import { dashboardSchema } from '@core/analytics/dashboard-contracts';
const options = [
  { key: 'todo', label: 'В работе', color: '#0066cc' },
  { key: 'locked', label: 'Недоступно', color: '#888888' },
  { key: 'done', label: 'Готово', color: '#008800' },
];
const metadata = object([
  field('name', 'short_text', { required: true }),
  field('status', 'enum', { config: { options } }),
  field('start', 'datetime'),
  field('end', 'datetime'),
]);
const summaryImage = new URLSearchParams(location.search).get('summaryImage');
if (summaryImage === 'avatar' || summaryImage === 'cover')
  metadata.fields.push(field('recordImage', 'image', { config: { mode: summaryImage } }));
metadata.ui.recordOpenMode = 'side_panel';
metadata.ui.recordViews.kanban = { enabled: true, statusField: 'status', createInOptions: [] };
metadata.ui.recordViews.calendar = {
  enabled: true,
  defaultView: 'month',
  startField: 'start',
  endField: 'end',
};
const record: RecordEnvelope = {
  objectKey: 'WorkItem',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
  values: {
    name: 'Проверка контекста',
    status: 'todo',
    start: '2026-09-27T10:00:00Z',
    end: '2026-09-27T11:00:00Z',
  },
};
const tableCount = Math.min(
  100,
  Math.max(1, Number(new URLSearchParams(location.search).get('tableRows')) || 1),
);
const tableRecords: RecordEnvelope[] = Array.from({ length: tableCount }, (_, index) =>
  index === 0
    ? record
    : {
        ...record,
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
        values: { ...record.values, name: `Проверка контекста ${index + 1}` },
      },
);
const kanbanCount = Math.min(
  100,
  Math.max(3, Number(new URLSearchParams(location.search).get('kanbanRows')) || 3),
);
let boardRecords: RecordEnvelope[] = [
  record,
  ...Array.from({ length: kanbanCount - 1 }, (_, offset) => {
    const index = offset + 2;
    const name = `Карточка ${index}`;
    return {
      ...record,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      values: {
        ...record.values,
        name:
          kanbanCount > 3 && index % 4 === 0 ? `${name} ${'Длинное название '.repeat(5)}` : name,
      },
    };
  }),
];
installDragFeedback();
const layout = (kind: string) => ({
  formatVersion: 3,
  entity: 'WorkItem',
  kind,
  blocks: [
    {
      key: 'main',
      rows: [
        {
          key: 'row',
          columns: [
            { key: 'name', fields: ['name'] },
            { key: 'status', fields: ['status'] },
          ],
        },
      ],
    },
  ],
});
const sidebarFixture = new URLSearchParams(location.search).has('sidebar');
const navId = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const authoring = authoringFixture(
  metadata,
  layoutSchema.parse(layout('detail')),
  sidebarFixture
    ? [
        { id: navId(1), kind: 'section', label: 'Production', parentId: null },
        { id: navId(2), kind: 'link', label: 'Sessions', target: '/sessions', parentId: null },
        { id: navId(3), kind: 'folder', label: 'Schedule', parentId: null },
        { id: navId(4), kind: 'link', label: 'Calendar link', target: '/schedule', parentId: null },
        { id: navId(5), kind: 'link', label: 'Archive link', target: '/archive', parentId: null },
      ]
    : null,
);
const log = ref<string[]>([]);
const failure = ref(false);
const dashboardQuery = new URLSearchParams(location.search);
const dashboardGeometry = dashboardQuery.has('dashboardGeometry');
const dashboardStack = dashboardQuery.has('dashboardStack');
let aggregateCount = 40;
let preferences = {
  version: 0,
  values: {
    ...initialAppearance,
    ...(new URLSearchParams(location.search).has('viewportWidths')
      ? { records: { WorkItem: { widths: { name: 1100, status: 320 } } } }
      : {}),
    ...(dashboardStack
      ? {
          theme: dashboardQuery.has('dark') ? ('dark' as const) : ('light' as const),
          interfaceMode: dashboardQuery.has('mobile') ? ('mobile' as const) : ('desktop' as const),
          dashboard: dashboardSchema.parse({
            tabs: [
              {
                id: 'main',
                title: 'Основное',
                widgets: [
                  {
                    id: 'records',
                    title: 'Записи',
                    x: 5,
                    y: 2,
                    width: 7,
                    height: 3,
                    analytics: { type: 'records', columns: ['name'] },
                  },
                  {
                    id: 'chart',
                    title: 'График',
                    x: 6,
                    y: 0,
                    width: 6,
                    height: 2,
                    analytics: { type: 'chart', chart: 'column', groupBy: 'status' },
                  },
                  {
                    id: 'activity',
                    title: 'Активность',
                    x: 0,
                    y: 2,
                    width: 5,
                    height: 2,
                    analytics: { type: 'activity' },
                  },
                  {
                    id: 'metric',
                    title: 'Счётчик',
                    x: 0,
                    y: 0,
                    width: 6,
                    height: 1.5,
                    analytics: { type: 'metric' },
                  },
                ].map((widget) => ({
                  ...widget,
                  kind: 'analytics',
                  analytics: { objectKey: 'WorkItem', aggregate: 'count', ...widget.analytics },
                })),
              },
            ],
            startTab: 'main',
            filters: {},
          }),
        }
      : dashboardGeometry
        ? {
            dashboard: dashboardSchema.parse({
              tabs: [
                {
                  id: 'main',
                  title: 'Основное',
                  widgets: ['Первый', 'Второй'].map((title, index) => ({
                    id: `metric-${index}`,
                    title,
                    kind: 'analytics',
                    x: index * 6,
                    y: 0,
                    width: 6,
                    height: 1.5,
                    analytics: { objectKey: 'WorkItem', type: 'metric', aggregate: 'count' },
                  })),
                },
              ],
              startTab: 'main',
              filters: {},
            }),
          }
        : {}),
  },
};
// All requests, including mutations, stay inside this fixture.
const http: IHttpClient = {
  async request(path, decoder, request) {
    if (sidebarFixture && path === '/api/ui/navigation')
      return decoder.parse({
        entries: authoring.navigation,
        configured: true,
        administration: true,
        policyRevision: 1,
      });
    if (path.startsWith('/api/notifications/favorites/')) return decoder.parse({ enabled: false });
    if (path.endsWith('/creation-title-number')) return decoder.parse({ number: 1 });
    if (path === '/api/records/WorkItem' && request?.method === 'POST') {
      sessionStorage.setItem('fixture-created-record', JSON.stringify(request.body));
    }
    if (path.startsWith('/api/ui/translations/'))
      return decoder.parse({ locale: path.split('/').at(-1), common: {}, entities: {} });
    if (path === '/api/auth/session')
      return decoder.parse({
        authenticated: true,
        csrfToken: 'fixture-only',
        expiresAt: '2099-01-01',
        user: {
          ...record,
          objectKey: 'User',
          values: { displayName: 'Fixture user', isSystemAdministrator: true },
        },
      });
    if (path.includes('/collaboration/'))
      return decoder.parse({ items: [], authors: [], nextCursor: null, total: 0 });
    const body = request?.body as
      | {
          search?: string;
          values?: Record<string, unknown>;
          optionKey?: string;
          recordId?: string;
          placement?: Placement;
          offset?: number;
          limit?: number;
        }
      | undefined;
    if (path === '/api/ui/preferences') {
      if (request?.method === 'PUT')
        preferences = {
          version: preferences.version + 1,
          values: { ...preferences.values, ...body?.values },
        };
      if ((dashboardGeometry || dashboardStack) && request?.method === 'PUT')
        sessionStorage.setItem('fixture-dashboard', JSON.stringify(preferences.values.dashboard));
      return decoder.parse(preferences);
    }
    if ((dashboardGeometry || dashboardStack) && path === '/api/analytics/WorkItem/aggregate') {
      aggregateCount++;
      return decoder.parse({
        items: [{ group: null, value: String(aggregateCount), rows: aggregateCount, nonNull: 0 }],
        truncated: false,
      });
    }
    if (dashboardStack && path === '/api/analytics/WorkItem/activity')
      return decoder.parse({
        items: [
          {
            id: 'activity',
            recordId: record.id,
            createdAt: '2026-09-27T09:00:00Z',
            eventType: 'updated',
            fields: ['name'],
          },
        ],
      });
    if (path.includes('/changes?')) return decoder.parse({ record, fields: [], authors: [] });
    log.value = [...log.value.slice(-9), path + (body?.search ? ' search=' + body.search : '')];
    if (failure.value && !path.includes('/metadata/') && !path.includes('/layouts/'))
      throw new ApiError(503, 'UNAVAILABLE', 'Тестовая ошибка обновления');
    if (path.includes('/metadata/objects/')) return decoder.parse(metadata);
    if (path.includes('/layouts/')) {
      const kind = path.split('/').at(-1)!;
      return decoder.parse(kind === 'detail' ? authoring.layout : layout(kind));
    }
    const matches =
      !body?.search ||
      String(record.values['name']).toLowerCase().includes(body.search.toLowerCase());
    if (path.endsWith('/table/query'))
      return decoder.parse({
        items: matches
          ? tableRecords.slice(body?.offset ?? 0, (body?.offset ?? 0) + (body?.limit ?? 50))
          : [],
        total: matches ? tableRecords.length : 0,
        policyRevision: 1,
        layout: layout('list'),
      });
    if (path.endsWith('/kanban/board'))
      return decoder.parse({
        objectKey: 'WorkItem',
        statusField: 'status',
        boardRevision: 1,
        policyRevision: 1,
        columns: options.map((option) => ({
          kind: 'option',
          optionKey: option.key,
          label: option.label,
          count: boardRecords.filter((r) => r.values['status'] === option.key).length,
          canCreate: true,
          canDrop: option.key !== 'locked',
        })),
        pages: options.map((option) => ({
          optionKey: option.key,
          items: matches ? boardRecords.filter((r) => r.values['status'] === option.key) : [],
          hasMore: false,
          offset: 0,
          boardRevision: 1,
          policyRevision: 1,
        })),
      });
    if (path.endsWith('/kanban/columns'))
      return decoder.parse({
        objectKey: 'WorkItem',
        statusField: 'status',
        boardRevision: 1,
        policyRevision: 1,
        columns: options.map((option) => ({
          kind: 'option',
          optionKey: option.key,
          label: option.label,
          count: boardRecords.filter((r) => r.values['status'] === option.key).length,
          canCreate: true,
          canDrop: option.key !== 'locked',
        })),
      });
    if (path.endsWith('/kanban/cards'))
      return decoder.parse({
        items: matches ? boardRecords.filter((r) => r.values['status'] === body?.optionKey) : [],
        hasMore: false,
        offset: 0,
        boardRevision: 1,
        policyRevision: 1,
      });
    if (path.endsWith('/kanban/move')) {
      log.value.push(`move ${body?.recordId} ${JSON.stringify(body?.placement)}`);
      const moving = boardRecords.find((r) => r.id === body?.recordId)!;
      const option = body?.optionKey ?? 'todo';
      const source = String(moving.values['status']);
      moving.values = { ...moving.values, status: option };
      moving.version++;
      boardRecords = [
        ...boardRecords.filter((r) => r.values['status'] !== option),
        ...optimisticKanbanRows(
          boardRecords.filter((r) => r.values['status'] === option),
          option,
          {
            record: moving,
            sourceOption: source,
            targetOption: option,
            placement: body?.placement ?? { kind: 'end' },
            sequence: 1,
          },
        ),
      ];
      return decoder.parse({
        id: moving.id,
        version: moving.version,
        boardRevision: 1,
        changed: true,
      });
    }
    if (path.endsWith('/calendar/query'))
      return decoder.parse({
        events: matches
          ? [
              {
                recordId: record.id,
                recordVersion: 1,
                title: record.values['name'],
                start: record.values['start'],
                endExclusive: record.values['end'],
                allDay: false,
              },
            ]
          : [],
        timeZone: 'UTC',
        defaultView: 'month',
        policyRevision: 1,
      });
    if (path.endsWith('/preview')) return decoder.parse({ values: body?.values ?? {} });
    if (request?.method === 'PATCH') {
      record.values = { ...record.values, ...body?.values };
      record.version++;
    }
    return decoder.parse(record);
  },
};
const runtime = createRuntime();
const highlights = new FieldHighlights();
const editing = new FieldEditing(runtime.cache, highlights);
editing.attach((raw) => {
  const frame = JSON.parse(raw);
  queueMicrotask(() => editing.receive({ type: 'field.ack', requestId: frame.requestId }));
  return true;
});
editing.connected();
window.addEventListener('pagehide', () => editing.clear());
runtime.cache.setQueryData(['session'], {
  authenticated: true,
  csrfToken: 'fixture-only',
  expiresAt: '2099-01-01',
  user: {
    ...record,
    objectKey: 'User',
    values: { displayName: 'Fixture user', isSystemAdministrator: true },
  },
});
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    {
      path: '/fixture-layout',
      component: {
        render: () => h(LayoutPlayground, { metadata, layout: layoutSchema.parse(layout('list')) }),
      },
    },
    { path: '/calendar', name: 'calendar', component: { render: () => null } },
    {
      path: '/',
      name: 'dashboard',
      component: dashboardStack
        ? defineComponent({
            setup() {
              const { values } = usePreferences();
              provideMobileLayout(() => values.value.interfaceMode);
              useAppearance();
              return () => h(DashboardPage);
            },
          })
        : DashboardPage,
    },
    { path: '/records/:objectKey', name: 'records', component: RecordListPage },
    { path: '/records/:objectKey/:recordId', name: 'record-detail', component: RecordListPage },
    {
      path: '/settings/objects/:objectKey',
      name: 'entity-settings',
      component: { template: '<div />' },
    },
  ],
});
await router.push(
  dashboardStack
    ? '/'
    : new URLSearchParams(location.search).has('layoutEditor')
      ? '/fixture-layout'
      : '/records/WorkItem',
);
const app = createApp(
  defineComponent({
    setup: () => () =>
      h(
        UApp,
        {},
        {
          default: () =>
            new URLSearchParams(location.search).has('viewportWidths')
              ? h('section', { class: 'app-main' }, [
                  h('header', { class: 'app-header' }, 'Table viewport'),
                  h('div', { class: 'app-body' }, [
                    h('main', { class: 'app-content' }, [h('div', [h(RouterView)])]),
                  ]),
                ])
              : [
                  useLayoutEditorMode().value && h(LayoutEditorActions),
                  location.search.includes('client-update') && h(ApplicationUpdate),
                  h('aside', { class: 'p-3 flex gap-3', 'aria-label': 'Fixture controls' }, [
                    h('button', { onClick: () => router.push('/') }, 'Открыть главную'),
                    h(
                      'button',
                      { onClick: () => router.push('/records/WorkItem') },
                      'Открыть таблицу',
                    ),
                    h(
                      'button',
                      {
                        onClick: () => {
                          failure.value = !failure.value;
                        },
                      },
                      failure.value ? 'Восстановить сеть' : 'Ошибка сети',
                    ),
                    h(
                      'button',
                      {
                        onClick: () => runtime.cache.invalidateQueries({ queryKey: ['records'] }),
                      },
                      'Фоновое обновление',
                    ),
                    h(
                      'button',
                      { onClick: () => router.replace({ query: { view: 'kanban' } }) },
                      'Тест перехода с открытой формой',
                    ),
                    h(
                      'button',
                      {
                        onClick: () => {
                          const mode = useLayoutEditorMode();
                          mode.value = !mode.value;
                        },
                      },
                      'Режим редактора',
                    ),
                  ]),
                  sidebarFixture
                    ? h('aside', { style: 'width:260px' }, [h(SidebarNavigation)])
                    : h(
                        RouterView,
                        {},
                        {
                          default: ({
                            Component,
                            route,
                          }: {
                            Component: object;
                            route: Parameters<typeof workspaceIdentity>[0];
                          }) => h(Component, { key: workspaceIdentity(route) }),
                        },
                      ),
                  h(
                    'pre',
                    { class: 'p-4 text-xs', 'aria-label': 'Requests' },
                    log.value.join('\n'),
                  ),
                ],
        },
      ),
  }),
);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(fieldEditingPort, editing);
app.provide(fieldHighlightsPort, highlights);
app.provide(metadataPort, new MetadataApi(http));
app.provide(recordsPort, new RecordsApi(http));
app.provide(userNotificationsPort, new UserNotificationsApi(http));
app.provide(presentationsPort, new PresentationsApi(http));
app.provide(collaborationPort, new CollaborationApi(http));
app.provide(preferencesPort, new PreferencesApi(http));
app.provide(configurationPort, authoring.ports);
if (sidebarFixture)
  app.provide(
    navigationAuthoringPort,
    new NavigationAuthoringAdapter(authoring.ports.api, authoring.ports.draft),
  );
const preview = new LayoutDraftPreview(authoring.ports.draft);
app.provide(layoutEditorPort, {
  dashboard: authoring.ports.draft.dashboard,
  editing: () => authoring.ports.draft.layoutEditing.value,
  actions: LayoutEditorActions,
  hasChanges: () => !!authoring.ports.draft.session.value?.dirty,
  busy: () => authoring.ports.draft.busy.value,
  kanban: (columns, descriptor) => preview.kanban(columns, descriptor),
  table: (source, keys, size) => preview.table(source, keys, size),
  layout: (source, descriptor, template) => preview.layout(source, descriptor, template),
  metadata: (source) => preview.metadata(source),
});
app.provide(recordLayoutAuthoringPort, RecordLayoutAuthoring);
app.provide(sessionPort, { api: new AuthApi(http), coordinator: runtime.session });
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(recordActionsPort, {
  list: async () => ({ items: [] }),
  invoke: async () => {
    throw new Error('No fixture actions');
  },
});
app.use(router);
app.use(ui);
app.mount('#workspace');
