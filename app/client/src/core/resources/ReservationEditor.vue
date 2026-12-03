<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import { useObject } from '@core/records/use-record-queries';
import { useTaskBoards } from '@core/records/use-task-boards';
import RecordPicker from '@core/ui/RecordPicker.vue';
import type { RecordPickerValue } from '@core/ui/record-picker';
import ErrorState from '@core/ui/ErrorState.vue';
import {
  resourcePlanningPort,
  type ResourceCatalog,
  type Reservation,
  type ReservationInput,
} from './resource-planning';
import { bookingLocalTime, bookingInstant } from './booking-time';
const uiText = useUiText();

const props = defineProps<{
  catalog: ResourceCatalog;
  targetIds: string[];
  startAt: string;
  endAt: string;
  existing?: Reservation;
  task?: { id: string; name: string; version: number };
  applyTransfer?: (input: ReservationInput) => Promise<boolean>;
}>();
const emit = defineEmits<{ close: []; saved: [] }>();
const api = requireInjection(resourcePlanningPort);
const records = requireInjection(recordsPort);
const labels = useLabels();
const zone = effectiveZone(labels.timeZone.value);
const title = ref(props.existing?.title ?? props.task?.name ?? '');
const start = ref(bookingLocalTime(props.startAt, zone));
const end = ref(bookingLocalTime(props.endAt, zone));
const mode = ref<'busy' | 'existing' | 'new'>(
  props.task || props.existing?.taskId ? 'existing' : 'busy',
);
const grouping = ref<'session' | 'independent'>(
  props.existing?.standalone ? 'independent' : 'session',
);
const responsiblePerformer = ref<string>();
const rows = ref(
  (
    props.existing?.allocations ??
    props.targetIds.map((targetId) => ({
      targetId,
      startAt: props.startAt,
      endAt: props.endAt,
      quantity: 1,
    }))
  ).map((row) => ({
    id: 'id' in row && typeof row.id === 'string' ? row.id : undefined,
    targetId: row.targetId,
    quantity: row.quantity,
    start: bookingLocalTime(row.startAt, zone),
    end: bookingLocalTime(row.endAt, zone),
  })),
);
const selectedTask = ref<RecordPickerValue>();
const selectedContext = ref<RecordPickerValue>();
const selectedSource = ref('personal');
const objectKey = computed(() =>
  selectedSource.value.startsWith('object:') ? selectedSource.value.slice(7) : '',
);
const listId = computed(() =>
  selectedSource.value.startsWith('list:') ? selectedSource.value.slice(5) : undefined,
);
const crmSection = useObject(() => (mode.value === 'new' ? objectKey.value : ''));
const owner = computed(() =>
  mode.value === 'new' ? (listId.value ?? crmSection.data.value?.objectId) : undefined,
);
const boardCatalog = useTaskBoards(() => owner.value);
const boardId = ref('auto');
const typeId = ref<string>();
const board = computed(() =>
  boardCatalog.data.value?.boards.find((item) => item.id === boardId.value),
);
watch([selectedSource, mode], () => {
  boardId.value = 'auto';
});
watch(board, (item) => {
  typeId.value =
    item?.allowedTypeIds.length === 1
      ? item.allowedTypeIds[0]
      : item?.allowedTypeIds.includes('task')
        ? 'task'
        : undefined;
});
const source = useQuery({
  queryKey: ['planning', 'booking-sources'],
  enabled: computed(() => !props.task && !props.existing && mode.value !== 'busy'),
  queryFn: ({ signal }) => api.sources(signal),
});
const error = ref<unknown>();
const saving = ref(false);
const confirmRelease = ref(false);
const targets = computed(() =>
  props.catalog.targets
    .filter(
      (t) =>
        t.canReserve || t.canManage || props.existing?.allocations.some((a) => a.targetId === t.id),
    )
    .map((t) => ({ label: t.name, value: t.id })),
);
watch(selectedSource, () => {
  selectedContext.value = undefined;
  selectedTask.value = undefined;
});
watch(selectedContext, () => {
  selectedTask.value = undefined;
});
watch(start, (value, previous) => {
  for (const row of rows.value) if (row.start === previous) row.start = value;
});
watch(end, (value, previous) => {
  for (const row of rows.value) if (row.end === previous) row.end = value;
});
const canSave = computed(
  () =>
    rows.value.length > 0 &&
    rows.value.every((row) => row.targetId && row.start && row.end && row.quantity >= 1) &&
    (mode.value !== 'new' ||
      (title.value.trim() &&
        (selectedSource.value === 'personal' || (!!owner.value && boardCatalog.isSuccess.value)) &&
        (boardId.value === 'auto' || (board.value && typeId.value)))) &&
    (!objectKey.value || !!selectedContext.value) &&
    (mode.value !== 'existing' || props.task || props.existing?.taskId || selectedTask.value),
);
async function save() {
  if (!canSave.value || saving.value) return;
  saving.value = true;
  error.value = undefined;
  try {
    const expectedVersions = { ...props.existing?.expectedVersions };
    if (props.task) expectedVersions[props.task.id] = props.task.version;
    if (selectedTask.value && mode.value === 'existing')
      expectedVersions[selectedTask.value.id] = (
        await records.get('Task', selectedTask.value.id)
      ).version;
    const allocations = rows.value.map((row) => {
      const target = props.catalog.targets.find((item) => item.id === row.targetId);
      if (!target) throw new Error(translateUi('resourcesResourceNoLongerAvailable'));
      expectedVersions[target.id] ??= target.version;
      return {
        id: row.id,
        targetId: row.targetId,
        startAt: bookingInstant(row.start, zone),
        endAt: bookingInstant(row.end, zone),
        quantity: Number(row.quantity),
      };
    });
    const input: ReservationInput = {
      responsiblePerformerId:
        mode.value !== 'busy' && rows.value.some((r) => r.targetId === responsiblePerformer.value)
          ? responsiblePerformer.value
          : undefined,
      title: title.value.trim() || translateUi('presentationBusy'),
      startAt: bookingInstant(start.value, zone),
      endAt: bookingInstant(end.value, zone),
      standalone: grouping.value === 'independent',
      allocations,
      expectedVersions,
      modelRevisions: { ...props.catalog.modelRevisions, ...props.existing?.modelRevisions },
      taskId:
        mode.value === 'existing'
          ? (props.task?.id ?? props.existing?.taskId ?? selectedTask.value?.id)
          : null,
      ...(mode.value === 'new'
        ? {
            newTask: {
              name: title.value.trim(),
              listId: listId.value,
              boardId: board.value?.id,
              typeId: board.value ? typeId.value : undefined,
              ...(selectedContext.value
                ? { context: { objectKey: objectKey.value, recordId: selectedContext.value.id } }
                : {}),
            },
          }
        : {}),
    };
    if (props.applyTransfer) {
      if (!(await props.applyTransfer(input))) return;
    } else await api.save(input, props.existing?.id);
    emit('saved');
  } catch (cause) {
    error.value = cause;
  } finally {
    saving.value = false;
  }
}
async function release() {
  if (!props.existing || saving.value) return;
  saving.value = true;
  try {
    await api.release(
      props.existing.id,
      props.existing.expectedVersions,
      props.existing.modelRevisions,
    );
    emit('saved');
  } catch (cause) {
    error.value = cause;
  } finally {
    saving.value = false;
  }
}
</script>
<template>
  <UModal
    open
    :title="
      applyTransfer
        ? uiText('resourcesBookTimeToMoveToTheBoard')
        : existing
          ? uiText('resourcesEditBookingHelp')
          : uiText('resourcesBookTime')
    "
    @update:open="!$event && !saving && emit('close')"
  >
    <template #body
      ><div class="grid gap-3">
        <label v-if="!task && !existing" class="grid gap-1"
          >{{ uiText('taskOverview') }}
          <USelect
            v-model="mode"
            :items="[
              { value: 'busy', label: uiText('resourcesReserveTime') },
              { value: 'new', label: uiText('resourcesNewTask') },
              { value: 'existing', label: uiText('resourcesLinkExistingTask') },
            ]"
          />
        </label>
        <template v-if="!task && !existing && mode !== 'busy'">
          <ErrorState
            v-if="source.error.value"
            :error="source.error.value"
            @retry="source.refetch()"
          />
          <label class="grid gap-1"
            >{{ uiText('resourcesTaskSection') }}
            <USelect
              :items="[
                { value: 'personal', label: uiText('resourcesStandaloneTask') },
                ...(source.data.value?.objects.map((s) => ({
                  label: s.label,
                  value: 'object:' + s.objectKey,
                })) ?? []),
                ...(source.data.value?.lists.map((s) => ({
                  label: s.name,
                  value: 'list:' + s.id,
                })) ?? []),
              ]"
              v-model="selectedSource"
            />
          </label>
          <ErrorState
            v-if="crmSection.error.value"
            :error="crmSection.error.value"
            @retry="crmSection.refetch()"
          />
          <ErrorState
            v-if="boardCatalog.error.value"
            :error="boardCatalog.error.value"
            @retry="boardCatalog.refetch()"
          />
          <label v-if="mode === 'new' && boardCatalog.data.value?.boards.length" class="grid gap-1">
            {{ uiText('recordsBoard') }}
            <USelect
              v-model="boardId"
              :aria-label="uiText('recordsBoard')"
              :items="[
                { value: 'auto', label: uiText('resourcesUseSectionSettings') },
                ...boardCatalog.data.value.boards.map((b) => ({ value: b.id, label: b.name })),
              ]"
              :placeholder="uiText('resourcesUseSectionSettings')"
            />
          </label>
          <label v-if="board && board.allowedTypeIds.length > 1" class="grid gap-1">
            {{ uiText('recordsTaskType') }}
            <USelect
              v-model="typeId"
              :aria-label="uiText('recordsTaskType')"
              :items="
                boardCatalog.data.value?.types
                  .filter((t) => board!.allowedTypeIds.includes(t.id))
                  .map((t) => ({ value: t.id, label: t.name }))
              "
              :placeholder="uiText('recordsSelectType')"
            />
          </label>
          <RecordPicker
            v-if="objectKey"
            :key="objectKey"
            :object-key="objectKey"
            :model-value="selectedContext"
            @update:model-value="selectedContext = Array.isArray($event) ? undefined : $event"
          />
          <RecordPicker
            v-if="mode === 'existing'"
            object-key="Task"
            :disabled="!!objectKey && !selectedContext"
            :model-value="selectedTask"
            :filters="
              selectedContext
                ? [
                    {
                      field: 'contexts',
                      op: 'has',
                      value: { objectKey, recordId: selectedContext.id },
                    },
                  ]
                : listId
                  ? [
                      {
                        field: 'lists',
                        op: 'has',
                        value: { objectKey: 'TaskList', recordId: listId },
                      },
                    ]
                  : []
            "
            @update:model-value="selectedTask = Array.isArray($event) ? undefined : $event"
          />
        </template>
        <label class="grid gap-1">{{ uiText('label') }} <UInput v-model="title" /></label>
        <div class="grid grid-cols-2 gap-2">
          <label class="grid gap-1"
            >{{ uiText('scheduleStart') }} <UInput v-model="start" type="datetime-local"
          /></label>
          <label class="grid gap-1"
            >{{ uiText('scheduleEnd') }} <UInput v-model="end" type="datetime-local"
          /></label>
        </div>
        <label v-if="!existing" class="grid gap-1"
          >{{ uiText('resourcesActivityType') }}
          <USelect
            v-model="grouping"
            :items="[
              { value: 'session', label: uiText('resourcesSharedBooking') },
              { value: 'independent', label: uiText('resourcesSeparateResourceInterval') },
            ]"
          />
        </label>
        <fieldset
          v-for="(row, index) in rows"
          :key="index"
          class="grid gap-2 border-t border-default pt-2"
        >
          <div class="flex gap-2">
            <USelect
              v-model="row.targetId"
              class="min-w-0 flex-1"
              :items="targets"
              :placeholder="uiText('resourcesSelectAResource')"
              :aria-label="uiText('resourcesResource')"
            />
            <UInput
              v-model="row.quantity"
              type="number"
              min="1"
              class="w-20"
              :aria-label="uiText('resourcesQuantity')"
            />
            <UButton
              color="neutral"
              variant="ghost"
              icon="i-tabler-x"
              :aria-label="uiText('resourcesRemoveResource')"
              @click="rows.splice(index, 1)"
            />
          </div>
          <div class="grid grid-cols-2 gap-2">
            <UInput
              v-model="row.start"
              type="datetime-local"
              :aria-label="uiText('resourcesActivityStart')"
            /><UInput
              v-model="row.end"
              type="datetime-local"
              :aria-label="uiText('resourcesActivityEnd')"
            />
          </div>
          <UButton
            v-if="mode !== 'busy' && catalog.targets.find((t) => t.id === row.targetId)?.canAssign"
            class="justify-self-start"
            variant="ghost"
            :aria-pressed="responsiblePerformer === row.targetId"
            @click="
              responsiblePerformer =
                responsiblePerformer === row.targetId ? undefined : row.targetId
            "
          >
            {{
              responsiblePerformer === row.targetId
                ? uiText('resourcesTaskAssignee')
                : uiText('resourcesAssignAsTaskOwner')
            }}
          </UButton>
        </fieldset>
        <UButton
          v-if="grouping === 'session' || !rows.length"
          class="justify-self-start"
          variant="ghost"
          icon="i-tabler-plus"
          @click="rows.push({ id: undefined, targetId: '', quantity: 1, start, end })"
          >{{ uiText('resourcesAddResource') }}</UButton
        >
        <ErrorState v-if="error" :error="error" /></div
    ></template>
    <template #footer>
      <UButton
        v-if="existing"
        color="error"
        variant="ghost"
        :disabled="saving"
        @click="confirmRelease ? release() : (confirmRelease = true)"
        >{{
          confirmRelease ? uiText('resourcesConfirmRelease') : uiText('resourcesReleaseBooking')
        }}</UButton
      >
      <UButton variant="ghost" color="neutral" :disabled="saving" @click="emit('close')">{{
        uiText('cancel')
      }}</UButton>
      <UButton :disabled="!canSave" :loading="saving" @click="save">{{
        applyTransfer ? uiText('resourcesBookAndMove') : uiText('save')
      }}</UButton>
    </template>
  </UModal>
</template>
