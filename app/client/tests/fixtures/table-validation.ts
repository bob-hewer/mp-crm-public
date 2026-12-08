import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import { FieldHighlights } from '@core/fields/field-highlight';
import { ApiError } from '@core/http/errors';
import { recordUpdateCommand } from '@core/records/record-update-command';
import RecordTable from '@core/records/views/RecordTable.vue';
import type { RecordEnvelope } from '@core/records/contracts';
import { useNotificationHistory } from '@core/shell/ui-state';
import { initialAppearance } from '@core/preferences/contracts';
import { field, object } from '../unit/fixtures';

const runtime = createRuntime();
const metadata = object([field(), field('email', 'email')]);
const query = new URLSearchParams(location.search);
const rowCount = Math.min(100, Math.max(2, Number(query.get('rows')) || 2));
const rows = ref<RecordEnvelope[]>(
  Array.from({ length: rowCount }, (_, offset) => {
    const index = offset + 1;
    return {
      objectKey: metadata.key,
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      version: 1,
      values: { name: `Запись ${index}`, email: `saved${index}@example.com` },
      deletedAt: null,
    };
  }),
);
runtime.cache.setQueryData(['metadata', 'object', metadata.key], metadata);
runtime.cache.setQueryData(['preferences'], {
  version: 1,
  values: { ...initialAppearance, language: 'ru' },
});
const editing = new FieldEditing(runtime.cache, new FieldHighlights());
editing.attach((raw) => {
  const frame = JSON.parse(raw) as { requestId: string };
  queueMicrotask(() => editing.receive({ type: 'field.ack', requestId: frame.requestId }));
  return true;
});
editing.connected();
window.addEventListener('pagehide', () => editing.clear());
const popup = query.has('popup');
const app = createApp(
  defineComponent({
    setup() {
      const density = ref<'small' | 'medium' | 'large'>('small');
      const notifications = useNotificationHistory();
      notifications.clear();
      const content = () => [
        h('h2', { tabindex: -1 }, 'Редактирование таблицы'),
        h(
          'select',
          {
            'aria-label': 'Высота строки',
            value: density.value,
            onChange: (event: Event) => {
              density.value = (event.target as HTMLSelectElement).value as typeof density.value;
            },
          },
          ['small', 'medium', 'large'].map((value) => h('option', { value }, value)),
        ),
        h(
          RecordTable,
          {
            metadata,
            records: rows.value,
            rowHeight: density.value,
            style: rowCount > 2 ? { maxHeight: '320px' } : undefined,
            layout: {
              formatVersion: 3,
              entity: metadata.key,
              kind: 'list',
              fields: ['name', 'email'],
            },
          },
          { actions: () => h('span') },
        ),
        h('output', { 'data-saved-email': '' }, String(rows.value[0]!.values['email'])),
        h('span', { 'data-notifications': '' }, String(notifications.entries.length)),
      ];
      return () =>
        h(
          UApp,
          {},
          {
            default: () =>
              popup
                ? h(
                    UModal,
                    { open: true, title: 'Связанная таблица', ui: { content: 'sm:max-w-4xl' } },
                    { body: content },
                  )
                : h('main', { class: 'p-4', style: 'width:900px' }, content()),
          },
        );
    },
  }),
);
runtime.install(app);
app.provide(fieldEditingPort, editing);
app.provide(recordUpdateCommand, {
  objectKey: metadata.key,
  async update(record, values) {
    if (values['email'] === 'taken@example.com')
      throw new ApiError(422, 'VALIDATION_FAILED', 'Этот email уже используется', undefined, {
        validationMessage: {
          key: 'recordFieldValidation',
          values: ['Этот email уже используется'],
          field: 'email',
          row: null,
        },
      });
    return { ...record, version: record.version + 1, values: { ...record.values, ...values } };
  },
  committed(record) {
    rows.value = rows.value.map((row) => (row.id === record.id ? record : row));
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
app.mount('#app');
