<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import { useObjectDefinitions } from '@core/metadata/use-object-definitions';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import RecordPicker from '@core/relations/views/RecordPicker.vue';
import { useNotifications } from '@core/ui/use-notifications';
import type { RecordEnvelope } from '../contracts';
import { useCrmBranchMove } from '../use-crm-branch-move';
const uiText = useUiText();
const props = defineProps<{
  record: RecordEnvelope;
  metadata: ObjectDescriptor;
  disabled?: boolean;
}>();
defineEmits<{ open: [objectKey: string, recordId: string] }>();
const relation = computed(() => props.metadata.relations.find((item) => item.field === 'contexts'));
const editable = computed(
  () =>
    !props.disabled &&
    !props.record.deletedAt &&
    props.record.values.isCrmRoot !== true &&
    props.metadata.actions['update'] &&
    props.metadata.fields.some((field) => field.key === 'contexts' && field.api.write),
);
const owners = computed(() => props.record.relationPreviews?.contexts?.items ?? []);
const linkedObjects = useObjectDefinitions(
  () => owners.value.map((item) => item.objectKey),
  () => true,
);
const picker = ref(false);
const busy = ref(false);
const notices = useNotifications();
const { move, disclosure } = useCrmBranchMove();
async function save(objectKey: string, recordId?: string) {
  picker.value = false;
  busy.value = true;
  try {
    await move(props.record, props.metadata.modelRevision, {
      linkOnly: true,
      crmObject: objectKey,
      crmRecordId: recordId,
      detachRecord: !recordId,
    });
  } catch (error) {
    notices.error(error);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <ConfirmDialog v-bind="disclosure" />
  <div
    v-if="relation"
    class="task-card-composite-field grid grid-cols-[min(var(--record-label-width),60%)_minmax(0,1fr)] items-center gap-2 text-sm"
  >
    <span class="text-muted">{{ uiText('recordsCRMRelation') }}</span>
    <div class="collection-chips flex min-w-0 flex-wrap items-center gap-1">
      <span
        v-for="item in owners"
        :key="item.id"
        data-relation-link
        class="relation-token inline-flex max-w-full items-center gap-1"
        :style="{ '--relation-color': linkedObjects[item.objectKey]?.ui.color }"
      >
        <button
          v-if="item.referencePresentation.open"
          type="button"
          class="truncate hover:underline"
          @click="$emit('open', item.objectKey, item.id)"
        >
          {{ item.referenceLabel }}
        </button>
        <span v-else class="truncate">{{ item.referenceLabel }}</span>
        <button
          v-if="editable && item.referenceReadable"
          type="button"
          class="shrink-0"
          :disabled="busy"
          :aria-label="uiText('pipelinesUnlink') + item.referenceLabel"
          @click="save(item.objectKey)"
        >
          <AppIcon name="x" :size="12" />
        </button>
      </span>
      <RecordPicker
        v-if="editable && !owners.length"
        v-model:open="picker"
        :add-label="uiText('taskAddCrmLink')"
        :busy="busy"
        :address="{ descriptor: relation, anchor: { objectKey: 'Task', recordId: record.id } }"
        @choose="save($event.objectKey, $event.recordId)"
      />
    </div>
  </div>
</template>
