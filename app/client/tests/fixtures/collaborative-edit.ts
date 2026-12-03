import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { RecordsApi } from '@core/records/records-api';
import { createPinia } from 'pinia';
import { recordsPort } from '@core/runtime/ports';
import RecordForm from '@core/forms/RecordForm.vue';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import type { RecordChanges, RecordEnvelope } from '@core/records/contracts';
import { field, object } from '../unit/fixtures';

const runtime = createRuntime();
const original: RecordEnvelope = {
  objectKey: 'WorkItem',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  values: { name: 'Название', count: 2, total: 4 },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
const metadata = object([
  field('name'),
  field('count', 'integer'),
  field('total', 'integer', { computed: true, editability: 'read_only' }),
]);
const remote = ref<RecordChanges>();
const saved = ref('Ничего не сохранено');
const app = createApp(
  defineComponent({
    setup() {
      return () =>
        h(
          UApp,
          {},
          {
            default: () =>
              h('main', { class: 'page' }, [
                h('h1', 'Проверка совместного редактирования'),
                h(
                  'button',
                  {
                    class: 'button',
                    onClick: () => {
                      remote.value = {
                        record: {
                          ...original,
                          version: 2,
                          values: { name: 'Чужое название', count: 5, total: 10 },
                        },
                        fields: [
                          {
                            field: 'name',
                            actorId: '00000000-0000-4000-8000-000000000002',
                            at: new Date().toISOString(),
                            origin: 'api',
                          },
                          {
                            field: 'count',
                            actorId: '00000000-0000-4000-8000-000000000002',
                            at: new Date().toISOString(),
                            origin: 'api',
                          },
                        ],
                      };
                      void runtime.cache.invalidateQueries({ queryKey: ['records'] });
                    },
                  },
                  'Другой пользователь сохранил',
                ),
                h(RecordForm, {
                  descriptor: metadata,
                  record: original,
                  original: original.values,
                  remote: remote.value,
                  onSave: (value) => {
                    saved.value = JSON.stringify(value);
                  },
                }),
                h('h2', 'Инлайн'),
                h(InlineFieldEditor, {
                  field: metadata.fields[0]!,
                  metadata,
                  record: remote.value?.record ?? original,
                  value: (remote.value?.record ?? original).values['name'],
                  objectKey: metadata.key,
                  modelRevision: metadata.modelRevision,
                  onSave: (value) => {
                    saved.value = JSON.stringify(value);
                  },
                }),
                h('output', saved.value),
              ]),
          },
        );
    },
  }),
);
runtime.install(app);
app.provide(
  recordsPort,
  new RecordsApi({
    async request(path, decoder, options) {
      const body = options?.body as
        { values?: Record<string, unknown>; ids?: string[] } | undefined;
      if (path.includes('/changes?'))
        return decoder.parse(remote.value ?? { record: original, fields: [] });
      if (path.endsWith('/preview'))
        return decoder.parse({
          values: {
            total: Number(body?.values?.['count'] ?? remote.value?.record.values['count'] ?? 2) * 2,
          },
        });
      if (path.endsWith('/labels'))
        return decoder.parse({
          items: (body?.ids ?? []).map((id) => ({ id, label: 'Анна — тестовый пользователь' })),
        });
      throw new Error('Unexpected fixture request');
    },
  }),
);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(ui);
app.mount('#app');
