<script setup lang="ts">
import { computed, ref } from 'vue';
import SidePane from '@core/shell/SidePane.vue';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import RecordField from '@core/records/views/RecordField.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import RelationInput from '@core/relations/views/RelationInput.vue';
import RelationLinks from '@core/relations/views/RelationLinks.vue';
import { usePreferences } from '@core/preferences/use-preferences';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import type { RelationDescriptor } from '@core/metadata/contracts';
import { field, object } from '../unit/fixtures';
const preferences = usePreferences();
const formattedDates = new URLSearchParams(location.search).has('date-format');
const mobile = useMobileLayout();
const opened = ref(false);
const full = ref(false);
const modal = ref(false);
const readOnlyTitle = ref(false);
const fields = [
  field('firstName'),
  field('lastName'),
  ...Array.from({ length: 30 }, (_, index) => field(`extra${index}`)),
];
const allFields = [
  ...fields,
  field('owner', 'relation'),
  field('readOnlyOwner', 'relation'),
  field('phone', 'phone', { config: { defaultCountry: 'RU', displayFormat: 'parentheses' } }),
  field('emptyPhone', 'phone', { config: { defaultCountry: 'RU', displayFormat: 'parentheses' } }),
  field('email', 'email'),
  field('url', 'url'),
  field('amount', 'currency', { config: { currency: 'RUB' } }),
  field('start', 'date', formattedDates ? { config: { displayFormat: 'yyyy/mm/dd' } } : {}),
  field(
    'deadline',
    'datetime',
    formattedDates ? { config: { displayFormat: 'yyyy/mmm/dd, HH-mm' } } : {},
  ),
  field('duration', 'duration'),
  field('createdByUser', 'relation', { computed: true, writable: false, uiEditable: false }),
  field('createdBy', 'short_text', {
    storage: 'envelope',
    computed: true,
    writable: false,
    uiEditable: false,
    config: { referenceTarget: 'User' },
  }),
  field('done', 'boolean', { config: { displayMode: 'checkbox' } }),
  field('yesNo', 'boolean'),
  field('status', 'enum', { config: { options: [{ key: 'open', label: 'В работе' }] } }),
  field('suggestion', 'short_text', {
    config: { options: [{ key: 'service', label: 'Консультация специалиста' }] },
  }),
  field('code'),
  field('name'),
];
const titleField = computed(() =>
  readOnlyTitle.value ? { ...allFields.at(-1)!, computed: true } : allFields.at(-1)!,
);
const ownerRelation: RelationDescriptor = {
  sourceObject: 'Contact',
  key: 'owner',
  field: 'owner',
  kind: 'many_to_one',
  direction: 'forward',
  relatedObjects: ['User'],
  cardinality: 'one',
};
const metadata = {
  ...object(allFields),
  key: 'Contact',
  actions: { read: true, create: true, update: true },
  relations: [ownerRelation],
};
const userMetadata = { ...object(), key: 'User' };
const ownerRecord: RecordEnvelope = {
  id: 'owner-1',
  objectKey: 'User',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: { name: new URLSearchParams(location.search).get('ownerName') ?? 'Administrator' },
};
const record: RecordEnvelope = {
  id: 'contact-1',
  objectKey: 'Contact',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: 'owner-1',
  updatedBy: null,
  deletedAt: null,
  values: {
    firstName: 'Алексей',
    lastName: 'Соколов',
    phone: '+12025550123',
    emptyPhone: '',
    email: 'alexey@example.com',
    url: 'https://example.com/record',
    amount: '15000',
    start: formattedDates ? '2028-02-29' : '2026-11-30',
    deadline: '2026-11-30T14:30:00+03:00',
    duration: '3600',
    done: false,
    yesNo: true,
    status: 'open',
    suggestion: 'Консультация специалиста',
    code: 'Administrator',
    name: 'Алексей Соколов',
    ...Object.fromEntries(
      fields
        .filter((item) => item.key.startsWith('extra'))
        .map((item, index) => [item.key, `Значение ${index}`]),
    ),
  },
};
const layout: LayoutDocument = {
  formatVersion: 5,
  entity: 'Contact',
  kind: 'detail',
  startTab: 'fields',
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [
      { id: 'code', kind: 'field', field: 'code', x: 0, y: 0, width: 12, height: 1 },
      { id: 'owner', kind: 'field', field: 'owner', x: 0, y: 1, width: 12, height: 1 },
      { id: 'phone', kind: 'field', field: 'phone', x: 0, y: 2, width: 12, height: 1 },
      ...[
        'emptyPhone',
        'email',
        'url',
        'amount',
        'start',
        'deadline',
        'duration',
        'createdByUser',
        'createdBy',
        'done',
        'yesNo',
        'status',
        'suggestion',
      ].map((key, index) => ({
        id: key,
        kind: 'field' as const,
        field: key,
        x: 0,
        y: index + 3,
        width: 12,
        height: 1,
      })),
    ],
  },
  tabs: [
    {
      id: 'fields',
      title: 'Контакт',
      widgets: [
        ...fields.map((field, index) => ({
          id: field.key,
          kind: 'field' as const,
          field: field.key,
          x: (index % 2) * 6,
          y: Math.floor(index / 2),
          width: 6,
          height: 1,
          widthUnits: 2,
        })),
        {
          id: 'readOnlyOwner',
          kind: 'field',
          field: 'readOnlyOwner',
          x: 0,
          y: 16,
          width: 3,
          height: 1,
          widthUnits: 1,
        },
      ],
      rows: [
        ...Array.from({ length: fields.length / 2 }, (_, index) => ({
          id: `names${index}`,
          widgetIds: fields.slice(index * 2, index * 2 + 2).map((item) => item.key),
        })),
        { id: 'narrowOwner', widgetIds: ['readOnlyOwner'] },
      ],
    },
  ],
  cardTabs: [{ id: 'basic', title: 'Основное', sectionIds: ['fields'], services: [] }],
  startCardTab: 'basic',
};
layout.fullLayout = {
  main: layout.main!,
  tabs: layout.tabs!,
  cardTabs: layout.cardTabs!,
  startTab: 'fields',
  startCardTab: 'basic',
};
const projection = computed(() => (mobile.value ? 'mobile' : full.value ? 'full' : 'compact'));
const fieldLabels: Record<string, string> = {
  firstName: 'Имя',
  lastName: 'Фамилия',
  code: 'Тест текст',
  phone: 'Номер телефона',
  emptyPhone: 'Новый телефон',
  email: 'Email',
  url: 'Сайт',
  amount: 'Стоимость',
  start: 'Дата начала',
  deadline: 'Крайний срок',
  duration: 'Продолжительность',
  done: 'Готово',
  yesNo: 'Согласовано',
  status: 'Статус',
  suggestion: 'Услуга',
  createdBy: 'Создал',
};
function open(expanded: boolean, dialog: boolean) {
  full.value = expanded;
  modal.value = dialog;
  opened.value = true;
}
</script>
<template>
  <div class="page object-list-page">
    <div class="records-split" :class="{ 'records-split--full': opened && full && !modal }">
      <section class="records-split__list p-3" data-record-list>
        <h1>Контакты</h1>
        <div class="flex flex-wrap gap-2 py-3">
          <button data-open-standard @click="open(false, false)">Стандартная боковая</button>
          <button data-open-full @click="open(true, false)">Полная боковая</button>
          <button data-open-modal @click="open(false, true)">Стандартная модальная</button>
          <button data-open-full-modal @click="open(true, true)">Полная модальная</button>
          <button data-readonly-title @click="readOnlyTitle = true">Вычисляемый заголовок</button>
          <button data-mobile @click="preferences.writer.patch({ interfaceMode: 'mobile' })">
            Мобильный режим
          </button>
          <button data-desktop @click="preferences.writer.patch({ interfaceMode: 'desktop' })">
            Настольный режим
          </button>
        </div>
        <table class="w-full">
          <thead>
            <tr>
              <th>Имя</th>
              <th>Фамилия</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Алексей</td>
              <td>Соколов</td>
            </tr>
          </tbody>
        </table>
      </section>
      <component
        v-if="opened"
        :is="modal ? RecordCardDialog : SidePane"
        object-key="Contact"
        record-card
        :full="full"
        label="Карточка записи"
        @close="opened = false"
      >
        <div class="record-card-host">
          <RecordCard
            :expanded="full"
            :show-mode="!mobile"
            :presentation="projection"
            @mode="full = $event"
            @close="opened = false"
          >
            <LayoutRenderer
              :layout="layout"
              :fields="allFields"
              object-key="Contact"
              :variant="full ? 'full' : 'standard'"
              :presentation="projection"
            >
              <template #title
                ><div class="record-workspace-heading">
                  <RecordField
                    heading
                    :field="titleField"
                    :metadata="metadata"
                    :record="record"
                    label="Название"
                  /></div
              ></template>
              <template #default="{ field }">
                <RecordFieldShell v-if="field.key === 'owner'" data-owner-field>
                  <div class="record-field-heading"><span>Ответственный</span></div>
                  <RelationInput
                    class="record-control"
                    size="sm"
                    quiet
                    :metadata="metadata"
                    :relation="ownerRelation"
                    :field="field"
                    model-value="owner-1"
                  />
                </RecordFieldShell>
                <RecordFieldShell
                  v-else-if="field.key === 'readOnlyOwner' || field.key === 'createdByUser'"
                  :data-readonly-owner="field.key === 'readOnlyOwner' ? '' : undefined"
                  :data-created-user="field.key === 'createdByUser' ? '' : undefined"
                >
                  <div class="record-field-heading"><span>Изменил</span></div>
                  <div class="record-control">
                    <RelationLinks
                      control
                      :items="[ownerRecord]"
                      :metadata="{ User: userMetadata }"
                    />
                  </div>
                </RecordFieldShell>
                <RecordField
                  v-else
                  :field="field"
                  :metadata="metadata"
                  :record="record"
                  :label="fieldLabels[field.key] ?? 'Код'"
                />
              </template>
            </LayoutRenderer>
            <template #footer
              ><section class="task-comments-footer">
                <div class="record-collaboration">
                  <button class="record-section-heading" data-comments>Комментарии</button>
                </div>
              </section></template
            >
          </RecordCard>
        </div>
      </component>
    </div>
  </div>
</template>
