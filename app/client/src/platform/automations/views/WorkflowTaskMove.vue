<script setup lang="ts">
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import { useTaskBoards } from '@core/records/use-task-boards';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import ErrorState from '@core/ui/ErrorState.vue';
import type { ReferenceOption } from '../application/reference-options';
import WorkflowRecordPicker from './WorkflowRecordPicker.vue';
import WorkflowActorPicker from './WorkflowActorPicker.vue';
import WorkflowValue from './WorkflowValue.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    modelValue: unknown;
    sources?: ReferenceOption[];
    objects?: ObjectDescriptor[];
    creation?: boolean;
    ownerId?: string;
  }>(),
  { sources: () => [], objects: () => [] },
);
const emit = defineEmits<{
  'update:modelValue': [value: Record<string, unknown> | null];
  invalid: [boolean];
}>();
const labels = useLabels();
const move = computed(() =>
  props.modelValue && typeof props.modelValue === 'object' && !Array.isArray(props.modelValue)
    ? (props.modelValue as Record<string, unknown>)
    : null,
);
function value(key: string) {
  const raw = move.value?.[key];
  return typeof raw === 'string' ? raw : undefined;
}
function change(patch: Record<string, unknown>) {
  const next = { ...move.value, ...patch };
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  emit('update:modelValue', next);
}
const owner = computed(() => props.ownerId ?? value('listId'));
const catalog = useTaskBoards(() => owner.value);
const boards = computed(() => catalog.data.value?.boards ?? []);
const options = computed(() =>
  boards.value.map((board) => ({ label: board.name, value: board.id })),
);
const target = computed(() => boards.value.find((board) => board.id === value('boardId')));
const stages = computed(
  () =>
    target.value?.stages.filter(
      (stage) =>
        (!props.creation && move.value?.['anySource'] === true) ||
        value('sourceBoardId') === target.value?.id ||
        target.value?.entryStageIds.includes(stage.id),
    ) ?? [],
);
const types = computed(
  () =>
    catalog.data.value?.types.filter((type) =>
      target.value
        ? target.value.allowedTypeIds.includes(type.id)
        : !catalog.data.value?.listAllowedTypeIds ||
          catalog.data.value.listAllowedTypeIds.includes(type.id),
    ) ?? [],
);
const crmOwners = computed(() =>
  props.objects.filter((object) => object.ui.tasksEnabled && object.objectId),
);
const ownerKind = ref(
  crmOwners.value.some((object) => object.objectId === owner.value) ? 'crm' : 'list',
);
const errors = ref<Record<string, boolean>>({});
watch(
  () =>
    Object.values(errors.value).some(Boolean) ||
    (!props.creation &&
      !!move.value &&
      (!move.value['listId'] || !Object.hasOwn(move.value, 'boardId'))),
  (value) => emit('invalid', value),
);
onBeforeUnmount(() => emit('invalid', false));
function board(value: unknown) {
  change({
    boardId: value === '__auto__' ? undefined : value === '__backlog__' ? null : value,
    stageId: undefined,
    typeId: undefined,
  });
}
</script>
<template>
  <div class="space-y-3">
    <UCheckbox
      v-if="!creation"
      :model-value="!!move"
      :label="uiText('automationsChangeBoardOrStage')"
      @update:model-value="emit('update:modelValue', $event ? { anySource: true } : null)"
    />
    <div v-if="creation || move" class="space-y-3">
      <template v-if="!creation">
        <USelect
          :model-value="ownerKind"
          :items="[
            { value: 'list', label: uiText('taskMarkdownChecklist') },
            { value: 'crm', label: uiText('automationsCRMObjectTasks') },
          ]"
          :aria-label="uiText('automationsBoardOwner')"
          @update:model-value="
            ownerKind = String($event);
            change({ listId: undefined, boardId: undefined, stageId: undefined });
          "
        />
        <WorkflowValue
          v-if="ownerKind === 'list'"
          :model-value="move?.['listId']"
          :sources="sources"
          :label="uiText('taskMarkdownChecklist')"
          :expected="{ kind: 'record_id', objects: ['TaskList'] }"
          @update:model-value="change({ listId: $event, boardId: undefined, stageId: undefined })"
          @invalid="errors['listId'] = $event"
        >
          <template
            #segmented-literal="{ value: current, update, fxLabel, toggleExpression, invalid }"
            ><WorkflowRecordPicker
              :model-value="current"
              :objects="['TaskList']"
              :invalid="invalid"
              :fx-label="fxLabel"
              @toggle-expression="toggleExpression"
              @update:model-value="update"
          /></template>
        </WorkflowValue>
        <UFormField v-else :label="uiText('automationsCRMObject')">
          <USelect
            :model-value="value('listId')"
            :items="
              crmOwners.map((object) => ({
                value: object.objectId!,
                label: labels.entity(object.key),
              }))
            "
            :aria-label="uiText('automationsBoardCRMObject')"
            :placeholder="uiText('trashSelectObject')"
            @update:model-value="change({ listId: $event, boardId: undefined, stageId: undefined })"
          />
        </UFormField>
        <p class="text-xs text-muted">
          {{ uiText('automationsTheTaskMustAlreadyBelongToThe') }}
        </p>
      </template>
      <ErrorState v-if="catalog.error.value" :error="catalog.error.value" />
      <WorkflowValue
        :model-value="move?.['boardId']"
        :sources="sources"
        :label="uiText('recordsBoard')"
        :expected="{ kind: 'short_text' }"
        @update:model-value="change({ boardId: $event, stageId: undefined })"
        @invalid="errors['boardId'] = $event"
      >
        <template #literal="{ value: current }"
          ><USelect
            :model-value="
              current === null
                ? '__backlog__'
                : typeof current === 'string'
                  ? current
                  : creation
                    ? '__auto__'
                    : undefined
            "
            :items="[
              ...(creation
                ? [{ value: '__auto__', label: uiText('automationsUseListOrParentRules') }]
                : []),
              { value: '__backlog__', label: uiText('automationsNoBoardBacklog') },
              ...options,
            ]"
            :aria-label="uiText('automationsTaskBoard')"
            :placeholder="uiText('recordsSelectABoard')"
            @update:model-value="board"
        /></template>
      </WorkflowValue>
      <WorkflowValue
        v-if="move?.['boardId'] !== null && (target || move?.['boardId'])"
        :model-value="move?.['stageId']"
        :sources="sources"
        :label="uiText('analyticsStage')"
        :expected="{ kind: 'short_text' }"
        @update:model-value="change({ stageId: $event })"
        @invalid="errors['stageId'] = $event"
      >
        <template #literal="{ value: current, update }">
          <USelect
            v-if="target"
            :model-value="typeof current === 'string' ? current : '__default__'"
            :items="[
              { value: '__default__', label: uiText('default') },
              ...stages.map((stage) => ({ value: stage.id, label: stage.label })),
            ]"
            :aria-label="uiText('automationsTaskStage')"
            @update:model-value="update($event === '__default__' ? undefined : $event)"
          />
          <UInput
            v-else
            :model-value="typeof current === 'string' ? current : ''"
            :aria-label="uiText('automationsTaskStageID')"
            :placeholder="uiText('automationsStageIDOrExpression')"
            @update:model-value="update"
          />
        </template>
      </WorkflowValue>
      <WorkflowValue
        v-if="creation || move?.['boardId'] !== null"
        :model-value="move?.['typeId']"
        :sources="sources"
        :label="uiText('recordsTaskType')"
        :expected="{ kind: 'short_text' }"
        @update:model-value="change({ typeId: $event })"
        @invalid="errors['typeId'] = $event"
      >
        <template #literal="{ value: current, update }">
          <USelect
            v-if="types.length"
            :model-value="typeof current === 'string' ? current : '__default__'"
            :items="[
              {
                value: '__default__',
                label: creation ? uiText('default') : uiText('automationsKeepCurrentType'),
              },
              ...types.map((type) => ({ value: type.id, label: type.name })),
            ]"
            :aria-label="uiText('recordsTaskType')"
            @update:model-value="update($event === '__default__' ? undefined : $event)"
          />
          <UInput
            v-else
            :model-value="typeof current === 'string' ? current : ''"
            :aria-label="uiText('recordsTaskType')"
            :placeholder="uiText('default')"
            @update:model-value="update($event || undefined)"
          />
        </template>
      </WorkflowValue>
      <template v-if="!creation">
        <UCheckbox
          :model-value="move?.['anySource'] !== true"
          :label="uiText('automationsCheckSourceBoard')"
          @update:model-value="change({ anySource: $event !== true })"
        />
        <WorkflowValue
          v-if="move?.['anySource'] !== true"
          :model-value="move?.['sourceBoardId']"
          :sources="sources"
          :label="uiText('automationsSourceBoard')"
          :expected="{ kind: 'short_text' }"
          @update:model-value="change({ sourceBoardId: $event })"
          @invalid="errors['sourceBoardId'] = $event"
        >
          <template #literal="{ value: current, update }"
            ><USelect
              :model-value="typeof current === 'string' ? current : '__backlog__'"
              :items="[{ value: '__backlog__', label: uiText('automationsBacklog') }, ...options]"
              :aria-label="uiText('automationsSourceBoard')"
              @update:model-value="update($event === '__backlog__' ? null : $event)"
          /></template>
        </WorkflowValue>
        <WorkflowValue
          :model-value="move?.['responsibleId']"
          :sources="sources"
          :label="uiText('automationsWhoShouldReceiveTheConflictRequest')"
          :expected="{ kind: 'record_id', objects: ['User'] }"
          @update:model-value="change({ responsibleId: $event })"
          @invalid="errors['responsibleId'] = $event"
        >
          <template
            #segmented-literal="{
              value: current,
              update,
              fxLabel,
              toggleExpression,
              invalid: actorInvalid,
            }"
            ><WorkflowActorPicker
              :invalid="actorInvalid"
              :model-value="typeof current === 'string' ? current : undefined"
              @update:model-value="update"
            >
              <template #fx
                ><ExpressionToggle :label="fxLabel" @click="toggleExpression"
              /></template> </WorkflowActorPicker
          ></template>
        </WorkflowValue>
      </template>
    </div>
  </div>
</template>
