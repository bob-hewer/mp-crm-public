<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { useLiveColorRecords } from '@core/filters/live-condition';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import {
  computed,
  defineAsyncComponent,
  ref,
  shallowRef,
  useSlots,
  useTemplateRef,
  onScopeDispose,
  nextTick,
  watch,
  provide,
} from 'vue';
import { ScrollAreaRoot, ScrollAreaScrollbar, ScrollAreaThumb, ScrollAreaViewport } from 'reka-ui';
import { viewActivity } from '@core/runtime/view-activity';
import QuietButton from '@core/ui/QuietButton.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import AppIcon from '@core/ui/AppIcon.vue';
import RecordFieldShell from '@core/ui/RecordFieldShell.vue';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { RecordEnvelope } from '../contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import { tableColumnWidths, layoutFields } from '@core/layouts/contracts';
import { recordTitle } from '../record-title';
import ImageValue from '@core/fields/views/ImageValue.vue';
import RecordDraftScope from '@core/forms/RecordDraftScope.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import { useLabels } from '@core/i18n/use-labels';
import TableRecordField from './TableRecordField.vue';
import RecordActionMenu from './RecordActionMenu.vue';
import RelationField from '@core/relations/views/RelationField.vue';
import { provideRelationPreviews } from '@core/relations/use-relation-previews';
import type { RelatedDisplayField } from '@core/relations/related-display-fields';
import RelatedDisplayValue from '@core/relations/views/RelatedDisplayValue.vue';
import {
  automaticColumnWidth,
  resolveTableColumnWidths,
  useTableColumns,
} from '../use-table-columns';
import { useVirtualContent } from '@core/ui/use-virtual-content';
import {
  recordTableColumns,
  recordTableOrder,
  recordTableWidths,
  scheduleColumn,
} from '../record-schedule';
const uiText = useUiText();
const TaskCardSchedule = defineAsyncComponent(() => import('./TaskCardSchedule.vue'));
const props = withDefaults(
  defineProps<{
    metadata: ObjectDescriptor;
    active?: boolean;
    records: readonly RecordEnvelope[];
    layout: LayoutDocument;
    sortField?: string;
    sortDirection?: 'asc' | 'desc';
    sortable?: boolean;
    columnKeys?: readonly string[];
    relatedFields?: readonly RelatedDisplayField[];
    relatedRecords?: ReadonlyMap<string, ReadonlyMap<string, RecordEnvelope>>;
    columnLabels?: Readonly<Record<string, string>>;
    selected?: ReadonlySet<string>;
    flush?: boolean;
    rowHeight?: 'small' | 'medium' | 'large';
    columnOrder?: readonly string[];
    widths?: Readonly<Record<string, number>>;
    resizeEnabled?: boolean;
    pending?: boolean;
    error?: unknown;
  }>(),
  { sortable: true, rowHeight: 'small', active: true, resizeEnabled: true },
);
provide(viewActivity, () => props.active);
const emit = defineEmits<{
  open: [id: string];
  removed: [record: RecordEnvelope];
  sort: [field: string];
  'toggle-record': [record: RecordEnvelope];
  'select-page': [selected: boolean];
  reorder: [keys: string[]];
  resize: [key: string, width: number];
  retry: [];
}>();
const labels = useLabels();
const mobile = useMobileLayout();
const displayedRecords = useLiveColorRecords(() => props.records);
const recordIds = computed<readonly string[]>((previous) => {
  const ids = props.records.map((record) => record.id);
  return previous?.length === ids.length && ids.every((id, index) => id === previous[index])
    ? previous
    : ids;
});
const imageField = computed(() => props.metadata.fields.find((field) => field.type === 'image'));
const titleKey = computed(() => props.metadata.titleField ?? '__record');
const scheduleKey = computed(() => scheduleColumn(props.metadata));
const relatedByKey = computed(
  () => new Map(props.relatedFields?.map((field) => [field.key, field])),
);
const selectedRelated = computed(() =>
  (props.relatedFields ?? []).filter((item) => props.columnKeys?.includes(item.key)),
);
const availableKeys = computed(() => [
  titleKey.value,
  ...recordTableColumns(props.metadata, props.columnKeys ?? layoutFields(props.layout)).filter(
    (key) => key !== titleKey.value,
  ),
  ...selectedRelated.value.map((field) => field.key),
]);
function columnLabel(key: string) {
  return (
    props.columnLabels?.[key] ??
    relatedByKey.value.get(key)?.label ??
    (key === '__record'
      ? labels.t('record')
      : key === scheduleKey.value
        ? labels.t('recordSchedule')
        : labels.field(props.metadata.key, key))
  );
}
const orderedKeys = computed(() =>
  [
    ...(
      props.columnOrder ??
      (layoutFields(props.layout).includes(titleKey.value) ? layoutFields(props.layout) : [])
    ).flatMap((key) =>
      relatedByKey.value.has(key) ? [key] : recordTableOrder(props.metadata, [key]),
    ),
    ...availableKeys.value,
  ].filter((key, index, keys) => keys.indexOf(key) === index && availableKeys.value.includes(key)),
);
const drag = useTableColumns(
  orderedKeys,
  (keys) => emit('reorder', keys),
  () => props.resizeEnabled,
);
const columns = computed<
  Array<{
    key: string;
    field: ObjectDescriptor['fields'][number] | undefined;
    related?: RelatedDisplayField;
  }>
