<script setup lang="ts">
import { computed, ref } from 'vue';
import SidePane from '@core/shell/SidePane.vue';
import RecordCardDialog from '@core/records/views/RecordCardDialog.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import RecordField from '@core/records/views/RecordField.vue';
import { usePreferences } from '@core/preferences/use-preferences';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import { field, object } from '../unit/fixtures';
const preferences = usePreferences();
const mobile = useMobileLayout();
const opened = ref(false);
const full = ref(false);
const modal = ref(false);
const fields = [field('firstName'), field('lastName')];
const allFields = [...fields, field('code')];
const metadata = {
  ...object(allFields),
  key: 'Contact',
  actions: { read: true, create: true, update: false },
};
const record: RecordEnvelope = {
  id: 'contact-1',
  objectKey: 'Contact',
  version: 1,
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
  values: { firstName: 'Алексей', lastName: 'Соколов', code: 'К-17' },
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
    children: [{ id: 'code', kind: 'field', field: 'code', x: 0, y: 0, width: 12, height: 1 }],
  },
  tabs: [
    {
      id: 'fields',
      title: 'Контакт',
      widgets: fields.map((field, index) => ({
        id: field.key,
        kind: 'field',
        field: field.key,
        x: index * 6,
        y: 0,
        width: 6,
        height: 1,
        widthUnits: 2,
      })),
      rows: [{ id: 'names', widgetIds: fields.map((field) => field.key) }],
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
            <template #title><h2 class="text-xl font-semibold">Алексей Соколов</h2></template>
            <template #default="{ field }"
              ><RecordField
                :field="field"
                :metadata="metadata"
                :record="record"
                :label="
                  field.key === 'firstName' ? 'Имя' : field.key === 'lastName' ? 'Фамилия' : 'Код'
                "
            /></template>
          </LayoutRenderer>
        </RecordCard>
      </component>
    </div>
  </div>
</template>
