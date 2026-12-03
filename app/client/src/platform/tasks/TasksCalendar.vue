<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import type { TaskBoardCatalog } from '@core/records/task-boards';
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu, { type DropdownMenuItem } from '@nuxt/ui/components/DropdownMenu.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import { useLabels } from '@core/i18n/use-labels';
import type { CalendarSpec, ObjectDescriptor } from '@core/metadata/contracts';
import type { TaskCalendarPreferences } from '@core/preferences/contracts';
import { usePreferences } from '@core/preferences/use-preferences';
import type { CalendarEvent, CalendarRange } from '@core/presentation/contracts';
import type { CalendarPlacement } from '@core/presentation/calendar/calendar-placement';
import { calendarVersionWriteQueue } from '@core/presentation/calendar/calendar-write-queue';
import CalendarSettingsEditor from '@core/presentation/calendar/CalendarSettingsEditor.vue';
import type { CalendarSettings } from '@core/presentation/calendar/calendar-settings';
import RecordCalendar from '@core/presentation/calendar/RecordCalendar.vue';
import { calendarMetadata, type CalendarSource } from '@core/presentation/calendar/calendar-source';
import { calendarCreateValues } from '@core/presentation/calendar/event-projection';
import type { CalendarState } from '@core/presentation/calendar/calendar-state';
import type { Filter, RecordValues, RecordEnvelope } from '@core/records/contracts';
import TaskCalendarBacklog from './TaskCalendarBacklog.vue';
import CalendarRecordDialog from '@core/records/views/CalendarRecordDialog.vue';
import { canReschedule } from '@core/presentation/calendar/calendar-source';
import RecordViewToolbar from '@core/records/views/RecordViewToolbar.vue';
import { useNotifications } from '@core/ui/use-notifications';
import { useTaskLists } from '@core/records/use-task-lists';
import { useTaskCalendarColors } from '@core/presentation/calendar/use-task-calendar-colors';
const uiText = useUiText();
const props = defineProps<{
  metadata: ObjectDescriptor;
  active: boolean;
  search: string;
  scopeFilters: Filter[];
}>();
const searchInput = defineModel<string>('searchInput', { required: true });
const filters = defineModel<Filter[]>('filters', { required: true });
const { t, timeZone } = useLabels();
const preferences = usePreferences();
const notices = useNotifications();
const initial: TaskCalendarPreferences = {
  startHour: 0,
  endHour: 24,
  colorBy: 'priority',
};
const settings = computed(() => preferences.values.value.taskCalendar ?? initial);
const deadline: CalendarSpec = {
  enabled: true,
  startField: 'dueAt',
  defaultView: 'week',
  point: true,
};
const schedule = computed(() => props.metadata.ui.recordViews.calendar);
const spec = computed<CalendarSpec>(() => ({
  ...(schedule.value.enabled ? schedule.value : deadline),
  startHour: settings.value.startHour,
  endHour: settings.value.endHour,
}));
const calendar = ref<InstanceType<typeof RecordCalendar>>();
const state = ref<CalendarState>({
  view: spec.value.defaultView,
  todayVisible: true,
  title: '',
});
const readable = (key: string) =>
  props.metadata.fields.some((field) => field.key === key && field.api.read);
