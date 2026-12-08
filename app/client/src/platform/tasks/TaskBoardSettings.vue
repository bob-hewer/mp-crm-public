<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, toRaw, watch } from 'vue';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort } from '@core/runtime/ports';
import AggregatePicker from '@core/presentation/AggregatePicker.vue';
import { aggregateSupports, type AggregateChoice } from '@core/presentation/aggregate';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import WipSettings from '@core/pipelines/WipSettings.vue';
import { validWipLimits, type WipLimits } from '@core/pipelines/pipelines-api';
import StageProperties from '@core/pipelines/StageProperties.vue';
import { newStage } from '@core/pipelines/pipeline-editing';
import { useNotifications } from '@core/ui/use-notifications';
import {
  maxCalendarDurationMinutes,
  type TaskBoardCatalog,
  type ResourceModes,
  type TaskBoard,
} from '@core/records/task-boards';
const uiText = useUiText();

const props = defineProps<{
  listId: string;
  catalog: TaskBoardCatalog;
  metadata?: ObjectDescriptor;
  boardId: string;
  stageId?: string;
  types?: boolean;
  boardWip?: boolean;
  insertAt?: number;
}>();
const emit = defineEmits<{ close: []; created: [boardId: string] }>();
const api = requireInjection(recordsPort);
const cache = useQueryClient();
const notices = useNotifications();
const base = structuredClone(toRaw(props.catalog));
const boards = base.boards;
const listTypes = base.types.filter(
  (t) => !base.listAllowedTypeIds || base.listAllowedTypeIds.includes(t.id),
);
const listAllowed = ref([...(base.listAllowedTypeIds ?? base.types.map((t) => t.id))]);
const allTypes = ref(base.listAllowedTypeIds == null);
const inheritType = '__inherit';
const autoScheduleParents = ref(base.autoScheduleParents ?? false);
const crmDepth = ref(base.crmOptions?.subtaskDepth ?? 4);
const manualBooking = ref(
  base.crmOptions?.manualBooking == null
    ? 'entity'
    : base.crmOptions.manualBooking
      ? 'enabled'
      : 'disabled',
);
const listChildType = ref(base.listDefaultChildTypeId ?? inheritType);
const boardChildType = ref(inheritType);
const destinations = ref<Record<string, string>>(
  Object.fromEntries(
    boards.flatMap((board) => (board.autoTypeIds ?? []).map((type) => [type, board.id])),
  ),
);
const configurableTypes = computed(() =>
  base.types.filter((t) => allTypes.value || listAllowed.value.includes(t.id)),
);
const listResourceIds = ref([...(base.listResourceIds ?? [])]);
const allowBooking = ref(listResourceIds.value.length > 0);
const configureListResources = ref(false);
const autoResourceIds = ref<string[]>([]);
const autoBooking = ref(false);
const planning = requireInjection(resourcePlanningPort);
const resources = useQuery({
  queryKey: ['planning', 'catalog'],
  enabled: computed(() => allowBooking.value || autoBooking.value || configureListResources.value),
  queryFn: ({ signal }) => planning.catalog(signal),
});
const resourceOptions = computed(() =>
  (resources.data.value?.targets ?? []).map((r) => ({ value: r.id, label: r.name })),
);
const boardTypes = new Set(boards.flatMap((board) => board.allowedTypeIds));
const page = ref<'board' | 'list' | 'type'>(props.types ? 'list' : 'board');
const editing = ref(props.boardId);
const current = computed(() => boards.find((b) => b.id === editing.value));
const name = ref('');
const calendarDurationMinutes = ref(30);
const boardLimits = ref<WipLimits>({});
const allowed = ref<string[]>([]);
const stageDrafts = ref<TaskBoard['stages']>([]);
const labels = useLabels();
const aggregate = ref<AggregateChoice>();
const aggregateFields = computed(() =>
  (props.metadata?.fields ?? [])
    .filter(
      (field) =>
        field.api.read &&
        field.storage !== 'virtual' &&
        aggregateSupports(aggregate.value?.operation ?? 'sum', field.resultType),
    )
    .map((field) => ({ value: field.key, label: labels.field('Task', field.key) })),
);
function setAggregate(value?: AggregateChoice) {
  const field = props.metadata?.fields.find((field) => field.key === value?.field);
  aggregate.value =
    value && field && !aggregateSupports(value.operation, field.resultType)
      ? { ...value, field: '' }
      : value;
}
const entries = ref<string[]>([]);
const defaultStage = ref('');
watch(
  current,
  (b) => {
    name.value = b?.name ?? '';
    boardChildType.value = b?.defaultChildTypeId ?? inheritType;
    autoResourceIds.value = [...(b?.autoResourceIds ?? [])];
    autoBooking.value = autoResourceIds.value.length > 0;
    calendarDurationMinutes.value = b?.calendarDurationMinutes ?? 30;
    boardLimits.value = { wipLimit: b?.wipLimit, wipLimitPerPerformer: b?.wipLimitPerPerformer };
    aggregate.value =
      b?.aggregateField && b.aggregateOperation
        ? { field: b.aggregateField, operation: b.aggregateOperation }
        : undefined;
    allowed.value = b
      ? [...b.allowedTypeIds]
      : [listTypes.find((t) => t.id === 'task')?.id ?? listTypes[0]!.id];
    stageDrafts.value = b ? structuredClone(b.stages) : [];
    entries.value = b ? [...b.entryStageIds] : [];
    defaultStage.value = b?.defaultStageId ?? '';
  },
  { immediate: true },
);
watch(entries, (ids) => {
  if (!ids.includes(defaultStage.value)) defaultStage.value = ids[0] ?? '';
});
watch(listResourceIds, (ids) => {
  autoResourceIds.value = autoResourceIds.value.filter((id) => ids.includes(id));
  if (!ids.length) autoBooking.value = false;
});
const newStageId = ref<string>();
if (props.stageId === 'new') {
  const stage = newStage({ stages: stageDrafts.value }, uiText('tasksNewColumn'));
  newStageId.value = stage.id;
  stageDrafts.value.splice(props.insertAt ?? stageDrafts.value.length, 0, stage);
}
const visibleStages = computed(() =>
  stageDrafts.value.filter((s) => s.id === (newStageId.value ?? props.stageId)),
);
const typeId = ref(base.types[0]?.id ?? '');
const type = computed(() => base.types.find((t) => t.id === typeId.value));
const typeName = ref('');
const clone = ref(false);
const milestone = ref(false);
const modes = ref<ResourceModes>({
  person: 'none',
  place: 'none',
  equipment: 'none',
});
watch(
  [type, clone],
  ([t, copy]) => {
    typeName.value = copy ? '' : (t?.name ?? '');
    milestone.value = t?.isMilestone ?? false;
    if (t) modes.value = { ...t.resourceModes };
  },
  { immediate: true },
);
const modeOptions = [
  {
    value: 'none',
    get label() {
      return translateUi('tasksIgnore');
    },
  },
  {
    value: 'booking',
    get label() {
      return translateUi('tasksBooking');
    },
  },
];
const busy = ref(false);
async function save() {
  if (busy.value) return;
  busy.value = true;
  try {
    if (page.value === 'board') {
      const edit = current.value;
      const draft = edit
        ? {
            ...edit,
            name: name.value.trim(),
            ...boardLimits.value,
            calendarDurationMinutes: calendarDurationMinutes.value,
            autoResourceIds: autoBooking.value ? autoResourceIds.value : [],
            aggregateField: aggregate.value?.field || undefined,
            aggregateOperation: aggregate.value?.field ? aggregate.value.operation : undefined,
            defaultChildTypeId: boardChildType.value === inheritType ? null : boardChildType.value,
            allowedTypeIds: allowed.value,
            stages: stageDrafts.value.map((stage, order) => ({ ...stage, order })),
            entryStageIds: entries.value,
            defaultStageId: defaultStage.value,
          }
        : {
            id: crypto.randomUUID(),
            key: 'board_' + crypto.randomUUID().replaceAll('-', '').slice(0, 12),
            name: name.value.trim(),
            ...boardLimits.value,
            calendarDurationMinutes: calendarDurationMinutes.value,
            autoResourceIds: autoBooking.value ? autoResourceIds.value : [],
            aggregateField: aggregate.value?.field || undefined,
            aggregateOperation: aggregate.value?.field ? aggregate.value.operation : undefined,
            defaultChildTypeId: boardChildType.value === inheritType ? null : boardChildType.value,
            allowedTypeIds: allowed.value,
          };
      const result = await api.saveTaskBoards(
        props.listId,
        base.revision,
        edit ? boards.map((b) => (b.id === edit.id ? draft : b)) : [...boards, draft],
        undefined,
        configureListResources.value ? listResourceIds.value : undefined,
      );
      cache.setQueryData(['task-boards', props.listId], result);
      await cache.invalidateQueries({
        predicate: (query) =>
          query.queryKey[0] === 'records' &&
          query.queryKey[1] === 'Task' &&
          ['kanban-board', 'kanban'].includes(String(query.queryKey[2])) &&
          (query.queryKey.at(-1) as { boardId?: string } | undefined)?.boardId === draft.id,
      });
      if (!edit) emit('created', draft.id);
    } else if (page.value === 'list') {
      const result = await api.saveTaskBoards(
        props.listId,
        base.revision,
        boards.map((b) => ({
          ...b,
          autoTypeIds: configurableTypes.value
            .filter((t) => destinations.value[t.id] === b.id)
            .map((t) => t.id),
        })),
        allTypes.value ? null : listAllowed.value,
        allowBooking.value ? listResourceIds.value : [],
        listChildType.value === inheritType ? null : listChildType.value,
        base.crmOptions
          ? {
              subtaskDepth: crmDepth.value,
              manualBooking:
                manualBooking.value === 'entity' ? null : manualBooking.value === 'enabled',
            }
          : undefined,
        autoScheduleParents.value,
      );
      cache.setQueryData(['task-boards', props.listId], result);
      await cache.invalidateQueries({ queryKey: ['planning', 'booking-sources'] });
    } else {
      if (!type.value) return;
      const id = clone.value
        ? 'type_' + crypto.randomUUID().replaceAll('-', '').slice(0, 12)
        : type.value.id;
      await api.saveTaskType(
        id,
        base.typesRevision,
        typeName.value.trim(),
        clone.value
          ? { copyFrom: type.value.id }
          : { resourceModes: modes.value, isMilestone: milestone.value },
      );
      await cache.invalidateQueries({ queryKey: ['task-boards'] });
    }
    emit('close');
  } catch (e) {
    notices.error(e);
  } finally {
    busy.value = false;
  }
}
</script>
<template>
  <UModal
    :open="true"
    :title="
      boardWip
        ? uiText('settingsBoardWIPLimits')
        : types
          ? uiText('tasksTaskListSettings')
          : stageId === 'new'
            ? uiText('addColumn')
            : stageId
              ? uiText('pipelinesColumnSettings')
              : current
                ? uiText('tasksBoardSettings')
                : uiText('tasksAddBoard')
    "
    :dismissible="!busy"
    @update:open="!$event && emit('close')"
  >
    <template #body
      ><div class="grid gap-4">
        <template v-if="page === 'board'">
          <template v-if="!stageId">
            <template v-if="!boardWip">
              <UCheckbox
                v-model="autoBooking"
                :label="uiText('tasksAutomaticBooking')"
                :disabled="!listResourceIds.length"
              />
              <UButton
                v-if="!base.listResourceIds?.length && !configureListResources"
                variant="link"
                class="justify-self-start"
                @click="configureListResources = true"
                >{{ uiText('tasksSelectAvailableListResources') }}</UButton
              >
              <UFormField
                size="md"
                :label="uiText('tasksListResources')"
                v-if="configureListResources"
              >
                <USelect
                  class="w-full"
                  v-model="listResourceIds"
                  multiple
                  :items="resourceOptions"
                  :placeholder="uiText('tasksChooseListResources')"
                />
              </UFormField>
              <USelect
                v-if="autoBooking"
                v-model="autoResourceIds"
                multiple
                :aria-label="uiText('tasksBoardResources')"
                :placeholder="uiText('tasksSelectResourcesForAutomaticBooking')"
                :items="resourceOptions.filter((r) => listResourceIds.includes(r.value))"
              />
            </template>
            <UFormField size="md" :label="uiText('tasksBoardName')" v-if="!boardWip">
              <UInput class="w-full" v-model="name" maxlength="120" />
            </UFormField>
            <UFormField
              size="md"
              :label="uiText('tasksCalendarTaskDurationMinutes')"
              v-if="!boardWip"
            >
              <NumericInput
                class="w-full"
                :model-value="String(calendarDurationMinutes)"
                @update:model-value="calendarDurationMinutes = Number($event)"
                min="1"
                :max="maxCalendarDurationMinutes"
                step="1"
              />
            </UFormField>
            <WipSettings
              :target="boardLimits"
              v-model:stages="stageDrafts"
              @change="Object.assign(boardLimits, $event)"
            />
            <UFormField
              size="md"
              :label="uiText('settingsColumnAggregate')"
              v-if="metadata && !boardWip"
            >
              <AggregatePicker
                :model-value="aggregate"
                :fields="aggregateFields"
                @update:model-value="setAggregate"
              />
            </UFormField>
            <UFormField size="md" :label="uiText('tasksDefaultSubtaskType')" v-if="!boardWip">
              <USelect
                class="w-full"
                v-model="boardChildType"
                :items="[
                  { value: inheritType, label: uiText('tasksFromListSettings') },
                  ...listTypes.map((t) => ({ value: t.id, label: t.name })),
                ]"
              />
            </UFormField>
            <fieldset v-if="!boardWip" class="grid gap-1">
              <legend class="mb-1 text-sm font-medium">
                {{ uiText('tasksAllowedTaskTypes') }}
              </legend>
              <UCheckbox
                v-for="t in listTypes"
                :key="t.id"
                :label="t.name"
                :model-value="allowed.includes(t.id)"
                @update:model-value="
                  allowed =
                    $event === true ? [...allowed, t.id] : allowed.filter((id) => id !== t.id)
                "
              />
            </fieldset>
          </template>
          <fieldset v-else class="grid gap-2">
            <legend class="mb-1 text-sm font-medium">
              {{ uiText('tasksStagesAndBoardEntry') }}
            </legend>
            <div v-for="s in visibleStages" :key="s.id" class="grid gap-2">
              <StageProperties :stage="s" v-model:stages="stageDrafts" />
              <WipSettings :target="s" @change="Object.assign(s, $event)" />
              <UCheckbox
                :label="uiText('tasksAllowCreationAndEntry')"
                :model-value="entries.includes(s.id)"
                @update:model-value="
                  entries =
                    $event === true ? [...entries, s.id] : entries.filter((id) => id !== s.id)
                "
              />
            </div>
            <UFormField size="md" :label="uiText('tasksDefaultEntryStage')">
              <USelect
                class="w-full"
                v-model="defaultStage"
                :items="
                  stageDrafts
                    .filter((s) => entries.includes(s.id))
                    .map((s) => ({ value: s.id, label: s.label }))
                "
              />
            </UFormField>
          </fieldset>
        </template>
        <template v-else-if="page === 'list'">
          <UCheckbox
            v-model="autoScheduleParents"
            :label="uiText('tasksAutomaticallyCalculateParentTaskDatesFromSubtasks')"
          />
          <template v-if="base.crmOptions">
            <UFormField size="md" :label="uiText('shellSubtaskLevels')">
              <NumericInput
                class="w-full"
                :model-value="String(crmDepth)"
                @update:model-value="crmDepth = Number($event)"
                min="1"
                max="32"
                step="1"
                required
              />
            </UFormField>
            <UFormField size="md" :label="uiText('shellShowThisListWhenBookingManually')">
              <USelect
                class="w-full"
                v-model="manualBooking"
                :items="[
                  { label: uiText('tasksFromCRMObjectSettings'), value: 'entity' },
                  { label: uiText('yes'), value: 'enabled' },
                  { label: uiText('tasksOnlyWhenListResourcesAreAvailable'), value: 'disabled' },
                ]"
              />
            </UFormField>
          </template>
          <UCheckbox
            v-model="allowBooking"
            :label="uiText('tasksAllowBoardsToBookResourcesAutomatically')"
          />
          <USelect
            v-if="allowBooking"
            v-model="listResourceIds"
            multiple
            :aria-label="uiText('tasksListResources')"
            :placeholder="uiText('tasksSelectAvailableResourcesForTheList')"
            :items="resourceOptions"
          />
          <UFormField size="md" :label="uiText('tasksDefaultSubtaskType')">
            <USelect
              class="w-full"
              v-model="listChildType"
              :items="[
                { value: inheritType, label: uiText('tasksUnassigned') },
                ...configurableTypes.map((t) => ({ value: t.id, label: t.name })),
              ]"
            />
          </UFormField>
          <fieldset class="grid gap-2" v-if="boards.length">
            <legend class="text-sm font-medium">{{ uiText('tasksBoardForNewTasks') }}</legend>
            <UFormField size="md" :label="t.name" v-for="t in configurableTypes" :key="t.id">
              <USelect
                class="w-full"
                :model-value="destinations[t.id] ?? inheritType"
                :items="[
                  { value: inheritType, label: uiText('tasksUnassigned') },
                  ...boards
                    .filter((b) => b.allowedTypeIds.includes(t.id))
                    .map((b) => ({ value: b.id, label: b.name })),
                ]"
                @update:model-value="destinations[t.id] = $event"
              />
            </UFormField>
          </fieldset>
          <UCheckbox v-model="allTypes" :label="uiText('tasksAllowAllTaskTypes')" />
          <fieldset v-if="!allTypes" class="grid gap-1">
            <legend class="mb-1 text-sm font-medium">
              {{ uiText('tasksAllowedListTaskTypes') }}
            </legend>
            <UCheckbox
              v-for="t in base.types"
              :key="t.id"
              :label="t.name"
              :model-value="listAllowed.includes(t.id)"
              :disabled="boardTypes.has(t.id)"
              @update:model-value="
                listAllowed =
                  $event === true ? [...listAllowed, t.id] : listAllowed.filter((id) => id !== t.id)
              "
            />
            <p v-if="boardTypes.size" class="text-sm text-muted">
              {{ uiText('tasksRemoveTheTypeFromThisListS') }}
            </p>
          </fieldset>
          <UButton variant="link" class="justify-self-start" @click="page = 'type'">{{
            uiText('tasksEditTypesInTheSharedCatalog')
          }}</UButton>
        </template>
        <template v-else>
          <USelect
            v-model="typeId"
            :aria-label="uiText('recordsTaskType')"
            :items="base.types.map((t) => ({ label: t.name, value: t.id }))"
          />
          <UCheckbox v-model="clone" :label="uiText('tasksCreateAnIndependentCopyOfTheType')" />
          <UFormField
            size="md"
            :label="clone ? uiText('tasksNewTypeName') : uiText('tasksTypeName')"
          >
            <UInput class="w-full" v-model="typeName" maxlength="120" />
          </UFormField>
          <template v-if="!clone">
            <UCheckbox v-model="milestone" :label="uiText('tasksMilestone')" />
            <UFormField size="md" :label="uiText('executor')">
              <USelect
                class="w-full"
                v-model="modes.person"
                :items="[
                  ...modeOptions,
                  { value: 'wip', label: uiText('tasksWorkInProgressLimit') },
                ]"
              />
            </UFormField>
            <UFormField size="md" :label="uiText('tasksRoom')">
              <USelect class="w-full" v-model="modes.place" :items="modeOptions" />
            </UFormField>
            <UFormField size="md" :label="uiText('tasksEquipment')">
              <USelect class="w-full" v-model="modes.equipment" :items="modeOptions" />
            </UFormField>
          </template>
        </template>
        <UButton
          class="justify-self-end"
          :loading="busy"
          :disabled="
            page === 'board'
              ? (autoBooking && !autoResourceIds.length) ||
                !Number.isInteger(calendarDurationMinutes) ||
                calendarDurationMinutes < 1 ||
                calendarDurationMinutes > maxCalendarDurationMinutes ||
                !name.trim() ||
                !validWipLimits(boardLimits) ||
                stageDrafts.some((s) => !validWipLimits(s)) ||
                !allowed.length ||
                (!!current && (!defaultStage || stageDrafts.some((s) => !s.label.trim())))
              : page === 'list'
                ? (!!base.crmOptions &&
                    (!Number.isInteger(crmDepth) || crmDepth < 1 || crmDepth > 32)) ||
                  (allowBooking && !listResourceIds.length) ||
                  (!allTypes && !listAllowed.length)
                : !typeName.trim()
          "
          @click="save"
        >
          {{ page === 'type' && clone ? uiText('tasksCreateCopy') : uiText('save') }}
        </UButton>
      </div></template
    >
  </UModal>
</template>
