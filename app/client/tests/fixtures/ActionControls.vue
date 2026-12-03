<script setup lang="ts">
import { provide, ref } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import WorkflowActionSettings from '@platform/automations/views/WorkflowActionSettings.vue';
import type { WorkflowDefinition } from '@platform/automations/application/workflows-api';
import { RecordActionsApi } from '@platform/automations/application/record-actions-api';
import { recordActionsPort } from '@core/records/action-port';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '@core/records/contracts';
import RecordActionBar from '@core/records/views/RecordActionBar.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import RecordTable from '@core/records/views/RecordTable.vue';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';

const props = defineProps<{ metadata: ObjectDescriptor }>();
const id = '00000000-0000-4000-8000-000000000010';
const width = ref(900);
const cache = useQueryClient();
const trigger = ref<WorkflowDefinition['trigger']>({
  kind: 'action',
  object_key: props.metadata.key,
  config: {
    action: {
      key: 'fixture',
      label: 'Проверяемая кнопка',
      object_key: props.metadata.key,
      scope: 'object',
      mode: 'button_api',
      position: 10,
      icon: 'air-balloon',
      color: '#3b82f6',
      variant: 'outline',
      icon_only: false,
    },
  },
});
function update(value: WorkflowDefinition['trigger']) {
  trigger.value = value;
  void cache.invalidateQueries({ queryKey: ['record-actions'] });
}
// This adapter is isolated in the browser; clicks never launch a real automation.
provide(
  recordActionsPort,
  new RecordActionsApi({
    async request(path, decoder, options) {
      if (options?.method === 'POST') {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return decoder.parse({ runId: id, status: 'queued' });
      }
      const action = trigger.value.config['action'] as Record<string, unknown>;
      const params = new URL(path, 'http://fixture').searchParams;
      const visible = action['mode'] !== 'api' && params.get('surface') === action['scope'];
      return decoder.parse({
        items: visible
          ? [0, 1].map((index) => ({
              workflowId: index ? '00000000-0000-4000-8000-000000000011' : id,
              versionId: id,
              key: `${action['key']}${index}`,
              label: index ? 'Другое действие' : action['label'],
              scope: action['scope'],
              target: action['scope'] === 'object' ? 'entity' : action['scope'],
              icon: action['icon'],
              color: action['color'],
              variant: action['variant'],
              iconOnly: action['icon_only'],
              position: Number(action['position']) + index,
            }))
          : [],
      });
    },
  }),
);
const record: RecordEnvelope = {
  objectKey: props.metadata.key,
  id,
  version: 1,
  values: { name: 'Тестовая запись', quantity: 7 },
  createdAt: '',
  updatedAt: '',
  createdBy: null,
  updatedBy: null,
  deletedAt: null,
};
</script>
<template>
  <main class="p-4">
    <WorkflowActionSettings :trigger="trigger" :objects="[metadata]" @change="update" />
    <label>Ширина области<input v-model.number="width" type="number" /></label>
    <div :style="{ width: `${width}px`, maxWidth: '100%' }" class="space-y-4">
      <section data-surface="object">
        <h2>Список объекта</h2>
        <RecordActionBar :object-key="metadata.key" surface="object"
          ><UButton icon="i-tabler-plus">Создать</UButton></RecordActionBar
        >
      </section>
      <section data-surface="selection">
        <h2>Выделение</h2>
        <RecordViewToolbar
          :metadata="metadata"
          view="calendar"
          search=""
          :filters="[]"
          :selected-ids="[id]"
          :can-delete="true"
          :can-create="true"
          :filterable="false"
          :calendar-state="{ view: 'week', title: 'Октябрь 2026', todayVisible: true }"
        />
      </section>
      <section
        v-for="presentation in ['compact', 'full'] as const"
        :key="presentation"
        :data-surface="presentation"
      >
        <h2>{{ presentation }}</h2>
        <RecordCard
          :presentation="presentation"
          :expanded="presentation === 'full'"
          :menu="[{ label: 'Настроить макет' }]"
          ><template #tools="{ size }">
            <UButton
              :size="size"
              icon="i-tabler-messages"
              variant="ghost"
              aria-label="Панель взаимодействия"
            />
          </template>
          <template #actions="{ size, availableWidth }"
            ><RecordActionBar
              :size="size"
              :available-width="availableWidth"
              :object-key="metadata.key"
              :surface="presentation === 'full' ? 'record' : 'compact'"
              :record-ids="[id]"
              ><UButton icon="i-tabler-pencil" aria-label="Изменить" />
              <UButton icon="i-tabler-archive" variant="soft" aria-label="Архивировать" />
              <UButton icon="i-tabler-trash" variant="soft" aria-label="Удалить запись" />
            </RecordActionBar> </template
          >{{ record.values['name'] }}</RecordCard
        >
      </section>
      <section data-surface="table">
        <h2>Таблица</h2>
        <RecordTable
          :metadata="metadata"
          :records="[record]"
          :selected="new Set()"
          :column-keys="['name']"
          :layout="{ formatVersion: 2, entity: metadata.key, kind: 'list', blocks: [] }"
        />
      </section>
    </div>
  </main>
</template>
