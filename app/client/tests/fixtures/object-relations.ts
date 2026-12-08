import '../../src/styles/main.css';
import { applyFixtureResources } from './configuration-resources';
import { createApp, defineComponent, h, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createRouter, createMemoryHistory } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import EntityEditor from '@platform/configuration/views/EntityEditor.vue';
import ConfigurationSaveStatus from '@platform/configuration/views/ConfigurationSaveStatus.vue';
import PageMessageHost from '@core/ui/PageMessageHost.vue';
import NotificationHost from '@core/ui/NotificationHost.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import { field, object } from '../unit/fixtures';
import { ApiError } from '@core/http/errors';
import type { IHttpClient } from '@core/http/i-http-client';
import { metadataPort, preferencesPort, resourcesPort } from '@core/runtime/ports';
import { MetadataApi } from '@core/metadata/metadata-api';
import { PreferencesApi } from '@core/preferences/preferences-api';
import { ResourcesApi } from '@core/resources/resources-api';
import { initialAppearance } from '@core/preferences/contracts';
import { sessionKey } from '@core/auth/contracts';
import { ConfigurationApi } from '@platform/configuration/application/configuration-api';
import { ConfigurationDraftState } from '@platform/configuration/application/configuration-draft-state';
import { useConfigurationDraft } from '@platform/configuration/application/use-configuration-draft';
import { relationEndpointRows } from '@platform/configuration/application/relation-authoring';
import {
  cloneJson,
  exportSchema,
  type ConfigurationBundle,
} from '@platform/configuration/application/contracts';
import {
  configurationPort,
  type ConfigurationPorts,
  type ObjectAccessPermission,
} from '@platform/configuration/ports';

