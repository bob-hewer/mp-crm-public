import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import RecordViewMenu from '@core/records/views/RecordViewMenu.vue';
import KanbanBoard from '@core/presentation/kanban/KanbanBoard.vue';
import RelatedViewWidget from '@core/relations/views/RelatedViewWidget.vue';
import AnalyticsWidget from '@core/analytics/AnalyticsWidget.vue';
import MiniTableSettings from '@platform/configuration/views/MiniTableSettings.vue';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';

const runtime = createRuntime();
runtime.cache.setQueryData(['session'], {
  authenticated: true,
  csrfToken: 'fixture',
  user: { id: 'fixture', values: {}, administrativePermissions: ['settings.write'] },
});
const mode = location.search.slice(1);
const target = object([
  field('name'),
  field('producer', 'relation'),
  field('stage', 'enum', { config: { options: [{ key: 'one', label: 'One' }] } }),
]);
target.ui.recordViews.kanban = { enabled: true, statusField: 'stage', createInOptions: [] };
target.relations = [
  {
    key: 'producer',
    field: 'producer',
    sourceObject: target.key,
    relatedObjects: ['Producer'],
    cardinality: 'one',
    kind: 'many_to_one',
    direction: 'forward',
  },
];
const producer = { ...object([field('code')]), key: 'Producer' };
const parent = { ...object([field('items', 'relation_many')]), key: 'Parent' };
parent.relations = [
  {
    key: 'items',
    field: 'items',
    sourceObject: parent.key,
    relatedObjects: [target.key],
    cardinality: 'many',
    kind: 'many_to_many',
    direction: 'forward',
  },
];
const detail: LayoutDocument = {
  formatVersion: 4,
  entity: target.key,
  kind: 'detail',
  left: [],
  tabs: [{ id: 'tab', widgets: [] }],
  startTab: 'tab',
  miniTableDefaults: { standard: { columns: ['name'] } },
};
target.detailLayout = detail;
const bundle = ref<ConfigurationBundle>({
  formatVersion: 1,
  entities: [],
  layouts: [detail],
  navigation: null,
  translations: {},
});
const widget = ref<LayoutWidget>({
  id: 'related',
  kind: 'relation',
  field: 'items',
  x: 0,
  y: 0,
  width: 12,
  height: 4,
  view: { views: ['table'], columns: mode === 'edit-table' ? ['name'] : ['name', 'producer.code'] },
});
const columns = ref<string[]>([]);
runtime.cache.setQueryData(['metadata', 'catalogue'], { objects: [target, producer] });
runtime.cache.setQueryData(['metadata', 'object', target.key], target);
const app = createApp({
  render: () =>
    h(UApp, null, {
      default: () =>
        mode === 'analytics'
          ? [
              h(AnalyticsWidget, {
                widget: {
                  id: 'analytics',
                  kind: 'analytics',
                  x: 0,
                  y: 0,
                  width: 12,
                  height: 4,
                  analytics: { type: 'records', objectKey: target.key, columns: ['producer.code'] },
                },
              }),
            ]
          : mode === 'kanban'
            ? [
                h(RecordViewMenu, {
                  metadata: target,
                  view: 'kanban',
                  preferences: {},
                  fields: [],
                  visibleColumns: [],
                  resizeEnabled: true,
                  kanbanFields: columns.value,
                  onPatch: (patch) => {
                    columns.value = patch.kanbanFields ?? [];
                  },
                }),
                h(KanbanBoard, {
                  active: true,
                  metadata: target,
                  filters: [],
                  layoutOverride: {
                    formatVersion: 3,
                    entity: target.key,
                    kind: 'kanban',
                    fields: [],
                  },
                  cardFields: columns.value,
                }),
              ]
            : [
                ...(mode === 'mini'
                  ? [
                      h(MiniTableSettings, {
                        fieldsOnly: true,
                        widget: widget.value,
                        targets: [target.key],
                        variant: 'standard',
                        bundle: bundle.value,
                        onChange: (next, changed) => {
                          bundle.value = next;
                          widget.value = changed;
                          runtime.cache.setQueryData(['metadata', 'object', target.key], {
                            ...target,
                            detailLayout: next.layouts[0],
                          });
                        },
                      }),
                    ]
                  : []),
                h(RelatedViewWidget, {
                  widget: widget.value,
                  metadata: parent,
                  record: {
                    objectKey: parent.key,
                    id: '00000000-0000-4000-8000-000000000001',
                    version: 1,
                    values: {},
                    deletedAt: null,
                  },
                  mini: mode === 'mini',
                  customize: mode === 'edit-table',
                  'onUpdate:view': (view) => {
                    widget.value = { ...widget.value, view };
                  },
                }),
              ],
    }),
});
runtime.install(app);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [
      { name: 'entity-settings', path: '/settings/:objectKey', component: { render: () => null } },
      { path: '/', component: { render: () => null } },
    ],
  }),
);
app.use(ui);
app.mount('#exchange');
