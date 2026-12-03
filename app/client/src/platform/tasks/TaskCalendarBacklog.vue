<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { ApiError } from '@core/http/errors';
import { computed, ref, watch } from 'vue';
import { useInfiniteQuery, useQueries, useQueryClient } from '@tanstack/vue-query';
import { Draggable } from '@fullcalendar/vue3/interaction';
import { Temporal } from 'temporal-polyfill';
import UButton from '@nuxt/ui/components/Button.vue';
import CalendarBacklogPanel from '@core/presentation/calendar/CalendarBacklogPanel.vue';
import CalendarBacklogRows from '@core/presentation/calendar/CalendarBacklogRows.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { requireInjection } from '@core/runtime/injection';
import { metadataPort, recordsPort, presentationsPort } from '@core/runtime/ports';
import {
  calendarSourceKey,
  canReschedule,
  type CalendarSource,
} from '@core/presentation/calendar/calendar-source';
import { rescheduleValue } from '@core/presentation/calendar/event-projection';
import { responseCommitIds } from '@core/http/commit-receipts';
import { invalidateRecords } from '@core/query/invalidation';
import { commitRecord } from '@core/records/record-cache';
import { useNotifications } from '@core/ui/use-notifications';

import { enumOptions } from '@core/fields/handlers/enum-handler';
import type { CalendarEvent, CalendarRange } from '@core/presentation/contracts';
import { resourcePlanningPort } from '@core/resources/resource-planning';
import {
  allowsPlacement,
  type CalendarPlacement,
} from '@core/presentation/calendar/calendar-placement';
import type { calendarVersionWriteQueue } from '@core/presentation/calendar/calendar-write-queue';
import type { RecordEnvelope } from '@core/records/contracts';
import { recordTitle } from '@core/records/record-title';
import { tagColor } from '@core/records/tags';
import type { TaskCalendarPreferences } from '@core/preferences/contracts';
const uiText = useUiText();

const props = defineProps<{
  source: CalendarSource;
  lists?: RecordEnvelope[];
  boardTasks?: { id: string; board: string }[];
  colorBy?: TaskCalendarPreferences['colorBy'];
  colors?: Map<string, string>;
  range?: CalendarRange;
  enqueueWrite: ReturnType<typeof calendarVersionWriteQueue>;
}>();
const emit = defineEmits<{
  open: [id: string];
  ids: [ids: string[]];
  preview: [id: string, event: CalendarEvent | null | undefined];
  focus: [placement: CalendarPlacement | undefined];
  rescheduled: [record: RecordEnvelope];
  finish: [id: string, accepted: boolean];
}>();
const api = requireInjection(recordsPort);
const metadata = requireInjection(metadataPort);
const presentations = requireInjection(presentationsPort);
const planning = requireInjection(resourcePlanningPort);
const cache = useQueryClient();
const notices = useNotifications();
const labels = useLabels();
const open = ref(false);
const container = ref<HTMLElement>();
const target = ref<InstanceType<typeof CalendarBacklogPanel>>();