// This fixture owns its entire transport and persists only in this browser tab.
const storageKey = 'object-relations-authoring';
let initial: ConfigurationBundle = {
  formatVersion: 1,
  entities: [
    {
      formatVersion: 2,
      key: 'Contact',
      titleField: 'name',
      persistence: 'physical',
      fields: { name: { type: 'short_text' } },
    },
    {
      formatVersion: 2,
      key: 'Order',
      titleField: 'name',
      persistence: 'physical',
      fields: { name: { type: 'short_text' }, assignee: { type: 'relation', storage: 'relation' } },
      relations: {
        assignee: {
          kind: 'many_to_one',
          sourceField: 'assignee',
          target: 'User',
          targetKey: 'assignedOrders',
        },
      },
      access: { ownerField: 'assignee' },
    },
    {
      formatVersion: 2,
      key: 'ServiceItem',
      titleField: 'name',
      persistence: 'physical',
      fields: { name: { type: 'short_text' } },
    },
    {
      formatVersion: 2,
      key: 'Project',
      titleField: 'name',
      persistence: 'physical',
      fields: { name: { type: 'short_text' } },
    },
    {
      formatVersion: 2,
      key: 'User',
      titleField: 'displayName',
      persistence: 'system',
      fields: { displayName: { type: 'short_text' }, contact: { type: 'relation', hidden: true } },
      relations: { contact: { kind: 'one_to_one', sourceField: 'contact', target: 'Contact' } },
    },
  ],
  layouts: [],
  navigation: null,
  translations: {
    ru: {
      common: {},
      entities: {
        Contact: { singular: 'Contact', plural: 'Contacts', fields: { name: 'Название' } },
        Order: {
          singular: 'Order',
          plural: 'Orders',
          fields: { name: 'Название', assignee: 'Ответственный' },
        },
        ServiceItem: {
          singular: 'Service Item',
          plural: 'Service Items',
          fields: { name: 'Название' },
        },
        Project: { singular: 'Project', plural: 'Projects', fields: { name: 'Название' } },
        User: {
          singular: 'User',
          plural: 'Users',
          fields: { displayName: 'Имя', contact: 'Контакт' },
        },
      },
    },
  },
};
const scenario = new URLSearchParams(location.search);
if (scenario.has('option-catalog')) {
  initial = {
    ...initial,
    formatVersion: 2,
    catalogs: [
      {
        id: '00000000-0000-4000-8000-000000000001',
        key: 'urgency',
        label: 'Urgency',
        active: true,
        items: [
          {
            id: '00000000-0000-4000-8000-000000000002',
            key: 'high',
            label: 'High',
            active: true,
            order: 0,
          },
        ],
      },
    ],
  };
}
if (scenario.has('duplicate-set')) {
  const order = initial.entities.find((entity) => entity.key === 'Order')!;
  order.fields['code'] = { type: 'short_text' };
  initial.translations['ru']!.entities.Order!.fields['code'] = 'Код';
}
if (scenario.has('legacy-formula')) {
  const contact = initial.entities.find((entity) => entity.key === 'Contact')!;
  contact.fields['duration'] = {
    type: 'integer',
    formula: { enabled: true, expression: 'elapsedSeconds(datetimeValue("2026-12-07T10:00:00Z"))' },
  };
  initial.translations['ru']!.entities.Contact!.fields['duration'] = 'Длительность';
}
if (scenario.has('legacy-polymorphic')) {
  const service = initial.entities.find((entity) => entity.key === 'ServiceItem')!;
  service.fields['context'] = { type: 'relation', storage: 'relation' };
  service.relations = {
    contextLink: {
      kind: 'polymorphic_to_one',
      sourceField: 'context',
      allowedTargets: ['Order', 'Project'],
    },
  };
}
if (scenario.has('expression-rollup')) {
  const order = initial.entities.find((entity) => entity.key === 'Order')!;
  const service = initial.entities.find((entity) => entity.key === 'ServiceItem')!;
  order.fields['serviceItems'] = { type: 'relation_many', storage: 'relation' };
  order.relations!['serviceItems'] = {
    kind: 'one_to_many',
    sourceField: 'serviceItems',
    target: 'ServiceItem',
  };
  service.fields['netPrice'] = { type: 'expression', config: { source: '7 / 2' } };
  service.fields['code'] = { type: 'expression', config: { source: '"service"' } };
  initial.translations['ru']!.entities.Order!.fields['serviceItems'] = 'Работы по заказу';
  initial.translations['ru']!.entities.ServiceItem!.fields['netPrice'] = 'Цена без налога';
  initial.translations['ru']!.entities.ServiceItem!.fields['code'] = 'Код услуги';
}
if (scenario.has('allocation-validation')) {
  const serviceItem = initial.entities.find((entity) => entity.key === 'ServiceItem')!;
  serviceItem.fields['amount'] = { type: 'currency' };
  serviceItem.fields['dueAmount'] = { type: 'expression', config: { source: '[amount]' } };
  initial.entities.push(
    {
      formatVersion: 2,
      key: 'PaymentItem',
      titleField: 'name',
      fields: {
        name: { type: 'short_text' },
        amount: { type: 'currency' },
        serviceItem: { type: 'relation', storage: 'relation' },
      },
      relations: {
        serviceItem: { kind: 'many_to_one', sourceField: 'serviceItem', target: 'ServiceItem' },
      },
    },
    {
      formatVersion: 2,
      key: 'Payment',
      titleField: 'name',
      fields: {
        name: { type: 'short_text' },
        status: { type: 'enum', config: { options: ['DRAFT', 'COMPLETED'] } },
        items: { type: 'relation_many', storage: 'relation' },
      },
      relations: { items: { kind: 'one_to_many', sourceField: 'items', target: 'PaymentItem' } },
    },
  );
}
const stored = sessionStorage.getItem(storageKey);
let current = stored ? exportSchema.parse(JSON.parse(stored)) : { revision: '1', bundle: initial };
Reflect.set(window, 'objectRelationsFixtureSnapshot', () => cloneJson(current.bundle));
const http: IHttpClient = {
  async request(path, decoder, options) {
    if (path.endsWith('/configuration/export')) return decoder.parse(cloneJson(current));
    if (path.endsWith('/configuration/editor'))
      return decoder.parse({
        formatVersion: 1,
        envelopeFields: {},
        fieldSettingsPolicy: {},
        types: [
          { key: 'short_text', formula: false },
          { key: 'string_array', formula: false },
          { key: 'multi_url', formula: false },
          { key: 'integer', formula: true },
          { key: 'uuid', formula: false },
          { key: 'auto_number', formula: false },
          { key: 'expression', formula: false },
          { key: 'rollup', formula: false },
          { key: 'relation', formula: false },
          { key: 'relation_many', formula: false },
        ],
        derivedTypes: [],
        relationKinds: [
          'many_to_one',
          'one_to_many',
          'many_to_many',
          'one_to_one',
          'polymorphic_to_one',
          'polymorphic_to_many',
        ],
        editability: ['editable'],
        layouts: [],
        publication: {},
      });
    if (path.endsWith('/editor/view-fields'))
      return decoder.parse({
        kanban: { statusField: [] },
        calendar: {
          startField: [],
          endField: [],
          durationField: [],
          allDayField: [],
          colorField: [],
        },
      });
    if (path.startsWith('/api/ui/translations/'))
      return decoder.parse({
        locale: initialAppearance.language,
        ...current.bundle.translations['ru'],
      });
    if (path === '/api/ui/preferences')
      return decoder.parse({ version: 1, values: initialAppearance });
    if (path.startsWith('/api/metadata/objects/')) {
      const key = decodeURIComponent(path.split('/').at(-1)!);
      const entity = current.bundle.entities.find((item) => item.key === key);
      if (!entity) throw new Error(`Unknown fixture object ${key}`);
      return decoder.parse({
        ...object(
          Object.entries(entity.fields).map(([fieldKey, source]) => {
            const numericExpression = key === 'ServiceItem' && fieldKey === 'netPrice';
            return field(fieldKey, source.type, {
              resultType:
                key === 'ServiceItem' && fieldKey === 'dueAmount'
                  ? 'currency'
                  : numericExpression
                    ? 'decimal'
                    : source.type === 'expression'
                      ? 'short_text'
                      : source.type,
              config: { ...source.config, ...(numericExpression ? { precision: 12 } : {}) },
            });
          }),
        ),
        key,
        titleField: entity.titleField,
        persistence: entity.persistence ?? 'physical',
        relations: relationEndpointRows(current.bundle, key)
          .filter((row) => row.field)
          .map((row) => ({
            sourceObject: row.ownerKey,
            key: row.key,
            field: row.field,
            kind: row.relation.kind,
            direction: row.reverse ? 'reverse' : 'forward',
            relatedObjects: row.relatedObjects,
            cardinality: row.many ? 'many' : 'one',
          })),
      });
    }
    const body = options?.body;
    if (path.endsWith('/configuration/resources')) {
      const bundle = applyFixtureResources(current, body);
      if (
        scenario.has('duplicate-set') &&
        bundle.entities
          .find((entity) => entity.key === 'Order')
          ?.indexes?.some(
            (index) =>
              index.unique &&
              index.fields.length === 2 &&
              index.fields.includes('name') &&
              index.fields.includes('assignee'),
          )
      ) {
        throw new ApiError(
          422,
          'UNIQUE_SET_DUPLICATE',
          'Existing records have the same combination of values for name, assignee.',
          undefined,
          {
            fields: ['name', 'assignee'],
            validationMessage: {
              field: 'indexes',
              row: null,
              key: 'uniqueSetDuplicateValues',
              values: ['name, assignee'],
            },
          },
        );
      }
      current = { revision: String(Number(current.revision) + 1), bundle: cloneJson(bundle) };
      sessionStorage.setItem(storageKey, JSON.stringify(current));
      return decoder.parse({
        revision: current.revision,
        sourceDigest: JSON.stringify(bundle),
        changed: true,
        applied: true,
      });
    }
    throw new Error(`Unsupported isolated fixture request ${path}`);
  },
};

