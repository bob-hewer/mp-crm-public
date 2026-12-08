<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useTaskBoards, useTaskDistribution } from '../use-task-boards';
import { targetStages, distributionType } from '../task-boards';
import type { RecordEnvelope } from '../contracts';
import BoardSlotConflict from '@core/resources/BoardSlotConflict.vue';
import BoardBooking from '@core/resources/BoardBooking.vue';
const uiText = useUiText();
const props = defineProps<{
  record: RecordEnvelope;
  listId: string;
  modelRevision: string;
  disabled: boolean;
}>();
const catalog = useTaskBoards(() => props.listId);
const { busy, choice, booking, slotConflict, retrySlot, reserve, move } = useTaskDistribution();
const open = ref(false);
const activeBoard = computed(() =>
  catalog.data.value?.boards.find((b) => b.id === props.record.values.boardId),
);
const activeStage = computed(() =>
  activeBoard.value?.stages.find((s) => s.id === props.record.values.stageId),
);
const boardId = ref('');
const stageId = ref('');
const typeId = ref('');
const board = computed(() => catalog.data.value?.boards.find((b) => b.id === boardId.value));
const stages = computed(() => (board.value ? targetStages(board.value, props.record.values) : []));
const types = computed(
  () =>
    catalog.data.value?.types.filter((t) =>
      (choice.value?.ids ?? board.value?.allowedTypeIds)?.includes(t.id),
    ) ?? [],
);
watch(open, (isOpen) => {
  if (isOpen) {
    boardId.value = activeBoard.value?.id ?? 'backlog';
    resetFields();
  } else choice.value = undefined;
});
function resetFields() {
  choice.value = undefined;
  stageId.value =
    board.value?.id === activeBoard.value?.id
      ? (activeStage.value?.id ?? '')
      : (board.value?.defaultStageId ?? '');
  typeId.value = board.value
    ? (distributionType(board.value, props.record.values.typeId) ?? '')
    : '';
}
watch(board, resetFields);
async function submit() {
  if (
    await move(
      {
        source: {
          record: props.record,
          modelRevision: props.modelRevision,
          sourceListId: props.listId,
        },
        listId: props.listId,
        board: board.value,
        stageId: board.value ? stageId.value : undefined,
      },
      typeId.value || undefined,
    )
  )
    open.value = false;
  else if (choice.value) typeId.value = choice.value.ids.length === 1 ? choice.value.ids[0]! : '';
}
</script>
<template>
  <ErrorState v-if="catalog.error.value" :error="catalog.error.value" @retry="catalog.refetch()" />
  <UPopover v-else v-model:open="open">
    <UButton
      color="neutral"
      variant="ghost"
      size="xs"
      icon="i-tabler-columns-3"
      :disabled="disabled || !catalog.data.value?.boards.length"
      :loading="catalog.isPending.value"
    >
      {{
        activeBoard
          ? [activeBoard.name, activeStage?.label].filter(Boolean).join(' · ')
          : uiText('recordsListBacklog')
      }}
    </UButton>
    <template #content
      ><div class="grid w-72 gap-3 p-3">
        <UFormField :label="uiText('recordsBoard')">
          <USelect
            v-model="boardId"
            :items="[
              { value: 'backlog', label: uiText('recordsListBacklog') },
              ...(catalog.data.value?.boards ?? []).map((b) => ({ value: b.id, label: b.name })),
            ]"
          />
        </UFormField>
        <template v-if="board">
          <UFormField :label="uiText('analyticsStage')">
            <USelect
              v-model="stageId"
              :items="
                [
                  ...(activeStage && activeBoard?.id === board.id ? [activeStage] : []),
                  ...stages.filter((s) => s.id !== activeStage?.id),
                ].map((s) => ({ value: s.id, label: s.label }))
              "
            />
          </UFormField>
          <UFormField :label="uiText('recordsTaskType')">
            <USelect
              v-model="typeId"
              :disabled="types.length === 1"
              :items="types.map((t) => ({ value: t.id, label: t.name }))"
              :placeholder="uiText('recordsSelectType')"
            />
          </UFormField>
        </template>
        <UButton
          :loading="busy"
          :disabled="
            board
              ? !stageId ||
                !typeId ||
                (board.id === activeBoard?.id &&
                  stageId === activeStage?.id &&
                  typeId === record.values.typeId)
              : !activeBoard
          "
          @click="submit"
        >
          {{ board ? uiText('apply') : uiText('recordsReturnToBacklogAndRemoveAssignment') }}
        </UButton>
      </div></template
    >
  </UPopover>
  <BoardSlotConflict
    v-if="slotConflict"
    :key="slotConflict.intent.source.record.id"
    :conflict="slotConflict"
    :busy="busy"
    @retry="retrySlot"
    @close="slotConflict = undefined"
  />
  <BoardBooking
    v-if="booking"
    :record="record"
    :apply="reserve"
    @close="booking = undefined"
    @saved="open = false"
  />
</template>