const pending = ref(new Map<string, CalendarEvent | null>());
const filters = computed(() => [
  ...props.source.filters,
  { field: props.source.spec.startField, op: 'is_null' as const },
]);
const page = useInfiniteQuery({
  queryKey: computed(() => [
    'records',
    props.source.metadata.key,
    'calendar-backlog',
    filters.value,
    props.source.search,
    props.source.metadata.modelRevision,
    props.source.metadata.policyRevision,
  ]),
  initialPageParam: 0,
  queryFn: ({ pageParam, signal }) =>
    api.page(
      props.source.metadata.key,
      {
        filters: filters.value,
        search: props.source.search,
        offset: pageParam,
        limit: 50,
        ...(props.source.metadata.relations.some((r) => r.field === 'parent')
          ? { hydrateRelations: { fields: ['parent'], limit: 1 } }
          : {}),
      },
      signal,
    ),
  getNextPageParam: (last, _pages, offset) =>
    last.items.length && offset + last.items.length < last.total
      ? offset + last.items.length
      : undefined,
});
const records = computed(() => page.data.value?.pages.flatMap((p) => p.items) ?? []);
const boardTasks = computed(() => [
  ...(props.boardTasks ?? []),
  ...records.value.flatMap((r) =>
    typeof r.values.boardId === 'string' ? [{ id: r.id, board: r.values.boardId }] : [],
  ),
]);
const ids = computed(() => [
  ...new Set([...records.value.map((r) => r.id), ...pending.value.keys()]),
]);
watch(ids, (value) => emit('ids', value), { immediate: true });
const locations = useQueries({
  queries: computed(() => {
    const chunks = [];
    const allIds = [...new Set([...ids.value, ...boardTasks.value.map((r) => r.id)])];
    for (let i = 0; i < allIds.length; i += 50) {
      const batch = allIds.slice(i, i + 50);
      chunks.push({
        queryKey: ['records', props.source.metadata.key, 'calendar-backlog-locations', batch],
        queryFn: ({ signal }: { signal: AbortSignal }) => api.taskListLocations(batch, signal),
      });
    }
    return chunks;
  }),
});
const byId = computed(
  () =>
    Object.assign(
      {} as Awaited<ReturnType<typeof api.taskListLocations>>,
      ...locations.value.map((q) => q.data ?? {}),
    ) as Awaited<ReturnType<typeof api.taskListLocations>>,
);
const owners = computed(() => [
  ...new Map(
    boardTasks.value.flatMap((r) => {
      const loc = byId.value[r.id];
      const key = loc?.listId ?? loc?.crmObject;
      return key ? [[key, loc] as const] : [];
    }),
  ).entries(),
]);
const crmOwners = computed(() =>
  owners.value.flatMap(([key, loc]) => (loc?.kind === 'crm' ? [key] : [])),
);
const crmObjects = useQueries({
  queries: computed(() =>
    crmOwners.value.map((key) => ({
      queryKey: ['metadata', 'object', key],
      queryFn: ({ signal }: { signal: AbortSignal }) => metadata.object(key, signal),
    })),
  ),
});
const boardListIds = computed(() => [
  ...new Set([
    ...owners.value.flatMap(([, loc]) => (loc?.listId ? [loc.listId] : [])),
    ...crmObjects.value.flatMap((q) => (q.data?.objectId ? [q.data.objectId] : [])),
  ]),
]);
const catalogs = useQueries({
  queries: computed(() =>
    boardListIds.value.map((id) => ({
      queryKey: ['task-boards', id],
      queryFn: ({ signal }: { signal: AbortSignal }) => api.taskBoards(id, signal),
    })),
  ),
});
const boards = computed(
  () => new Map(catalogs.value.flatMap((q) => q.data?.boards.map((b) => [b.id, b] as const) ?? [])),
);
const sets = computed(() => [
  ...new Set(
    boardTasks.value.flatMap((record) => {
      const ids = boards.value.get(record.board)?.autoResourceIds;
      return ids?.length ? [[...ids].sort().join(',')] : [];
    }),
  ),
]);
const windows = useQueries({
  queries: computed(() =>
    sets.value.map((key) => {
      const ids = key.split(',');
      const range = props.range;
      return {
        queryKey: ['planning', 'task-placement', range, ids, props.source.metadata.policyRevision],
        enabled: !!range,
        queryFn: async ({ signal }: { signal: AbortSignal }) => {
          if (!range) throw new LocalizedError('tasksCalendarRangeMissing');
          const [calendar, available] = await Promise.all([
            planning.calendar(range.start, range.endExclusive, ids, signal),
            planning.availability(
              range.start,
              range.endExclusive,
              1,
              ids.map((targetId) => ({ targetId, quantity: 1 })),
              signal,
              true,
            ),
          ]);
          return {
            busy: calendar.slots.map((slot) => ({
              startAt: slot.startAt,
              endAt: slot.endAt,
              taskId: slot.busy ? undefined : slot.taskId,
            })),
            free: available.intervals,
            rescheduling: available.rescheduling,
          };
        },
      };
    }),
  ),
});
const lookups = computed(() => [
  ...locations.value,
  ...crmObjects.value,
  ...catalogs.value,
  ...windows.value,
]);
const lookupError = computed(() => lookups.value.find((q) => q.error)?.error);
function retryLookups() {
  for (const q of lookups.value) if (q.error) void q.refetch();
}
function boardWindow(ids: string[]) {
  const result = windows.value[sets.value.indexOf([...ids].sort().join(','))];
  return result?.isSuccess ? result.data : undefined;
}
function duration(record: RecordEnvelope) {
  if (typeof record.values.boardId !== 'string') return 30;
  const board = boards.value.get(record.values.boardId);
  if (!board || (board.autoResourceIds?.length && !boardWindow(board.autoResourceIds))) return;
  return board.calendarDurationMinutes ?? 30;
}
function bookingPlacement(record: RecordEnvelope): CalendarPlacement | undefined {
  return placementFor(record.id, String(record.values.boardId));
}
function placementFor(id: string, boardId: string): CalendarPlacement | undefined {
  const board = boards.value.get(boardId);
  const window = board?.autoResourceIds?.length && boardWindow(board.autoResourceIds);
  if (board && window)
    return {
      busy: window.busy.filter((slot) => slot.taskId !== id),
      free: window.rescheduling?.[id] ?? window.free,
      recordId: id,
      visible: (event) => event.values?.boardId === board.id,
    };
}
function taskColor(record: RecordEnvelope) {
  const options = enumOptions(
    props.source.metadata.fields.find((f) => f.key === 'priority')?.config ?? {},
  );
  return props.colorBy === 'priority'
    ? options.find((o) => o.key === record.values.priority)?.color
    : props.colors?.get(record.id);
}
const groups = computed(() => {
  type Row = {
    id: string;
    title: string;
    parent?: string;
    color?: string;
    minutes?: number;
  };
  const grouped = new Map<string, { key: string; label: string; color?: string; rows: Row[] }>();
  const add = (row: Row) => {
    const loc = byId.value[row.id];
    const key = loc?.listId ?? loc?.crmObject ?? (loc ? 'inbox' : 'pending');
    const list = props.lists?.find((l) => l.id === loc?.listId);
    const label = list
      ? recordTitle(list, 'name')
      : loc?.crmObject
        ? labels.entity(loc.crmObject, true)
        : loc?.listId
          ? translateUi('taskMarkdownChecklist')
          : loc
            ? translateUi('recordsInbox')
            : translateUi('tasksWorkspace');
    const group = grouped.get(key) ?? {
      key,
      label,
      color: list && tagColor(list),
      rows: [],
    };
    group.rows.push(row);
    grouped.set(key, group);
  };
  for (const r of records.value)
    if (!pending.value.has(r.id))
      add({
        id: r.id,
        title: recordTitle(r, props.source.metadata.titleField),
        parent:
          r.relationPreviews?.parent?.items[0]?.id ??
          (typeof r.values.parent === 'string' ? r.values.parent : undefined),
        color: taskColor(r),
        minutes: duration(r),
      });
  for (const event of pending.value.values())
    if (event) {
      const parent = event.values?.parent;
      add({
        id: event.recordId,
        title: event.title,
        color: event.color,
        parent: typeof parent === 'string' ? parent : undefined,
      });
    }
  return [...grouped.values()].map((group) => ({
    ...group,
    rows: group.rows.map((row) => ({
      ...row,
      disabled: pending.value.has(row.id),
    })),
  }));
});
const draggable = computed(() => canReschedule(props.source));
let suppressClick = false;
let dragging: CalendarPlacement | undefined;
let accepted = false;
watch([container, draggable], ([element, enabled], _, cleanup) => {
  if (!element || !enabled) return;
  const drag = new Draggable(element, {
    longPressDelay: 0,
    itemSelector: '[data-calendar-task][data-minutes]',
    eventData: (el) => {
      const record = records.value.find((r) => r.id === el.dataset.calendarTask);
      dragging = record && bookingPlacement(record);
      accepted = false;
      emit('focus', dragging);
      return {
        create: true,
        duration: { minutes: Number(el.dataset.minutes) },
        color: el.dataset.color,
        title: el.textContent?.trim(),
      };
    },
  });
  drag.dragging.mirror.revertDuration = 0;
  drag.dragging.emitter.on('dragstart', () => {
    suppressClick = true;
  });
  drag.dragging.emitter.on('dragend', () => {
    if (dragging) emit('finish', dragging.recordId, accepted);
    dragging = undefined;
  });
  const resetClick = () => {
    suppressClick = false;
  };
  element.addEventListener('pointerdown', resetClick, true);
  cleanup(() => {
    element.removeEventListener('pointerdown', resetClick, true);
    drag.destroy();
  });
});
async function schedule(element: HTMLElement, date: string, allDay: boolean) {
  const record = records.value.find((item) => item.id === element.dataset.calendarTask);
  if (
    !record ||
    pending.value.has(record.id) ||
    !draggable.value ||
    !container.value?.contains(element)
  )
    return;
  const descriptor = props.source.metadata;
  const zone = effectiveZone(labels.timeZone.value);
  try {
    const start = rescheduleValue(date, 'datetime', zone);
    const minutes = duration(record);
    if (!minutes) return;
    const instant = Temporal.Instant.from(start);
    const end = allDay
      ? instant.toZonedDateTimeISO(zone).add({ days: 1 }).toInstant()
      : instant.add({ minutes });
    const event: CalendarEvent = {
      recordId: record.id,
      recordVersion: record.version,
      title: recordTitle(record, descriptor.titleField),
      start,
      endExclusive: end.toString(),
      allDay,
      color: taskColor(record),
      values: record.values,
    };
    const placement = bookingPlacement(record);
    if (placement && !allowsPlacement(placement, start, end.toString())) return;
    accepted = true;
    pending.value.set(record.id, null);
    emit('preview', record.id, event);
    await props.enqueueWrite(descriptor.key + ':' + record.id, record.version, async (version) => {
      const saved = await presentations.reschedule(
        descriptor.key,
        record.id,
        version,
        descriptor.modelRevision,
        start,
        end.toString(),
        allDay,
        zone,
      );
      commitRecord(cache, saved, {
        modelRevision: descriptor.modelRevision,
        policyRevision: descriptor.policyRevision,
      });
      await invalidateRecords(
        cache,
        { [descriptor.key]: [record.id] },
        {},
        new Set(),
        responseCommitIds(saved),
      );
      emit('rescheduled', saved);
      return saved.version;
    });
  } catch (error) {
    if (!(error instanceof ApiError && error.code === 'BOARD_BOOKING_CONFLICT'))
      notices.error(error);
  } finally {
    if (pending.value.delete(record.id)) emit('preview', record.id, undefined);
  }
}