const canReadSchedule = computed(
  () => schedule.value.enabled && readable(schedule.value.startField),
);
const canReadDeadline = computed(() => readable(deadline.startField));
const createValues = ref<RecordValues>();
const canCreate = computed(() => props.metadata.actions['create'] === true);
const backlog = ref<InstanceType<typeof TaskCalendarBacklog>>();
const selectedId = ref<string>();
const range = ref<CalendarRange>();
const placement = shallowRef<CalendarPlacement>();
const enqueueWrite = calendarVersionWriteQueue();
const cache = useQueryClient();
function refreshReservations(record: RecordEnvelope) {
  const boardId = record.values.boardId;
  if (typeof boardId !== 'string') return;
  const targets = cache
    .getQueriesData<TaskBoardCatalog>({ queryKey: ['task-boards'] })
    .flatMap(([, catalog]) => catalog?.boards ?? [])
    .find((board) => board.id === boardId)?.autoResourceIds;
  if (!targets?.length) return;
  void cache.invalidateQueries({
    queryKey: ['planning'],
    predicate: ({ queryKey: [, kind, scope, ids] }) => {
      if (kind === 'task-reservations') return scope === record.id;
      const resources =
        kind === 'slots' || kind === 'task-placement'
          ? ids
          : kind === 'backlog'
            ? scope
            : undefined;
      return Array.isArray(resources) && resources.some((id) => targets.includes(id));
    },
  });
}
let lastPlacement: CalendarPlacement | undefined;
function focus(next?: CalendarPlacement) {
  lastPlacement = next;
  placement.value = next;
}
function interact(id: string, active: boolean) {
  if (active) {
    placement.value =
      backlog.value?.gridPlacement?.(id) ??
      (lastPlacement?.recordId === id ? lastPlacement : undefined);
  } else if (placement.value?.recordId === id) placement.value = undefined;
}
watch([range, () => props.active], () => focus());
function closeCard() {
  createValues.value = undefined;
  selectedId.value = undefined;
}
const sources = computed<CalendarSource[]>(() => {
  if (!props.active) return [];
  const base = {
    metadata: props.metadata,
    search: props.search,
    fields: readable('boardId') ? ['boardId'] : [],
  };
  const configured = schedule.value;
  const result: CalendarSource[] = [];
  const conditions = [...props.scopeFilters, ...filters.value];
  if (configured.enabled && canReadSchedule.value)
    result.push({ ...base, spec: configured, filters: conditions });
  if (canReadDeadline.value) {
    const startField =
      configured.enabled && canReadSchedule.value ? configured.startField : undefined;
    const point = {
      ...deadline,
      ...(readable('priority') ? { colorField: 'priority' } : {}),
    };
    result.push({
      ...base,
      spec: point,
      mapping: point,
      filters: startField ? [...conditions, { field: startField, op: 'is_null' }] : conditions,
      allDayDropStartField: startField,
    });
  }
  return result;
});
const scheduledSource = computed(() => sources.value.find((source) => !source.spec.point));
const canCreateInGrid = computed(() => {
  const source = scheduledSource.value;
  if (!canCreate.value || !source) return false;
  const fields = props.metadata.valuesSchemas.create.properties;
  return [
    source.spec.startField,
    source.spec.endField,
    source.spec.durationField,
    source.spec.allDayField,
  ].every((field) => !field || Object.hasOwn(fields, field));
});
function openCreate() {
  if (canCreate.value && createValues.value === undefined) createValues.value = {};
}
function createAt(start: string, end: string | undefined, allDay: boolean) {
  const source = scheduledSource.value;
  if (!source || !canCreateInGrid.value || createValues.value !== undefined) return;
  createValues.value = calendarCreateValues(
    calendarMetadata(source),
    source.spec,
    start,
    end,
    allDay,
    timeZone.value,
  );
}
const eventIds = ref<string[]>([]);
const boardTasks = ref<{ id: string; board: string }[]>([]);
const backlogIds = ref<string[]>([]);
const taskLists = useTaskLists().lists;
const pendingEvents = ref(new Map<string, CalendarEvent | null>());
function preview(id: string, event: CalendarEvent | null | undefined) {
  if (event === undefined) pendingEvents.value.delete(id);
  else pendingEvents.value.set(id, event);
}
const relationColors = useTaskCalendarColors(
  () => props.metadata,
  () => [...eventIds.value, ...backlogIds.value],
  () => settings.value.colorBy,
);
const eventColor = (event: CalendarEvent) =>
  settings.value.colorBy === 'priority'
    ? event.color
    : (relationColors.value.get(event.recordId) ??
      (pendingEvents.value.has(event.recordId) ? event.color : undefined));
const hoursOpen = ref(false);
const hours = ref<CalendarSettings>({});
const hoursValid = ref(false);
function editHours() {
  hours.value = {
    startHour: settings.value.startHour,
    endHour: settings.value.endHour,
  };
  hoursOpen.value = true;
}
async function save(patch: Partial<TaskCalendarPreferences>) {
  preferences.writer.patch({
    ...(patch.dailyDigest && preferences.data.value?.version === 0
      ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' }
      : {}),
    taskCalendar: { ...settings.value, ...patch },
  });
  const saved = await preferences.writer.flush();
  if (!saved && preferences.writer.error.value) notices.error(preferences.writer.error.value);
  return saved;
}
async function saveHours() {
  if (!hoursValid.value) return;
  const { startHour, endHour } = hours.value;
  if (await save({ startHour, endHour })) hoursOpen.value = false;
}
const colorModes = [
  { key: 'tag', labelKey: 'taskCalendarByTag', icon: 'i-tabler-tag' },
  { key: 'list', labelKey: 'taskCalendarByList', icon: 'i-tabler-list' },
  { key: 'priority', labelKey: 'taskCalendarByPriority', icon: 'i-tabler-flag' },
] as const;
const menu = computed<DropdownMenuItem[]>(() => [
  { label: t('calendarHours'), icon: 'i-tabler-clock', onSelect: editHours },
  {
    type: 'checkbox',
    label: t('taskDailyDigest'),
    icon: 'i-tabler-bell',
    checked: settings.value.dailyDigest === true,
    onUpdateChecked: (dailyDigest) => void save({ dailyDigest }),
  },
  {
    label: t('taskCalendarEventColor'),
    icon: 'i-tabler-palette',
    children: colorModes.map((mode) => ({
      label: t(mode.labelKey),
      icon: settings.value.colorBy === mode.key ? 'i-tabler-check' : mode.icon,
      onSelect: () => save({ colorBy: mode.key }),
    })),
  },
]);
</script>

