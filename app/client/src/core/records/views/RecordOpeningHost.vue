<script setup lang="ts">
import type { DraftChildTarget, StagedRecord } from '@core/forms/related-drafts';
import { computed, inject, ref, watch } from 'vue';
import type { Filter, RecordEnvelope, RecordValues } from '../contracts';
import {
  recordOpeningMode,
  recordOpeningParts,
  type RecordOpeningContext,
} from '../record-opening';
import { useObject } from '../use-record-queries';
import { recordCardView } from '../record-card-view';
import RecordCardDialog from './RecordCardDialog.vue';
import RecordCreate from './RecordCreate.vue';
import RecordWorkspace from './RecordWorkspace.vue';

const props = withDefaults(
  defineProps<{
    objectKey: string;
    recordId?: string;
    values?: RecordValues;
    filters?: Filter[];
    optionKey?: string;
    crmObject?: string;
    related?: boolean;
    staging?: DraftChildTarget;
    context?: RecordOpeningContext;
    active?: boolean;
    taskPlacement?: { boardId?: string; stageId?: string; typeId: string };
  }>(),
  { context: 'direct', active: true },
);
const emit = defineEmits<{
  close: [];
  created: [record: RecordEnvelope];
  staged: [record: StagedRecord];
  cancel: [];
  mode: [full: boolean];
}>();
const metadata = useObject(() => props.objectKey);
const opening = computed(() =>
  recordOpeningParts(
    recordOpeningMode(
      metadata.data.value?.ui.recordOpening,
      props.context,
      props.recordId ? 'view' : 'create',
    ),
  ),
);
const fullOverride = ref<boolean>();
const full = computed(() => fullOverride.value ?? opening.value.full);
watch(full, (value) => emit('mode', value), { immediate: true });
watch(
  () => [props.objectKey, props.recordId],
  () => {
    fullOverride.value = undefined;
  },
);
const views = inject(recordCardView, undefined);
const customCard = computed(() => views?.(props.objectKey));
const card = ref<{ requestLeave(): Promise<boolean> }>();
const form = ref<InstanceType<typeof RecordCreate>>();
async function close() {
  if ((await card.value?.requestLeave()) !== false && (await form.value?.requestLeave()) !== false)
    emit('close');
}
function created(record: RecordEnvelope) {
  emit('created', record);
  emit('close');
}
function cancelled() {
  emit('cancel');
  emit('close');
}
defineExpose({
  requestLeave: async () =>
    (await card.value?.requestLeave()) !== false && (await form.value?.requestLeave()) !== false,
});
</script>
<template>
  <RecordCardDialog
    :object-key="objectKey"
    :active="active"
    :full="full"
    :modal="opening.modal"
    @close="close"
  >
    <component
      v-if="recordId"
      :is="customCard ?? RecordWorkspace"
      ref="card"
      :object-key="objectKey"
      :record-id="recordId"
      :page="full"
      :managed="!!customCard"
      @mode="fullOverride = $event"
      @close="close"
      @archived="emit('close')"
    />
    <RecordCreate
      v-else
      ref="form"
      card
      :object-key="objectKey"
      :initial-values="values"
      :option-key="optionKey"
      :crm-object="crmObject"
      :task-placement="taskPlacement"
      :filters="filters"
      :related="related"
      :staging="staging"
      :presentation="full ? 'full' : 'compact'"
      confirm-create-departure
      discard-on-cancel
      notify-on-leave
      @mode="fullOverride = $event"
      @created="created"
      @staged="emit('staged', $event)"
      @cancel="cancelled"
    />
  </RecordCardDialog>
</template>