>((previous) => {
  const next = drag.order.value.map((key) => ({
    key,
    field: props.metadata.fields.find((field) => field.key === key),
    related: relatedByKey.value.get(key),
  }));
  // Parents may supply a new column-key array while opening a panel. Keep row
  // dependencies stable unless the actual order or field descriptors changed.
  return previous?.length === next.length &&
    next.every(
      (column, index) =>
        column.key === previous[index]?.key &&
        column.field === previous[index]?.field &&
        column.related === previous[index]?.related,
    )
    ? previous
    : next;
});
provideRelationPreviews(
  () => props.metadata,
  () => props.records,
  () => availableKeys.value,
  () => props.active,
  { pending: () => Boolean(props.pending), error: () => props.error, retry: () => emit('retry') },
);
const pageSelected = computed(
  () =>
    Boolean(props.records.length) &&
    props.records.every((record) => props.selected?.has(record.id)),
);
const resizing = ref<{ key: string; width: number }>();
let stopResize: (() => void) | undefined;
function minimumWidth(key: string) {
  const field = props.metadata.fields.find((item) => item.key === key);
  return field &&
    [
      'relation',
      'relation_many',
      'string_array',
      'multi_url',
      'multi_email',
      'multi_phone',
      'multi_enum',
      'attachments',
    ].includes(field.resultType)
    ? 220
    : 80;
}
const layoutWidths = computed(() =>
  recordTableWidths(props.metadata, tableColumnWidths(props.layout)),
);
const savedWidths = computed(() => recordTableWidths(props.metadata, props.widths ?? {}));
const viewportWidth = ref(0);
const viewportHeight = ref(0);
const stickyHeaderHeight = ref(0);
const utilityWidth = computed(() => (props.selected ? 60 : 28));

const configuredWidths = computed(() => {
  const result: Record<string, number> = {};
  for (const { key } of columns.value) {
    const value =
      drag.widths.value?.[key] ??
      (resizing.value?.key === key
        ? resizing.value.width
        : (savedWidths.value[key] ?? layoutWidths.value[key]));
    if (value !== undefined) result[key] = Math.max(minimumWidth(key), value);
  }
  return result;
});

const resolvedWidths = computed(() =>
  resolveTableColumnWidths(
    columns.value.map((column) => column.key),
    configuredWidths.value,
    viewportWidth.value,
    utilityWidth.value,
  ),
);

