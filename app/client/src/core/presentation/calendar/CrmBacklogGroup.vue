<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';

import { computed, ref, watch } from 'vue';
import { useInfiniteQuery, useQueryClient } from '@tanstack/vue-query';
import { Draggable } from '@fullcalendar/vue3/interaction';
import { Temporal } from 'temporal-polyfill';
import { useLabels } from '@core/i18n/use-labels';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { effectiveZone } from '@core/fields/handlers/temporal-handler';
import { requireInjection } from '@core/runtime/injection';
import { recordsPort, presentationsPort } from '@core/runtime/ports';
import { commitRecord } from '@core/records/record-cache';
import { recordTitle } from '@core/records/record-title';
import { invalidateRecords } from '@core/query/invalidation';
import { responseCommitIds } from '@core/http/commit-receipts';
import { blocksCachedData } from '@core/http/errors';
import { useNotifications } from '@core/ui/use-notifications';
import ErrorState from '@core/ui/ErrorState.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import type { CalendarEvent } from '../contracts';
import { type CalendarSource, canReschedule, calendarSourceKey } from './calendar-source';
import { rescheduleValue } from './event-projection';
const uiText = useUiText();
const props = defineProps<{ source: CalendarSource; active: boolean; colorByObject?: boolean }>();
const emit = defineEmits<{
  open: [objectKey: string, id: string];
  preview: [source: CalendarSource, id: string, event: CalendarEvent | null | undefined];
  count: [number];
}>();
const api = requireInjection(recordsPort),
  presentations = requireInjection(presentationsPort),
  cache = useQueryClient();
const labels = useLabels(),
  notices = useNotifications();
const container = ref<HTMLElement>(),
  expanded = ref(true);
