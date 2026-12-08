import '../../src/styles/main.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { ApiError } from '@core/http/errors';
import { createRuntime } from '../../src/bootstrap/runtime';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
import RecordExportDialog from '@core/records/views/RecordExportDialog.vue';
import RecordImportDialog from '@core/records/views/RecordImportDialog.vue';
import RecordViewMenu from '@core/records/views/RecordViewMenu.vue';
import { object } from '../unit/fixtures';
const runtime = createRuntime();
const fields = [
  { key: 'name', label: 'Имя артиста' },
  { key: 'contact', label: 'Контакт', relationTarget: 'Контакты' },
  { key: 'instagram', label: 'Instagram' },
];
const exporting = new URLSearchParams(location.search).has('export');
const params = new URLSearchParams(location.search);
const section = { key: 'producer', label: 'Продюсер' };
const editor = { key: 'editor', label: 'Редактор' };
const groupedFields = [
  ...fields,
  { key: 'producer.name', label: 'Продюсер.Имя', section, localLabel: 'Имя' },
  { key: 'producer.phone', label: 'Продюсер.Телефон', section, localLabel: 'Телефон' },
  { key: 'editor.name', label: 'Редактор.Имя', section: editor, localLabel: 'Имя' },
];
const columns = ref(['name', 'producer.name']);
const metadata = object();
const result = ref('');
function setColumns(value: string[]) {
  columns.value = value;
  result.value = JSON.stringify(value);
}
const enumConfig = ref<Record<string, unknown>>({
  options: [
    { id: '00000000-0000-4000-8000-000000000001', key: 'todo', label: 'To do' },
    { id: '00000000-0000-4000-8000-000000000002', key: 'doing', label: 'Doing' },
    { id: '00000000-0000-4000-8000-000000000003', key: 'done', label: 'Done' },
  ],
});
const enumCommits = ref(0);
const enumFixture = {
  render: () =>
    h(UApp, null, {
      default: () => [
        h(EnumOptionsEditor, {
          config: enumConfig.value,
          publishedKeys: ['todo', 'doing', 'done'],
          onChange: (config) => {
            enumConfig.value = config;
            enumCommits.value += 1;
            result.value = JSON.stringify(config);
          },
        }),
        h('output', { 'data-commits': enumCommits.value }, result.value),
      ],
    }),
};
const exchangeFixture = {
  render: () =>
    h(UApp, null, {
      default: () => [
        params.has('table')
          ? h(RecordViewMenu, {
              metadata,
              view: 'table',
              preferences: {},
              fields: groupedFields,
              visibleColumns: columns.value,
              resizeEnabled: true,
              local: true,
              onColumn: (key) =>
                setColumns(
                  columns.value.includes(key)
                    ? columns.value.filter((field) => field !== key)
                    : [...columns.value, key],
                ),
              onColumns: setColumns,
            })
          : exporting
            ? h(RecordExportDialog, {
                fields: params.has('groups') ? groupedFields : fields,
                currentObject: 'Артист',
                visibleColumns: params.has('groups') ? columns.value : ['name', 'contact'],
                selectedCount: 2,
                submit: async (intent) => {
                  result.value = JSON.stringify(intent);
                },
              })
            : h(RecordImportDialog, {
                fields: [
                  ...fields,
                  {
                    key: 'owner',
                    label: 'Ответственный',
                    relationTarget: 'Пользователи',
                    userRelation: true,
                  },
                  {
                    key: 'manager',
                    label: 'Менеджер',
                    relationTarget: 'Пользователи',
                    userRelation: true,
                  },
                  { key: 'project', label: 'Проект', relationTarget: 'Проекты', required: true },
                ],
                canCreateFields: true,
                newFieldTypes: ['short_text', 'integer'],
                preview: async (intent) => ({
                  rows: intent.rows.length,
                  invalidRows: 0,
                  matches: { matched: 0, missing: intent.rows.length, ambiguous: 0 },
                  errors: [],
                  newFields: [],
                }),
                submit: async (intent) => {
                  if (new URLSearchParams(location.search).has('failure'))
                    throw new ApiError(
                      422,
                      'VALIDATION_FAILED',
                      'Строка 2, поле contact: обязательная связь не найдена.',
                      undefined,
                      {
                        validationMessage: {
                          key: 'importErrorRequiredRelation',
                          values: ['Контакты'],
                          row: 2,
                          field: 'contact',
                        },
                      },
                    );
                  result.value = JSON.stringify(intent);
                },
              }),
        h('output', result.value),
      ],
    }),
};
const app = createApp(params.has('enum-options') ? enumFixture : exchangeFixture);
runtime.install(app);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(ui);
app.mount('#exchange');