function width(key: string) {
  return resolvedWidths.value[key] ?? automaticColumnWidth;
}
function columnStyle(key: string, cell = false) {
  const size = `${width(key)}px`;
  const sizing = { width: size, minWidth: size, maxWidth: size };
  return cell && drag.dragging.value === key
    ? { ...sizing, transform: `translateX(${drag.offset.value}px)` }
    : sizing;
}
const cellStyles = computed(() =>
  Object.fromEntries(columns.value.map((column) => [column.key, columnStyle(column.key, true)])),
);
const tableWidth = computed(
  () =>
    `${utilityWidth.value + columns.value.reduce((sum, column) => sum + width(column.key), 0)}px`,
);
const viewport = useTemplateRef<InstanceType<typeof ScrollAreaViewport>>('viewport');
const scroll = computed(() => viewport.value?.viewportElement);
const grid = ref<HTMLTableElement>();
const slots = useSlots();
const mountedColumns = shallowRef<ReadonlySet<string>>(new Set());
const retainedFields = shallowRef(new Map<string, ReadonlySet<string>>());
const focusedCell = shallowRef<{ row: string; column?: string }>();
watch(recordIds, (records) => {
  const ids = new Set(records);
  if ([...retainedFields.value.keys()].some((id) => !ids.has(id)))
    retainedFields.value = new Map([...retainedFields.value].filter(([id]) => ids.has(id)));
  if (focusedCell.value && !ids.has(focusedCell.value.row)) focusedCell.value = undefined;
});
function retainFields(row: string, keys: string[]) {
  const next = new Map(retainedFields.value);
  if (keys.length) next.set(row, new Set(keys));
  else next.delete(row);
  retainedFields.value = next;
}
function focusRow(event: FocusEvent, row: string) {
  const target = event.target;
  const column =
    target instanceof HTMLElement
      ? target.closest<HTMLElement>('[data-column-key]')?.dataset['columnKey']
      : undefined;
  focusedCell.value = { row, column };
  virtual.pin(row);
}
const contentColumns = computed(() =>
  columns.value.map((column) => ({
    ...column,
    mounted: mountedColumns.value.has(column.key) || Boolean(slots[`cell-${column.key}`]),
  })),
);
// Only active/drafted cells outlive the viewport, not every visited column.
function revealColumns(keys: readonly string[]) {
  if (keys.every((key) => mountedColumns.value.has(key))) return;
  mountedColumns.value = new Set([...mountedColumns.value, ...keys]);
}
let measuredScrollLeft: number | undefined;
function measureColumns() {
  const element = scroll.value;
  if (!element || !grid.value) return;
  if (!element.clientWidth) return;
  const headings = [...grid.value.querySelectorAll<HTMLElement>('thead [data-column-key]')];
  const left = element.scrollLeft;
  measuredScrollLeft = left;
  const right = left + element.clientWidth;
  const visible = headings
    .map((heading, index) =>
      heading.offsetLeft + heading.offsetWidth >= left && heading.offsetLeft <= right ? index : -1,
    )
    .filter((index) => index >= 0);
  if (!visible.length) return;
  const keys = headings
    .slice(Math.max(0, visible[0]! - 1), visible.at(-1)! + 2)
    .map((heading) => heading.dataset['columnKey']!);
  if (
    keys.length !== mountedColumns.value.size ||
    keys.some((key) => !mountedColumns.value.has(key))
  )
    mountedColumns.value = new Set(keys);
}
const reverseTab = ref(false);
async function focusDeferredColumn(event: FocusEvent, key: string) {
  const cell = (event.target as HTMLElement).closest('td');
  revealColumns([key]);
  await nextTick();
  const controls = cell?.querySelectorAll<HTMLElement>(
    'input:not([disabled]),textarea:not([disabled]),button:not([disabled]),a[href],[tabindex="0"]',
  );
  const control = reverseTab.value ? controls?.[controls.length - 1] : controls?.[0];
  control?.focus();
}
const virtual = useVirtualContent(scroll, () => recordIds.value, {
  estimate: () => (props.rowHeight === 'large' ? 100 : props.rowHeight === 'medium' ? 52 : 36),
  scrollMargin: () => stickyHeaderHeight.value || 36,
});
const virtualRows = computed(() =>
  displayedRecords.value.map((record, index) => ({
    record,
    index,
    visible: virtual.visible.value.has(record.id) || retainedFields.value.has(record.id),
    height: virtual.height(record.id),
  })),
);
const scrollbarOrientations = ['horizontal', 'vertical'] as const;
type ScrollbarOrientation = (typeof scrollbarOrientations)[number];
const scrollingAxis = ref<ScrollbarOrientation | 'both'>();
let previousScrollLeft = 0;
let previousScrollTop = 0;
let scrollTimer: ReturnType<typeof setTimeout> | undefined;

function onTableScroll(event: Event) {
  const element = event.currentTarget as HTMLElement;
  const { scrollLeft, scrollTop } = element;
  const horizontal = scrollLeft !== previousScrollLeft;
  const vertical = scrollTop !== previousScrollTop;
  if (horizontal || vertical) {
    previousScrollLeft = scrollLeft;
    previousScrollTop = scrollTop;
    scrollingAxis.value = horizontal ? (vertical ? 'both' : 'horizontal') : 'vertical';
    clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      scrollingAxis.value = undefined;
    }, 700);
  }
  if (scrollLeft !== measuredScrollLeft) measureColumns();
}

const scrollbarDrag = shallowRef<{
  target: HTMLElement;
  pointerId: number;
  orientation: ScrollbarOrientation;
}>();
function startScrollbarDrag(event: PointerEvent, orientation: ScrollbarOrientation) {
  if (event.button !== 0 || !(event.target instanceof HTMLElement)) return;
  if (!event.isPrimary || scrollbarDrag.value) {
    event.stopPropagation();
    return;
  }
  scrollbarDrag.value = { target: event.target, pointerId: event.pointerId, orientation };
}
function guardScrollbarPointer(event: PointerEvent) {
  const ownsDrag = scrollbarDrag.value?.pointerId === event.pointerId;
  if (!ownsDrag) event.stopPropagation();
  return ownsDrag;
}
function finishScrollbarDrag(event?: PointerEvent) {
  if (event && !guardScrollbarPointer(event)) return;
  const drag = scrollbarDrag.value;
  if (!drag) return;
  if (event?.type === 'pointerup') {
    scrollbarDrag.value = undefined;
    return;
  }
  // Reka 2.11.0 restores selection and scroll behavior only on pointerup.
  // Keep the owner until that event passes the capture guard and reaches Reka.
  drag.target.dispatchEvent(
    new PointerEvent('pointerup', { bubbles: true, pointerId: drag.pointerId }),
  );
}