const pending = ref(new Map<string, CalendarEvent | null>());
const filters = computed(() => [
  ...props.source.filters,
  { field: props.source.spec.startField, op: 'is_null' as const },
]);
const page = useInfiniteQuery({
  queryKey: computed(() => [
    'records',
    props.source.metadata.key,
    'crm-calendar-backlog',
    filters.value,
    props.source.search,
    props.source.metadata.modelRevision,
    props.source.metadata.policyRevision,
  ]),
  initialPageParam: 0,
  enabled: computed(() => props.active),
  queryFn: ({ pageParam, signal }) =>
    api.page(
      props.source.metadata.key,
      { filters: filters.value, search: props.source.search, offset: pageParam, limit: 50 },
      signal,
    ),
  getNextPageParam: (last, _pages, offset) =>
    last.items.length && offset + last.items.length < last.total
      ? offset + last.items.length
      : undefined,
});
const records = computed(() =>
  blocksCachedData(page.error.value) ? [] : (page.data.value?.pages.flatMap((p) => p.items) ?? []),
);
const rows = computed(() => {
  const source = props.source;
  const field = source.metadata.fields.find((f) => f.key === source.spec.colorField);
  const colors = enumOptions(field?.config ?? {});
  const result = records.value
    .filter((r) => !pending.value.has(r.id))
    .map((r) => ({
      id: r.id,
      title: recordTitle(r, source.metadata.titleField),
      color: props.colorByObject
        ? source.metadata.ui.color
        : (colors.find((o) => o.key === r.values[field?.key ?? ''])?.color ?? r.presentationColor),
    }));
  for (const [id, event] of pending.value)
    if (event) result.push({ id, title: event.title, color: event.color });
  return result;
});
const total = computed(() =>
  blocksCachedData(page.error.value) ? 0 : (page.data.value?.pages[0]?.total ?? 0),
);
watch(total, (n) => emit('count', n), { immediate: true });
const editable = computed(() => canReschedule(props.source));
let suppressClick = false;
watch([container, editable], ([el, enabled], _, cleanup) => {
  if (!el || !enabled) return;
  const drag = new Draggable(el, {
    longPressDelay: 0,
    itemSelector: '[data-crm-calendar-record]:not(:disabled)',
    eventData: (node) => ({
      create: true,
      title: node.textContent?.trim(),
      duration: { minutes: 30 },
      color: node.dataset.color,
    }),
  });
  drag.dragging.emitter.on('dragstart', () => {
    suppressClick = true;
  });
  const reset = () => {
    suppressClick = false;
  };
  el.addEventListener('pointerdown', reset, true);
  cleanup(() => {
    drag.destroy();
    el.removeEventListener('pointerdown', reset, true);
  });
});
async function move(
  id: string,
  backlog: CalendarEvent | null,
  grid: CalendarEvent | null,
  save: () => ReturnType<typeof api.update>,
) {
  if (!editable.value || pending.value.has(id)) return;
  const source = props.source;
  pending.value.set(id, backlog);
  emit('preview', source, id, grid);
  try {
    const saved = await save();
    commitRecord(cache, saved, {
      modelRevision: source.metadata.modelRevision,
      policyRevision: source.metadata.policyRevision,
    });
    await invalidateRecords(
      cache,
      { [source.metadata.key]: [id] },
      {},
      new Set(),
      responseCommitIds(saved),
    );
  } catch (error) {
    notices.error(error);
  } finally {
    pending.value.delete(id);
    emit('preview', source, id, undefined);
  }
}
async function schedule(el: HTMLElement, date: string, allDay: boolean) {
  if (!container.value?.contains(el)) return;
  const record = records.value.find((r) => r.id === el.dataset.crmCalendarRecord);
  if (!record) return;
  const { metadata, spec, mapping } = props.source,
    zone = effectiveZone(labels.timeZone.value);
  const dateField = metadata.fields.find((f) => f.key === spec.startField)?.resultType === 'date';
  if ((dateField && !allDay) || (allDay && !dateField && (!spec.allDayField || spec.point))) {
    notices.error(
      new Error(
        dateField
          ? translateUi('presentationSelectTheAllDayRow')
          : translateUi('presentationSelectATimeOnTheCalendarGrid'),
      ),
    );
    return;
  }
  const start = rescheduleValue(date, dateField ? 'date' : 'datetime', zone);
  const end = dateField
    ? Temporal.PlainDate.from(start).add({ days: 1 }).toString()
    : spec.point
      ? start
      : allDay
        ? Temporal.Instant.from(start)
            .toZonedDateTimeISO(zone)
            .add({ days: 1 })
            .toInstant()
            .toString()
        : Temporal.Instant.from(start).add({ minutes: 30 }).toString();
  const row = rows.value.find((r) => r.id === record.id)!;
  const event = {
    recordId: record.id,
    recordVersion: record.version,
    title: row.title,
    start,
    endExclusive: spec.point ? undefined : end,
    allDay,
    color: row.color,
    values: record.values,
  };
  await move(record.id, null, event, () =>
    presentations.reschedule(
      metadata.key,
      record.id,
      record.version,
      metadata.modelRevision,
      start,
      end,
      spec.allDayField || dateField ? allDay : undefined,
      zone,
      mapping,
    ),
  );
}
async function unschedule(event: CalendarEvent, key: string) {
  if (key !== calendarSourceKey(props.source)) return;
  const { metadata, spec } = props.source;
  await move(event.recordId, event, null, () =>
    api.update(
      metadata.key,
      event.recordId,
      event.recordVersion,
      metadata.modelRevision,
      {
        [spec.startField]: null,
        ...(spec.endField && { [spec.endField]: null }),
        ...(spec.durationField && { [spec.durationField]: null }),
        ...(spec.allDayField && { [spec.allDayField]: false }),
      },
      effectiveZone(labels.timeZone.value),
    ),
  );
}
defineExpose({ schedule, unschedule });
</script>
<template>
  <section>
    <button
      type="button"
      class="flex w-full items-center gap-1 px-1 py-1 text-left text-xs font-medium"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <AppIcon :name="expanded ? 'chevron-down' : 'chevron-right'" :size="14" />{{
        labels.entity(source.metadata.key, true)
      }}<span class="ml-auto text-muted">{{ total }}</span>
    </button>
    <div v-show="expanded" ref="container">
      <ErrorState v-if="page.error.value" :error="page.error.value" @retry="page.refetch()" />
      <button
        v-for="row in rows"
        :key="row.id"
        type="button"
        class="my-px block h-6 w-full truncate rounded px-1.5 text-left text-sm"
        :class="{ 'cursor-grab': editable }"
        :style="{
          background: 'color-mix(in srgb,' + (row.color ?? 'var(--brand)') + ' 16%,var(--surface))',
        }"
        :disabled="pending.has(row.id)"
        :data-crm-calendar-record="row.id"
        :data-color="row.color"
        @click="!suppressClick && emit('open', source.metadata.key, row.id)"
      >
        {{ row.title }}
      </button>
      <button
        v-if="page.hasNextPage.value"
        type="button"
        class="text-sm"
        :disabled="page.isFetchingNextPage.value"
        @click="page.fetchNextPage()"
      >
        {{ uiText('presentationShowMore') }}
      </button>
    </div>
  </section>
</template>
