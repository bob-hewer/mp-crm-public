<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { systemOptionLabel } from '@core/i18n/option-labels';
import { dynamicRefreshInterval } from '@core/filters/live-condition';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { mobileKanbanTarget } from './mobile-kanban-gesture';
import { blocksCachedData } from '@core/http/errors';
import {
  computed,
  inject,
  nextTick,
  onMounted,
  onBeforeUnmount,
  reactive,
  ref,
  shallowRef,
  watch,
} from 'vue';
import { useQuery, useQueryClient } from '@tanstack/vue-query';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { LayoutDocument } from '@core/layouts/contracts';
import type { RecordEnvelope, Filter } from '@core/records/contracts';
import type { KanbanColumn as ColumnSummary, Placement } from '../contracts';
import KanbanSurface from './KanbanSurface.vue';
import { useSession } from '@core/auth/use-session';
import {
  layoutEditorPort,
  presentationsPort,
  recordViewSettingsPort,
  sessionPort,
} from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLayout } from '@core/records/use-record-queries';
import { invalidateRecords } from '@core/query/invalidation';
import { useNotifications } from '@core/ui/use-notifications';
import ColumnRuleMenu from '@core/pipelines/ColumnRuleMenu.vue';
import KanbanColumn from './KanbanColumn.vue';
import { useKanbanDrag } from './use-kanban-drag';
import { kanbanMoveQueue } from './move-queue';
import { boardQueryOptions, boardColumnsQueryOptions } from './board-query';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import { orderedKanbanOptions } from './column-options';
import { optimisticCardColor, queuedKanbanCount } from './optimistic-move';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useAvailableOptions } from '@core/fields/use-available-options';
import { configuredFieldDescriptor } from '@core/fields/configured-field';
import { cachedRecord } from '@core/records/record-cache';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    metadata: ObjectDescriptor;
    filters: Filter[];
    search?: string;
    active?: boolean;
    hiddenColumns?: readonly string[];
    cardFields?: string[];
    layoutOverride?: LayoutDocument;
    colors?: Record<string, string>;
    sort?: { field: string; direction: 'asc' | 'desc' };
    allowCreate?: boolean;
  }>(),
  { allowCreate: true },
);
const emit = defineEmits<{
  open: [id: string];
  create: [option: string];
  columns: [value: { key: string; label: string }[]];
}>();
const mobile = useMobileLayout();
const layoutEditor = inject(layoutEditorPort, undefined);
const settingsDialog = inject(recordViewSettingsPort, undefined);
const session = inject(sessionPort, undefined) ? useSession() : undefined;
const canConfigure = computed(
  () => !!settingsDialog && !!session?.administrativeAccess('settings', 'update'),
);
const edit = ref<'columns' | 'settings'>();
const columnMove = ref<{ source: string; target: string }>();
const columnPosition = ref<{ anchor: string; side: 'left' | 'right' }>();
let finishReorder: (() => void) | undefined;
function reorder(source: string, target: string) {
  return new Promise<void>((resolve) => {
    finishReorder = () => {
      if (layoutEditor?.hasChanges()) resolve();
      else void columns.refetch({ cancelRefetch: false }).finally(resolve);
    };
    columnMove.value = { source, target };
    edit.value = 'columns';
  });
}
function closeSettings() {
  finishReorder?.();
  finishReorder = undefined;
  columnMove.value = undefined;
  columnPosition.value = undefined;
  edit.value = undefined;
}
function insertColumn(anchor: string, side: 'left' | 'right') {
  columnPosition.value = { anchor, side };
  edit.value = 'columns';
}
const board = ref<HTMLElement>();
const skeletonScroll = ref<HTMLElement>();
const columnSurface = ref<{ surface?: HTMLElement }>();
const scroll = computed(() => columnSurface.value?.surface ?? skeletonScroll.value);
const horizontalScroll = ref<HTMLElement>();
const scrollWidth = ref(0);
const viewportWidth = ref(0);
const synchronizedScroll = new WeakMap<HTMLElement, number>();
const boardHeight = ref('calc(100dvh - 15rem)');
let resizeObserver: ResizeObserver | undefined;
let observedColumn: Element | undefined;
function observeColumnWidth() {
  if (!resizeObserver) return;
  const column = scroll.value?.firstElementChild ?? undefined;
  if (column === observedColumn) return;
  if (observedColumn) resizeObserver.unobserve(observedColumn);
  observedColumn = column;
  if (column) resizeObserver.observe(column);
}
function measureHorizontalScroll() {
  scrollWidth.value = scroll.value?.scrollWidth ?? 0;
  viewportWidth.value = scroll.value?.clientWidth ?? 0;
}
function syncHorizontalScroll(event: Event) {
  const source = event.currentTarget;
  if (!(source instanceof HTMLElement)) return;
  const synchronizedPosition = synchronizedScroll.get(source);
  synchronizedScroll.delete(source);
  if (synchronizedPosition === source.scrollLeft) return;
  const target = source === scroll.value ? horizontalScroll.value : scroll.value;
  if (target && target.scrollLeft !== source.scrollLeft) {
    target.scrollLeft = source.scrollLeft;
    synchronizedScroll.set(target, target.scrollLeft);
  }
}
function fitViewport() {
  const element = board.value;
  const parent = element?.parentElement;
  if (!element?.getClientRects().length || !parent) return;
  const parentBottom =
    parent.getBoundingClientRect().top +
    parent.clientTop +
    parent.clientHeight -
    parseFloat(getComputedStyle(parent).paddingBottom || '0');
  const top = element.getBoundingClientRect().top + parent.scrollTop;
  const gap = parseFloat(getComputedStyle(element).getPropertyValue('--records-view-gap') || '10');
  boardHeight.value = `${Math.max(0, Math.min(window.innerHeight, parentBottom) - top - gap)}px`;
}
onMounted(() => {
  fitViewport();
  resizeObserver = new ResizeObserver(() => {
    fitViewport();
    measureHorizontalScroll();
  });
  if (board.value?.parentElement) resizeObserver.observe(board.value.parentElement);
  if (scroll.value) resizeObserver.observe(scroll.value);
  observeColumnWidth();
  measureHorizontalScroll();
  window.addEventListener('resize', fitViewport);
});
watch(
  () => props.active,
  async () => {
    await nextTick();
    fitViewport();
  },
);
onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  window.removeEventListener('resize', fitViewport);
});
const api = requireInjection(presentationsPort);
const cache = useQueryClient();
const notices = useNotifications();
const layout = useLayout(
  () => props.metadata.key,
  'kanban',
  () => !props.layoutOverride,
);
const effectiveLayout = computed(() => {
  const source = props.layoutOverride ?? layout.data.value;
  return source && props.cardFields ? { ...source, fields: props.cardFields } : source;
});
const layoutError = computed(() => (props.layoutOverride ? undefined : layout.error.value));
const columns = useQuery(
  computed(() => ({
    ...boardQueryOptions(api, props.metadata.key, props.filters, props.search, props.sort, cache),
    refetchInterval: dynamicRefreshInterval(props.filters, props.metadata.fields),
  })),
);
const structure = useQuery(
  computed(() => ({
    ...boardColumnsQueryOptions(api, props.metadata.key, props.filters, props.search),
    enabled: false,
  })),
);
function localizeColumn(column: ColumnSummary): ColumnSummary {
  const spec = props.metadata.ui.recordViews.kanban;
  const label = column.labelKey
    ? uiText(column.labelKey)
    : spec.enabled && column.optionKey
      ? systemOptionLabel(props.metadata.key, spec.statusField, column.optionKey, column.label)
      : column.label;
  return { ...column, label };
}
const localizedColumns = computed(() => (columns.data.value?.columns ?? []).map(localizeColumn));
const skeletonColumns = computed(() => {
  const spec = props.metadata.ui.recordViews.kanban;
  const status = spec.enabled
    ? props.metadata.fields.find((field) => field.key === spec.statusField)
    : undefined;
  return (
    structure.data.value?.columns ??
    orderedKanbanOptions(
      enumOptions(status?.config ?? {}),
      spec.enabled ? spec.columnOptions : undefined,
    ).map((option) => ({
      kind: 'option' as const,
      optionKey: option.key,
      label: option.label,
      color: option.color,
      count: 0,
      canCreate: false,
      canDrop: false,
    }))
  )
    .map(localizeColumn)
    .filter((column) => !props.hiddenColumns?.includes(column.optionKey ?? '__null'));
});
const previewColumns = computed(() => {
  const source = localizedColumns.value;
  return layoutEditor?.kanban(source, props.metadata) ?? source;
});
const visibleColumns = computed(() =>
  previewColumns.value
    .map((column) => ({
      ...column,
      color: props.colors ? (props.colors[column.optionKey ?? '__null'] ?? null) : column.color,
    }))
    .filter((column) => !props.hiddenColumns?.includes(column.optionKey ?? '__null')),
);
watch(
  [scroll, visibleColumns, skeletonColumns],
  async ([element], [previous]) => {
    if (element !== previous) {
      if (previous) resizeObserver?.unobserve(previous);
      if (element) resizeObserver?.observe(element);
    }
    await nextTick();
    observeColumnWidth();
    measureHorizontalScroll();
  },
  { flush: 'post' },
);
watch(
  localizedColumns,
  (value) =>
    emit(
      'columns',
      value.map((column) => ({
        key: column.optionKey ?? '__null',
        label: column.label,
      })),
    ),
  { immediate: true },
);
const drag = useKanbanDrag((option, placement, record) => {
  void move(option, placement, record);
}, canDrop);
const { dragging, slot } = drag;
const keyboardRecord = shallowRef<RecordEnvelope>();
const intentSequence = ref(0);
const interactionRevision = ref('');
const metadataRevision = computed(() =>
  JSON.stringify([
    props.metadata.key,
    props.metadata.modelRevision,
    props.metadata.policyRevision,
    props.metadata.ui.recordViews.kanban,
  ]),
);
const policyRecord = computed(() =>
  interactionRevision.value === metadataRevision.value
    ? (dragging.value?.record ?? keyboardRecord.value)
    : undefined,
);
const statusField = computed(() => {
  const spec = props.metadata.ui.recordViews.kanban;
  return (
    (spec.enabled
      ? props.metadata.fields.find((field) => field.key === spec.statusField)
      : undefined) ?? configuredFieldDescriptor('kanbanStatus', { type: 'enum' })
  );
});
const choices = useAvailableOptions(
  reactive({
    get field() {
      return statusField.value;
    },
    get input() {
      return String(policyRecord.value?.values[statusField.value.key] ?? '');
    },
    get objectKey() {
      return props.metadata.key;
    },
    get modelRevision() {
      return props.metadata.modelRevision;
    },
    get recordId() {
      return policyRecord.value?.id;
    },
    get recordVersion() {
      return policyRecord.value?.version;
    },
    get disabled() {
      return !policyRecord.value || props.active === false;
    },
  }),
  [],
  'select',
  {
    metadata: computed(() => props.metadata),
    fields: computed(() => props.metadata.fields),
    record: policyRecord,
    values: computed(() => policyRecord.value?.values ?? {}),
    persisted: computed(() => policyRecord.value?.values ?? {}),
  },
);
watch(
  () => [
    choices.available.value,
    choices.pending.value,
    choices.error.value,
    choices.query.isFetching.value,
  ],
  () => drag.refresh(),
  { flush: 'post' },
);
function canDrop(option: string, record: RecordEnvelope) {
  if (
    props.active === false ||
    !props.metadata.actions['update'] ||
    !statusField.value.uiEditable ||
    !columns.data.value?.columns.some((column) => column.optionKey === option && column.canDrop)
  )
    return false;
  if (policyRecord.value?.id !== record.id || policyRecord.value.version !== record.version)
    return false;
  if (choices.error.value) return false;
  // Reordering an unchanged value does not assign a new stage or option.
  if (record.values[statusField.value.key] === option) return true;
  // A follow-up gesture is projected now. The queued command is validated by the
  // server against the revision produced by its predecessor.
  if (
    (choices.remote.value || statusField.value.config['pipelineRole'] === 'status') &&
    optimisticMoves.value.some(
      (move) => move.record.id === record.id && move.confirmedBoardRevision === undefined,
    )
  )
    return true;
  if (choices.pending.value || (choices.remote.value && choices.query.isFetching.value))
    return false;
  return choices.available.value.some((item) => item.key === option);
}
function start(event: PointerEvent, record: RecordEnvelope, option: string | null) {
  if (keyboardRecord.value) return;
  intentSequence.value++;
  interactionRevision.value = metadataRevision.value;
  drag.start(event, record, option, mobile.value && event.pointerType === 'touch' ? 350 : 0);
}
function cancelIntent() {
  intentSequence.value++;
  interactionRevision.value = '';
  keyboardRecord.value = undefined;
  drag.cancel();
  clearSwipe();
}
watch(metadataRevision, cancelIntent);
watch(
  () => props.active,
  (active) => {
    if (active === false) cancelIntent();
  },
);
type Swipe = { id: number; x: number; y: number; index: number; step: number; moved: boolean };
let swipe: Swipe | undefined;
let suppressMobileClickUntil = 0;
function clearSwipe() {
  swipe = undefined;
  window.removeEventListener('pointermove', moveSwipe);
  window.removeEventListener('pointerup', endSwipe);
  window.removeEventListener('pointercancel', cancelSwipe);
  window.removeEventListener('blur', cancelSwipe);
  board.value?.removeAttribute('data-swiping');
}
// The shared pointer sensor consumes movement and release after a card picks up.
watch(
  drag.armed,
  (armed) => {
    if (armed) clearSwipe();
  },
  { flush: 'sync' },
);
function beginSwipe(event: PointerEvent) {
  if (!mobile.value || event.pointerType !== 'touch' || props.active === false) return;
  if (
    event.target instanceof Element &&
    event.target.closest('input,textarea,select,[contenteditable="true"]')
  )
    return;
  const strip = scroll.value;
  const first = strip?.querySelector<HTMLElement>('.kanban-column');
  if (!strip || !first) return;
  clearSwipe();
  const step =
    first.getBoundingClientRect().width + (parseFloat(getComputedStyle(strip).columnGap) || 8);
  if (!step) return;
  swipe = {
    id: event.pointerId,
    x: event.clientX,
    y: event.clientY,
    index: Math.round(strip.scrollLeft / step),
    step,
    moved: false,
  };
  window.addEventListener('pointermove', moveSwipe, { passive: false });
  window.addEventListener('pointerup', endSwipe);
  window.addEventListener('pointercancel', cancelSwipe);
  window.addEventListener('blur', cancelSwipe);
}
function moveSwipe(event: PointerEvent) {
  const gesture = swipe;
  const strip = scroll.value;
  if (!gesture || event.pointerId !== gesture.id || !strip) return;
  if (drag.armed.value || dragging.value) {
    clearSwipe(); // Long press owns the gesture; board must not steal it.
    return;
  }
  const dx = event.clientX - gesture.x;
  const dy = event.clientY - gesture.y;
  if (!gesture.moved && Math.abs(dy) > Math.abs(dx) && Math.abs(dy) > 8) {
    clearSwipe();
    return;
  }
  if (!gesture.moved && Math.abs(dx) <= 8) return;
  gesture.moved = true;
  board.value?.setAttribute('data-swiping', 'true');
  strip.scrollLeft = gesture.index * gesture.step - dx;
  event.preventDefault();
}
function finishSwipe(event?: PointerEvent, cancelled = false) {
  const gesture = swipe;
  if (!gesture || (event && event.pointerId !== gesture.id)) return;
  const strip = scroll.value;
  const dx = event ? event.clientX - gesture.x : 0;
  if (gesture.moved) {
    const target = cancelled
      ? gesture.index
      : mobileKanbanTarget(
          gesture.index,
          dx,
          gesture.step,
          strip?.querySelectorAll('.kanban-column').length ?? 0,
        );
    suppressMobileClickUntil = performance.now() + 420;
    clearSwipe();
    strip?.scrollTo({
      left: target * gesture.step,
      behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth',
    });
  } else clearSwipe();
}
function endSwipe(event: PointerEvent) {
  finishSwipe(event);
}
function cancelSwipe() {
  finishSwipe(undefined, true);
}
function blockSwipeClick(event: MouseEvent) {
  if (mobile.value && performance.now() < suppressMobileClickUntil) {
    event.preventDefault();
    event.stopPropagation();
  }
}
watch(mobile, (enabled) => {
  if (!enabled) clearSwipe();
});
onBeforeUnmount(clearSwipe);
onBeforeUnmount(cancelIntent);
async function keyboardMove(record: RecordEnvelope, option: string) {
  if (keyboardRecord.value || dragging.value) return;
  const sequence = ++intentSequence.value;
  interactionRevision.value = metadataRevision.value;
  keyboardRecord.value = record;
  await nextTick();
  // Both the common resolver and compatibility pipeline provider expose the same
  // readiness state. Only this record has a live observer during the intent.
  if (choices.pending.value || (choices.remote.value && choices.query.isFetching.value))
    await new Promise<void>((resolve) => {
      const stop = watch(
        () => [
          choices.pending.value,
          choices.query.isFetching.value,
          choices.error.value,
          policyRecord.value,
          intentSequence.value,
        ],
        () => {
          if (
            sequence !== intentSequence.value ||
            !policyRecord.value ||
            choices.error.value ||
            (!choices.pending.value && (!choices.remote.value || !choices.query.isFetching.value))
          ) {
            stop();
            resolve();
          }
        },
        { flush: 'sync' },
      );
    });
  if (sequence === intentSequence.value && canDrop(option, record))
    move(option, { kind: 'end' }, record);
  if (sequence === intentSequence.value && keyboardRecord.value === record)
    keyboardRecord.value = undefined;
}
const queue = kanbanMoveQueue({
  save: (move) =>
    api.move(
      move.objectKey,
      move.record.id,
      move.record.version,
      move.modelRevision,
      Math.max(
        move.boardRevision,
        props.metadata.key === move.objectKey ? (columns.data.value?.boardRevision ?? 0) : 0,
      ),
      move.targetOption,
      move.placement,
    ),
  refresh: (move) => invalidateRecords(cache, { [move.objectKey]: [move.record.id] }),
  error: (error) => notices.error(error),
});
const optimisticMoves = queue.moves;
const projectedColumns = computed(() =>
  visibleColumns.value.map((column) => ({
    ...column,
    key: column.optionKey ?? '__null',
    draftOnly: 'draftOnly' in column && column.draftOnly === true,
    reorderable: column.optionKey !== null,
    canDrop:
      policyRecord.value && column.optionKey !== null
        ? canDrop(column.optionKey, policyRecord.value)
        : column.canDrop,
    count: queuedKanbanCount(column, columns.data.value!.boardRevision, optimisticMoves.value),
  })),
);
onBeforeUnmount(queue.dispose);
let moveSequence = 0;
function move(option: string, placement: Placement, record: RecordEnvelope | undefined) {
  if (!record || !columns.data.value) return;
  if (
    !canDrop(option, record) ||
    (cachedRecord(cache, props.metadata.key, record.id)?.version ?? record.version) !==
      record.version
  ) {
    dragging.value = undefined;
    return;
  }
  const sourceOption =
    dragging.value?.record.id === record.id
      ? dragging.value.option
      : String(record.values[columns.data.value.statusField] ?? '') || null;
  if ('recordId' in placement && placement.recordId === record.id) {
    dragging.value = undefined;
    return;
  }
  const sequence = ++moveSequence;
  const spec = props.metadata.ui.recordViews.kanban;
  queue.enqueue({
    objectKey: props.metadata.key,
    modelRevision: props.metadata.modelRevision,
    boardRevision: columns.data.value.boardRevision,
    record: {
      ...record,
      presentationColor: optimisticCardColor(
        record,
        columns.data.value.statusField,
        spec.enabled ? spec.coloring?.field : undefined,
        columns.data.value.columns.find((column) => column.optionKey === option),
      ),
      values: { ...record.values, [columns.data.value.statusField]: option },
    },
    sourceOption,
    targetOption: option,
    placement,
    sequence,
  });
  dragging.value = undefined;
}
</script>
<template>
  <section
    ref="board"
    class="kanban-board relative"
    :data-mobile-kanban="mobile ? 'true' : undefined"
    :style="{ '--kanban-height': boardHeight }"
    @pointerdown.capture="beginSwipe"
    @click.capture="blockSwipeClick"
  >
    <ErrorState
      v-if="columns.error.value || layoutError"
      :error="columns.error.value ?? layoutError"
      @retry="
        columns.refetch();
        layout.refetch();
      "
    />
    <div
      ref="skeletonScroll"
      v-if="
        (!columns.data.value || !effectiveLayout) &&
        !blocksCachedData(columns.error.value) &&
        !blocksCachedData(layoutError)
      "
      class="kanban-scroll flex gap-2 overflow-x-auto"
      aria-busy="true"
      @scroll="syncHorizontalScroll"
    >
      <section
        v-for="column in skeletonColumns"
        :key="column.optionKey ?? '__null'"
        class="kanban-column kanban-column--expanded flex shrink-0 flex-col bg-elevated/60 border border-default"
        :aria-label="column.label"
      >
        <header class="shrink-0 p-2 text-sm border-b border-default font-semibold">
          {{ column.label }}
        </header>
        <div class="p-3"><LoadingState /></div>
      </section>
      <LoadingState v-if="!skeletonColumns.length" />
    </div>
    <template
      v-if="
        columns.data.value &&
        effectiveLayout &&
        !blocksCachedData(columns.error.value) &&
        !blocksCachedData(layoutError)
      "
      ><KanbanSurface
        ref="columnSurface"
        :columns="projectedColumns"
        :active="active"
        :can-reorder="canConfigure && !mobile"
        :reorder="reorder"
        v-slot="{ column, index, headerBindings }"
        :aria-busy="columns.isFetching.value"
        @scroll="syncHorizontalScroll"
      >
        <section
          v-if="column.draftOnly"
          class="kanban-column kanban-column--expanded flex shrink-0 flex-col border border-default"
        >
          <header
            v-bind="headerBindings"
            class="shrink-0 p-2 text-sm border-b border-default font-semibold"
          >
            {{ column.label }}
          </header>
        </section>
        <KanbanColumn
          v-else
          virtualize-horizontally
          :header-bindings="headerBindings"
          :key="column.optionKey ?? '__null'"
          :metadata="metadata"
          :column="column"
          :layout="effectiveLayout"
          :board-updated-at="columns.dataUpdatedAt.value"
          :sort="sort"
          :colors="colors"
          :allow-create="allowCreate"
          :filters="filters"
          :search="search"
          :active="active"
          :dragging="dragging?.record"
          :drop-slot="slot?.option === column.optionKey ? slot : undefined"
          :optimistic-moves="optimisticMoves"
          :previous-option="visibleColumns[index - 1]?.optionKey ?? undefined"
          :next-option="visibleColumns[index + 1]?.optionKey ?? undefined"
          @open="emit('open', $event)"
          @create="emit('create', $event)"
          @drag="start"
          @keyboard-move="keyboardMove"
        >
          <template #settings>
            <ColumnRuleMenu
              v-if="column.optionKey"
              :configure="canConfigure ? () => (edit = 'settings') : undefined"
              :insert-column="canConfigure ? (side) => insertColumn(column.key, side) : undefined"
              :rules-enabled="statusField.config['pipelineRole'] === 'status'"
              :object-key="metadata.key"
              :status-field="statusField.key"
              :option-key="column.optionKey"
              :label="column.label"
            />
          </template>
        </KanbanColumn> </KanbanSurface
    ></template>
    <component
      v-if="edit && settingsDialog"
      :is="settingsDialog"
      :metadata="metadata"
      view="kanban"
      :section="edit"
      :column-move="columnMove"
      :column-position="columnPosition"
      @move-error="notices.error"
      @close="closeSettings"
    />
    <div
      v-show="!mobile && scrollWidth > viewportWidth"
      ref="horizontalScroll"
      class="kanban-horizontal-scroll"
      tabindex="0"
      role="region"
      :aria-label="uiText('presentationScrollKanbanHorizontally')"
      @scroll="syncHorizontalScroll"
    >
      <div :style="{ width: `${scrollWidth}px` }" />
    </div>
  </section>
</template>