function measureViewport() {
  if (!scroll.value) return;
  viewportWidth.value = scroll.value.clientWidth;
  viewportHeight.value = scroll.value.clientHeight;
  stickyHeaderHeight.value = grid.value?.tHead?.getBoundingClientRect().height ?? 0;
  measureColumns();
}
watch(
  [scroll, grid],
  ([element, table], _, onCleanup) => {
    if (!element || !table) return;
    const observer = new ResizeObserver(measureViewport);
    observer.observe(element);
    observer.observe(table);
    if (table.tHead) observer.observe(table.tHead);
    previousScrollLeft = element.scrollLeft;
    previousScrollTop = element.scrollTop;
    measureViewport();
    onCleanup(() => {
      observer.disconnect();
      clearTimeout(scrollTimer);
      scrollingAxis.value = undefined;
    });
  },
  { flush: 'post' },
);
watch([resolvedWidths, columns, () => props.active], measureViewport, { flush: 'post' });
function resizeMinimum(key: string) {
  if (key !== columns.value.at(-1)?.key) return minimumWidth(key);
  const preceding = columns.value.slice(0, -1).reduce((sum, column) => sum + width(column.key), 0);
  return Math.max(minimumWidth(key), viewportWidth.value - utilityWidth.value - preceding);
}
function resize(event: PointerEvent, key: string) {
  if (event.button !== 0 || !(event.currentTarget instanceof HTMLElement)) return;
  event.preventDefault();
  event.stopPropagation();
  stopResize?.();
  const initial = event.currentTarget.closest('th')?.getBoundingClientRect().width ?? 220;
  const first = event.clientX;
  const minimum = resizeMinimum(key);
  const handle = event.currentTarget;
  const viewport = key === columns.value.at(-1)?.key ? scroll.value : undefined;
  const initialScroll = viewport?.scrollLeft ?? 0;
  let pointerX = first;
  let extra = 0;
  let frame = 0;
  let lastTime = 0;
  let active = true;
  const update = () => {
    const width = Math.min(1600, Math.max(minimum, Math.round(initial + pointerX - first + extra)));
    resizing.value = { key, width };
    return width;
  };
  const advance = (time: number) => {
    frame = 0;
    if (!viewport) return;
    const distance = pointerX - (viewport.getBoundingClientRect().right - 6);
    if (distance < 0) return;
    const speed = Math.min(290, 145 + distance * 3);
    const remaining = Math.max(0, 1600 - initial - (pointerX - first) - extra);
    extra += Math.min(remaining, (speed * Math.min(40, time - lastTime)) / 1000);
    lastTime = time;
    const width = update();
    void nextTick(() => {
      if (active) viewport.scrollLeft = initialScroll + extra;
    });
    if (width < 1600) frame = requestAnimationFrame(advance);
  };
  const move = (next: PointerEvent) => {
    if (next.pointerId !== event.pointerId) return;
    const movingRight = next.clientX > pointerX;
    const movingLeft = next.clientX < pointerX;
    pointerX = next.clientX;
    const width = update();
    if (movingLeft && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
    if (
      viewport &&
      movingRight &&
      !frame &&
      width < 1600 &&
      pointerX >= viewport.getBoundingClientRect().right - 6
    ) {
      lastTime = performance.now();
      frame = requestAnimationFrame(advance);
    }
  };
  const finish = (end: PointerEvent) => {
    if (end.pointerId !== event.pointerId) return;
    if (resizing.value && end.type === 'pointerup') emit('resize', key, resizing.value.width);
    stopResize?.();
  };
  if (event.isTrusted) handle.setPointerCapture?.(event.pointerId);
  handle.addEventListener('lostpointercapture', finish);
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
  stopResize = () => {
    active = false;
    cancelAnimationFrame(frame);
    resizing.value = undefined;
    handle.removeEventListener('lostpointercapture', finish);
    if (handle.hasPointerCapture?.(event.pointerId)) handle.releasePointerCapture(event.pointerId);
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    stopResize = undefined;
  };
}
function resizeByKeyboard(event: KeyboardEvent, key: string, change: number) {
  event.stopPropagation();
  const resized = Math.min(1600, Math.max(resizeMinimum(key), Math.round(width(key) + change)));
  emit('resize', key, resized);
}
onScopeDispose(() => {
  stopResize?.();
});
</script>
<template>
  <div
    v-if="mobile"
    class="record-mobile-list"
    role="list"
    :aria-label="uiText('recordsRecordCards')"
  >
    <div v-if="!displayedRecords.length" class="record-mobile-list__empty">
      <div
        v-if="pending"
        role="status"
        class="flex items-center justify-center gap-2 py-6 text-muted"
      >
        <AppIcon name="loader-2" class="size-4 animate-spin" />
        {{ uiText('recordsPreparingRecords') }}
      </div>
      <EmptyState v-else />
    </div>
    <RecordDraftScope
      v-for="record in displayedRecords"
      :key="`${metadata.key}:${record.id}`"
      :metadata="metadata"
      :record="record"
      recover
    >
      <article
        class="record-mobile-item"
        role="listitem"
        :style="
          record.presentationColor
            ? {
                backgroundColor: `color-mix(in srgb, ${record.presentationColor} 12%, var(--surface))`,
              }
            : undefined
        "
      >
        <div class="record-mobile-item__header">
          <UCheckbox
            v-if="selected"
            :model-value="selected.has(record.id)"
            :aria-label="labels.t('selectRecord')"
            @update:model-value="emit('toggle-record', record)"
          />
          <button type="button" class="record-mobile-item__title" @click="emit('open', record.id)">
            <ImageValue
              v-if="imageField"
              :value="record.values[imageField.key]"
              :object-key="metadata.key"
              :title="recordTitle(record, metadata.titleField)"
            />
            <span>{{ recordTitle(record, metadata.titleField) }}</span>
          </button>
          <div class="record-mobile-item__actions">
            <slot name="actions" :record="record">
              <RecordActionMenu
                :metadata="metadata"
                :record="record"
                @removed="emit('removed', record)"
              />
            </slot>
          </div>
        </div>
        <dl class="record-mobile-item__fields">
          <div
            v-for="column in columns.filter((item) => item.key !== titleKey)"
            :key="column.key"
            class="record-mobile-item__field"
          >
            <dt class="record-mobile-item__label">{{ columnLabel(column.key) }}</dt>
            <dd class="record-mobile-item__value">
              <slot
                v-if="$slots[`cell-${column.key}`]"
                :name="`cell-${column.key}`"
                :record="record"
                :field="column.field"
              />
              <RelatedDisplayValue
                v-else-if="column.related"
                :option="column.related"
                :record="relatedRecords?.get(column.related.relation.field)?.get(record.id)"
              />
              <TaskCardSchedule
                v-else-if="column.key === scheduleKey"
                :record="record"
                :metadata="metadata"
                :disabled="!!record.deletedAt"
                table
              />
              <RelationField
                v-else-if="
                  column.field && ['relation', 'relation_many'].includes(column.field.type)
                "
                :record="record"
                :metadata="metadata"
                :field-key="column.key"
                :preview-limit="rowHeight === 'large' ? 4 : rowHeight === 'medium' ? 2 : 1"
                compact
              />
              <TableRecordField
                v-else-if="column.field"
                :field="column.field"
                :metadata="metadata"
                :record="record"
                :preview-limit="rowHeight === 'large' ? 4 : rowHeight === 'medium' ? 2 : 1"
              />
            </dd>
          </div>
        </dl>
      </article>
    </RecordDraftScope>
  </div>
  <ScrollAreaRoot
    v-else
    type="auto"
    class="data-surface record-table"
    :class="{
      'data-surface--flush': flush,
      'record-table--dragging': drag.dragging.value,
    }"
    :data-row-height="rowHeight"
  >
    <ScrollAreaViewport
      ref="viewport"
      class="record-table-content table-scroll"
      role="region"
      :aria-label="uiText('recordsRecordsTable')"
      @scroll.passive="onTableScroll"
      @keydown.capture="if ($event.key === 'Tab') reverseTab = $event.shiftKey;"
    >
      <!-- The sticky anchor keeps the tracks in the native scroll chain without using layout space.
        Stop Reka's document wheel handler so the browser uses the original deltas.
        Prevent the track press from moving focus away from an editor. -->
      <div
        class="record-table-scrollbar-anchor"
        aria-hidden="true"
        @vue:before-unmount="finishScrollbarDrag()"
      >
        <div
          class="record-table-scrollbar-overlay"
          :data-scrolling-axis="scrollingAxis"
          :style="{
            top: stickyHeaderHeight + 'px',
            width: viewportWidth + 'px',
            height: Math.max(0, viewportHeight - stickyHeaderHeight) + 'px',
          }"
        >
          <ScrollAreaScrollbar
            v-for="orientation in scrollbarOrientations"
            :key="orientation"
            :orientation="orientation"
            :force-mount="scrollbarDrag?.orientation === orientation"
            class="record-table-scrollbar"
            :class="{
              'record-table-scrollbar--active':
                scrollingAxis === orientation ||
                scrollingAxis === 'both' ||
                scrollbarDrag?.orientation === orientation,
            }"
            @pointerdown.capture="startScrollbarDrag($event, orientation)"
            @pointermove.capture="guardScrollbarPointer"
            @pointerup.capture="finishScrollbarDrag"
            @pointercancel.capture="finishScrollbarDrag"
            @lostpointercapture.capture="finishScrollbarDrag"
            @wheel.passive.stop
            @mousedown.prevent
          >
            <ScrollAreaThumb class="record-table-scrollbar-thumb" />
          </ScrollAreaScrollbar>
        </div>
      </div>
      <table ref="grid" class="record-table-grid" :style="{ width: tableWidth }">
        <colgroup>
          <col v-if="selected" style="width: 32px" />
          <col style="width: 28px" />
          <col
            v-for="column in columns"
            :key="column.key"
            :style="columnStyle(column.key)"
            :class="{ 'table-column-placeholder': drag.dragging.value === column.key }"
          />
        </colgroup>
        <thead>
          <tr>
            <th v-if="selected" class="record-table-selection">
              <UCheckbox
                :model-value="pageSelected"
                :aria-label="labels.t('selectPage')"
                @update:model-value="emit('select-page', $event === true)"
              />
            </th>
            <th :aria-label="uiText('recordsRecordActions')" class="record-table-actions" />
            <th
              v-for="column in columns"
              :key="column.key"
              :data-column-key="column.key"
              :style="columnStyle(column.key, true)"
              :class="{
                'table-column-dragging': drag.dragging.value === column.key,
                'record-table-first-column': column.key === columns[0]?.key,
                'record-table-last-column': column.key === columns.at(-1)?.key,
              }"
              :ref="(element) => drag.bindPointer(column.key, element)"
              @keydown="resizeEnabled && drag.keyboard($event, column.key)"
              tabindex="0"
              :aria-sort="
                sortField === column.key
                  ? sortDirection === 'desc'
                    ? 'descending'
                    : 'ascending'
                  : undefined
              "
            >
              <button
                v-if="sortable !== false && column.field?.sortable"
                type="button"
                class="table-column-heading"
                @click="drag.canSort() && emit('sort', column.key)"
              >
                <span>{{ columnLabel(column.key) }}</span>
                <span
                  class="table-sort-icon"
                  :class="{ 'table-sort-icon--active': sortField === column.key }"
                  aria-hidden="true"
                >
                  <AppIcon
                    :name="
                      sortField === column.key && sortDirection === 'desc'
                        ? 'arrow-down'
                        : 'arrow-up'
                    "
                    :size="14"
                  />
                </span>
              </button>
              <span v-else>{{ columnLabel(column.key) }}</span>
              <button
                v-if="resizeEnabled"
                type="button"
                class="table-column-resize"
                :aria-label="uiText('recordsWidthValue1', columnLabel(column.key))"
                @pointerdown="resize($event, column.key)"
                @keydown.right.prevent="resizeByKeyboard($event, column.key, 10)"
                @keydown.left.prevent="resizeByKeyboard($event, column.key, -10)"
              />
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-if="!records.length">
            <td :colspan="columns.length + (selected ? 2 : 1)">
              <div
                v-if="pending"
                role="status"
                class="flex min-h-24 items-center justify-center gap-2 text-muted"
              >
                <AppIcon name="loader-2" class="size-4 animate-spin" />
                {{ uiText('recordsPreparingRecords') }}
              </div>
              <EmptyState v-else />
            </td>
          </tr>
          <!-- Only parent-owned row inputs belong in this memo. Field editors
               retain their own reactive effects; arbitrary slots bypass it. -->
          <component
            v-for="{ record, index, visible, height } in virtualRows"
            :key="`${metadata.key}:${record.id}`"
            :is="visible ? RecordDraftScope : 'tr'"
            @retained="retainFields(record.id, $event)"
            v-bind="
              visible
                ? { metadata, record, recover: true }
                : { 'aria-hidden': true, class: 'record-table-placeholder' }
            "
            v-memo="[
              visible,
              visible ? undefined : height,
              record,
              index,
              metadata,
              columns,
              contentColumns,
              relatedRecords,
              retainedFields.get(record.id),
              focusedCell?.row === record.id ? focusedCell.column : undefined,
              cellStyles,
              titleKey,
              imageField,
              Boolean(selected),
              selected?.has(record.id),
              rowHeight,
              drag.dragging.value,
              labels.t('selectRecord'),
              Object.keys($slots).length ? {} : undefined,
            ]"
          >
            <tr
              v-if="visible"
              :ref="virtual.measure"
              :data-virtual-index="index"
              :data-virtual-item="record.id"
              @focusin="focusRow($event, record.id)"
              :style="
                record.presentationColor
                  ? {
                      backgroundColor: `color-mix(in srgb, ${record.presentationColor} 12%, var(--surface))`,
                    }
                  : undefined
              "
            >
              <td v-if="selected" class="record-table-selection">
                <UCheckbox
                  :model-value="selected.has(record.id)"
                  :aria-label="labels.t('selectRecord')"
                  @update:model-value="emit('toggle-record', record)"
                />
              </td>
              <td class="record-table-actions">
                <span class="record-table-actions__content">
                  <slot name="actions" :record="record"
                    ><RecordActionMenu
                      :metadata="metadata"
                      :record="record"
                      @removed="emit('removed', record)"
                  /></slot>
                </span>
              </td>
              <td
                v-for="column in contentColumns"
                :key="column.key"
                :data-column-key="column.key"
                :style="cellStyles[column.key]"
                :class="{
                  'record-table-first-column': column.key === columns[0]?.key,
                  'record-table-last-column': column.key === columns.at(-1)?.key,
                  'table-column-dragging': drag.dragging.value === column.key,
                }"
              >
                <div class="record-table-cell">
                  <button
                    v-if="
                      !column.mounted &&
                      !retainedFields.get(record.id)?.has(column.key) &&
                      !(focusedCell?.row === record.id && focusedCell.column === column.key)
                    "
                    type="button"
                    class="sr-only"
                    :aria-label="columnLabel(column.key)"
                    @focus="focusDeferredColumn($event, column.key)"
                  />
                  <RecordFieldShell
                    v-else-if="column.key === titleKey"
                    compact
                    :address="
                      metadata.titleField
                        ? {
                            objectKey: metadata.key,
                            recordId: record.id,
                            fieldKey: metadata.titleField,
                          }
                        : undefined
                    "
                    :data-field-key="metadata.titleField ?? undefined"
                    ><QuietButton
                      variant="link"
                      color="primary"
                      class="record-table-link p-0 text-sm font-semibold text-left"
                      @click="emit('open', record.id)"
                      ><ImageValue
                        v-if="imageField"
                        :value="record.values[imageField.key]"
                        :object-key="metadata.key"
                        :title="recordTitle(record, metadata.titleField)"
                      />
                      <span class="table-title-preview">{{
                        recordTitle(record, metadata.titleField)
                      }}</span></QuietButton
                    ></RecordFieldShell
                  >
                  <div v-else-if="$slots[`cell-${column.key}`]" class="record-table-cell__slot">
                    <slot :name="`cell-${column.key}`" :record="record" :field="column.field" />
                  </div>
                  <div v-else-if="column.related" class="record-table-projection">
                    <RelatedDisplayValue
                      :option="column.related"
                      :record="relatedRecords?.get(column.related.relation.field)?.get(record.id)"
                    />
                  </div>
                  <TaskCardSchedule
                    v-else-if="column.key === scheduleKey"
                    :record="record"
                    :metadata="metadata"
                    :disabled="!!record.deletedAt"
                    table
                  />
                  <template v-else-if="column.field">
                    <RelationField
                      v-if="['relation', 'relation_many'].includes(column.field.type)"
                      :record="record"
                      :metadata="metadata"
                      :field-key="column.key"
                      :preview-limit="rowHeight === 'small' ? 1 : rowHeight === 'large' ? 4 : 2"
                      compact
                      lazy
                    />
                    <TableRecordField
                      v-else
                      :field="column.field"
                      :metadata="metadata"
                      :record="record"
                      :preview-limit="rowHeight === 'small' ? 1 : rowHeight === 'large' ? 4 : 2"
                    />
                  </template>
                </div>
              </td>
            </tr>
            <td
              v-else
              :colspan="columns.length + (selected ? 2 : 1)"
              :style="{ height: `${height}px` }"
            />
          </component>
        </tbody>
      </table>
    </ScrollAreaViewport>
  </ScrollAreaRoot>
