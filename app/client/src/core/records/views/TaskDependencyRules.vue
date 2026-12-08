<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import { invalidateRecords } from '@core/query/invalidation';
import ErrorState from '@core/ui/ErrorState.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import type { DependencyRules } from '../task-dependency-rules';
const uiText = useUiText();
const props = defineProps<{ successor: string; predecessor: string; label: string }>();
const emit = defineEmits<{ close: [] }>();
const api = requireInjection(recordsPort);
const cache = useQueryClient();
const key = computed(() => [
  'records',
  'Task',
  'dependency-rules',
  props.successor,
  props.predecessor,
]);
const query = useQuery({
  queryKey: key,
  queryFn: ({ signal }) =>
    api.dependencyRules(props.successor, props.predecessor, undefined, signal),
  refetchOnWindowFocus: false,
  staleTime: 0,
});
const base = shallowRef<DependencyRules>();
const block = ref(true);
const rows = ref<DependencyRules['stageRules']>([]);
const pending = ref(false);
const error = shallowRef<unknown>();
function initialize(data: DependencyRules) {
  base.value = data;
  block.value = data.blockCompletion;
  rows.value = data.stageRules.map((row) => ({
    ...row,
    allowedStageIds: [...row.allowedStageIds],
  }));
}
watch(
  query.data,
  (data) => {
    if (data && !base.value) initialize(data);
  },
  { immediate: true },
);
const stages = computed(
  () =>
    base.value?.predecessorBoards.flatMap((b) =>
      b.stages.map((s) => ({ label: b.name + ' · ' + s.name, value: s.id })),
    ) ?? [],
);
const boards = computed(
  () => base.value?.successorBoards.map((b) => ({ label: b.name, value: b.id })) ?? [],
);
const readonly = computed(() => !query.data.value?.canEdit || pending.value);
const valid = computed(() =>
  rows.value.every(
    (r, i, all) =>
      r.predecessorStageId &&
      r.successorBoardId &&
      all.findIndex(
        (item) =>
          item.predecessorStageId === r.predecessorStageId &&
          item.successorBoardId === r.successorBoardId,
      ) === i,
  ),
);
async function reload() {
  const response = await query.refetch();
  if (response.data && !response.error) {
    initialize(response.data);
    error.value = undefined;
  }
}
async function save() {
  const source = base.value;
  if (readonly.value || !source || !valid.value) return;
  pending.value = true;
  try {
    const saved = await api.dependencyRules(props.successor, props.predecessor, {
      blockCompletion: block.value,
      stageRules: rows.value,
      expectedVersion: source.expectedVersion,
      expectedPredecessorVersion: source.expectedPredecessorVersion,
      modelRevision: source.modelRevision,
    });
    cache.setQueryData(key.value, saved);
    void invalidateRecords(cache, { Task: [props.successor, props.predecessor] });
    emit('close');
  } catch (e) {
    error.value = e;
  } finally {
    pending.value = false;
  }
}
</script>
<template>
  <UModal
    open
    :title="uiText('recordsRelationSettings')"
    :description="label"
    @update:open="!$event && !pending && emit('close')"
  >
    <template #body>
      <ErrorState
        v-if="query.error.value || error"
        :error="query.error.value || error"
        @retry="reload"
      />
      <LoadingState v-else-if="!base" />
      <div v-else class="grid gap-4">
        <UCheckbox
          v-model="block"
          :disabled="readonly"
          :label="uiText('recordsThePredecessorMustFinishBeforeTheSuccessor')"
        />
        <div
          v-for="(row, index) in rows"
          :key="index"
          class="grid gap-2 border-t border-default pt-3"
        >
          <UFormField :label="uiText('recordsPredecessorStage')">
            <USelect
              v-model="row.predecessorStageId"
              :items="stages"
              :disabled="readonly"
              :placeholder="uiText('recordsSelectStage')"
            />
          </UFormField>
          <UFormField :label="uiText('recordsSuccessorBoard')">
            <USelect
              :model-value="row.successorBoardId"
              :items="boards"
              :disabled="readonly"
              :placeholder="uiText('recordsSelectABoard')"
              @update:model-value="
                row.successorBoardId = $event;
                row.allowedStageIds = [];
              "
            />
          </UFormField>
          <UFormField :label="uiText('recordsAllowedSuccessorStages')">
            <USelect
              v-model="row.allowedStageIds"
              multiple
              :disabled="readonly || !row.successorBoardId"
              :items="
                base.successorBoards
                  .find((b) => b.id === row.successorBoardId)
                  ?.stages.map((s) => ({ label: s.name, value: s.id })) ?? []
              "
              :placeholder="uiText('recordsNoTransitionsAllowed')"
            />
          </UFormField>
          <UButton
            v-if="!readonly"
            variant="ghost"
            color="neutral"
            class="justify-self-start"
            @click="rows.splice(index, 1)"
            >{{ uiText('recordsRemoveRule') }}</UButton
          >
        </div>
        <UButton
          v-if="!readonly && boards.length && stages.length"
          class="justify-self-start"
          variant="outline"
          @click="rows.push({ predecessorStageId: '', successorBoardId: '', allowedStageIds: [] })"
          >{{ uiText('recordsAddTransitionRule') }}</UButton
        >
      </div>
    </template>
    <template #footer>
      <UButton color="neutral" variant="ghost" :disabled="pending" @click="emit('close')">{{
        uiText('close')
      }}</UButton>
      <UButton
        v-if="base?.canEdit"
        :disabled="readonly || !valid || !!error || !!query.error.value"
        :loading="pending"
        @click="save"
        >{{ uiText('save') }}</UButton
      >
    </template>
  </UModal>
</template>
