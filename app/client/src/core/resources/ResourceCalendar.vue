<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { computed, ref, shallowRef, watch } from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import FullCalendar, { type CalendarOptions } from '@fullcalendar/vue3';
import classic from '@fullcalendar/vue3/themes/classic';
import timeGrid from '@fullcalendar/vue3/timegrid';
import { resourceCalendarPremium } from './resource-calendar-premium';
import interaction, { Draggable } from '@fullcalendar/vue3/interaction';
import ru from '@fullcalendar/vue3/locales/ru';
import '@fullcalendar/vue3/skeleton.css';
import '@fullcalendar/vue3/themes/classic/theme.css';
import '@fullcalendar/vue3/themes/classic/palette.css';
import { Temporal } from 'temporal-polyfill';
import CalendarBacklogRows, {
  type CalendarBacklogGroup,
} from '@core/presentation/calendar/CalendarBacklogRows.vue';
import CalendarBacklogPanel from '@core/presentation/calendar/CalendarBacklogPanel.vue';
import { calendarWriteQueue } from '@core/presentation/calendar/calendar-write-queue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { useNotifications } from '@core/ui/use-notifications';
import { invalidateRecords } from '@core/query/invalidation';
import ErrorState from '@core/ui/ErrorState.vue';
import CalendarToolbar from '@core/presentation/calendar/CalendarToolbar.vue';
import { calendarAppearance } from '@core/presentation/calendar/calendar-appearance';
import {
  calendarViews,
  calendarTitle,
  calendarContainsDate,
  type CalendarView,
} from '@core/presentation/calendar/calendar-state';
import ReservationEditor from './ReservationEditor.vue';
import { useObject } from '@core/records/use-record-queries';
import { useTaskCalendarColors } from '@core/presentation/calendar/use-task-calendar-colors';
import {
  resourcePlanningPort,
  type ResourceCatalog,
  type Reservation,
  type CalendarSlot,
} from './resource-planning';
const uiText = useUiText();

const props = defineProps<{
  catalog: ResourceCatalog;
  sectionId?: string;
  boardResource?: boolean;
  targetId?: string;
  task?: { id: string; name: string; version: number };
}>();
const emit = defineEmits<{ saved: []; openTask: [id: string] }>();
const api = requireInjection(resourcePlanningPort);
const cache = useQueryClient();
const labels = useLabels();
const notices = useNotifications();
const calendar = ref<InstanceType<typeof FullCalendar>>();
const currentView = ref<CalendarView>('week');
const title = ref('');
const search = ref('');
const matches = (text: string) =>
  text.toLocaleLowerCase().includes(search.value.trim().toLocaleLowerCase());
const todayVisible = ref(true);
function selectView(view: CalendarView) {
  calendar.value?.getApi().changeView(calendarViews[view]);
}
function navigate(direction: 'prev' | 'next' | 'today') {
  calendar.value?.getApi()[direction]();
}
const chosen = ref<string[]>([]);
const taskFilter = ref<'any' | 'linked' | 'unlinked'>('any');
const taskFilterItems = [
  {
    get label() {
      return translateUi('resourcesAllBookings');
    },
    value: 'any',
  },
  {
    get label() {
      return translateUi('resourcesWithATask');
    },
    value: 'linked',
  },
  {
    get label() {
      return translateUi('resourcesWithoutATask');
    },
    value: 'unlinked',
  },
];

