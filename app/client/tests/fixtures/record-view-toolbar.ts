import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import RecordTable from '@core/records/views/RecordTable.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import { recordActionsPort } from '@core/records/action-port';
import type { RecordView } from '@core/records/record-workspace-preferences';
import { createRuntime } from '../../src/bootstrap/runtime';
import BulkEditDialog from '@core/records/views/BulkEditDialog.vue';
import { field, object } from '../unit/fixtures';

const runtime = createRuntime();
const metadata = object([
  field(),
  field('notes', 'short_text'),
  field('phone', 'phone'),
  field('owner', 'relation'),
]);
metadata.relations = [
  {
    sourceObject: metadata.key,
    key: 'owner',
    field: 'owner',
    kind: 'many_to_one',
    direction: 'forward',
    relatedObjects: ['User'],
    cardinality: 'one',
  },
];
const recordIds = Array.from({ length: 501 }, (_, index) => String(index));
const selectionFixture = new URLSearchParams(location.search).has('selection');
const rows = recordIds.slice(0, 2).map((id) => ({
  id,
  objectKey: metadata.key,
  version: 1,
  deletedAt: null,
  values: { name: `Запись ${id}` },
}));
const selected = ref<string[]>([]);
const dialog = ref<'edit' | 'owner'>();
const result = ref('');
metadata.ui.recordViews.kanban.enabled = true;
metadata.ui.recordViews.calendar.enabled = true;
const view = ref<RecordView>(selectionFixture ? 'table' : 'calendar');
const search = ref('');
const app = createApp({
  render: () =>
    h(UApp, null, {
      default: () =>
        h('main', { class: 'records-split', style: 'padding:10px' }, [
          h('section', { class: 'records-split__list', style: 'padding:0' }, [
            h('div', { class: 'page-actions' }, [
              h(
                RecordViewToolbar,
                {
                  metadata,
                  view: view.value,
                  search: search.value,
                  filters: [],
                  canCreate: true,
                  selectedIds: selected.value,
                  selectionTotal: recordIds.length,
                  canEditSelection: true,
                  canAssignSelection: true,
                  canDelete: true,
                  onSelectAll: () => (selected.value = [...recordIds]),
                  onClearSelection: () => (selected.value = []),
                  onEditSelection: () => (dialog.value = 'edit'),
                  onAssignSelection: () => (dialog.value = 'owner'),
                  calendarState: { view: 'month', title: 'Октябрь 2026', todayVisible: true },
                  'onUpdate:view': (value: RecordView) => (view.value = value),
                  'onUpdate:search': (value: string) => (search.value = value),
                },
                {
                  settings: () =>
                    h(UButton, {
                      size: 'sm',
                      color: 'neutral',
                      variant: 'ghost',
                      icon: 'i-tabler-adjustments-horizontal',
                      'aria-label': 'Настройки представления',
                    }),
                },
              ),
              dialog.value
                ? h(BulkEditDialog, {
                    metadata,
                    visibleFields: ['name', 'phone'],
                    ownerField: 'owner',
                    mode: dialog.value,
                    busy: false,
                    onCancel: () => (dialog.value = undefined),
                    onSubmit: (values) => {
                      result.value = JSON.stringify(values);
                      dialog.value = undefined;
                    },
                  })
                : null,
              h('output', result.value),
            ]),
            selectionFixture && view.value === 'table'
              ? h(RecordTable, {
                  metadata,
                  records: rows,
                  layout: {
                    formatVersion: 3,
                    entity: metadata.key,
                    kind: 'list',
                    fields: ['name'],
                  },
                  selected: new Set(selected.value),
                  onToggleRecord: ({ id }: RecordEnvelope) => {
                    selected.value = selected.value.includes(id)
                      ? selected.value.filter((key) => key !== id)
                      : [...selected.value, id];
                  },
                })
              : null,
          ]),
        ]),
    }),
});
runtime.install(app);
app.provide(recordActionsPort, {
  list: async (_, surface) => ({
    items:
      surface === 'selection'
        ? [
            {
              workflowId: 'selection-action',
              versionId: 'version',
              key: 'approve',
              label: 'Согласовать',
              icon: 'check',
              color: 'neutral',
              target: 'selection',
              position: 0,
            },
            {
              workflowId: 'selection-notify',
              versionId: 'version',
              key: 'notify',
              label: 'Уведомить',
              icon: 'bell',
              color: 'primary',
              variant: 'outline',
              target: 'selection',
              position: 1,
            },
          ]
        : [],
  }),
  invoke: async (_, __, ids) => {
    result.value = JSON.stringify(ids);
    return { runId: 'run', status: 'queued' };
  },
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/:pathMatch(.*)*', component: { render: () => null } }],
  }),
);
app.use(ui);
app.mount('#toolbar');
