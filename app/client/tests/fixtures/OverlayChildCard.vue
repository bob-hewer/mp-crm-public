<script setup lang="ts">
import { computed, ref } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import RecordCard from '@core/records/views/RecordCard.vue';
import RecordForm from '@core/forms/RecordForm.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { useUnsavedChanges } from '@core/forms/use-unsaved-changes';
import UnsavedChangesDialog from '@core/forms/UnsavedChangesDialog.vue';
import { target } from './card-layout-data';
const props = defineProps<{
  page?: boolean;
  recordId?: string;
  objectKey?: string;
  managed?: boolean;
}>();
const emit = defineEmits<{ close: []; mode: [value: boolean]; archived: [] }>();
const mobile = useMobileLayout();
const presentation = computed(() => (mobile.value ? 'mobile' : props.page ? 'full' : 'compact'));
const choice = ref('Первый');
const dirty = ref(false);
const leaving = useUnsavedChanges({
  dirty: () => dirty.value,
  busy: () => false,
  save: async () => false,
});
defineExpose({ requestLeave: leaving.requestLeave });
</script>
<template>
  <RecordCard
    :presentation="presentation"
    :expanded="page"
    :show-mode="!mobile"
    @close="emit('close')"
    @mode="emit('mode', $event)"
  >
    <div class="p-3" data-child-card>
      <h2>Дочерняя запись</h2>
      <RecordForm
        :descriptor="target"
        :preset="{ name: 'Дочерняя запись' }"
        :presentation="presentation"
        external-actions
        @dirty="dirty = $event"
      />
      <USelect
        v-model="choice"
        :items="['Первый', 'Второй']"
        aria-label="Выбор в дочерней карточке"
      />
      <button data-child-close @click="emit('close')">Закрыть дочернюю запись</button>
    </div>
  </RecordCard>
  <UnsavedChangesDialog
    :open="leaving.open.value"
    :busy="leaving.saving.value"
    @save="leaving.saveAndLeave"
    @discard="leaving.discard"
    @cancel="leaving.cancel"
  />
</template>