const range = ref({ startAt: '', endAt: '' });
const visibleTargets = computed(() =>
  props.catalog.targets.filter(
    (t) => t.showInCalendar && (!props.sectionId || t.sectionId === props.sectionId),
  ),
);
const candidates = computed(() =>
  visibleTargets.value.map((t) => ({ label: t.name, value: t.id })),
);
watch(
  () => [props.sectionId, props.targetId],
  () => {
    chosen.value = props.targetId ? [props.targetId] : [];
  },
  { immediate: true },
);
const activeIds = computed(() =>
  visibleTargets.value
    .map((t) => t.id)
    .filter((id) => !chosen.value.length || chosen.value.includes(id))
    .sort(),
);
const bookable = computed(() =>
  visibleTargets.value.filter(
    (t) => activeIds.value.includes(t.id) && (t.canReserve || t.canManage),
  ),
);
const slots = useQuery({
  queryKey: computed(() => ['planning', 'slots', range.value, activeIds.value]),
  enabled: computed(() => !!range.value.startAt && !!activeIds.value.length),
  queryFn: ({ signal }) =>
    api.calendar(range.value.startAt, range.value.endAt, activeIds.value, signal),
});
const taskBookings = useQuery({
  queryKey: computed(() => ['planning', 'task-reservations', props.task?.id]),
  enabled: computed(() => !!props.boardResource && !!props.task),
  queryFn: ({ signal }) => api.taskReservations(props.task!.id, signal),
});
const boardBookings = computed(
  () =>
    taskBookings.data.value?.reservations.filter((booking) =>
      booking.allocations.some((allocation) => allocation.targetId === props.targetId),
    ) ?? [],
);
const canCreate = computed(
  () =>
    bookable.value.length > 0 &&
    (!props.boardResource || (taskBookings.isSuccess.value && !boardBookings.value.length)),
);
const backlogOpen = ref(false),
  backlogOffset = ref(0);