</template>
<style scoped>
.record-table {
  border-radius: var(--radius-md);
  min-width: 0;
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}
.record-table-content {
  min-height: 0;
  flex: 1;
}
.record-table-scrollbar-anchor {
  position: sticky;
  top: 0;
  left: 0;
  /* Paint above the cell dividers. Start below the header so its edge stays resizable. */
  z-index: 6;
  width: 0;
  height: 0;
}
.record-table-scrollbar-overlay {
  position: absolute;
  pointer-events: none;
}
.record-table-scrollbar {
  pointer-events: auto;
  opacity: 0;
  touch-action: none;
  user-select: none;
  transition: opacity 120ms ease;
}
.record-table-scrollbar[data-state='hidden'] {
  visibility: hidden;
}
.record-table-scrollbar--active,
.record-table-scrollbar-overlay:not([data-scrolling-axis])
  .record-table-scrollbar:is(:hover, :active) {
  opacity: 1;
}
/* While another axis moves, hide the other thumb without an overlapping fade. */
.record-table-scrollbar-overlay[data-scrolling-axis]
  .record-table-scrollbar:not(.record-table-scrollbar--active) {
  transition-duration: 0s;
}
.record-table-scrollbar[data-orientation='horizontal'] {
  --reka-scroll-area-thumb-height: 100%;
  height: 8px;
}
.record-table-scrollbar[data-orientation='vertical'] {
  --reka-scroll-area-thumb-width: 100%;
  width: 8px;
}
.record-table-scrollbar-thumb {
  border-radius: 6px;
  background: #9b9b9b;
}
.table-column-placeholder {
  background: color-mix(in srgb, var(--brand) 6%, var(--surface));
}
.record-table--dragging th:not(.table-column-dragging) {
  background: var(--surface-muted);
}
.table-column-dragging {
  position: relative;
  z-index: 3;
  background: var(--surface);
  box-shadow:
    -1px 0 0 var(--line),
    1px 0 0 var(--line);
  pointer-events: none;
  cursor: grabbing;
}
th.table-column-dragging {
  background: var(--surface-muted);
}
.table-column-resize {
  cursor: col-resize;
  inset-block: 0;
  right: -5px;
  width: 10px;
  background: transparent;
}
.table-column-resize::after {
  content: '';
  position: absolute;
  inset-block: 8px;
  left: 4px;
  width: 1px;
  border-radius: 1px;
  background: var(--line);
  transition: background 140ms ease;
}
.table-column-resize:is(:hover, :focus-visible) {
  background: transparent;
}
.table-column-resize:is(:hover, :focus-visible)::after {
  background: var(--muted-strong);
}
.record-table-actions {
  width: 28px;
  min-width: 28px;
  max-width: 28px;
  padding-inline: 0;
  text-align: center;
}
.record-table-selection {
  width: 32px;
  min-width: 32px;
  max-width: 32px;
  padding-inline: 12px 4px;
}
.record-table-first-column {
  text-align: left;
}
th.record-table-first-column {
  padding-left: 4px;
}
th.record-table-last-column {
  padding-right: 4px;
}
th.record-table-last-column .table-column-resize {
  right: 0;
}
.record-table-first-column :deep(.record-table-link) {
  justify-content: flex-start;
}
.record-table-actions__content {
  display: inline-flex;
  opacity: 0;
  pointer-events: none;
}
tr:hover .record-table-actions__content,
.record-table-actions:has([aria-expanded='true']) .record-table-actions__content {
  opacity: 1;
  pointer-events: auto;
}

