<script setup lang="ts">
import { useRelationFieldRules } from '@core/forms/field-rule-context';
import ULink from '@nuxt/ui/components/Link.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import ConfirmDialog from '@core/ui/ConfirmDialog.vue';
import { referenceTagColor } from '@core/relations/relation-values';
import RecordReferenceTags from '@core/ui/RecordReferenceTags.vue';
import type { RecordSearchOption } from '@core/ui/record-picker';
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
const { state: rules } = useRelationFieldRules(props, () => 'contexts');
const relation = computed(() => props.metadata.relations.find((item) => item.field === 'contexts'));
const editable = computed(
  () =>
    !props.disabled &&
    rules.value?.editable !== false &&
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
const key = (item: RecordEnvelope) => `${item.objectKey}:${item.id}`;
const tags = computed(() =>
  owners.value.map((owner) => ({
    id: key(owner),
    owner,
    color: referenceTagColor(owner, linkedObjects.value[owner.objectKey]?.ui.color),
    label: owner.referenceLabel ?? owner.id,
    removable: Boolean(
      editable.value &&
      owner.referenceReadable &&
      (!rules.value?.required || owners.value.length > 1),
    ),
  })),
);
function remove(next: RecordSearchOption[]) {
  if (!editable.value || busy.value) return;
  const removed = owners.value.find(
    (owner) => owner.referenceReadable && !next.some((item) => item.id === key(owner)),
  );
  if (removed) void save(removed.objectKey);
}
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
    <div class="min-w-0">
      <RecordReferenceTags
        v-if="owners.length"
        :model-value="tags"
        :disabled="!editable || busy"
        readonly
        size="sm"
        :variant="editable ? 'ghost' : 'none'"
        :aria-label="uiText('recordsCRMRelation')"
        @update:model-value="remove"
      >
        <template #item-text="{ item }">
          <span data-relation-link>
            <ULink
              raw
              as="button"
              v-if="item.owner.referencePresentation.open"
              type="button"
              @click="$emit('open', item.owner.objectKey, item.owner.id)"
              >{{ item.label }}</ULink
            >
            <template v-else>{{ item.label }}</template>
          </span>
        </template>
      </RecordReferenceTags>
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
