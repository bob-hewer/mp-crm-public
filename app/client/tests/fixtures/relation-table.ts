import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { createRouter, createMemoryHistory } from 'vue-router';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createPinia } from 'pinia';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import { MetadataApi } from '@core/metadata/metadata-api';
import { recordsPort, relationsPort, metadataPort } from '@core/runtime/ports';
import RecordForm from '@core/forms/RecordForm.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import FilterBuilderEditor from '@core/filters/FilterBuilderEditor.vue';
import type { Filter, RecordEnvelope } from '@core/records/contracts';
import type { IHttpClient } from '@core/http/i-http-client';
import { field, object } from '../unit/fixtures';

const runtime = createRuntime();
const id = (value: number) => `00000000-0000-4000-8000-${String(value).padStart(12, '0')}`;
const row = (index: number, name: string): RecordEnvelope => ({
  objectKey: 'WorkItem',
  id: id(index),
  version: 1,
  values: { name },
  createdBy: null,
  updatedBy: null,
  createdAt: '',
  updatedAt: '',
  deletedAt: null,
});
const rows = ref([row(1, 'Первая запись'), row(2, 'Пустая запись')]);
const targets = Array.from({ length: 8 }, (_, index) =>
  row(index + 10, `Связанная запись ${index + 1}`),
);
const params = new URLSearchParams(location.search);
const filterMode = params.has('filters');
const ruleForm = params.has('formRules');
const polymorphicMode = params.has('polymorphic');
const otherTargets = targets.map((item, index) => ({
  ...item,
  objectKey: 'OtherItem',
  values: { name: `Другая запись ${index + 1}` },
}));
const reference = (target: RecordEnvelope) => ({
  objectKey: target.objectKey,
  recordId: target.id,
});
const filters = ref<Filter[]>(
  polymorphicMode
    ? [{ field: 'single', op: 'in', value: [reference(targets[0]!), reference(otherTargets[0]!)] }]
    : [
        { field: 'single', op: 'eq', value: reference(targets[0]!) },
        { field: 'single', op: 'in', value: targets.slice(0, 2).map(reference) },
        { field: 'many', op: 'has', value: reference(targets[1]!) },
      ],
);

let selected = targets.map((item) => item.id);
const metadata = object([
  field(),
  field('single', 'relation'),
  field('many', 'relation_many', { filterOperators: ['has', 'not_has', 'is_null'] }),
]);
if (ruleForm) {
  for (const field of metadata.fields.filter((item) => item.key !== 'name')) {
    field.rules = {
      visible: [{ field: 'name', op: 'eq', value: 'hidden' }],
      editable: [{ field: 'name', op: 'eq', value: 'locked' }],
      required: [{ field: 'name', op: 'eq', value: 'required' }],
    };
  }
}
metadata.relations = ['single', 'many'].map((key) => ({
  sourceObject: 'WorkItem',
  key,
  field: key,
  kind: key === 'many' ? 'many_to_many' : polymorphicMode ? 'polymorphic_to_one' : 'many_to_one',
  direction: 'forward',
  relatedObjects: polymorphicMode && key === 'single' ? ['WorkItem', 'OtherItem'] : ['WorkItem'],
  cardinality: key === 'many' ? 'many' : 'one',
}));
const saved = ref('Ничего не сохранено');
const requests = ref(0);
const http: IHttpClient = {
  async request(path, decoder, options) {
    const body = options?.body as
      | {
          anchors?: { recordId: string }[];
          anchor?: { recordId: string };
          ids?: string[];
          relatedObject?: string;
          values?: Record<string, unknown>;
          query?: { search?: string };
        }
      | undefined;
    const related = (recordId?: string) =>
      recordId === id(1)
        ? targets
            .filter((item) => selected.includes(item.id))
            .slice(0, path.includes('/single/') ? 1 : undefined)
        : [];
    const page = (items: RecordEnvelope[]) => ({ items, total: items.length, policyRevision: 1 });
    if (path.endsWith('/previews')) {
      requests.value++;
      return decoder.parse(
        Object.fromEntries(
          (body?.anchors ?? []).map((anchor) => {
            const items = related(anchor.recordId);
            return [anchor.recordId, { ...page(items), items: items.slice(0, 50) }];
          }),
        ),
      );
    }
    if (path.endsWith('/query')) return decoder.parse(page(related(body?.anchor?.recordId)));
    if (path === '/api/relations/filter-candidates')
      return decoder.parse(
        page(
          (body?.relatedObject === 'OtherItem' ? otherTargets : targets).filter((item) =>
            String(item.values['name']).includes(body?.query?.search ?? ''),
          ),
        ),
      );
    if (path.endsWith('/candidates'))
      return decoder.parse(page(targets.filter((item) => !selected.includes(item.id))));
    if (path.endsWith('/labels'))
      return decoder.parse({
        items: (path.includes('/OtherItem/') ? otherTargets : targets)
          .filter((item) => body?.ids?.includes(item.id))
          .map((item) => ({ id: item.id, label: item.values['name'] })),
      });
    if (path.includes('/changes?')) return decoder.parse({ record: rows.value[0], fields: [] });
    if (path.includes('/metadata/objects/'))
      return decoder.parse(
        path.endsWith('/OtherItem') ? { ...metadata, key: 'OtherItem' } : metadata,
      );
    if (options?.method === 'PATCH') {
      saved.value = JSON.stringify(body?.values);
      if (Array.isArray(body?.values?.['many']))
        selected = body.values['many'].filter((item): item is string => typeof item === 'string');
      const updated = { ...rows.value[0]!, version: rows.value[0]!.version + 1 };
      rows.value = [updated, rows.value[1]!];
      return decoder.parse(updated);
    }
    throw new Error(`Unexpected fixture request ${path}`);
  },
};
const app = createApp(
  defineComponent({
    setup: () => () =>
      h(
        UApp,
        {},
        {
          default: () =>
            h('main', { class: 'page', style: 'max-width:1000px' }, [
              h('h1', 'Связи в таблице'),
              ruleForm
                ? h(RecordForm, {
                    descriptor: metadata,
                    onSave: (values: Record<string, unknown>) =>
                      (saved.value = JSON.stringify(values)),
                  })
                : filterMode
                  ? h(FilterBuilderEditor<never>, {
                      metadata,
                      modelValue: filters.value,
                      'onUpdate:modelValue': (value) => (filters.value = value),
                    })
                  : h(RecordTable, {
                      metadata,
                      records: rows.value,
                      layout: {
                        formatVersion: 3,
                        entity: 'WorkItem',
                        kind: 'list',
                        fields: ['single', 'many'],
                      },
                    }),
              h('p', `Пакетных запросов: ${requests.value}`),
              h('output', filterMode ? JSON.stringify(filters.value) : saved.value),
            ]),
        },
      ),
  }),
);
runtime.install(app);
app.provide(recordsPort, new RecordsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(metadataPort, new MetadataApi(http));
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(
  createRouter({
    history: createMemoryHistory(),
    routes: [
      {
        path: '/records/:objectKey/:recordId',
        name: 'record-detail',
        component: { render: () => null },
      },
      { path: '/:pathMatch(.*)*', component: { render: () => null } },
    ],
  }),
);
app.use(ui);
app.mount('#app');