.record-mobile-list {
  width: 100%;
  min-width: 0;
  max-width: 100%;
  display: grid;
  align-content: start;
  gap: 8px;
  padding: 4px 0 16px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior-y: contain;
  box-sizing: border-box;
}
.record-mobile-item {
  min-width: 0;
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--line);
  border-radius: var(--radius-md);
  background: var(--surface);
}
.record-mobile-item__header {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  min-width: 0;
}
.record-mobile-item__title {
  flex: 1 1 auto;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 8px;
  overflow-wrap: anywhere;
  color: var(--ui-primary);
  font-size: 16px;
  line-height: 23px;
  font-weight: 700;
  text-align: left;
}
.record-mobile-item__title:focus-visible {
  outline: 2px solid var(--ui-primary);
  outline-offset: -2px;
}
.record-mobile-item__actions {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
}
.record-mobile-item__fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  min-width: 0;
  gap: 8px;
  margin-top: 8px;
}
.record-mobile-item__field {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 2px;
  min-width: 0;
}
.record-mobile-item__label {
  color: var(--muted);
  font-size: 11px;
  font-weight: 500;
  overflow-wrap: anywhere;
}
.record-mobile-item__value {
  margin: 0;
  min-width: 0;
  max-width: 100%;
  overflow-wrap: anywhere;
  font-size: 13px;
}
.record-mobile-item__value :deep(.record-field-shell),
.record-mobile-item__value :deep(.record-control),
.record-mobile-item__value :deep(.record-value) {
  min-width: 0;
  max-width: 100%;
}
</style>