let permissions: ObjectAccessPermission[] = [];
let policyRevision = 1;
const ports: ConfigurationPorts = {
  api: new ConfigurationApi(http),
  draft: new ConfigurationDraftState(),
  access: {
    roles: async () => [
      { id: '00000000-0000-4000-8000-000000000001', label: 'Операторы', disabled: false },
    ],
    policy: async () => ({ policyRevision, permissions }),
    savePolicy: async (_id, expected, next) => {
      if (expected !== policyRevision) throw new Error('Fixture policy conflict');
      permissions = cloneJson(next);
      return { policyRevision: ++policyRevision, changed: true };
    },
  },
};
const Harness = defineComponent({
  setup() {
    const draft = useConfigurationDraft();
    const selected = ref('Contact');
    return () => {
      const bundle = draft.bundle.value;
      const entity = bundle?.entities.find((item) => item.key === selected.value);
      return h('main', { class: 'mx-auto max-w-6xl p-6' }, [
        h('header', { class: 'mb-5 flex items-center justify-between gap-4' }, [
          h('label', { class: 'field' }, [
            h('span', 'Объект'),
            h(
              'select',
              {
                'aria-label': 'Объект',
                value: selected.value,
                onChange: (event: Event) => {
                  selected.value = (event.target as HTMLSelectElement).value;
                },
              },
              initial.entities.map((item) => h('option', { value: item.key }, item.key)),
            ),
          ]),
          h(
            'output',
            { 'data-fixture-status': draft.saveStatus.value },
            `Редакция ${draft.revision.value ?? '…'}`,
          ),
        ]),
        h(ConfigurationSaveStatus),
        ...(entity && bundle
          ? [
              h(EntityEditor, {
                key: entity.key,
                entity,
                bundle,
                types: draft.capabilities.data.value?.types ?? [],
                saving: draft.busy.value,
                onChange: draft.change,
                onSave: (next: ConfigurationBundle) => {
                  void draft.save(next);
                },
              }),
            ]
          : []),
      ]);
    };
  },
});
const runtime = createRuntime();
runtime.cache.setQueryData(['preferences'], { version: 1, values: initialAppearance });
runtime.cache.setQueryData(['translations', initialAppearance.language], {
  locale: initialAppearance.language,
  ...current.bundle.translations['ru'],
});
runtime.cache.setQueryData(sessionKey, {
  authenticated: true,
  csrfToken: 'isolated-object-authoring',
  expiresAt: '2099-01-01T00:00:00Z',
  user: {
    objectKey: 'User',
    id: '00000000-0000-4000-8000-000000000002',
    version: 1,
    createdBy: null,
    updatedBy: null,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    values: { displayName: 'Проверка редактора', isSystemAdministrator: true },
  },
});
const app = createApp({
  render: () =>
    h(UApp, {}, { default: () => h(NotificationHost, {}, () => [h(Harness), h(PageMessageHost)]) }),
});
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
runtime.install(app);
app.provide(configurationPort, ports);
app.provide(metadataPort, new MetadataApi(http));
app.provide(resourcesPort, new ResourcesApi(http));
app.provide(preferencesPort, new PreferencesApi(http));
const router = createRouter({
  history: createMemoryHistory(),
  routes: [
    { path: '/', component: Harness },
    { path: '/catalogs', name: 'catalogs', component: Harness },
  ],
});
app.use(router);
app.use(ui);
await router.push('/');
await router.isReady();
app.mount('#object-relations');