const backlogElement = ref<HTMLElement>();
const selectedTask = ref<{ id: string; name: string; version: number; minutes?: number }>();
watch(activeIds, () => {
  backlogOffset.value = 0;
  selectedTask.value = undefined;
});
const backlog = useQuery({
  queryKey: computed(() => ['planning', 'backlog', activeIds.value, backlogOffset.value]),
  enabled: computed(() => !props.task && backlogOpen.value && bookable.value.length > 0),
  queryFn: ({ signal }) => api.backlog(activeIds.value, backlogOffset.value, signal),
});
const backlogGroups = computed(() => {
  const groups = new Map<string, CalendarBacklogGroup>();
  for (const task of backlog.data.value?.tasks ?? []) {
    if (pending.value.has(task.id) || taskFilter.value === 'unlinked' || !matches(task.name))
      continue;
    const key = task.listId ?? task.crmObject ?? 'inbox';
    const group: CalendarBacklogGroup = groups.get(key) ?? {
      key,
      label:
        task.listName ??
        (task.crmObject ? labels.entity(task.crmObject, true) : translateUi('recordsInbox')),
      rows: [],
    };
    group.rows.push({
      id: task.id,
      title: task.name,
      parent: task.parentId,
      color: task.color ?? undefined,
      minutes: task.minutes ?? 30,
    });
    groups.set(key, group);
  }
  return [...groups.values()];
});
function selectBacklogTask(id: string) {
  selectedTask.value =
    selectedTask.value?.id === id
      ? undefined
      : backlog.data.value?.tasks.find((task) => task.id === id);
}
watch(
  backlogElement,
  (element, _, cleanup) => {
    if (!element) return;
    const draggable = new Draggable(element, {
      longPressDelay: 0,
      itemSelector: '[data-calendar-task]',
      eventData: (el) => ({
        title: el.textContent?.trim(),
        duration: { minutes: Number(el.dataset.minutes) || 30 },
        color: el.dataset.color,
        create: false,
      }),
    });
    cleanup(() => draggable.destroy());
  },
  { flush: 'post' },
);
const editing = shallowRef<{
  targetIds: string[];
  startAt: string;
  endAt: string;
  existing?: Reservation;
}>();
const pending = ref(
  new Map<string, { title: string; start: string; end: string; color?: string }>(),
);
function refreshPlacement(reservation: Reservation) {
  const targets = new Set(reservation.allocations.map((allocation) => allocation.targetId));
  return cache.invalidateQueries({
    queryKey: ['planning', 'task-placement'],
    predicate: ({ queryKey: [, , , ids] }) =>
      Array.isArray(ids) && ids.some((id) => targets.has(id)),
  });
}
async function bookTask(
  task: { id: string; name: string; version: number; color?: string | null },
  startAt: string,
  endAt: string,
) {
  const target = bookable.value.length === 1 ? bookable.value[0] : undefined;
  if (!target) {
    notices.error(translateUi('resourcesSelectASpecificResourceInTheCalendar'));
    return;
  }
  if (pending.value.has(task.id)) return;
  pending.value.set(task.id, {
    title: task.name,
    start: startAt,
    end: endAt,
    color: task.color ?? undefined,
  });
  try {
    const reservation = await api.save({
      title: task.name,
      taskId: task.id,
      standalone: false,
      startAt,
      endAt,
      allocations: [{ targetId: target.id, quantity: 1, startAt, endAt }],
      modelRevisions: props.catalog.modelRevisions,
      expectedVersions: { [target.id]: target.version, [task.id]: task.version },
    });
    selectedTask.value = undefined;
    await Promise.all([
      cache.invalidateQueries({ queryKey: ['planning', 'slots'] }),
      cache.invalidateQueries({ queryKey: ['planning', 'backlog'] }),
      cache.invalidateQueries({ queryKey: ['planning', 'task-reservations', task.id] }),
      refreshPlacement(reservation),
      invalidateRecords(cache, { Task: [task.id] }),
    ]);
    emit('saved');
  } catch (error) {
    notices.error(error);
  } finally {
    pending.value.delete(task.id);
  }
}
function create(startAt: string, endAt: string) {
  if (!canCreate.value) return;
  const task = props.task ?? selectedTask.value;
  if (task) {
    void bookTask(task, startAt, endAt);
    return;
  }
  if (!bookable.value.length) return;
  editing.value = {
    targetIds: bookable.value.length === 1 ? [bookable.value[0]!.id] : [],
    startAt,
    endAt,
  };
}
async function open(slot: CalendarSlot) {
  if (slot.busy) return;
  if (!slot.canEdit) {
    if (slot.taskId) emit('openTask', slot.taskId);
    return;
  }
  try {
    const existing = await api.reservation(slot.bookingId || slot.id);
    editing.value = {
      existing,
      startAt: existing.startAt,
      endAt: existing.endAt,
      targetIds: existing.allocations.map((a) => a.targetId),
    };
  } catch (error) {
    notices.error(error);
  }
}
type VisibleSlot = Extract<CalendarSlot, { busy: false }>;
const queueMove = calendarWriteQueue<Reservation | undefined>();
const dragPreviews = ref(new Map<string, { startAt: string; endAt: string; gesture: symbol }>());
const sameTime = (a: string, b: string) => Temporal.Instant.compare(a, b) === 0;
async function moveSlot(info: {
  event: {
    id: string;
    start: Date | null;
    end: Date | null;
    extendedProps: Record<string, unknown>;
  };
  revert: () => void;
}) {
  const slot = slots.data.value?.slots.find(
    (row): row is VisibleSlot => !row.busy && row.id === info.event.id,
  );
  const startAt = info.event.start?.toISOString(),
    endAt = info.event.end?.toISOString();
  if (!slot?.canEdit || !startAt || !endAt) {
    info.revert();
    return;
  }
  const key = slot.bookingId || slot.id,
    gesture = Symbol();
  dragPreviews.value.set(slot.id, { startAt, endAt, gesture });
  try {
    await queueMove(key, undefined, async (confirmed) => {
      const source = confirmed ?? (await api.reservation(key));
      const allocation = source.allocations.find(
        (a) => a.id === slot.id && a.targetId === slot.targetId,
      );
      if (
        !source.canEdit ||
        !allocation ||
        (!confirmed &&
          (source.expectedVersions[slot.id] !== info.event.extendedProps.version ||
            !sameTime(allocation.startAt, slot.startAt) ||
            !sameTime(allocation.endAt, slot.endAt)))
      )
        throw new Error(translateUi('resourcesTheIntervalHasChangedOrIsNo'));
      const whole =
        sameTime(source.startAt, allocation.startAt) && sameTime(source.endAt, allocation.endAt);
      const delta = Date.parse(startAt) - Date.parse(allocation.startAt);
      const shifted = (value: string) => new Date(Date.parse(value) + delta).toISOString();
      const result = await api.save(
        {
          title: source.title,
          standalone: source.standalone,
          taskId: source.taskId,
          startAt: whole ? startAt : source.startAt,
          endAt: whole ? endAt : source.endAt,
          allocations: source.allocations.map((a) =>
            a.id === slot.id ||
            (whole && sameTime(a.startAt, source.startAt) && sameTime(a.endAt, source.endAt))
              ? { ...a, startAt, endAt }
              : whole
                ? { ...a, startAt: shifted(a.startAt), endAt: shifted(a.endAt) }
                : a,
          ),
          modelRevisions: source.modelRevisions,
          expectedVersions: source.expectedVersions,
        },
        source.id,
      );
      // Publish all affected allocations before removing any optimistic overlay.
      cache.setQueriesData<{ slots: CalendarSlot[] }>(
        { queryKey: ['planning', 'slots'] },
        (old) =>
          old && {
            slots: old.slots.map((row) => {
              if (row.busy) return row;
              const saved = result.allocations.find((a) => a.id === row.id);
              return saved
                ? {
                    ...row,
                    startAt: saved.startAt,
                    endAt: saved.endAt,
                    version: result.expectedVersions[row.id] ?? row.version,
                  }
                : row;
            }),
          },
      );
      void refreshPlacement(result);
      if (result.taskId) {
        void invalidateRecords(cache, { Task: [result.taskId] });
        void cache.invalidateQueries({
          queryKey: ['planning', 'task-reservations', result.taskId],
        });
      }
      return result;
    });
  } catch (error) {
    if (dragPreviews.value.get(slot.id)?.gesture === gesture) info.revert();
    notices.error(error);
  } finally {
    if (dragPreviews.value.get(slot.id)?.gesture === gesture) dragPreviews.value.delete(slot.id);
    void cache.invalidateQueries({ queryKey: ['planning', 'slots'] });
  }
}
async function saved() {
  editing.value = undefined;
  selectedTask.value = undefined;
  await cache.invalidateQueries({ queryKey: ['planning'] });
  if (props.task) await invalidateRecords(cache, { Task: [props.task.id] });
  emit('saved');
}
const taskMetadata = useObject('Task');
const taskColors = useTaskCalendarColors(
  () => taskMetadata.data.value!,
  () =>
    taskMetadata.data.value
      ? (slots.data.value?.slots ?? []).flatMap((s) => (!s.busy && s.taskId ? [s.taskId] : []))
      : [],
  () => 'list',
);
const projected = computed(() =>
  (slots.data.value?.slots ?? [])
    .filter(
      (slot) =>
        (slot.busy ||
          taskFilter.value === 'any' ||
          (taskFilter.value === 'linked') === Boolean(slot.taskId)) &&
        matches(slot.busy ? translateUi('presentationBusy') : slot.title),
    )
    .map((slot, index) => ({
      id: slot.busy ? 'busy-' + index : slot.id,
      editable: !slot.busy && slot.canEdit,
      color: !slot.busy && slot.taskId ? taskColors.value.get(slot.taskId) : undefined,
      title: slot.busy ? translateUi('presentationBusy') : slot.title,
      start: (!slot.busy && dragPreviews.value.get(slot.id)?.startAt) || slot.startAt,
      end: (!slot.busy && dragPreviews.value.get(slot.id)?.endAt) || slot.endAt,
      classNames: slot.busy ? ['opacity-70'] : [],
      extendedProps: { version: slot.busy ? undefined : slot.version },
    })),
);
const options = computed<CalendarOptions>(() => ({
  plugins: [classic, timeGrid, interaction, ...resourceCalendarPremium.plugins],
  schedulerLicenseKey: resourceCalendarPremium.schedulerLicenseKey,
  locales: [ru],
  locale: labels.locale.value,
  timeZone: labels.timeZone.value,
  initialView: 'timeGridWeek',
  ...calendarAppearance,
  headerToolbar: false,
  firstDay: 1,
  height: '100%',
  nowIndicator: true,
  allDaySlot: false,
  slotDuration: '00:30:00',
  snapDuration: '00:05:00',
  droppable: !props.task && !!bookable.value.length,
  drop: (info) => {
    const task = backlog.data.value?.tasks.find(
      (row) => row.id === info.draggedEl.dataset.calendarTask,
    );
    if (!task) return;
    selectedTask.value = task;
    create(
      info.date.toISOString(),
      Temporal.Instant.from(info.date.toISOString())
        .add({ minutes: task.minutes ?? 30 })
        .toString(),
    );
  },
  events: [
    ...projected.value,
    ...Array.from(pending.value.entries())
      .filter(
        ([id, p]) =>
          !(slots.data.value?.slots ?? []).some(
            (s) =>
              !s.busy &&
              s.taskId === id &&
              sameTime(s.startAt, p.start) &&
              sameTime(s.endAt, p.end),
          ),
      )
      .map(([id, p]) => ({ ...p, id: 'pending-' + id, editable: false })),
  ],
  selectable: canCreate.value,
  selectMirror: true,
  selectMinDistance: 4,
  editable: false,
  eventDrop: moveSlot,
  eventResize: moveSlot,
  datesSet: (info) => {
    currentView.value = info.view.type === 'timeGridDay' ? 'day' : 'week';
    title.value = calendarTitle(info.startStr, info.endStr, labels.locale.value);
    todayVisible.value = calendarContainsDate(
      info.startStr,
      info.endStr,
      Temporal.Now.plainDateISO(labels.timeZone.value).toString(),
    );
    const startAt = info.start.toISOString(),
      endAt = info.end.toISOString();
    if (startAt !== range.value.startAt || endAt !== range.value.endAt)
      range.value = { startAt, endAt };
  },
  select: (info) => create(info.start.toISOString(), info.end.toISOString()),
  dateClick: (info) => {
    const startAt = info.date.toISOString();
    create(
      startAt,
      Temporal.Instant.from(startAt)
        .add({ minutes: selectedTask.value?.minutes ?? 30 })
        .toString(),
    );
  },
  eventClick: (info) => {
    const row = slots.data.value?.slots.find((row) => !row.busy && row.id === info.event.id);
    if (row) void open(row);
  },
}));
const currentOptions = shallowRef(options.value);
watch(options, (value) => (currentOptions.value = value), { flush: 'post' });
</script>
<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col gap-2" :class="{ 'h-[65dvh]': task }">
    <div class="records-workspace-toolbar">
      <LocalSearch v-model="search" :placeholder="uiText('search')" />
      <UPopover>
        <UButton
          icon="i-tabler-filter"
          size="sm"
          color="neutral"
          :variant="taskFilter !== 'any' || (!targetId && chosen.length) ? 'soft' : 'outline'"
          >{{ uiText('filters') }}</UButton
        >
        <template #content
          ><div class="grid w-64 gap-3 p-3">
            <UFormField :label="uiText('resourcesTaskRelation')">
              <USelect
                v-model="taskFilter"
                :items="taskFilterItems"
                :aria-label="uiText('resourcesTaskRelation')"
              />
            </UFormField>
            <UFormField v-if="!targetId" :label="uiText('recordsResources')">
              <USelect
                v-model="chosen"
                multiple
                :items="candidates"
                :placeholder="uiText('resourcesAllResources')"
                :aria-label="uiText('recordsResources')"
              />
            </UFormField></div
        ></template>
      </UPopover>
      <div class="grow flex min-w-0 justify-center">
        <span class="font-semibold truncate calendar-heading" aria-live="polite">{{ title }}</span>
      </div>
      <CalendarToolbar
        :view="currentView"
        :today-visible="todayVisible"
        :available-views="['week', 'day']"
        @navigate="navigate"
        @view="selectView"
      />
      <UButton
        v-if="canCreate"
        size="sm"
        icon="i-tabler-plus"
        @click="
          create(
            Temporal.Now.instant().toString(),
            Temporal.Now.instant().add({ minutes: 30 }).toString(),
          )
        "
        >{{ uiText('create') }}</UButton
      >
      <slot name="actions" />
    </div>
    <div
      v-if="!targetId && candidates.length"
      class="flex flex-wrap gap-1"
      :aria-label="uiText('resourcesResourceFilter')"
    >
      <UButton
        v-for="target in candidates"
        :key="target.value"
        size="xs"
        color="neutral"
        :variant="chosen.includes(target.value) ? 'solid' : 'outline'"
        :aria-pressed="chosen.includes(target.value)"
        @click="
          chosen = chosen.includes(target.value)
            ? chosen.filter((id) => id !== target.value)
            : [...chosen, target.value]
        "
        >{{ target.label }}</UButton
      >
    </div>
    <ErrorState
      v-if="boardResource && taskBookings.error.value"
      :error="taskBookings.error.value"
      @retry="taskBookings.refetch()"
    />
    <UButton
      v-for="booking in boardResource ? boardBookings : []"
      :key="booking.id"
      :disabled="!booking.canEdit"
      variant="soft"
      icon="i-tabler-calendar-time"
      @click="
        editing = {
          existing: booking,
          targetIds: booking.allocations.map((a) => a.targetId),
          startAt: booking.startAt,
          endAt: booking.endAt,
        }
      "
    >
      {{ uiText('resourcesEditBooking') }} {{ booking.title }}
    </UButton>
    <ErrorState v-if="slots.error.value" :error="slots.error.value" @retry="slots.refetch()" />
    <template v-if="visibleTargets.length">
      <div class="flex min-h-0 flex-1 gap-2">
        <CalendarBacklogPanel
          v-if="!task && bookable.length"
          v-model:open="backlogOpen"
          :title="uiText('resourcesNotScheduled')"
          :label="uiText('resourcesNotScheduledHelp')"
        >
          <ErrorState
            v-if="backlog.error.value"
            :error="backlog.error.value"
            @retry="backlog.refetch()"
          />
          <div ref="backlogElement" class="min-h-0 grow overflow-auto p-1 space-y-px">
            <CalendarBacklogRows :groups="backlogGroups" draggable @open="selectBacklogTask" />
          </div>
          <p v-if="selectedTask" class="text-xs text-muted">
            {{ uiText('resourcesSelectAFreeTimeFor') }}{{ selectedTask.name }}».
          </p>
          <div v-if="backlogOffset || backlog.data.value?.hasMore" class="flex gap-2">
            <UButton :disabled="!backlogOffset" variant="ghost" @click="backlogOffset -= 25">{{
              uiText('back')
            }}</UButton>
            <UButton
              :disabled="!backlog.data.value?.hasMore"
              variant="ghost"
              @click="backlogOffset += 25"
              >{{ uiText('next') }}</UButton
            >
          </div>
        </CalendarBacklogPanel>
        <div class="min-w-0 flex flex-1 flex-col gap-2">
          <div class="crm-calendar relative min-h-0 flex-1" :data-view="currentView">
            <div
              class="crm-calendar-surface h-full border border-default bg-default overflow-hidden"
            >
              <FullCalendar ref="calendar" :options="currentOptions">
                <template #eventContent="info">
                  <div class="calendar-event-content">
                    <div class="calendar-event-title">{{ info.event.title }}</div>
                    <div class="calendar-event-time">{{ info.timeText }}</div>
                  </div>
                </template>
              </FullCalendar>
            </div>
          </div>
        </div>
      </div></template
    >
    <p v-else class="text-muted">{{ uiText('resourcesThisSectionHasNoResourcesWithAn') }}</p>
    <ReservationEditor
      v-if="editing"
      v-bind="editing"
      :catalog="catalog"
      :task="task || (editing.existing ? undefined : selectedTask)"
      @close="editing = undefined"
      @saved="saved"
    />
  </div>
</template>
