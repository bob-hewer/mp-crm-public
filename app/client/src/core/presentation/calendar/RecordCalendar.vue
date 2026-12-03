<script setup lang="ts">
import { LocalizedError } from '@core/i18n/localized-error';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { ApiError } from '@core/http/errors';
import { Temporal } from 'temporal-polyfill';
import { useLiveConditionClock, liveColor } from '@core/filters/live-condition';
import { computed, ref, shallowRef, watch, nextTick, onMounted, onBeforeUnmount } from 'vue';
import { useQueryClient } from '@tanstack/vue-query';
import { calendarVersionWriteQueue } from './calendar-write-queue';
import { allowsPlacement, type CalendarPlacement } from './calendar-placement';
import { calendarAppearance } from './calendar-appearance';
import FullCalendar, { type CalendarOptions } from '@fullcalendar/vue3';
import { sameValue } from '@core/records/value-equality';
import AppIcon from '@core/ui/AppIcon.vue';
import PreviewFieldValue from '@core/forms/PreviewFieldValue.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import classicThemePlugin from '@fullcalendar/vue3/themes/classic';
import dayGridPlugin from '@fullcalendar/vue3/daygrid';
import timeGridPlugin from '@fullcalendar/vue3/timegrid';
import listPlugin from '@fullcalendar/vue3/list';
import interactionPlugin from '@fullcalendar/vue3/interaction';
import ruLocale from '@fullcalendar/vue3/locales/ru';
import '@fullcalendar/vue3/skeleton.css';
import '@fullcalendar/vue3/themes/classic/theme.css';
import '@fullcalendar/vue3/themes/classic/palette.css';
import type { ObjectDescriptor, CalendarSpec } from '@core/metadata/contracts';
import type { Filter } from '@core/records/contracts';
import type { RecordEnvelope, RecordValues } from '@core/records/contracts';
import { presentationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { useNotifications } from '@core/ui/use-notifications';
import { defaultCalendarRange, normalizeCalendarRange } from './calendar-query';
import { responseCommitIds } from '@core/http/commit-receipts';
import { invalidateRecords } from '@core/query/invalidation';
import { commitRecord } from '@core/records/record-cache';
import ErrorState from '@core/ui/ErrorState.vue';
import {
  calculateCalendarFields,
  calendarCreateValues,
  rescheduleValue,
  toCalendarEvent,
} from './event-projection';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import type { CalendarEvent, CalendarRange } from '../contracts';
import {
  calendarMetadata,
  calendarSourceKey,
  canReschedule,
  type CalendarSource,
} from './calendar-source';
import { useCalendarFeeds } from './use-calendar-feeds';
import CalendarBacklogPanel from './CalendarBacklogPanel.vue';
import CrmBacklogGroup from './CrmBacklogGroup.vue';
import { calendarValueOrder } from './calendar-order';
import {
  calendarViews,
  calendarTitle,
  calendarContainsDate,
  allDayHeight as clampAllDayHeight,
  type CalendarView,
  type CalendarState,
} from './calendar-state';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    metadata: ObjectDescriptor;
    spec: CalendarSpec;
    filters: Filter[];
    search?: string;
    active?: boolean;
    allDayHeight?: number;
    cardFields?: readonly string[];
    colors?: Record<string, string>;
    eventColor?: (event: CalendarEvent) => string | undefined;
    allowCreate?: boolean;
    externalDropSelector?: string;
    placement?: CalendarPlacement;
    enqueueWrite?: ReturnType<typeof calendarVersionWriteQueue>;
    showUnscheduled?: boolean;
    pendingEvents?: ReadonlyMap<string, CalendarEvent | null>;
    sort?: { field: string; direction: 'asc' | 'desc' };
    sources?: CalendarSource[];
    colorByObject?: boolean;
    showSourceLabel?: boolean;
  }>(),
  { allowCreate: true, active: true, showSourceLabel: true },
);
const emit = defineEmits<{
  open: [id: string];
  create: [values: RecordValues];
  state: [state: CalendarState];
  resizeAllDay: [height: number | undefined];
  range: [value: CalendarRange];
  openObject: [objectKey: string, id: string];
  eventIds: [ids: string[]];
  boardTasks: [tasks: { id: string; board: string }[]];
  dragEnded: [event: CalendarEvent, sourceKey: string, x: number, y: number];
  externalDrop: [element: HTMLElement, start: string, allDay: boolean];
  interact: [id: string, active: boolean];
  rescheduled: [record: RecordEnvelope];
  createSelection: [start: string, endExclusive: string | undefined, allDay: boolean];
}>();
const api = requireInjection(presentationsPort);
const cache = useQueryClient();
const labels = useLabels();
const mobile = useMobileLayout();
const mobileView = computed<CalendarView>(() => (mobile.value ? 'day' : props.spec.defaultView));
const notices = useNotifications();
const range = ref<CalendarRange>(defaultCalendarRange(mobileView.value, labels.timeZone.value));
watch(range, (value) => emit('range', value), { immediate: true });
const latestDrag = new Map<string, symbol>();
const dragPreviews = ref(new Map<string, CalendarEvent>());
const queueWrite = calendarVersionWriteQueue();
const eventFields = computed(() =>
  (props.cardFields ?? []).flatMap((key) => {
    const field = props.metadata.fields.find((field) => field.key === key);
    return field && !['relation', 'relation_many'].includes(field.type) ? [field] : [];
  }),
);
const colorField = computed(() =>
  props.metadata.ui.recordViews.kanban.enabled
    ? props.metadata.ui.recordViews.kanban.statusField
    : props.spec.colorField,
);
const canCreate = computed(
  () =>
    props.allowCreate !== false &&
    (props.sources
      ? props.sources.some((source) => source.metadata.actions['create'])
      : props.metadata.actions['create'] === true),
);
const calendarSources = computed(
  () =>
    props.sources ?? [
      {
        metadata: props.metadata,
        spec: props.spec,
        filters: props.filters,
        search: props.search,
        fields: [...(props.cardFields ?? []), ...(props.sort ? [props.sort.field] : [])],
      },
    ],
);
const feeds = useCalendarFeeds(cache, api, () => calendarSources.value, range);
const eventRows = computed(() => {
  const pending = props.pendingEvents;
  const baseRows = feeds.rows.value.map((row) => ({
    ...row,
    event:
      dragPreviews.value.get(calendarSourceKey(row.source) + ':' + row.event.recordId) ?? row.event,
  }));
  if (!pending?.size && !crmPending.value.size) return baseRows;
  const rows = baseRows.filter(
    ({ event, source }) =>
      (source.spec.point || !pending?.has(event.recordId)) &&
      !crmPending.value.has(calendarSourceKey(source) + ':' + event.recordId),
  );
  const source = props.sources?.find((s) => !s.spec.point);
  if (source && pending)
    for (const event of pending.values())
      if (event)
        rows.push({
          event: dragPreviews.value.get(calendarSourceKey(source) + ':' + event.recordId) ?? event,
          source,
        });
  for (const pending of crmPending.value.values())
    if (pending.event) rows.push({ event: pending.event, source: pending.source });
  return rows;
});
const crmPending = ref(new Map<string, { source: CalendarSource; event: CalendarEvent | null }>());
const backlogPanel = ref<InstanceType<typeof CalendarBacklogPanel>>();
const groups = ref<InstanceType<typeof CrmBacklogGroup>[]>([]);
const backlogCounts = ref<Record<string, number>>({});
const backlogSources = computed(() =>
  props.showUnscheduled && props.active !== false
    ? calendarSources.value.filter((s) =>
        s.metadata.fields.some((f) => f.key === s.spec.startField && f.api.read),
      )
    : [],
);
const dropSelector = computed(
  () =>
    props.externalDropSelector ??
    (backlogSources.value.some(canReschedule) ? '[data-crm-calendar-record]' : undefined),
);
function preview(source: CalendarSource, id: string, event: CalendarEvent | null | undefined) {
  const key = calendarSourceKey(source) + ':' + id;
  if (event === undefined) crmPending.value.delete(key);
  else crmPending.value.set(key, { source, event });
}
watch(
  () => [...new Set(eventRows.value.map(({ event }) => event.recordId))].sort(),
  (ids, previous) => {
    if (
      !previous ||
      ids.length !== previous.length ||
      ids.some((id, index) => id !== previous[index])
    )
      emit('eventIds', ids);
  },
  { immediate: true },
);
watch(
  () =>
    eventRows.value.flatMap(({ event, source }) =>
      source.metadata.key === 'Task' &&
      !source.spec.point &&
      typeof event.values?.boardId === 'string'
        ? [{ id: event.recordId, board: event.values.boardId }]
        : [],
    ),
  (tasks, previous) => {
    if (JSON.stringify(tasks) !== JSON.stringify(previous)) emit('boardTasks', tasks);
  },
  { immediate: true },
);
const feedError = feeds.error;
const fetching = feeds.fetching;
const refetchFeeds = feeds.refetch;
const colorClock = useLiveConditionClock(() =>
  eventRows.value.flatMap(({ event }) => event.presentationRules ?? []),
);
const root = ref<HTMLElement>();
const surface = ref<HTMLElement>();
const calendar = ref<InstanceType<typeof FullCalendar>>();
const height = ref(500);
const selectedView = ref<CalendarView>(mobileView.value);
const dragHeight = ref<number>();
const manualHeight = computed(() => {
  const value = dragHeight.value ?? props.allDayHeight;
  return value === undefined ? undefined : clampAllDayHeight(value, height.value);
});
function measure() {
  const element = root.value;
  const parent = element?.parentElement;
  if (!element?.getClientRects().length || !parent || props.active === false) return;
  const parentBottom =
    parent.getBoundingClientRect().top +
    parent.clientTop +
    parent.clientHeight -
    parseFloat(getComputedStyle(parent).paddingBottom || '0');
  const top = element.getBoundingClientRect().top + parent.scrollTop;
  const gap = parseFloat(getComputedStyle(element).getPropertyValue('--records-view-gap') || '10');
  const border = surface.value ? getComputedStyle(surface.value) : undefined;
  const borderHeight =
    parseFloat(border?.borderTopWidth || '0') + parseFloat(border?.borderBottomWidth || '0');
  height.value = Math.max(0, Math.min(window.innerHeight, parentBottom) - top - gap - borderHeight);
}
function publishState() {
  const api = calendar.value?.getApi();
  if (!api) return;
  emit('state', {
    view: selectedView.value,
    todayVisible: calendarContainsDate(
      api.formatIso(api.view.activeStart, true),
      api.formatIso(api.view.activeEnd, true),
      Temporal.Now.plainDateISO(labels.timeZone.value).toString(),
    ),
    title: calendarTitle(
      api.formatIso(api.view.currentStart, true),
      api.formatIso(api.view.currentEnd, true),
      labels.locale.value,
    ),
  });
}
function navigate(direction: 'prev' | 'next' | 'today') {
  calendar.value?.getApi()[direction]();
}
function selectView(view: CalendarView) {
  const next = mobile.value ? 'day' : view;
  selectedView.value = next;
  calendar.value?.getApi().changeView(calendarViews[next]);
}
defineExpose({ navigate, selectView });
let observer: ResizeObserver | undefined;
let resize: { y: number; height: number; pointer: number } | undefined;
function moveDivider(event: PointerEvent) {
  if (!resize || event.pointerId !== resize.pointer) return;
  dragHeight.value = clampAllDayHeight(resize.height + event.clientY - resize.y, height.value);
}
function finishDivider(event: PointerEvent) {
  if (!resize || event.pointerId !== resize.pointer) return;
  if (event.type !== 'pointercancel') emit('resizeAllDay', dragHeight.value);
  dragHeight.value = undefined;
  resize = undefined;
  window.removeEventListener('pointermove', moveDivider);
  window.removeEventListener('pointerup', finishDivider);
  window.removeEventListener('pointercancel', finishDivider);
}
function dividerPointer(event: PointerEvent) {
  if (
    !(event.target instanceof Element) ||
    !event.target.closest('.calendar-all-day-divider') ||
    event.button !== 0
  )
    return;
  event.preventDefault();
  const row = root.value?.querySelector('.calendar-all-day-row');
  resize = {
    y: event.clientY,
    height: row?.getBoundingClientRect().height ?? 24,
    pointer: event.pointerId,
  };
  dragHeight.value = clampAllDayHeight(resize.height, height.value);
  window.addEventListener('pointermove', moveDivider);
  window.addEventListener('pointerup', finishDivider);
  window.addEventListener('pointercancel', finishDivider);
}
function dividerKey(event: KeyboardEvent) {
  if (!(event.target instanceof Element) || !event.target.closest('.calendar-all-day-divider'))
    return;
  if (event.key === 'End') {
    event.preventDefault();
    emit('resizeAllDay', clampAllDayHeight(height.value / 4, height.value));
  }
  if (event.key === 'Home') {
    event.preventDefault();
    emit('resizeAllDay', undefined);
  }
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    event.preventDefault();
    const current =
      manualHeight.value ??
      root.value?.querySelector('.calendar-all-day-row')?.getBoundingClientRect().height ??
      24;
    emit(
      'resizeAllDay',
      clampAllDayHeight(current + (event.key === 'ArrowDown' ? 22 : -22), height.value),
    );
  }
}
function resetDivider(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('.calendar-all-day-divider'))
    emit('resizeAllDay', undefined);
}
function mountAllDay(el: HTMLElement) {
  el.closest('[role="row"]')?.classList.add('calendar-all-day-row');
  void nextTick(() => {
    const divider = root.value?.querySelector('.calendar-all-day-divider');
    divider?.setAttribute('tabindex', '0');
    divider?.setAttribute('role', 'separator');
    divider?.setAttribute('aria-orientation', 'horizontal');
    divider?.setAttribute('aria-valuemin', '24');
    divider?.setAttribute(
      'aria-valuemax',
      String(clampAllDayHeight(height.value / 4, height.value)),
    );
    divider?.setAttribute('aria-valuenow', String(manualHeight.value ?? 24));
    divider?.setAttribute('aria-label', translateUi('presentationAllDayEventsAreaHeight'));
    divider?.setAttribute('title', translateUi('presentationDragToResizeDoubleClickForAutomatic'));
  });
}
onMounted(() => {
  measure();
  publishState();
  window.addEventListener('resize', measure);
  observer = new ResizeObserver(measure);
  if (root.value?.parentElement) observer.observe(root.value.parentElement);
});
watch(
  () => props.active,
  () => {
    void nextTick(measure);
  },
);
watch([() => props.spec.defaultView, mobile], () => selectView(mobileView.value));
watch(labels.locale, publishState);
watch([manualHeight, height], () => {
  const divider = root.value?.querySelector('.calendar-all-day-divider');
  divider?.setAttribute('aria-valuenow', String(manualHeight.value ?? 24));
  divider?.setAttribute('aria-valuemax', String(clampAllDayHeight(height.value / 4, height.value)));
});
onBeforeUnmount(() => {
  observer?.disconnect();
  window.removeEventListener('resize', measure);
  window.removeEventListener('pointermove', moveDivider);
  window.removeEventListener('pointerup', finishDivider);
  window.removeEventListener('pointercancel', finishDivider);
});
const canEdit = computed(() =>
  props.sources === undefined
    ? canReschedule({
        metadata: props.metadata,
        spec: props.spec,
        filters: props.filters,
      })
    : props.sources.some(canReschedule),
);
type ChangeInfo = {
  event: {
    id: string;
    startStr: string;
    endStr: string;
    allDay: boolean;
    extendedProps: Record<string, unknown>;
    setExtendedProp?: (key: string, value: unknown) => void;
    setDates?: (start: string, end: string | null, options?: { allDay: boolean }) => void;
  };
  revert: () => void;
};
async function change(info: ChangeInfo) {
  const version = info.event.extendedProps['recordVersion'];
  if (typeof version !== 'number') {
    info.revert();
    notices.error(labels.t('invalidDate'));
    return;
  }
  try {
    const eventSource = props.sources?.find(
      (item) => calendarSourceKey(item) === info.event.extendedProps['sourceKey'],
    );
    const source =
      info.event.allDay && eventSource?.allDayDropStartField
        ? (props.sources?.find(
            (item) =>
              item.metadata.key === eventSource.metadata.key &&
              item.spec.startField === eventSource.allDayDropStartField,
          ) ?? eventSource)
        : eventSource;
    const metadata = source ? calendarMetadata(source) : props.metadata;
    const spec = source?.spec ?? props.spec;
    const recordId = String(info.event.extendedProps['recordId'] ?? info.event.id);
    if (props.sources !== undefined && (!source || !canReschedule(source)))
      throw new LocalizedError('presentationCalendarEventCannotBeMoved');
    const type =
      metadata.fields.find((field) => field.key === spec.startField)?.resultType ?? 'datetime';
    const allDay = spec.allDayField || type === 'date' ? info.event.allDay : undefined;
    const start = rescheduleValue(info.event.startStr, type, labels.timeZone.value);
    if (
      (!spec.point && !info.event.endStr && !eventSource?.spec.point) ||
      (spec.point && info.event.allDay)
    )
      throw new LocalizedError('invalidDate');
    const end = spec.point
      ? start
      : info.event.endStr
        ? rescheduleValue(info.event.endStr, type, labels.timeZone.value)
        : Temporal.Instant.from(start)
            .toZonedDateTimeISO(effectiveZone(labels.timeZone.value))
            .add({ days: 1 })
            .toInstant()
            .toString();
    const values = calculateCalendarFields(
      metadata,
      spec.allDayField ? { [spec.allDayField]: info.event.extendedProps['calendarAllDay'] } : {},
      {
        [spec.startField]: start,
        ...(spec.endField ? { [spec.endField]: end } : {}),
        ...(type === 'datetime' && spec.durationField
          ? {
              [spec.durationField]: Temporal.Instant.from(end)
                .since(Temporal.Instant.from(start), { largestUnit: 'second' })
                .total('second'),
            }
          : {}),
        ...(spec.allDayField ? { [spec.allDayField]: allDay } : {}),
      },
      labels.timeZone.value,
    );
    const calculatedStart = String(values[spec.startField]);
    const calculatedEnd = spec.endField
      ? String(values[spec.endField])
      : type === 'datetime' && typeof values[spec.durationField ?? ''] === 'number'
        ? Temporal.Instant.from(calculatedStart)
            .add({ seconds: Number(values[spec.durationField!]) })
            .toString()
        : end;
    if (
      props.placement?.recordId === recordId &&
      !allowsPlacement(props.placement, calculatedStart, calculatedEnd)
    ) {
      info.revert();
      return;
    }
    info.event.setDates?.(calculatedStart, spec.point ? null : calculatedEnd, {
      allDay: info.event.allDay,
    });
    const key = metadata.key + ':' + recordId;
    const sourceKey = String(
      info.event.extendedProps['sourceKey'] ?? calendarSourceKey(calendarSources.value[0]!),
    );
    const previewKey = sourceKey + ':' + recordId;
    const row = eventRows.value.find(
      (r) => r.event.recordId === recordId && calendarSourceKey(r.source) === sourceKey,
    );
    const gesture = Symbol();
    latestDrag.set(previewKey, gesture);
    const allDayValue = info.event.allDay;
    const visual = row && {
      ...row.event,
      start: calculatedStart,
      endExclusive: spec.point ? undefined : calculatedEnd,
      allDay: allDayValue,
    };
    if (visual) dragPreviews.value.set(previewKey, visual);
    const save = async (confirmedVersion: number) => {
      const saved = await api.reschedule(
        metadata.key,
        recordId,
        confirmedVersion,
        metadata.modelRevision,
        calculatedStart,
        calculatedEnd,
        allDay,
        effectiveZone(labels.timeZone.value),
        source?.mapping,
      );
      commitRecord(cache, saved, {
        policyRevision: metadata.policyRevision,
        modelRevision: metadata.modelRevision,
      });
      info.event.setExtendedProp?.('recordVersion', saved.version);
      emit('rescheduled', saved);
      info.event.setExtendedProp?.('calendarAllDay', allDayValue);
      void invalidateRecords(
        cache,
        { [metadata.key]: [recordId] },
        {},
        new Set(),
        responseCommitIds(saved),
      );
      return saved.version;
    };
    try {
      await (props.enqueueWrite ?? queueWrite)(key, version, save);
    } catch (error) {
      // Only the latest gesture for this projected bar can roll it back.
      if (latestDrag.get(previewKey) === gesture) {
        info.revert();
        const confirmed = feeds.rows.value.find(
          ({ event, source }) =>
            event.recordId === recordId && calendarSourceKey(source) === sourceKey,
        )?.event;
        if (confirmed)
          info.event.setDates?.(confirmed.start, confirmed.endExclusive ?? null, {
            allDay: confirmed.allDay,
          });
      }
      if (!(error instanceof ApiError && error.code === 'BOARD_BOOKING_CONFLICT'))
        notices.error(error);
      refetchFeeds();
    } finally {
      if (latestDrag.get(previewKey) === gesture) {
        latestDrag.delete(previewKey);
        dragPreviews.value.delete(previewKey);
      }
    }
  } catch (error) {
    info.revert();
    notices.error(error);
    refetchFeeds();
  }
}
const sortRanks = computed(() => {
  const sort = props.sort;
  if (!sort) return new Map<string, number>();
  const compare = calendarValueOrder(
    props.metadata.fields.find((field) => field.key === sort.field),
    sort.direction,
  );
  const rows = [...eventRows.value].sort(
    (a, b) =>
      compare(a.event.values?.[sort.field], b.event.values?.[sort.field]) ||
      a.event.start.localeCompare(b.event.start) ||
      a.event.title.localeCompare(b.event.title) ||
      `${a.source.metadata.key}:${a.event.recordId}`.localeCompare(
        `${b.source.metadata.key}:${b.event.recordId}`,
      ),
  );
  return new Map(
    rows.map(({ event, source }, index) => [`${source.metadata.key}:${event.recordId}`, index]),
  );
});
function projectEvents() {
  return eventRows.value
    .filter(({ event }) => !props.placement || props.placement.visible(event))
    .map(({ event, source }) => {
      const projected = toCalendarEvent({
        ...event,
        color: props.eventColor
          ? props.eventColor(event)
          : props.sources && props.colorByObject
            ? source.metadata.ui.color
            : props.colors
              ? props.colors[
                  String(
                    colorField.value ? (event.values?.[colorField.value] ?? '__null') : '__null',
                  )
                ]
              : liveColor(event.presentationRules, event.color, colorClock.value),
      });
      return {
        ...projected,
        ...(props.sources
          ? {
              id: `${calendarSourceKey(source)}:${event.recordId}`,
              editable:
                canReschedule(source) &&
                (!props.pendingEvents?.has(event.recordId) ||
                  props.placement?.recordId === event.recordId) &&
                !crmPending.value.has(calendarSourceKey(source) + ':' + event.recordId),
              durationEditable:
                canReschedule(source) &&
                !source.spec.point &&
                (!props.pendingEvents?.has(event.recordId) ||
                  props.placement?.recordId === event.recordId),
            }
          : {}),
        extendedProps: {
          ...projected.extendedProps,
          objectKey: source.metadata.key,
          sourceKey: calendarSourceKey(source),
          recordId: event.recordId,
          objectLabel: props.sources ? labels.entity(source.metadata.key) : undefined,
          layoutSort: sortRanks.value.get(`${source.metadata.key}:${event.recordId}`),
        },
      };
    });
}
const projectedEvents = computed<ReturnType<typeof projectEvents>>((previous) => {
  const next = projectEvents();
  return previous && sameValue(previous, next) ? previous : next;
});
const displayEvents = computed(() =>
  props.placement
    ? [
        ...projectedEvents.value,
        ...props.placement.busy.map((slot) => ({
          start: slot.startAt,
          end: slot.endAt,
          title: translateUi('presentationBusy'),
          display: 'background',
          editable: false,
          classNames: ['calendar-occupied'],
        })),
      ]
    : projectedEvents.value,
);
let resizeGesture: { id: string; start: string; end: string; limit?: [string, string] } | undefined;
const calendarOptions = computed(
  () =>
    ({
      plugins: [classicThemePlugin, dayGridPlugin, timeGridPlugin, listPlugin, interactionPlugin],
      locales: [ruLocale],
      initialView: calendarViews[mobileView.value],
      ...calendarAppearance,
      headerToolbar: false,
      height: height.value,
      firstDay: 1,
      slotMinTime: `${String(props.spec.startHour ?? 8).padStart(2, '0')}:00:00`,
      slotMaxTime: `${String(props.spec.endHour ?? 24).padStart(2, '0')}:00:00`,
      slotDuration: '01:00:00',
      snapDuration: '00:05:00',
      nowIndicator: true,
      dayMaxEvents: true,
      dayMaxEventRows:
        manualHeight.value === undefined
          ? undefined
          : Math.max(1, Math.floor(manualHeight.value / 22)),
      slotMinHeight: 1,
      allDayText: '',
      allDayHeaderContent: '',
      allDayHeaderDidMount: (info) => mountAllDay(info.el),
      allDayDividerClass: 'calendar-all-day-divider',
      noEventsContent: labels.t('calendarNoEventsInRange'),
      timeZone: labels.timeZone.value,
      locale: labels.locale.value,
      editable: canEdit.value,
      droppable: !!dropSelector.value,
      eventLongPressDelay: 0,
      dragRevertDuration: 0,
      dropAccept: dropSelector.value ?? '*',
      eventReceive: (info) => {
        if (dropSelector.value) info.revert();
      },
      drop: (info) => {
        if (props.showUnscheduled)
          for (const group of groups.value)
            void group.schedule(info.draggedEl, info.dateStr, info.allDay);
        else emit('externalDrop', info.draggedEl, info.dateStr, info.allDay);
      },
      selectable: canCreate.value,
      selectMirror: true,
      allDayMaintainDuration: true,
      eventResizableFromStart: true,
      eventDurationEditable: canEdit.value && !props.spec.point,
      ...(props.sort ? { eventOrder: 'layoutSort', eventOrderStrict: true } : {}),
      events: displayEvents.value,
      eventAllow: (span, moving) => {
        const placement = props.placement;
        if (!placement) return true;
        if (moving?.extendedProps.recordId && moving.extendedProps.recordId !== placement.recordId)
          return true;
        const start = rescheduleValue(span.startStr, 'datetime', labels.timeZone.value);
        const end = rescheduleValue(span.endStr, 'datetime', labels.timeZone.value);
        const allowed = allowsPlacement(placement, start, end);
        if (resizeGesture && moving && !moving.allDay) {
          resizeGesture.limit = undefined;
          const available = placement.free.find(
            (w) =>
              Date.parse(w.startAt) <= Date.parse(resizeGesture!.start) &&
              Date.parse(w.endAt) >= Date.parse(resizeGesture!.end),
          );
          if (!allowed && available) {
            if (Date.parse(start) < Date.parse(available.startAt))
              resizeGesture.limit = [available.startAt, resizeGesture.end];
            else if (Date.parse(end) > Date.parse(available.endAt))
              resizeGesture.limit = [resizeGesture.start, available.endAt];
          }
        }
        return allowed;
      },
      eventDragStart: ({ event }) => emit('interact', String(event.extendedProps.recordId), true),
      eventResizeStart: ({ event }) => {
        const id = String(event.extendedProps.recordId);
        resizeGesture = { id, start: event.startStr, end: event.endStr };
        emit('interact', id, true);
      },
      eventResizeStop: ({ event, jsEvent }) => {
        const gesture = resizeGesture;
        resizeGesture = undefined;
        if (
          gesture?.limit &&
          jsEvent.type !== 'pointercancel' &&
          (Date.parse(gesture.start) !== Date.parse(gesture.limit[0]) ||
            Date.parse(gesture.end) !== Date.parse(gesture.limit[1]))
        ) {
          event.setDates(...gesture.limit);
          void change({ event, revert: () => event.setDates(gesture.start, gesture.end) });
        }
        emit('interact', String(event.extendedProps.recordId), false);
      },
      datesSet: (info) => {
        const next = normalizeCalendarRange({
          start: info.startStr,
          endExclusive: info.endStr,
          timeZone: info.timeZone,
        });
        if (JSON.stringify(next) !== JSON.stringify(range.value)) range.value = next;
        void nextTick(publishState);
      },
      eventClick: (info) => {
        if (info.event.display === 'background') return;
        if (props.sources)
          emit(
            'openObject',
            String(info.event.extendedProps['objectKey']),
            String(info.event.extendedProps['recordId']),
          );
        else emit('open', info.event.id);
      },
      dateClick: (info) => {
        if (!canCreate.value) return;
        if (props.sources) {
          emit('createSelection', info.dateStr, undefined, info.allDay);
          return;
        }
        emit(
          'create',
          calendarCreateValues(
            props.metadata,
            props.spec,
            info.dateStr,
            undefined,
            info.allDay,
            labels.timeZone.value,
          ),
        );
      },
      select: (info) => {
        if (!canCreate.value) return;
        if (props.sources) {
          emit('createSelection', info.startStr, info.endStr, info.allDay);
          return;
        }
        emit(
          'create',
          calendarCreateValues(
            props.metadata,
            props.spec,
            info.startStr,
            info.endStr,
            info.allDay,
            labels.timeZone.value,
          ),
        );
      },
      eventDragStop: ({ event, jsEvent }) => {
        emit('interact', String(event.extendedProps.recordId), false);
        const row = eventRows.value.find(
          ({ event: entry, source }) =>
            entry.recordId === event.extendedProps.recordId &&
            calendarSourceKey(source) === event.extendedProps.sourceKey,
        );
        const point =
          typeof TouchEvent !== 'undefined' && jsEvent instanceof TouchEvent
            ? jsEvent.changedTouches[0]
            : jsEvent;
        if (row && point && props.showUnscheduled) {
          const box = backlogPanel.value?.bounds();
          if (
            box &&
            point.clientX >= box.left &&
            point.clientX <= box.right &&
            point.clientY >= box.top &&
            point.clientY <= box.bottom
          )
            for (const group of groups.value)
              void group.unschedule(row.event, calendarSourceKey(row.source));
        }
        if (row && point)
          emit(
            'dragEnded',
            {
              ...row.event,
              color: props.eventColor?.(row.event) ?? row.event.color,
            },
            calendarSourceKey(row.source),
            point.clientX,
            point.clientY,
          );
      },
      eventDrop: change,
      eventResize: change,
    }) satisfies CalendarOptions,
);
// The FullCalendar Vue adapter only constructs its controller on mount.
// Pass changes to its option watchers after the current render has committed.
const options = shallowRef(calendarOptions.value);
watch(
  calendarOptions,
  (value) => {
    options.value = value;
  },
  { flush: 'post' },
);
watch(
  () => props.metadata.key,
  () => {
    if (props.sources) return;
    range.value = defaultCalendarRange(mobileView.value, labels.timeZone.value);
  },
);
</script>
<template>
  <section
    ref="root"
    class="crm-calendar relative"
    :class="{ 'flex items-stretch gap-2': showUnscheduled }"
    :data-view="selectedView"
    :data-manual-all-day="manualHeight !== undefined"
    :style="{
      '--calendar-all-day-height': manualHeight === undefined ? undefined : `${manualHeight}px`,
    }"
    @pointerdown="dividerPointer"
    @keydown="dividerKey"
    @dblclick="resetDivider"
  >
    <CalendarBacklogPanel
      v-if="backlogSources.length"
      keep-mounted
      ref="backlogPanel"
      :title="uiText('presentationUnscheduled')"
      :label="uiText('presentationUnscheduledRecords')"
      :count="backlogSources.reduce((n, s) => n + (backlogCounts[calendarSourceKey(s)] ?? 0), 0)"
    >
      <div class="min-h-0 grow overflow-auto p-1">
        <CrmBacklogGroup
          v-for="source in backlogSources"
          :key="calendarSourceKey(source)"
          ref="groups"
          :source="source"
          :active="active"
          :color-by-object="colorByObject"
          @preview="preview"
          @count="backlogCounts[calendarSourceKey(source)] = $event"
          @open="(key, id) => (sources ? emit('openObject', key, id) : emit('open', id))"
        />
      </div>
    </CalendarBacklogPanel>
    <ErrorState v-if="feedError" :error="feedError" @retry="refetchFeeds" />
    <div
      ref="surface"
      :aria-busy="fetching"
      class="crm-calendar-surface border border-default bg-default overflow-hidden"
      :class="{ 'min-w-0 flex-1': showUnscheduled }"
    >
      <FullCalendar ref="calendar" :options="options">
        <template #popoverCloseContent><AppIcon name="x" :size="20" /></template>
        <template #eventContent="info">
          <div class="calendar-event-content">
            <div class="calendar-event-title">{{ info.event.title }}</div>
            <div v-if="sources && showSourceLabel" class="text-xs opacity-80 truncate">
              {{ info.event.extendedProps.objectLabel }}
            </div>
            <div v-if="info.timeText && !info.event.allDay" class="calendar-event-time">
              {{ info.timeText }}
            </div>
            <div v-for="field in eventFields" :key="field.key" class="truncate text-xs">
              <span>{{ labels.field(metadata.key, field.key) }}: </span>
              <PreviewFieldValue
                :field="field"
                :value="info.event.extendedProps.values?.[field.key]"
                :object-key="metadata.key"
                :record-id="info.event.id"
                :control="false"
              />
            </div>
          </div>
        </template>
      </FullCalendar>
    </div>
  </section>
</template>

<style scoped>
.crm-calendar :deep(.calendar-occupied) {
  background: repeating-linear-gradient(
    135deg,
    color-mix(in srgb, var(--muted) 24%, transparent) 0 3px,
    color-mix(in srgb, var(--muted) 12%, transparent) 3px 8px
  );
  pointer-events: none;
}
</style>
