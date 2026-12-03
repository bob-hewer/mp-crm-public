<script setup lang="ts">
import { ref } from 'vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import LayoutRenderer from '@core/layouts/LayoutRenderer.vue';
import { migrateRecordLayout } from '@core/layouts/widget-layout';
import { field } from '../unit/fixtures';

const props = defineProps<{
  recordId: string;
  objectKey: string;
  page: boolean;
  back?: boolean;
}>();
const emit = defineEmits<{
  mode: [full: boolean];
  back: [];
  close: [];
  interaction: [];
  linked: [objectKey: string, recordId: string];
}>();
const fields = [field('name'), field('description')];
const values = ref<Record<string, string>>({
  name: 'Черновик родительской карточки',
  description: 'Проверка геометрии',
});
const layout = migrateRecordLayout(
  {
    formatVersion: 4,
    entity: props.objectKey,
    kind: 'detail',
    main: { id: 'main', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
    tabs: [
      {
        id: 'details',
        title: 'Поля',
        widgets: fields.map((field, index) => ({
          id: field.key,
          field: field.key,
          kind: 'field',
          x: index * 6,
          y: 0,
          width: 6,
          height: 1,
        })),
      },
    ],
    startTab: 'details',
  },
  [],
  fields,
);
defineExpose({ requestLeave: async () => true });
</script>

<template>
  <RecordCard
    :data-fixture-record="recordId"
    :expanded="page"
    :presentation="page ? 'full' : 'compact'"
    :back="back"
    @mode="emit('mode', $event)"
    @back="emit('back')"
    @close="emit('close')"
  >
    <template #tools>
      <button data-open-discussion @click="emit('interaction')">Обсуждение</button>
      <button data-open-child @click="emit('linked', 'Other', 'child')">Связанная запись</button>
    </template>
    <LayoutRenderer
      :layout="layout"
      :fields="fields"
      :object-key="objectKey"
      :variant="page ? 'full' : 'standard'"
      :presentation="page ? 'full' : 'compact'"
      reveal-section="details"
    >
      <template #title
        ><h2 class="record-workspace-heading">
          {{ recordId === 'root' ? 'Полная карточка' : 'Связанная карточка' }}
        </h2></template
      >
      <template #default="{ field }">
        <label class="grid min-w-0 gap-1"
          ><span>{{ field.key }}</span
          ><input
            v-model="values[field.key]"
            :aria-label="field.key"
            class="record-control w-full min-w-0"
        /></label>
      </template>
    </LayoutRenderer>
  </RecordCard>
</template>
