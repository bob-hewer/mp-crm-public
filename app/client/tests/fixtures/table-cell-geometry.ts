import '../../src/styles/main.css';
import { createApp, defineComponent, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createMemoryHistory } from 'vue-router';
import { VueQueryPlugin } from '@tanstack/vue-query';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { sessionKey, sessionSchema } from '@core/auth/contracts';
import { FieldEditing, fieldEditingPort } from '@core/fields/field-editing';
import { FieldHighlights } from '@core/fields/field-highlight';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import { recordUpdateCommand } from '@core/records/record-update-command';
import RecordTable from '@core/records/views/RecordTable.vue';
import RelatedCardSection from '@core/relations/views/RelatedCardSection.vue';
import RecordWorkspace from '@core/records/views/RecordWorkspace.vue';
import {
  useRelatedDisplayFields,
  useRelatedDisplayRecords,
} from '@core/relations/related-display-fields';
import { invalidateRecords } from '@core/query/invalidation';
import { MetadataApi } from '@core/metadata/metadata-api';
import { RecordsApi } from '@core/records/records-api';
import { RelationsApi } from '@core/relations/relations-api';
import {
  metadataPort,
  recordLayoutAuthoringPort,
  recordsPort,
  relationsPort,
  resourcesPort,
} from '@core/runtime/ports';
import { ResourcesApi } from '@core/resources/resources-api';
import { recordActionsPort } from '@core/records/action-port';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RelationDescriptor } from '@core/metadata/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { initialAppearance } from '@core/preferences/contracts';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { preferencesPort } from '@core/runtime/ports';
import { PhoneDefaultsApi, phoneDefaultsPort } from '@core/fields/phone-defaults';
import { CollaborationApi, collaborationPort } from '@core/collaboration/api';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { configurationPort } from '@platform/configuration/ports';
import RecordLayoutAuthoring from '@platform/configuration/views/RecordLayoutAuthoring.vue';
import { field, object } from '../unit/fixtures';
import { authoringFixture } from './configuration-authoring';

const runtime = createRuntime();
const params = new URLSearchParams(location.search);
const configureRelated = params.has('configureRelated');
const inlineAlignment = params.has('inlineAlignment');
const keys = inlineAlignment
  ? ['name', 'amount', 'status', 'owner', 'count', 'ratio', 'code', 'phone']
  : params.has('extended')
    ? ['name', 'start', 'choices', 'rich', 'files', 'picture', 'note']
    : params.has('controls')
      ? ['name', 'amount', 'start', 'duration', 'status', 'done', 'enabled', 'note']
      : params.has('relations')
        ? ['name', 'code', 'email', 'owner', 'members', 'items', 'note']
        : ['name', 'code', 'email', 'phone', 'owner', 'items', 'note'];
const columns: Record<string, number> = {
  name: 180,
  code: 180,
  email: 240,
  phone: 260,
  owner: 220,
  items: 220,
  note: 220,
  amount: 180,
  count: 100,
  ratio: 110,
  start: 260,
  duration: 220,
  status: 220,
  done: 180,
  enabled: 180,
  members: 260,
};
const ownerRelation: RelationDescriptor = {
  sourceObject: 'WorkItem',
  key: 'owner',
  field: 'owner',
  kind: 'many_to_one',
  direction: 'forward',
  cardinality: 'one',
  relatedObjects: ['Person'],
};
const detailLayout: LayoutDocument = params.has('publishedRelated')
  ? {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      left: ['code'],
      tabs: [
        {
          id: 'related',
          title: 'Связанные сведения',
          widgets: [
            {
              id: 'projected-owner',
              kind: 'field',
              field: 'owner.name',
              x: 0,
              y: 0,
              width: 12,
              height: 1,
            },
          ],
        },
      ],
      startTab: 'related',
    }
  : {
      formatVersion: 3,
      entity: 'WorkItem',
      kind: 'detail',
      fields: keys,
      ...(params.get('mode') === 'projection'
        ? {}
        : {
            miniTablePresets: { cells: { name: 'Cell geometry', columns: keys, widths: columns } },
          }),
    };
