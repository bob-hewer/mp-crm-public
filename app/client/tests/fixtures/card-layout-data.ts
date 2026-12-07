import { field, object } from '../unit/fixtures';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import { updateCardVariant } from '@core/layouts/card-layout';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { ConfigurationBundle } from '@platform/configuration/application/contracts';
import type { RecordEnvelope } from '@core/records/contracts';

const placement = (id: string, units = 2): LayoutWidget => ({
  id,
  kind: 'field',
  field: id,
  x: 0,
  y: 0,
  width: 12,
  height: 1,
  widthUnits: units,
});
export const relationWidget: LayoutWidget = {
  id: 'services-table',
  kind: 'relation',
  field: 'services',
  x: 0,
  y: 0,
  width: 12,
  height: 4,
  widthUnits: 4,
  view: { views: ['table'], columns: ['name', 'amount', 'email'], allowAdd: false },
  miniTable: { presets: { ServiceItem: 'shared' } },
};
export const owner: ObjectDescriptor = {
  ...object([
    field('title'),
    field('owner'),
    field('name'),
    field('quantity', 'integer'),
    field('unit'),
    field('extra'),
    field('phone', 'phone'),
    field('items', 'string_array'),
    field('chips', 'string_array', {
      editability: 'read_only',
      configuredEditability: 'read_only',
    }),
    field('services', 'relation_many'),
    field('service', 'relation'),
    ...Array.from({ length: 9 }, (_, index) => field(`line${index}`)),
  ]),
  key: 'Order',
  titleField: 'title',
  modelRevision: 'a'.repeat(64),
  relations: [
    {
      sourceObject: 'Order',
      key: 'service',
      field: 'service',
      kind: 'many_to_one',
      direction: 'forward',
      relatedObjects: ['ServiceItem'],
      cardinality: 'one',
    },
    {
      sourceObject: 'Order',
      key: 'services',
      field: 'services',
      kind: 'many_to_many',
      direction: 'forward',
      relatedObjects: ['ServiceItem'],
      cardinality: 'many',
    },
  ],
};
const base: LayoutDocument = {
  formatVersion: 4,
  entity: 'Order',
  kind: 'detail',
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [placement('owner')],
  },
  tabs: [{ id: 'details', title: 'Поля', widgets: [] }],
  startTab: 'details',
};
export let initialLayout = migrateRecordLayout(base, [], owner.fields);
initialLayout = updateCardVariant(
  initialLayout,
  {
    ...initialLayout,
    tabs: [
      {
        id: 'details',
        title: 'Поля',
        widgets: [placement('name'), placement('quantity', 1), placement('unit')],
        rows: [
          { id: 'details-row', widgetIds: ['name', 'quantity', 'unit'] },
          { id: 'empty-row', widgetIds: [] },
        ],
      },
      {
        id: 'collections',
        title: 'Коллекции',
        independentFields: true,
        widgets: [placement('items'), { ...placement('chips'), collectionStyle: 'chips' }],
        rows: [{ id: 'collections-row', widgetIds: ['items', 'chips'] }],
      },
      {
        id: 'services',
        title: 'Услуги',
        widgets: [relationWidget],
        rows: [{ id: 'services-row', widgetIds: ['services-table'] }],
      },
    ],
    cardTabs: [
      {
        id: 'main-tab',
        title: 'Основное',
        sectionIds: ['details', 'collections', 'services'],
        services: ['history'],
      },
      { id: 'second-tab', title: 'Дополнительно', sectionIds: [], services: ['files'] },
    ],
    startCardTab: 'main-tab',
  },
  'standard',
);
initialLayout = updateCardVariant(
  initialLayout,
  {
    ...initialLayout,
    tabs: [
      {
        id: 'details',
        title: 'Поля',
        widgets: [placement('name'), placement('quantity'), placement('unit')],
        rows: [{ id: 'details-row', widgetIds: ['name', 'quantity', 'unit'] }],
      },
      {
        id: 'collections',
        title: 'Коллекции',
        independentFields: true,
        widgets: [
          {
            id: 'group',
            kind: 'group',
            title: 'Линейные поля',
            x: 0,
            y: 0,
            width: 12,
            height: 5,
            widthUnits: 4,
            children: Array.from({ length: 9 }, (_, index) => ({
              ...placement(`line${index}`),
              height: 0.5,
              y: index * 0.5,
              labelPosition: 'left',
            })),
          },
          { ...placement('items'), widthUnits: 4 },
        ],
        rows: [{ id: 'collections-row', widgetIds: ['group', 'items'] }],
      },
      {
        id: 'services',
        title: 'Услуги',
        widgets: [{ ...relationWidget, widthUnits: 8 }],
        rows: [{ id: 'services-row', widgetIds: ['services-table'] }],
      },
    ],
  },
  'full',
);
export const target: ObjectDescriptor = {
  ...object([field('name'), field('amount', 'decimal'), field('email', 'email')]),
  key: 'ServiceItem',
  actions: { read: true },
  detailLayout: migrateRecordLayout(
    { ...base, entity: 'ServiceItem', main: { ...base.main!, children: [] } },
    [],
    [],
  ),
};
target.detailLayout!.miniTablePresets = {
  shared: {
    name: 'Общий набор услуг',
    columns: ['name', 'email'],
    widths: { name: 180, email: 280 },
  },
};
export const record: RecordEnvelope = {
  objectKey: 'Order',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  deletedAt: null,
  values: {
    title: 'Карточка заказа',
    owner: 'Дмитрий',
    name: 'Разработка сайта',
    quantity: 3,
    unit: 'шт.',
    phone: '+14155552671',
    items: Array.from({ length: 12 }, (_, index) => `Строка ${index + 1}`),
    chips: Array.from({ length: 30 }, (_, index) => `Метка ${index + 1}`),
    ...Object.fromEntries(
      Array.from({ length: 9 }, (_, index) => [`line${index}`, `Значение ${index + 1}`]),
    ),
  },
};
export const relatedRows: RecordEnvelope[] = Array.from({ length: 9 }, (_, index) => ({
  objectKey: 'ServiceItem',
  id: `00000000-0000-4000-8000-${String(index + 10).padStart(12, '0')}`,
  version: 1,
  deletedAt: null,
  values: {
    name: `Услуга ${index + 1}`,
    amount: String(index + 100),
    email: `service${index + 1}@example.com`,
  },
}));
export const bundle: ConfigurationBundle = {
  formatVersion: 1,
  entities: [owner, target].map((metadata) => ({
    formatVersion: 2,
    key: metadata.key,
    titleField: metadata.titleField!,
    fields: Object.fromEntries(metadata.fields.map((item) => [item.key, { type: item.type }])),
  })),
  layouts: [initialLayout, target.detailLayout!],
  translations: {},
  navigation: null,
};