<template>
  <div class="flex min-h-0 flex-1 flex-col">
    <template v-if="canReadDeadline || canReadSchedule">
      <div class="page-actions min-h-9 shrink-0 mb-0">
        <RecordViewToolbar
          v-model:search="searchInput"
          v-model:filters="filters"
          :metadata="metadata"
          :calendar-state="state"
          :can-create="canCreate"
          :views="[]"
          view="calendar"
          @calendar-navigate="calendar?.navigate($event)"
          @calendar-view="calendar?.selectView($event)"
          @create="openCreate"
        >
          <template #settings>
            <UDropdownMenu :items="menu">
              <UButton
                color="neutral"
                variant="ghost"
                size="sm"
                icon="i-tabler-dots-vertical"
                :aria-label="t('calendarSettings')"
              />
            </UDropdownMenu>
          </template>
        </RecordViewToolbar>
      </div>
      <div class="flex min-h-0 flex-1 gap-2">
        <TaskCalendarBacklog
          v-if="scheduledSource"
          ref="backlog"
          :range="range"
          :board-tasks="boardTasks"
          :enqueue-write="enqueueWrite"
          @focus="focus"
          @rescheduled="refreshReservations"
          @finish="(id, accepted) => (accepted ? interact(id, false) : focus())"
          :source="scheduledSource"
          :color-by="settings.colorBy"
          :colors="relationColors"
          :lists="taskLists.items.value"
          @preview="preview"
          @ids="backlogIds = $event"
          @open="selectedId = $event"
        />
        <div class="min-h-0 min-w-0 flex-1">
          <RecordCalendar
            ref="calendar"
            :placement="placement"
            :enqueue-write="enqueueWrite"
            @range="range = $event"
            @interact="interact"
            @rescheduled="refreshReservations"
            :active="active"
            :allow-create="canCreateInGrid"
            :show-source-label="false"
            :all-day-height="settings.allDayHeight"
            :event-color="eventColor"
            :pending-events="pendingEvents"
            :filters="filters"
            :metadata="metadata"
            :sources="sources"
            :spec="spec"
            @open-object="(_, id) => (selectedId = id)"
            :external-drop-selector="
              scheduledSource && canReschedule(scheduledSource) ? '[data-calendar-task]' : undefined
            "
            @drag-ended="(event, source, x, y) => backlog?.acceptReturn(event, source, x, y)"
            @external-drop="(el, date, allDay) => backlog?.schedule(el, date, allDay)"
            @create-selection="createAt"
            @event-ids="eventIds = $event"
            @board-tasks="boardTasks = $event"
            @resize-all-day="save({ allDayHeight: $event })"
            @state="state = $event"
          />
        </div>
      </div>
      <CalendarRecordDialog
        v-if="createValues || selectedId"
        :object-key="metadata.key"
        :values="createValues"
        :record-id="selectedId"
        :filters="[...scopeFilters, ...filters]"
        @close="closeCard"
      />
      <UModal v-model:open="hoursOpen" :title="t('calendarHours')">
        <template #body>
          <CalendarSettingsEditor
            :model-value="hours"
            :mappings="false"
            :view-choice="false"
            @change="Object.assign(hours, $event)"
            @valid="hoursValid = $event"
          />
        </template>
        <template #footer>
          <UButton variant="ghost" color="neutral" @click="hoursOpen = false">{{
            t('cancel')
          }}</UButton>
          <UButton
            :disabled="!hoursValid"
            :loading="preferences.writer.saving.value"
            @click="saveHours"
            >{{ t('save') }}</UButton
          >
        </template>
      </UModal>
    </template>
    <p v-else class="text-sm text-muted">
      {{ uiText('tasksTheCalendarIsUnavailableWithoutPermissionTo') }}
    </p>
  </div>
</template>