const metadata = {
  ...object([
    field(),
    field(
      'code',
      'short_text',
      params.has('suggestions')
        ? {
            config: {
              options: [
                { key: 'one', label: 'Код 1' },
                { key: 'two', label: 'Код 2' },
              ],
            },
          }
        : {},
    ),
    field('email', 'email'),
    field('phone', 'phone', { config: { defaultCountry: 'RU' } }),
    field('owner', 'relation'),
    ...(params.has('relatedRule') ? [field('hideOwnerName', 'boolean')] : []),
    field('members', 'relation_many'),
    field('items', 'string_array'),
    field('note', 'long_text'),
    field('amount', 'currency', { config: { currency: 'RUB', precision: 2 } }),
    ...(inlineAlignment ? [field('count', 'integer'), field('ratio', 'decimal')] : []),
    field(
      'start',
      params.has('date-only') ? 'date' : 'datetime',
      params.has('date-format') ? { config: { displayFormat: 'yyyy/mmmm/dd - HH.mm' } } : {},
    ),
    field('duration', 'duration'),
    field('status', 'enum', {
      config: { options: [{ key: 'active', label: 'В работе', color: '#22c55e' }] },
    }),
    field('done', 'boolean', { config: { displayMode: 'checkbox' } }),
    field('enabled', 'boolean'),
    ...(params.has('extended')
      ? [
          field('choices', 'multi_enum', {
            config: { options: ['A', 'B', 'C', 'D', 'E'].map((key) => ({ key, label: key })) },
          }),
          field('rich', 'rich_text'),
          field('files', 'attachments'),
          field('picture', 'image', { uiEditable: false, inlineEditable: false }),
        ]
      : []),
  ]),
  modelRevision: 'a'.repeat(64),
  relations: [
    ownerRelation,
    {
      ...ownerRelation,
      key: 'members',
      field: 'members',
      kind: 'many_to_many',
      cardinality: 'many' as const,
    },
  ],
  detailLayout,
};
if (params.has('extended')) {
  metadata.fields.find((item) => item.key === 'start')!.schedulePart = true;
  metadata.ui.schedule = { enabled: true, defaultView: 'week', startField: 'start' };
}
const person: RecordEnvelope = {
  objectKey: 'Person',
  id: '00000000-0000-4000-8000-000000000010',
  version: 1,
  values: { name: 'Анна Смирнова', hideOwnerName: false },
  deletedAt: null,
};
const people = {
  ...object(
    params.has('relatedRule')
      ? [
          field('name', 'short_text', {
            rules: { visible: [{ field: 'hideOwnerName', op: 'eq', value: true }] },
          }),
          field('hideOwnerName', 'boolean'),
        ]
      : undefined,
  ),
  key: 'Person',
};
const members: RecordEnvelope[] = Array.from({ length: 5 }, (_, index) => ({
  ...person,
  id: `00000000-0000-4000-8000-${String(index + 11).padStart(12, '0')}`,
  values: { name: `Участник ${index + 1}` },
}));
const rows = ref<RecordEnvelope[]>(
  [1, 2].map((index) => ({
    objectKey: metadata.key,
    id: `00000000-0000-4000-8000-00000000000${index}`,
    version: 1,
    values: {
      name: `Запись ${index}`,
      code: `Код ${index}`,
      email: `saved${index}@example.com`,
      phone: '+12025550123',
      owner: { objectKey: person.objectKey, recordId: person.id },
      hideOwnerName: true,
      members: members.map((item) => ({ objectKey: item.objectKey, recordId: item.id })),
      items: [
        'Первая строка',
        'Вторая строка',
        'Третья строка',
        'Четвёртая строка',
        'Пятая строка',
      ],
      note: 'Первая строка текста\nВторая строка текста\nТретья строка текста\nЧетвёртая строка текста',
      amount: '1234.50',
      ...(inlineAlignment ? { count: 42, ratio: '51.30' } : {}),
      start: params.has('date-only')
        ? index === 1
          ? '2026-12-11'
          : null
        : params.has('date-format')
          ? index === 1
            ? '2026-11-30T10:00:43Z'
            : null
          : '2026-11-30T10:00:00Z',
      duration: 3600,
      status: 'active',
      done: true,
      enabled: true,
      choices: ['A', 'B', 'C', 'D', 'E'],
      rich: {
        type: 'doc',
        content: ['Первая строка', 'Вторая строка', 'Третья строка', 'Четвёртая строка'].map(
          (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] }),
        ),
      },
      files: [1, 2, 3, 4, 5].map(
        (index) => `00000000-0000-4000-8000-${String(100 + index).padStart(12, '0')}`,
      ),
      picture: null,
    },
    deletedAt: null,
    ...(inlineAlignment && index === 1 ? { presentationColor: '#ac355f' } : {}),
  })),
);
const parent = {
  ...object([field('items', 'relation_many')]),
  key: 'Parent',
  relations: [
    {
      ...ownerRelation,
      sourceObject: 'Parent',
      key: 'items',
      field: 'items',
      kind: 'many_to_many' as const,
      cardinality: 'many' as const,
      relatedObjects: [metadata.key],
    },
  ],
};
const anchor: RecordEnvelope = { ...rows.value[0]!, objectKey: 'Parent', values: {} };
const widget: LayoutWidget = {
  id: 'items-table',
  kind: 'relation',
  field: 'items',
  x: 0,
  y: 0,
  width: 12,
  height: 4,
  view: { views: ['table'], columns: keys, widths: columns, allowAdd: false },
  miniTable: { display: 'table', presets: { WorkItem: 'cells' } },
};
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path === '/api/ui/preferences' && params.get('mode') === 'projection') {
      if (options?.method === 'PUT') {
        const body = options.body as { expectedVersion: number; values: unknown };
        return decoder.parse({ version: body.expectedVersion + 1, values: body.values });
      }
      return decoder.parse(runtime.cache.getQueryData(['preferences']));
    }
    if (path.includes('/attachments/') && path.endsWith('/info'))
      return decoder.parse({
        id: path.split('/').at(-2),
        filename: `Документ ${path.split('/').at(-2)!.slice(-1)}.pdf`,
        size: 100,
        createdAt: '2026-11-30T00:00:00Z',
        authorId: '00000000-0000-4000-8000-000000000001',
        fieldKey: 'files',
      });
    if (path === '/api/field-values/snapshot') {
      const body = options?.body as {
        objectKey: string;
        recordId: string;
        fieldKey: string;
        expectedVersion: number;
        modelRevision: string;
        policyRevision: number;
      };
      if (
        params.has('holdOwnerSnapshot') &&
        body.fieldKey === 'owner' &&
        body.recordId === rows.value[0]?.id
      ) {
        document.documentElement.dataset['pendingOwnerSnapshot'] = body.recordId;
        await new Promise<void>((resolve) =>
          window.addEventListener('release-owner-snapshot', () => resolve(), { once: true }),
        );
        delete document.documentElement.dataset['pendingOwnerSnapshot'];
      }
      return decoder.parse({
        ...body,
        atVersion: body.expectedVersion,
        value: rows.value.find((row) => row.id === body.recordId)?.values[body.fieldKey] ?? null,
      });
    }
    if (path === '/api/filters/WorkItem/presets')
      return decoder.parse({ items: [], canManageShared: false });
    if (path === '/api/configuration/phone-defaults')
      return decoder.parse({
        revision: 1,
        defaultCountry: 'RU',
        displayFormat: 'national',
        detectedCountry: 'RU',
        timeZone: 'Europe/Moscow',
      });
    if (path === '/api/layouts/WorkItem/detail') return decoder.parse(metadata.detailLayout);
    if (path === '/api/metadata/objects')
      return decoder.parse({
        objects: [{ ...metadata, detailLayout: undefined }, parent, people],
        administrator: true,
        policyRevision: 1,
      });
    if (path.startsWith('/api/metadata/objects/'))
      return decoder.parse(
        [metadata, parent, people].find((item) => item.key === path.split('/').at(-1)),
      );
    if (path === '/api/relations/Parent/items/query')
      return decoder.parse({ items: rows.value, total: rows.value.length, policyRevision: 1 });
    if (path === '/api/relations/WorkItem/owner/previews')
      return decoder.parse(
        Object.fromEntries(
          rows.value.map((row) => [row.id, { items: [person], total: 1, policyRevision: 1 }]),
        ),
      );
    if (path === '/api/relations/WorkItem/members/previews')
      return decoder.parse(
        Object.fromEntries(
          rows.value.map((row) => [
            row.id,
            { items: members, total: members.length, policyRevision: 1 },
          ]),
        ),
      );
    if (path.startsWith('/api/relations/WorkItem/members/'))
      return decoder.parse({ items: members, total: members.length, policyRevision: 1 });
    if (path.startsWith('/api/relations/WorkItem/owner/'))
      return decoder.parse({ items: [person], total: 1, policyRevision: 1 });
    if (path === '/api/records/Person/labels')
      return decoder.parse({ items: [{ id: person.id, label: String(person.values['name']) }] });
    if (path.includes('/records/')) {
      if (path.endsWith('/query'))
        return decoder.parse({ items: [person], total: 1, policyRevision: 1 });
      const requestPath = path.split('?')[0]!;
      const current = rows.value.find((row) => requestPath.endsWith(`/${row.id}`));
      if (current && options?.method !== 'PATCH') return decoder.parse(current);
    }
    throw new Error(`Unexpected table geometry request: ${path}`);
  },
};
for (const item of [metadata, parent, people])
  runtime.cache.setQueryData(['metadata', 'object', item.key], item);
