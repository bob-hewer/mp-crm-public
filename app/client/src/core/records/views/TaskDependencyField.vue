<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import type { ObjectDescriptor, RelationDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '../contracts';
import RelationField from '@core/relations/views/RelationField.vue';
import { useRelationPage } from '@core/relations/use-relation-page';
import PaginationBar from '@core/ui/PaginationBar.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import TaskDependencyRules from './TaskDependencyRules.vue';
const uiText = useUiText();

const props = defineProps<{
  record: RecordEnvelope;
  metadata: ObjectDescriptor;
  relation: RelationDescriptor;
  disabled: boolean;
}>();
const open = ref(false);
const offset = ref(0);
const incoming = computed(() => props.relation.field === 'predecessors');
const title = computed(() =>
  incoming.value ? translateUi('recordsPredecessors') : translateUi('recordsSuccessors'),
);
const pick = shallowRef<RecordEnvelope>();
const page = useRelationPage(
  () => ({ descriptor: props.relation, anchor: { objectKey: 'Task', recordId: props.record.id } }),
  () => offset.value,
  () => open.value,
);
function configure() {
  offset.value = 0;
  open.value = true;
}
</script>
<template>
  <div class="grid gap-1">
    <div class="flex items-center justify-between gap-2">
      <span class="text-sm text-muted">{{ title }}</span>
      <UButton
        variant="ghost"
        color="neutral"
        size="xs"
        icon="i-tabler-adjustments"
        @click="configure"
      >
        {{ uiText('configureRelation') }}
      </UButton>
    </div>
    <RelationField
      :record="record"
      :metadata="metadata"
      :field-key="relation.field"
      :disabled="disabled"
      hide-label
      chips
    />
    <UModal v-model:open="open" :title="title">
      <template #body>
        <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
        <LoadingState v-else-if="page.isPending.value" />
        <div v-else class="grid gap-2">
          <span v-if="!page.data.value?.total">{{ uiText('noRelationsYet') }}</span>
          <UButton
            v-for="item in page.data.value?.items"
            :key="item.id"
            color="neutral"
            variant="ghost"
            class="justify-start"
            @click="
              open = false;
              pick = item;
            "
          >
            {{ item.referenceLabel || item.values.name || item.id }}
          </UButton>
          <PaginationBar
            v-if="(page.data.value?.total ?? 0) > 50"
            :offset="offset"
            :limit="50"
            :total="page.data.value?.total"
            @change="offset = $event"
          />
        </div>
      </template>
    </UModal>
    <TaskDependencyRules
      v-if="pick"
      :successor="incoming ? record.id : pick.id"
      :predecessor="incoming ? pick.id : record.id"
      :label="String(pick.referenceLabel || pick.values.name || pick.id)"
      @close="pick = undefined"
    />
  </div>
</template>