async function acceptReturn(event: CalendarEvent, source: string, x: number, y: number) {
  const rect = target.value?.bounds();
  if (
    !rect ||
    x < rect.left ||
    x > rect.right ||
    y < rect.top ||
    y > rect.bottom ||
    !canReschedule(props.source) ||
    source !== calendarSourceKey(props.source) ||
    pending.value.has(event.recordId)
  )
    return;
  const { metadata: descriptor, spec } = props.source;
  pending.value.set(event.recordId, event);
  emit('preview', event.recordId, null);
  try {
    const saved = await api.update(
      descriptor.key,
      event.recordId,
      event.recordVersion,
      descriptor.modelRevision,
      {
        [spec.startField]: null,
        ...(spec.endField && { [spec.endField]: null }),
        ...(spec.durationField && { [spec.durationField]: null }),
        ...(spec.allDayField && { [spec.allDayField]: false }),
      },
      effectiveZone(labels.timeZone.value),
    );
    emit('rescheduled', saved);
    commitRecord(cache, saved, {
      modelRevision: descriptor.modelRevision,
      policyRevision: descriptor.policyRevision,
    });
    await invalidateRecords(
      cache,
      { [descriptor.key]: [event.recordId] },
      {},
      new Set(),
      responseCommitIds(saved),
    );
  } catch (error) {
    notices.error(error);
  } finally {
    pending.value.delete(event.recordId);
    emit('preview', event.recordId, undefined);
  }
}
function gridPlacement(id: string) {
  const task = props.boardTasks?.find((task) => task.id === id);
  if (!task) return;
  const board = boards.value.get(task.board);
  if (board && !board.autoResourceIds?.length) return;
  return (
    placementFor(id, task.board) ?? {
      recordId: id,
      visible: (event: CalendarEvent) => event.values?.boardId === task.board,
      busy: [],
      free: [],
    }
  );
}
defineExpose({ schedule, acceptReturn, gridPlacement });
</script>
<template>
  <CalendarBacklogPanel
    ref="target"
    v-model:open="open"
    :title="uiText('presentationUnscheduled')"
    :label="uiText('tasksUnscheduledTasks')"
    :count="page.data.value?.pages[0]?.total"
  >
    <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
    <ErrorState v-if="lookupError" :error="lookupError" @retry="retryLookups" />
    <div ref="container" class="min-h-0 grow overflow-auto p-1">
      <CalendarBacklogRows
        :groups="groups"
        :draggable="draggable"
        @open="!suppressClick && emit('open', $event)"
      />
      <UButton
        v-if="page.hasNextPage.value"
        variant="ghost"
        :loading="page.isFetchingNextPage.value"
        @click="page.fetchNextPage()"
        >{{ uiText('presentationShowMore') }}</UButton
      >
      <p v-if="page.isSuccess.value && !groups.length" class="text-sm text-muted">
        {{ uiText('tasksNoUnscheduledTasks') }}
      </p>
    </div>
  </CalendarBacklogPanel>
</template>