if (params.get('mode') === 'projection') {
  runtime.cache.setQueryData(
    sessionKey,
    sessionSchema.parse({
      authenticated: true,
      csrfToken: 'fixture-only',
      expiresAt: '2099-01-01',
      user: {
        ...person,
        objectKey: 'User',
        values: { isSystemAdministrator: configureRelated },
      },
    }),
  );
  runtime.cache.setQueryData(['translations', 'ru'], {
    common: {},
    entities: { WorkItem: { fields: { owner: 'Контакт' } }, Person: { fields: { name: 'Имя' } } },
  });
}
runtime.cache.setQueryData(['preferences'], {
  version: 1,
  values: {
    ...initialAppearance,
    language: 'ru',
    ...(params.get('mode') === 'projection'
      ? { records: { WorkItem: { cardRelatedFields: ['owner.name'] } } }
      : {}),
  },
});
const editing = new FieldEditing(runtime.cache, new FieldHighlights());
editing.attach((raw) => {
  const frame = JSON.parse(raw) as { requestId: string };
  queueMicrotask(() => editing.receive({ type: 'field.ack', requestId: frame.requestId }));
  return true;
});
editing.connected();
window.addEventListener('pagehide', () => editing.clear());
const mode = params.get('mode') ?? 'ordinary';
const app = createApp(
  defineComponent({
    setup() {
      const related = useRelatedDisplayFields(() => (mode === 'projection' ? metadata : undefined));
      const projectedRecords = useRelatedDisplayRecords(
        () => related.value,
        () => rows.value,
        () => mode === 'projection',
      );
      const density = ref<'small' | 'medium' | 'large'>();
      const widths = ref<Record<string, number>>(params.has('autoWidths') ? {} : columns);
      const content = () => [
        ...(mode === 'projection'
          ? [
              h('div', { 'data-projection-card': '' }, [
                h(RecordWorkspace, {
                  objectKey: metadata.key,
                  recordId: rows.value[0]!.id,
                }),
              ]),
              h(
                'button',
                {
                  onClick: () => {
                    person.values.name = 'Обновлённое имя';
                    void invalidateRecords(runtime.cache, { Person: [person.id] });
                  },
                },
                'Изменить связанную запись',
              ),
              ...(params.has('relatedRule')
                ? [
                    h(
                      'button',
                      {
                        onClick: () => {
                          person.values.hideOwnerName = true;
                          void invalidateRecords(runtime.cache, { Person: [person.id] });
                        },
                      },
                      'Скрыть имя связанной записи',
                    ),
                  ]
                : []),
            ]
          : []),
        h('h2', { tabindex: -1 }, 'Геометрия ячеек'),
        h(
          'select',
          {
            'aria-label': 'Высота строки',
            value: density.value ?? 'small',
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
            ...(mode === 'projection'
              ? {
                  relatedFields: related.value,
                  relatedRecords: projectedRecords.value,
                  columnKeys: ['name', 'owner.name'],
                }
              : {}),
            rowHeight: density.value,
            widths: widths.value,
            layout: { formatVersion: 3, entity: metadata.key, kind: 'list', fields: keys },
            onResize: (key: string, width: number) => {
              widths.value = { ...widths.value, [key]: width };
            },
          },
          {
            actions: () => h('span'),
            ...(params.has('slots')
              ? {
                  'cell-code': () => [
                    h('span', { 'data-slot-text': '' }, 'Активен'),
                    h('span', { class: 'text-muted' }, '· prefix…'),
                  ],
                  'cell-email': () =>
                    h('div', { class: 'record-control' }, [h(OptionPill, { label: 'Активен' })]),
                  'cell-phone': () => h(OptionPill, { label: 'Активен' }),
                }
              : {}),
          },
        ),
        h('output', { 'data-saved-email': '' }, String(rows.value[0]!.values['email'])),
        ...(params.has('date-format')
          ? [
              h('output', { 'data-date-view': '' }, [
                h(PreviewFieldValue, {
                  field: metadata.fields.find((item) => item.key === 'start')!,
                  value: rows.value[0]!.values['start'],
                }),
              ]),
              h('output', { 'data-saved-date': '' }, String(rows.value[0]!.values['start'])),
              h('output', { 'data-empty-date': '' }, String(rows.value[1]!.values['start'])),
            ]
          : []),
      ];
      return () =>
        h(
          UApp,
          {},
          {
            default: () =>
              mode === 'mini'
                ? h(
                    'main',
                    {
                      class: 'card-layout-v5 widget-layout p-4',
                      style: 'width:min(1750px, 100%)',
                      'data-presentation': 'full',
                    },
                    [
                      h(RelatedCardSection, {
                        metadata: parent,
                        record: anchor,
                        widget,
                        variant: 'full',
                        height: 350,
                      }),
                    ],
                  )
                : mode === 'popup'
                  ? h(
                      UModal,
                      {
                        open: true,
                        title: 'Связанная таблица',
                        ui: { content: 'w-[96vw] max-w-none sm:max-w-none' },
                      },
                      { body: content },
                    )
                  : h('main', { class: 'p-4', style: 'width:min(1750px, 100%)' }, content()),
          },
        );
    },
  }),
);
runtime.install(app);
app.provide(metadataPort, new MetadataApi(http));
if (mode === 'projection') app.provide(preferencesPort, new PreferencesApi(http));
if (configureRelated) {
  app.provide(configurationPort, authoringFixture(metadata, metadata.detailLayout).ports);
  app.provide(recordLayoutAuthoringPort, RecordLayoutAuthoring);
}
app.provide(recordsPort, new RecordsApi(http));
app.provide(relationsPort, new RelationsApi(http));
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(recordActionsPort, {
  list: async () => ({ items: [] }),
  invoke: async () => {
    throw new Error('No fixture actions');
  },
});
app.provide(phoneDefaultsPort, new PhoneDefaultsApi(http));
app.provide(collaborationPort, new CollaborationApi(http));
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
    if (Object.hasOwn(values, 'owner') && values['owner'] === null)
      throw new ApiError(
        422,
        'VALIDATION_FAILED',
        'Нельзя очистить поле ответственного',
        undefined,
        {
          validationMessage: {
            key: 'recordFieldValidation',
            values: ['Нельзя очистить поле ответственного'],
            field: 'owner',
            row: null,
          },
        },
      );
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
    routes: [
      { path: '/objects/:objectKey', name: 'records', component: { render: () => null } },
      { path: '/:pathMatch(.*)*', component: { render: () => null } },
    ],
  }),
);
app.use(ui);
app.mount('#app');
